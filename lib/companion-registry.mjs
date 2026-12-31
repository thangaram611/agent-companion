// Each descriptor defines one companion runtime.
// This remains the single source of truth for what a companion can do at
// runtime and what it takes to get a user's machine ready to use it.
//
// Two concerns live side by side per descriptor but stay conceptually
// separate:
//
//   capabilities — "what can this companion do?" (send/wait/interventions/cancel…)
//                  consumed by the adapters, companion_catalog and companion_status.
//   onboarding   — "is this user's machine ready?" (install/auth/permission)
//                  consumed by lib/companion-diagnostics.mjs + scripts/onboard.mjs.
//
// This module is host- and side-effect-free apart from reading the saved
// default companion from settings.json (a cheap file read), so it is safe to
// import from both the MCP server and standalone CLI scripts.

import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import * as grokReader from './transcripts/grok.mjs';
import { readDefaultCompanion } from './settings.mjs';
import { usageFromGrok, usageFromAcp, usageFromCopilotOtel } from './usage.mjs';
import { probeOpenCodeAuth } from './opencode-cli.mjs';
import * as opencodeReader from './transcripts/opencode.mjs';
import * as copilotReader from './transcripts/copilot.mjs';
import * as codexReader from './transcripts/codex.mjs';
import * as claudeReader from './transcripts/claude.mjs';
import * as antigravityReader from './transcripts/antigravity.mjs';

export const CLAUDE_PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'];
export function resolveClaudePermission(env = process.env) {
  const raw = String(env.AGENT_COMPANION_CLAUDE_PERMISSION || '').trim().toLowerCase();
  return CLAUDE_PERMISSION_MODES.find((mode) => mode.toLowerCase() === raw) || 'bypassPermissions';
}

// Read only the authentication verdict and method/provider labels, never identity fields.
export function probeClaudeAuth({ env = process.env, run, install }) {
  const binary = install?.binary || String(env.CLAUDE_BIN || '').trim() || 'claude';
  const result = run(binary, ['auth', 'status']);
  if (!result.timedOut) {
    try {
      const auth = JSON.parse(result.ok ? result.output : result.stdout);
      if (result.ok && auth?.loggedIn === true) return { authenticated: true, detail: `${auth.authMethod} (${auth.apiProvider})` };
      if (auth?.loggedIn === false) return { authenticated: false, detail: 'not logged in — run claude and sign in' };
    } catch {}
  }
  return { authenticated: 'unknown', detail: 'claude auth status gave no parsable loggedIn' };
}

const ANTIGRAVITY_PERMISSION_POLICIES = ['all', 'edit', 'none'];
export function resolveAntigravityPermission(env = process.env) {
  const raw = String(env.AGENT_COMPANION_ANTIGRAVITY_PERMISSION || '').trim().toLowerCase();
  return ANTIGRAVITY_PERMISSION_POLICIES.includes(raw) ? raw : 'all';
}

// agy 1.5.13 (2026-11-22) saves its sign-in as `antigravity`. A new sign-in on 1.6.5 (2026-12-30) removes
// that item and saves `antigravity-unified`. Without -w, security checks presence without reading the token.
export function probeAntigravityAuth({ run, platform = process.platform }) {
  if (platform !== 'darwin') return { authenticated: 'unknown', detail: `The Antigravity token store is unverified on ${platform}.` };
  const results = ['antigravity', 'antigravity-unified'].map(account => run('security', ['find-generic-password', '-s', 'gemini', '-a', account]));
  if (results.some(result => result.ok)) return { authenticated: true, detail: 'Antigravity keychain item present' };
  if (results.every(result => result.status === 44)) return { authenticated: false, detail: 'Antigravity keychain item absent' };
  return { authenticated: 'unknown', detail: 'The macOS keychain lookup could not verify sign-in.' };
}

function probeGrokAuth({ env }) {
  if (env.XAI_API_KEY) return { authenticated: true, detail: 'XAI_API_KEY is set.' };
  if (existsSync(join(grokReader.grokHome(env), 'auth.json'))) return { authenticated: true, detail: 'Grok auth.json is present.' };
  return { authenticated: 'unknown', detail: 'A custom model can run without sign-in.' };
}

// Grok Build 2.0.25 reports background commands and subagents by id. Parent
// wake completions use task-completed- or subagent-completed- (a monitor match
// uses task-completed-<shell id>). The queue uses remote-turn- ids for wakes,
// so any running parent prompt holds the job until the queue clears.
// `will_wake` on a command that ended promises a wake, however late it starts. Grok drops the wake
// only when its model learned of the end another way: it awaited the command, another wake named it,
// or the user's next prompt did. Each shows on the wire (2.0.25 and 2.0.31, 2026-12-30). The text
// names the command by its shell id. A wake's own prompt id can carry another command's id.
function grokBackgroundWork() {
  let prompt;
  const promised = new Set();
  const shellId = file => basename(file, '.txt');
  const commands = new Map();
  const subagents = new Set();
  // A prompt counts a subagent its model waited for, whose result the call returns. Grok reports no
  // tokens for one in the background, and says so only while it runs (2.0.25, 2026-12-24). Nor for one that
  // a subagent started or that was continued, though its call returns the result (2.0.31, 2026-12-31): the
  // notice itself stands for such a one, so no result takes it out.
  const uncounted = new Set();
  return {
    get uncounted() { return [...uncounted]; },
    get activeCommand() { return commands.values().next().value; },
    get background() { return Boolean(commands.size || subagents.size); },
    get open() { return this.background || Boolean(prompt || promised.size); },
    notify({ method, params }, promptStarted) {
      if (params.update?.sessionUpdate === 'retry_state') return true; // Not background work, but the adapter shows it.
      if (method === '_x.ai/queue/changed') {
        if (params.runningPromptId && params.runningPromptId !== prompt) {
          if (!params.runningPromptId.startsWith('remote-turn-')) promised.clear();
          promptStarted();
        }
        prompt = params.runningPromptId;
      } else if (method === '_x.ai/task_backgrounded') {
        commands.set(params.update.task_id, params.update.command);
      } else if (method === '_x.ai/task_completed') {
        const { task_id, output_file } = params.update.task_snapshot;
        commands.delete(task_id);
        if (params.update.will_wake) promised.add(shellId(output_file));
      } else if (method === '_x.ai/session_notification') {
        const u = params.update;
        switch (u.sessionUpdate) {
          case 'subagent_spawned': subagents.add(u.subagent_id); uncounted.add(u.spawner_session_id || u.resumed_from ? u : u.subagent_id); break;
          case 'subagent_finished': subagents.delete(u.subagent_id); break;
          case 'turn_completed': if (u.prompt_id === prompt) prompt = null; break;
          default: return false;
        }
      } else {
        const { sessionUpdate, content, rawOutput } = params.update ?? {};
        if (sessionUpdate === 'user_message_chunk') {
          for (const [, id] of content.text?.matchAll(/Background task "(\d+)" completed/g) ?? []) promised.delete(id);
        }
        if (rawOutput?.type === 'TaskOutput' && rawOutput.Result) promised.delete(shellId(rawOutput.Result.output_file));
        if (rawOutput?.type === 'SubagentCompleted') uncounted.delete(rawOutput.subagent_id);
        return false;
      }
      return true;
    },
  };
}

const setSessionModel = ({ sessionId, model }) => ['session/set_config_option', { sessionId, configId: 'model', value: model }];

export const COMPANIONS = {
  opencode: {
    id: 'opencode',
    runtime: {
      adapterKind: 'http', reader: opencodeReader,
      modelEnv: 'AGENT_COMPANION_OPENCODE_MODEL', modelPattern: /^[^/]+\/.+$/,
      modelHint: 'Use a provider/model id.', modelEnumeration: 'not cached',
      effortDefaultPrefix: 'the effort of ',
      nativeDefault: "OpenCode's configured default model",
      missingAuth: { code: 'needs_provider', label: 'provider/model' },
    },
    displayName: 'OpenCode',
    shortName: 'OpenCode',
    costKind: 'free-or-byo-provider',
    authKind: 'opencode-provider',
    implemented: true,
    capabilities: {
      send: true,
      wait: true,
      status: true,
      cancel: true,
      interventions: Object.freeze({ default: 'steer', steer: true, queue: 'bridge', interrupt: true }),
      resume: true,
      jsonEvents: true,
      acp: false,
      serverMode: true,
      // `opencode run --model` / server prompt `model` both accept a
      // provider/model pin, so model selection is supported at the adapter
      // level. A future companion that cannot pin a model sets this false and
      // the capability gate rejects a pinned model.
      modelSelection: true,
      effortSelection: true, effortLevels: null,
    },
    notes: [
      'Effort overrides any model-string variant and is validated before the session model write, treating it as persistent. Only an effort override queries variants; effective effort comes from the reported variant and its reasoningEffort setting, or stays null when inheriting.',
      'The adapter owns one authenticated OpenCode 2 HTTP server per job, with matching cwd and PWD.',
      'For new threads, routing uses the requested model, then AGENT_COMPANION_OPENCODE_MODEL, then the saved default. An omitted selection inherits OpenCode configuration.',
      'Usage: reads native step events and the paginated current turn, including tool steps. Tokens, USD cost and model are carried only when reported. Verified on 2.0.25 (2026-10-12) and 2.2.5 (2026-11-06) with ollama-cloud/gpt-oss:120b; vendor-reported total is preserved.',
    ],
    binaryEnv: 'OPENCODE_BIN',
    binaryNames: ['opencode'],
    versionArgs: ['--version'],
    install: {
      docs: 'https://opencode.ai/',
      commands: [
        'curl -fsSL https://opencode.ai/install | bash',
      ],
    },
    auth: {
      docs: 'https://opencode.ai/docs/providers/',
      probe: probeOpenCodeAuth,
      nextSteps: [
        'Run `opencode`, then `/connect` and choose a provider.',
        'Run `agent-companion doctor` to check the provider connection.',
      ],
    },
    permission: {
      docs: 'https://opencode.ai/docs/permissions/',
      safeDefault: 'ask',
    },
    smoke: {
      safeByDefault: false,
      reason: 'Consumes provider quota and may require permission approval.',
    },
  },
  copilot: {
    id: 'copilot',
    runtime: {
      adapterKind: 'acp', reader: copilotReader, turnSelection: 'time-window',
      nativeDefault: "the account's default",
    },
    displayName: 'GitHub Copilot CLI',
    shortName: 'Copilot',
    costKind: 'subscription-or-limited-free',
    authKind: 'github-copilot',
    implemented: true,
    capabilities: {
      send: true,
      wait: true,
      status: true,
      cancel: true,
      // Steer needs `acp.steeringMethod`. A job on a Copilot that does not advertise it reports steer unavailable.
      interventions: Object.freeze({ default: 'queue', steer: true, queue: 'bridge', interrupt: true }),
      resume: true,
      jsonEvents: true,
      acp: true,
      serverMode: false,
      // The session validates and confirms explicit model overrides.
      modelSelection: true,
      effortSelection: true, effortLevels: null,
    },
    notes: [
      "Copilot CLI 1.0.113 accepts --model bogus-model and then advertises it. Without the flag, session/new lists the model option's values and session/set_config_option (configId: model) refuses other ids with -32602: Invalid modelId '…': not one of this session's models.",
      'Effort uses the session model\'s advertised thought_level option, validated before a config write and confirmed by currentValue. Omission reports inherited effort. BYOK is testable; GitHub-hosted qualification remains blocked by session/new 403 on this account.',
      'Copilot CLI 1.0.114 (measured 2026-11-23 on local Ollama) advertises loadSession. A fresh process loads a saved session, replays its history before answering and sends that history to the model (github/copilot-cli#1767 described the earlier process-local sessions). A load that replays no user message is refused, never treated as fresh. On 1.0.129 (2026-12-23) a job stopped before its first turn began, for example during a slow MCP server start, left a session without the task. After a cancel its load replayed nothing. After bridge loss it replayed the saved title as a session_info_update and sometimes a saved error as an agent_message_chunk. Answered, cancelled and compacted sessions all replayed the user message.',
      'A second session/prompt during a turn cancels the running prompt (stopReason cancelled) and answers the new one (1.0.114, and again on 1.0.129, 2026-12-23). Steer therefore uses a separate request, _session/steering, dated 1.0.125 in Copilot\'s changelog and advertised at initialize as _meta.steering.supported. During a turn it answers injected and the first prompt gives the one answer. With no turn running it answers promptRequired and does nothing, and the bridge sends the message as the next prompt. A slow MCP server start held the answer for 14.9 s, past the bridge\'s 10 s deadline. A steer cut off by a stop is recorded unanswered, because Copilot can keep it in the session, and the next prompt\'s model call then carries it (6 of 6 runs with 50 ms between steer and cancel). Queue holds the message for the next prompt on the same connection; interrupt sends session/cancel first.',
      'Usage: Copilot CLI 1.0.94 reports token, cache and thought counters directly on session/prompt (measured 2026-10-09); the adapter prefers them, with no invented model or cost. They are totals of the process: each prompt reports the earlier ones again, and a new process that loads the session starts from zero (1.0.129, 2026-12-31). The adapter subtracts what the connection last reported. Older versions fall back to the prompt\'s invoke_agent OTEL span, which also reports model and premium-request cost. The stream\'s usage_update is context occupancy, not turn tokens. A cancelled prompt on 1.0.129 reports the counters too, once one model call of the process has ended (2026-12-31); before that it has none (test/fixtures/acp/copilot/cancel.jsonl). 1.0.112 also reported them, and 1.0.113 did not, even cancelled mid-turn after a usage_update (recorded 2026-11-18).',
    ],
    // Everything the ACP adapter needs to run this companion, so the adapter
    // itself carries no companion-id branch. The argv is the yolo mode the
    // Copilot adapter always ran with: the constituent flags rather than the
    // `--allow-all` alias (github/copilot-cli#1652 — the alias still paused for
    // confirmation in some versions).
    acp: {
      // Historical wire client name retained; no persistent process is implied.
      clientName: 'copilot-acp-daemon',
      args: () => [
        '--acp',
        '--disable-mcp-server', 'agent-bridge',
        '--no-ask-user',
        '--allow-all-tools',
        '--allow-all-paths',
        '--allow-all-urls',
      ],
      env: ({ paths }) => ({
        // Copilot 1.0.119 never answers ACP `session/new` when experimental
        // mode is on and an extension is available, and our host plugin
        // installs one for the wake (measured 2026-12-03: no answer in 30 s,
        // 24 ms with this variable). 1.0.129 opens the session, but our
        // extension leaves a marked job without joining and Copilot waits
        // 30 s for it before the first turn (2026-12-23: 30.5 s, 0.2 s with
        // this variable). It hides installed plugins from this process only.
        // `--no-experimental` is saved to the profile, where it turned the
        // host's wake off.
        COPILOT_PLUGIN_DIR_ONLY: 'true',
        // Older CLIs need the OTEL exporter; newer prompt responses carry usage.
        COPILOT_OTEL_ENABLED: 'true',
        COPILOT_OTEL_FILE_EXPORTER_PATH: paths.otelTraces,
      }),
      // The adapter uses this declaration to allocate job-private OTEL output.
      rotate: ['otelTraces'],
      setModel: setSessionModel,
      loadSession: true,
      loadRequiresReplay: true,
      // `--allow-all-*` means Copilot never asks; if it ever did, the answer
      // is the same one the flags give.
      permission: () => 'all',
      // The counters are totals of the process: a later prompt reports the earlier ones again (1.0.129, 2026-12-31).
      usage: ({ result, earlier = {}, sessionId, sinceMs, paths, readFile }) => usageFromAcp({ usage: result?.usage
        && Object.fromEntries(Object.entries(result.usage).map(([name, total]) => [name, total - (earlier[name] ?? 0)])) }, 'copilot-acp') || usageFromCopilotOtel(
        readFile(paths.otelTraces),
        { conversationId: sessionId, sinceMs },
      ),
      // Measured on 1.0.77 (the first five) and 1.0.83 (2026-09-11: the next
      // four, which the historical daemon's drift log surfaced on the first live job
      // after the refactor). None of the four carries the turn's tokens.
      // session/load replays user_message_chunk (1.0.114, 2026-11-23).
      updates: [
        'agent_thought_chunk', 'agent_message_chunk', 'plan', 'tool_call', 'tool_call_update',
        'available_commands_update', 'session_info_update', 'config_option_update', 'usage_update', 'user_message_chunk',
      ],
      // A slow MCP server or prompt hook held the first prompt update past the
      // delivery deadline, then 10 s. The -32601 answer came within 1 ms (1.0.129, 2026-12-23).
      receiptMethod: '_agent_companion/received',
      // Joins the running turn, where a second prompt cancels it (1.0.129, 2026-12-23).
      steeringMethod: '_session/steering',
      // Agent text that is not the answer (1.0.129, 2026-12-24). The model's text has a messageId.
      // Copilot's own lines have none, such as `Info: <file>`. A subagent's text and lines name
      // the agent. A retry starts the reply again as a new message.
      aside: ({ messageId, content, _meta }) => {
        if (_meta?.['github.com/copilot']?.agentId) return 'subagent';
        const [, kind] = !messageId && /^(Info|Warning|Error): /.exec(content?.text) || [];
        return kind && kind !== 'Error' && /\bretrying\b/i.test(content.text) ? 'retry' : kind?.toLowerCase();
      },
    },
    binaryEnv: 'COPILOT_BIN',
    binaryNames: ['copilot', '/opt/homebrew/bin/copilot'],
    versionArgs: ['--version'],
    install: {
      docs: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli',
      commands: [
        'npm install -g @github/copilot',
        'brew install copilot-cli',
      ],
    },
    auth: {
      docs: 'https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference',
      // No cheap auth probe that avoids starting an agent turn; treat as
      // unknown and instruct the user instead of spending quota to find out.
      checkCommands: [],
      nextSteps: [
        'Run `copilot login`, or start `copilot` and follow `/login`.',
        'Confirm your organization policy allows Copilot CLI.',
      ],
    },
    permission: {
      docs: 'https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/overview',
      note: 'Workspace trust and tool approvals are handled by Copilot CLI.',
    },
    smoke: {
      safeByDefault: false,
      reason: 'Starts a real Copilot turn and may consume plan quota.',
    },
  },
  codex: {
    id: 'codex',
    runtime: {
      adapterKind: 'app-server', reader: codexReader,
      modelEnv: 'AGENT_COMPANION_CODEX_MODEL',
      nativeDefault: "the setting in ~/.codex/config.toml or a trusted project's .codex/config.toml",
    },
    displayName: 'Codex CLI',
    shortName: 'Codex',
    costKind: 'subscription-or-api',
    authKind: 'chatgpt-or-api-key',
    implemented: true,
    capabilities: {
      send: true,
      wait: true,
      status: true,
      cancel: true,
      interventions: Object.freeze({ default: 'steer', steer: true, queue: 'bridge', interrupt: true }),
      resume: true,
      jsonEvents: true,
      acp: false,
      serverMode: true,
      // The app-server validates model ids at thread start or resume.
      modelSelection: true,
      effortSelection: true,
      effortLevels: null,
    },
    notes: [
      'Effort overrides use config.model_reasoning_effort on thread/start and thread/resume. Listed models use catalog validation; levels are unverified for models outside Codex\'s catalog. Reported reasoningEffort must match before delivery.',
      'The adapter owns a Codex app-server process for each job and resumes native threads on follow-up.',
      'Under the app-server adapter approvalPolicy is pinned to `never` and is not configurable: a client that accepts one approval escalates past the sandbox (measured), so the sandbox stays the hard boundary.',
      "Sandbox defaults to workspace-write with network ON by default (codex's own exec default is network OFF); opt out per bridge process with AGENT_COMPANION_CODEX_NETWORK=off. Override the sandbox mode with AGENT_COMPANION_CODEX_SANDBOX_MODE.",
      '.git/.codex/.agents stay read-only inside the workspace even under workspace-write (the carve-out wins over --add-dir; approval is forced to never, so there is no escalation prompt) — jobs that must write git internals need danger-full-access or bypass.',
      'Every delegated job persists a full-transcript rollout file under $CODEX_HOME/sessions (default ~/.codex/sessions) with no auto-cleanup in v1 — a new owned app-server cold-loads that history with `thread/resume` on follow-up.',
      "Inherits the user's own codex config by default (no --ignore-user-config): every enabled MCP server boots concurrently on each spawn and can stall the first turn up to its configured startup_timeout_sec; shell env is inherited into the child (shell_environment_policy.inherit=all by default) minus *KEY*/*SECRET*/*TOKEN* names.",
      'macOS Seatbelt sandboxes do not nest: running the bridge itself under sandbox-exec makes a sandboxed Codex command fail on its first sandboxed command — set AGENT_COMPANION_CODEX_SANDBOX_MODE=bypass inside the outer sandbox.',
      'Optional model pin: AGENT_COMPANION_CODEX_MODEL=<model id>; unset lets codex use its own configured default.',
      'Usage: the app-server reads `thread/tokenUsage/updated`, baselined at the turn\'s first model call so a resumed thread reports this turn, not the thread — flagged `partial` when a watch attached mid-turn.',
    ],
    binaryEnv: 'CODEX_BIN',
    binaryNames: ['codex'],
    versionArgs: ['--version'],
    install: {
      docs: 'https://learn.chatgpt.com/docs/codex',
      commands: [
        'npm install -g @openai/codex',
        'brew install --cask codex',
      ],
    },
    auth: {
      docs: 'https://learn.chatgpt.com/docs/codex',
      // `codex login status` is a cheap, safe probe: no agent turn, no
      // billing. Verified live: exits 0 (stderr "Logged in using ChatGPT")
      // when authenticated, exits non-zero (stderr "Not logged in", empty
      // stdout in both cases) when logged out — see checkByExitCode below.
      checkCommands: [
        ['codex', ['login', 'status']],
      ],
      // The stock stdout-based probeAuth would false-red this: 0.145.0
      // prints its verdict to STDERR with empty stdout in both the
      // logged-in and logged-out cases. Gate on exit code instead.
      checkByExitCode: true,
      nextSteps: [
        'Run `codex login` (ChatGPT plan, browser OAuth) or `codex login --device-auth` for headless/no-GUI login.',
        'Or authenticate with an API key: `printenv OPENAI_API_KEY | codex login --with-api-key`.',
      ],
    },
    permission: {
      docs: 'https://learn.chatgpt.com/docs/sandboxing',
      // Codex's true "safe" floor (read-only) cannot write files, which is
      // useless for the delegated edit work this bridge exists to run — so
      // safeDefault is the minimum viable edit-capable mode, not the most
      // restrictive one (unlike opencode's safeDefault:'ask').
      safeDefault: 'workspace-write',
      bridgeEnv: 'AGENT_COMPANION_CODEX_SANDBOX_MODE',
      // The closed set the knob accepts; anything else falls back to the safe
      // default and diagnostics say so (`source: fallback`).
      modes: ['read-only', 'workspace-write', 'danger-full-access', 'bypass'],
      // Two independently-dangerous modes (unlike opencode's single
      // dangerousMode): danger-full-access keeps the OS sandbox wrapper but
      // removes fs/network limits, bypass removes the sandbox entirely.
      // Both must surface as dangerous.
      dangerousModes: ['danger-full-access', 'bypass'],
    },
    smoke: {
      safeByDefault: false,
      reason: 'Starts a real Codex turn and consumes ChatGPT plan quota or API credit.',
    },
  },
  claude: {
    id: 'claude',
    runtime: {
      adapterKind: 'stream-json', reader: claudeReader, turnSelection: 'joined-inputs',
      modelEnv: 'AGENT_COMPANION_CLAUDE_MODEL', nativeDefault: 'the Claude Code account default',
      modelNote: ' Claude Code validates the model id or alias.',
      dangerousPermission: 'Claude Code is set to run with all permission checks skipped (bypassPermissions); prompts are disabled.',
    },
    displayName: 'Claude Code',
    shortName: 'Claude Code',
    costKind: 'subscription-or-api',
    authKind: 'claude-plan-or-api-key',
    implemented: true,
    capabilities: {
      send: true, wait: true, status: true, cancel: true, resume: true,
      interventions: Object.freeze({ default: 'steer', steer: true, queue: 'bridge', interrupt: true }),
      jsonEvents: true, acp: false, serverMode: false, modelSelection: true,
      effortSelection: true, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    notes: [
      "Measured 2026-11-09 on Claude Code 2.1.319: runs the user's installed unmodified binary via -p stream-json, one cold process per job, with pinned --session-id and cold --resume; transcripts stay in Claude's native ~/.claude/projects.",
      'Measured 2026-11-23 on 2.1.330: a stream-json user message with priority next, or with none, joins the running turn at its next tool boundary (steer). Interrupt uses send_now. The bridge holds a queued message and sends it as the next turn.',
      'AGENT_COMPANION_CLAUDE_PERMISSION selects a listed mode, defaulting to bypassPermissions; prompts are disabled (--permission-prompts none), and the default is reported as dangerous.',
      'Measured interruption uses a stdin control request and yields aborted_streaming or aborted_tools.',
      'The child denies both bridge MCP namespaces.',
      'Background tasks are disabled in the child.',
      "An omitted model inherits the user's Claude configuration; AGENT_COMPANION_CLAUDE_MODEL or a saved default overrides it.",
      'Usage is per-turn tokens from the native result; the native total cost is cumulative on resume, so a follow-up reports the cost in model_usage_since_last_result (2.1.358), or none without it.',
      'User/project settings, hooks, plugins and CLAUDE.md remain loaded.',
      'The bridge never reads or passes credentials.',
    ],
    binaryEnv: 'CLAUDE_BIN',
    binaryNames: ['claude'],
    versionArgs: ['--version'],
    install: {
      docs: 'https://code.claude.com/docs/en/setup',
      commands: ['npm install -g @anthropic-ai/claude-code', 'brew install --cask claude-code'],
    },
    auth: {
      docs: 'https://code.claude.com/docs/en/authentication',
      probe: probeClaudeAuth,
      nextSteps: ['Run `claude` once and sign in with your own Claude account (or set ANTHROPIC_API_KEY); the bridge never handles credentials.'],
    },
    permission: {
      docs: 'https://code.claude.com/docs/en/permission-modes',
      safeDefault: 'bypassPermissions',
      bridgeEnv: 'AGENT_COMPANION_CLAUDE_PERMISSION',
      modes: CLAUDE_PERMISSION_MODES,
      dangerousModes: ['bypassPermissions'],
    },
    smoke: {
      safeByDefault: false,
      reason: "Starts a real Claude Code turn and consumes the signed-in plan's limits or API credit.",
    },
  },
  antigravity: {
    id: 'antigravity',
    runtime: {
      adapterKind: 'acp', reader: antigravityReader, turnSelection: 'time-window',
      nativeDefault: "the account's default",
    },
    displayName: 'Google Antigravity',
    shortName: 'Antigravity',
    costKind: 'subscription-or-limited-free',
    authKind: 'google',
    implemented: true,
    capabilities: {
      send: true,
      wait: true,
      status: true,
      cancel: true,
      // Queue after a terminal response and interrupt via session/cancel, measured on agy 1.5.13 (2026-11-22).
      interventions: Object.freeze({ default: 'steer', steer: true, queue: 'bridge', interrupt: true }),
      resume: true,
      jsonEvents: true,
      acp: true,
      serverMode: false,
      // A model is a per-session config option on this server (see `acp.setModel`).
      modelSelection: true,
      effortSelection: true, effortLevels: null,
    },
    notes: [
      'Measured on macOS with agy 1.5.13 on 2026-11-22. agy acp answers protocol v1 when asked for v1 or v2. Cold session/load replays known history before its response. An unknown id also succeeds, with zero replayed updates.',
      'Model and effort use the model and thought_level session config options. The bridge confirms currentValue and reapplies overrides after load, which resets thought_level to high.',
      'The default all policy passes --dangerously-skip-permissions for parent and child tools. Under edit or none, the bridge answers allow or deny. On agy 1.6.2 (2026-12-23) a subagent request arrives too, under the parent session id; its call id starts with the child conversation id. On 1.5.13 it never reached the ACP client and the tool could wait indefinitely.',
      'On agy 1.6.2 (2026-12-23), a denied call ends its agent\'s turn with no reply text. The prompt answers within 4 ms unless another agent of the session is still working, and then once that one has finished (2026-12-24). A denied child stays ALIVE and never reports, as does a child stopped by session/cancel. The bridge stops waiting for the child it denied, counts only children started during the turn and names the denied request in the result.',
      'Turn usage sums the counters in prompt responses, including on cancellation. They leave out the tokens of a subagent (1.6.2, 2026-12-23), which marks usage partial. usage_update reports context occupancy. A turn ending on an upstream error can omit usage.',
      'On agy 1.5.13 (2026-11-22), end_turn can leave a command running past WaitMsBeforeAsync or a subagent yet to report. IsDaemon commands and pending ask_question calls can outlast the job. A child can stay ALIVE after its report appears in the parent messages with the child as sender. The bridge also treats KILLED as terminal. On 1.6.2 (2026-12-23) the prompt stayed open for both and answered with its usage. The hold remains for older versions.',
      'On agy 1.5.13 (2026-11-22), a second session/prompt steered running work. The first prompt answered end_turn within 10 ms with its own usage. Its command continued and the agent carried out the steer. The steer also answered end_turn with its own usage before the command finished. The final reply streamed with no prompt outstanding. On 1.6.2 (2026-12-23) the steer prompt stayed open until the final reply.',
      'The follow-on answer streams with its own paragraph breaks and no prompt response. A model call’s usage_update can precede a new tool call by milliseconds. An upstream error can omit the update. Extended turns report partial prompt usage. After end_turn, session/cancel stopped the background command without another reply.',
      'Session setup updates can cross the prompt write. On 1.6.2 (2026-12-23) config_option_update came before the receipt answer on every job prompt. Commands, an empty usage_update and, after a load, the saved title crossed it too. None acknowledges delivery. Capacity retries delayed first output by 70 seconds. An extension request immediately after the prompt received -32601 while the prompt ran, acknowledging that the CLI had read past it.',
      'On agy 1.6.2 (2026-12-23) the measured account offered gemini-helium (default) and gemini-4-hydrogen, each with thought levels low, medium, high and xhigh. gemini-3.8-flash was refused. The session also has a mode option (default, accept-edits, auto, plan), which the bridge leaves alone.',
      'The CLI keeps its profile under ~/.gemini/antigravity-cli/. The measured macOS sign-in leaves a keychain item for service gemini, account antigravity, or antigravity-unified after a new sign-in on 1.6.5 (2026-12-30).',
      "The free tier's interactions may be reviewed by Google staff unless the account opts out in Antigravity's own settings; agy acp exposes no such switch.",
      "Terms: the bridge is a stdio client of Google's unmodified CLI, which Google's terms permit from another harness (read 2026-12-02). The CLI holds the OAuth token and contacts Google. The bridge never holds that token or calls Google's backend (docs/MVP_TRACKER.md item 8).",
    ],
    acp: {
      clientName: 'agent-companion',
      args: ({ env }) => resolveAntigravityPermission(env) === 'all' ? ['acp', '--dangerously-skip-permissions'] : ['acp'],
      env: () => ({}),
      rotate: [],
      loadSession: true,
      loadRequiresReplay: true,
      receiptMethod: '_agent_companion/received',
      verbatimMessages: true,
      hasOpenWork: ({ toolCalls, sessionId, env, earlier, denied, promptDenied }) => toolCalls.some(call => call.kind === 'execute'
        && call.input?.IsDaemon !== true && !['completed', 'failed', 'cancelled'].includes(call.status) && !denied.some(refused => refused.toolCallId === call.toolCallId))
        || antigravityReader.hasUnreportedSubagent(sessionId, env, { earlier, denied, promptDenied }),
      // No answer follows the companion's own denied call, also once its other work is done.
      replyOver: antigravityReader.deniedItself,
      subagents: antigravityReader.subagents,
      permission: resolveAntigravityPermission,
      // On agy 1.5.13 (2026-11-22) inputTokens excludes cachedReadTokens.
      usage: ({ result }) => usageFromAcp(result, 'antigravity-acp', { cachedOutsideInput: true }),
      updates: [
        'agent_thought_chunk', 'agent_message_chunk', 'tool_call', 'tool_call_update',
        'available_commands_update', 'session_info_update', 'config_option_update', 'usage_update', 'user_message_chunk',
      ],
      setModel: setSessionModel,
    },
    binaryEnv: 'ANTIGRAVITY_BIN',
    binaryNames: ['agy'],
    versionArgs: ['--version'],
    install: {
      docs: 'https://antigravity.google/docs/ide/extensions/acp/',
      commands: ['brew install --cask antigravity-cli'],
    },
    auth: {
      docs: 'https://antigravity.google/docs/ide/extensions/acp/',
      probe: probeAntigravityAuth,
      nextSteps: ['Run `agy acp --login` in a terminal and sign in with your Google account.'],
    },
    permission: {
      docs: 'https://antigravity.google/docs/ide/extensions/acp/',
      safeDefault: 'all',
      bridgeEnv: 'AGENT_COMPANION_ANTIGRAVITY_PERMISSION',
      modes: ANTIGRAVITY_PERMISSION_POLICIES,
      dangerousModes: [],
      // On agy 1.5.13 a subagent's approval request never reached an ACP client. On 1.6.2 one did.
      attendedModes: ['edit', 'none'],
    },
    smoke: {
      safeByDefault: false,
      reason: 'Starts a real Antigravity turn and consumes the account\'s daily request quota.',
    },
  },
  grok: {
    id: 'grok', displayName: 'Grok Build', shortName: 'Grok', implemented: true,
    costKind: 'subscription-or-api', authKind: 'xai-or-custom-model',
    runtime: { adapterKind: 'acp', reader: grokReader, turnSelection: 'time-window',
      nativeDefault: "Grok's configured default model", dangerousPermission: 'Grok Build starts with --always-approve.' },
    capabilities: {
      send: true, wait: true, status: true, cancel: true, resume: true, jsonEvents: true, acp: true, serverMode: false,
      modelSelection: true, effortSelection: true, effortLevels: null,
      interventions: Object.freeze({ default: 'queue', steer: false, queue: 'bridge', interrupt: true }),
    },
    notes: [
      'First measured on Grok Build 1.0.98 (2026-12-02) with a loopback custom model. Repeated on 2.0.25 (2026-12-19): ACP v1 without permission requests from grok agent --always-approve stdio, cold load with replay, thought_level confirmation, cancel during a command, the signed-out refusal and the background, monitor and subagent wakes. The other facts here are from 1.0.98. The Homebrew agent skips managed-install self-update.',
      'Cold session/load replays history and keeps model and reasoning_effort. The session confirms model and thought_level by currentValue and rejects unknown values with -32602. An unknown history returns -32603. Signed out without a custom model, session/new returns -32000.',
      'A concurrent prompt queues natively. The bridge queues until the job can deliver it. Session cancel stops the command and the connection accepts another prompt. The ask_user_question tool fails on the unsupported client request and the turn continues.',
      'On Grok Build 2.0.25, task_backgrounded and task_completed identify each background command, including a foreground command that exceeded its wait. Command exits, monitor matches and subagent completions wake the parent. The bridge waits through the work and its wakes. A promised wake holds the job until it runs or the model learned of the end another way (2.0.31, 2026-12-30). Each wake ends with its own counters, which the bridge adds to those of the prompt. The prompt counts a subagent its model waited for. Usage is partial when a subagent ran in the background, was continued or started another one (Grok reports no tokens for any of these; 2.0.31, 2026-12-31), a call was refused or the work was interrupted (2026-12-24). A scheduled task fires as a subagent; between fires a recurring schedule does not hold the job and ends with it.',
      'Prompt counters and modelId come from result._meta. Input tokens are reported verbatim. Whether they include cache reads is unverified.',
      'Grok Build 2.0.25 saves each session in agent-host/sessions/<sessionId>/session.sqlite under GROK_HOME. A failed turn has no end there; its metadata keeps the reason (2026-12-23). A 429 that a retry recovers leaves no record, and neither does a background wake refused on its first call. One refused after an answered call leaves its text and command but no end or reason.',
      'Measured on grok-4.7 with a grok.com login (2026-12-02): the model streams agent_thought_chunk, and the text before a tool call and the answer after it arrive with no whitespace between them, so the bridge adds the paragraph break.',
    ],
    acp: {
      clientName: 'agent-companion', args: () => ['agent', '--always-approve', 'stdio'], env: () => ({}),
      loadSession: true, loadRequiresReplay: true, setModel: setSessionModel, permission: () => 'all',
      backgroundWork: grokBackgroundWork, settleMs: 2000,
      updates: ['available_commands_update', 'session_info_update', 'config_option_update', 'user_message_chunk',
        'agent_thought_chunk', 'agent_message_chunk', 'tool_call', 'tool_call_update'],
      // A slow first token or prompt hook held the first prompt update past the
      // delivery deadline, then 10 s. The -32601 answer came within 60 ms (2.0.25, 2026-12-23).
      receiptMethod: '_agent_companion/received',
      usage: ({ result }) => usageFromGrok(result?._meta?.usage, 'grok-acp', result?._meta?.modelId),
      // error.message is only a class such as "Rate limited". error.data is the reason,
      // or holds it beside the prompt's counters once a model call has succeeded.
      promptError: data => ({ reason: typeof data === 'string' ? data : data?.message, usage: usageFromGrok(data?.promptUsage, 'grok-acp') }),
      // A wake's end: the error a refused prompt answers with, or null when it was answered.
      // Grok's history keeps nothing of a wake refused on its first call. After an answered call
      // it keeps the text and command, but no end or reason (2.0.25, 2026-12-23).
      wakeError: update => update?.sessionUpdate === 'turn_completed' ? update.error ?? null : undefined,
      // The same end carries that wake's own counters, not a running total. A wake refused on
      // its first call names no model there, so it takes the prompt's.
      wakeUsage: (update, model) => usageFromGrok(update.usage, 'grok-acp', model),
      // A refused call that Grok asks again, or null once it is `exhausted` or `failed` (2.0.25 and 2.0.31).
      retry: update => update?.sessionUpdate !== 'retry_state' ? undefined : update.type !== 'retrying' ? null
        : { attempt: update.attempt, max_retries: update.max_retries, error: { type: update.error_type, message: update.reason } },
    },
    binaryEnv: 'GROK_BIN', binaryNames: ['grok'], versionArgs: ['--version'],
    install: { docs: 'https://docs.grok.com/build/overview', commands: ['brew install --cask grok-build'] },
    auth: { docs: 'https://docs.grok.com/build/overview', probe: probeGrokAuth, presenceOnly: true,
      nextSteps: ['Run `grok login` or `grok login --device-auth`, set XAI_API_KEY, or configure a custom model in ~/.grok/config.toml.'] },
    permission: { safeDefault: 'all', dangerousModes: ['all'] },
    smoke: { safeByDefault: false, reason: 'Starts a real Grok turn and may consume provider quota.' },
  },
};

export const RECOMMENDATION_ORDER = ['codex', 'opencode', 'antigravity', 'copilot', 'claude', 'grok'];
export const COMPANION_IDS = new Set(Object.keys(COMPANIONS));

export function modelHint(id) {
  return getCompanionById(id)?.runtime.modelHint ?? 'Model ids must contain no whitespace.';
}

export function defaultCompanionInfo(env = process.env) {
  return readDefaultCompanion(env);
}

// The configured default companion id, or null when nothing is configured.
// There is no silent fallback — callers that need a companion must handle null
// (the bridge turns it into an explicit onboarding error).
export function defaultCompanionId(env = process.env) {
  const { companion } = defaultCompanionInfo(env);
  return companion ? String(companion).trim().toLowerCase() : null;
}

// Normalize an explicit value; falls back to the configured default only when
// the value is empty. Returns '' when nothing resolves (never guesses).
export function normalizeCompanionId(value, env = process.env) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw) return raw;
  return defaultCompanionId(env) || '';
}

export function getCompanion(id, env = process.env) {
  return COMPANIONS[normalizeCompanionId(id, env)] || null;
}

// Raw descriptor by exact id, no default resolution — for onboarding/CLI use
// where "no companion configured" must not silently pick one.
export function getCompanionById(id, env = process.env) {
  const key = String(id || '').trim().toLowerCase();
  return Object.hasOwn(COMPANIONS, key) ? COMPANIONS[key] : null;
}

export function listCompanionIds() {
  return Object.keys(COMPANIONS);
}

export function listCompanions(env = process.env, selected = defaultCompanionId(env)) {
  return Object.values(COMPANIONS).map(({ runtime, ...companion }) => ({
    ...companion,
    default: selected != null && companion.id === selected,
  }));
}
