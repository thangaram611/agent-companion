// Fake ACP provider shared by protocol, adapter and controller tests.
// This fixture starts local processes only and never runs a model.
// Historical daemon tests used this same wire fixture before Phase 3.
//
// It lives here for the reason test/fake-codex-app-server.mjs does: the two
// suites must agree on what an ACP agent does, and a second copy is how they
// would quietly stop agreeing.
//
// Driven through a companion's `binaryEnv` (`FAKE_ACP_BIN` for its own
// descriptor, `COPILOT_BIN` for Copilot's, `ANTIGRAVITY_BIN` for
// Antigravity's). Each test controls the fake through its environment:
//
//   ACP_FAKE_PROTOCOL_VERSION  the protocolVersion it answers on `initialize` (1)
//   ACP_FAKE_LOAD_SESSION      '1' → advertises and implements `session/load`
//   ACP_FAKE_LOAD_FAIL         '1' → `session/load` answers -32602 (unknown id)
//   ACP_FAKE_LOAD_REPLAY       what `session/load` replays before its answer:
//                              `empty`, `other-session` or a JSON list of
//                              updates (one question and its answer)
//   ACP_FAKE_AUTH_REQUIRED     '1' → advertises Copilot login and refuses
//                              `session/new` and `session/load` with -32000
//   ACP_FAKE_HOLD              a method whose request waits, unread, for the
//                              test's `_fixture/release`
//   ACP_FAKE_ASK_PERMISSION    '1' → each prompt first asks
//                              `session/request_permission` and records the answer
//   ACP_FAKE_PERMISSION_KIND   the tool kind it asks about (`execute`)
//   ACP_FAKE_ASK_FS            '1' → each prompt first asks `fs/read_text_file`,
//                              a capability the ACP client does not declare
//   ACP_FAKE_UNKNOWN_UPDATE    '1' → emits `usage_update` and `notice`, undeclared by the neutral fake
//   ACP_FAKE_USAGE             `quota` (Gemini's `_meta.quota`, the default),
//                              `standard` (the unstable `usage` field) or `none`
//   ACP_FAKE_TEXT              the reply text (`ready`)
//   ACP_FAKE_TURN_MS           how long the turn runs before answering (0); a
//                              prompt containing `sleep:<ms>` overrides it and
//                              `_fixture/next` ends it early
//   ACP_FAKE_STEERING          '1' → advertises Copilot's `_session/steering`, which
//                              answers `injected` while a turn runs and adds
//                              the text to its answer, else `promptRequired`; `silent` →
//                              advertises it and never answers
//   ACP_FAKE_TRACE             a file every inbound frame and every answered
//                              permission is appended to, as JSON lines
//   ACP_FAKE_REPLAY            path to an acp-replay JSONL capture; replaces the
//                              scripted behavior with strict method/order replay
//
// Gemini CLI 0.59.0 supplied the quota and cancellation shapes (2026-09-11).
// The agy acp 1.5.13 fixture contains the measured session options, permission
// choices, and prompt counters from 2026-11-22 without account or session ids.
//
// `fakeAcpDescriptor` below is the fake's own companion descriptor, the
// neutral descriptor the suites drive the ACP adapter with; Antigravity's
// real descriptor is driven through the same fake via `ANTIGRAVITY_BIN`.
// It carries an `acp` block exactly as a real descriptor in
// lib/companion-registry.mjs does, so a suite that passes against it is a suite
// the next real companion inherits.

import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeUsage } from '../lib/usage.mjs';
import { getCompanionById } from '../lib/companion-registry.mjs';

const FAKE_UPDATES = ['agent_thought_chunk', 'agent_message_chunk', 'tool_call', 'tool_call_update', 'user_message_chunk'];

// The prompt response's tokens, as a descriptor would read them: the protocol's
// own (unstable) `usage` field first, else the `_meta.quota.token_count` shape
// Gemini CLI 0.59.0 answers, naming the model when one served the turn.
function fakeAcpUsage({ result }) {
  const std = result?.usage;
  if (std && (std.input_tokens != null || std.output_tokens != null)) {
    return makeUsage({ source: 'fake-acp', input: std.input_tokens, output: std.output_tokens, cached: std.cached_read_tokens, cacheWrite: std.cached_write_tokens, reasoning: std.thought_tokens, total: std.total_tokens });
  }
  const quota = result?._meta?.quota;
  const tokens = quota?.token_count;
  if (!tokens) return null;
  const models = new Set((quota.model_usage || []).map((m) => m?.model).filter(Boolean));
  return makeUsage({ source: 'fake-acp', input: tokens.input_tokens, output: tokens.output_tokens, model: models.size === 1 ? [...models][0] : null });
}

export function fakeAcpDescriptor({ id = 'fake-acp', loadSession = true, updates = FAKE_UPDATES } = {}) {
  return {
    id,
    displayName: 'Fake ACP agent',
    implemented: true,
    capabilities: { send: true, wait: true, status: true, cancel: true, resume: true, jsonEvents: true, acp: true, serverMode: false, modelSelection: true,
      interventions: getCompanionById('copilot').capabilities.interventions },
    binaryEnv: 'FAKE_ACP_BIN',
    binaryNames: ['fake-acp-agent'],
    versionArgs: ['--version'],
    acp: {
      clientName: 'agent-companion',
      args: ({ model }) => ['--acp', ...(model ? ['--model', model] : [])],
      env: () => ({}),
      rotate: [],
      loadSession,
      // `FAKE_ACP_POLICY` = all | edit | none, read at answer time like a real
      // descriptor reads its own knob.
      permission: (env) => env.FAKE_ACP_POLICY || 'all',
      receiptMethod: '_agent_companion/received',
      usage: fakeAcpUsage,
      updates,
    },
  };
}

export const FAKE_ACP_AGENT = `
import { appendFileSync, readFileSync } from 'node:fs';

const env = process.env;
const TRACE = env.ACP_FAKE_TRACE || '';
const trace = (obj) => { if (TRACE) { try { appendFileSync(TRACE, JSON.stringify(obj) + '\\n'); } catch {} } };

if (process.argv.includes('--version')) {
  process.stdout.write('fake-acp-agent 1.0.0\\n');
  process.exit(0);
}
if (env.ACP_FAKE_REPLAY) {
  const { replayAcp } = await import(${JSON.stringify(new URL('./acp-replay.mjs', import.meta.url).href)});
  process.exit(await replayAcp(env.ACP_FAKE_REPLAY));
}
const spawnFlags = process.argv.slice(2);
const agy = spawnFlags[0] === 'acp'
  ? JSON.parse(readFileSync(new URL(${JSON.stringify(new URL('./fixtures/antigravity-acp-agent.json', import.meta.url).href)}), 'utf8')) : null;
const grok = spawnFlags.join(' ') === 'agent --always-approve stdio';
if (!agy && !grok && !spawnFlags.includes('--acp')) {
  process.stderr.write('fake acp agent: unexpected argv ' + JSON.stringify(spawnFlags) + '\\n');
  process.exit(2);
}
trace({ argv: process.argv.slice(2) });

const PROTOCOL_VERSION = Number(env.ACP_FAKE_PROTOCOL_VERSION || 1);
const LOAD_SESSION = env.ACP_FAKE_LOAD_SESSION === '1';
const AUTH_REQUIRED = env.ACP_FAKE_AUTH_REQUIRED === '1';

const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const text = (t) => ({ type: 'text', text: t });
const update = (sessionId, u) => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
const modes = () => ({ availableModes: [{ id: 'default', name: 'Default' }, { id: 'yolo', name: 'YOLO' }], currentModeId: env.ACP_FAKE_MODE || 'default' });

const modelValues = JSON.parse(env.ACP_FAKE_MODELS || '[]');
const defaultModel = env.ACP_FAKE_DEFAULT_MODEL || modelValues[0];
// A list applies to every model; a model-keyed object advertises different levels after selection.
const levels = JSON.parse(env.ACP_FAKE_THOUGHT_LEVELS || 'null');
const levelsFor = model => Array.isArray(levels) ? levels : levels?.[model];
let thought = 'medium';
function modelConfig(model) {
  const configOptions = [];
  if (model) configOptions.push({ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model,
    options: (modelValues.length ? modelValues : [model]).map(value => ({ value, name: value })) });
  const thoughtValues = levelsFor(model);
  if (thoughtValues) configOptions.push({ id: env.ACP_FAKE_THOUGHT_ID || 'reasoning_effort', category: 'thought_level', type: 'select',
    currentValue: thought, options: thoughtValues.map(value => ({ value, name: value })) });
  return configOptions.length ? { configOptions } : {};
}
let sessionSeq = 0;
const sessions = new Map();
function openSession(sessionId, cwd, loaded) {
  const config = agy ? structuredClone(agy.session) : { modes: modes(), ...modelConfig(defaultModel) };
  sessions.set(sessionId, { cwd, prompts: 0, model: defaultModel, configOptions: config.configOptions });
  return loaded && !agy ? config : { sessionId, ...config };
}
let outSeq = 0;
const pendingClient = new Map(); // agent -> client request id -> resolve
const ask = (method, params) => new Promise((resolve) => {
  const id = 'fake-' + (++outSeq);
  pendingClient.set(id, resolve);
  out({ jsonrpc: '2.0', id, method, params });
});
const running = new Map();    // sessionId -> { cancel }
const batches = env.ACP_FAKE_BATCHES && JSON.parse(env.ACP_FAKE_BATCHES);
const promptIds = [];
let held;
let nextBatch; // Tests can release a measured sequence of frames at a time.

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    handle(msg);
  }
});
process.stdin.on('end', () => process.exit(0));

function handle(msg) {
  if (msg.method === '_fixture/release') msg = held;
  else if (msg.method && msg.method === env.ACP_FAKE_HOLD) { held = msg; trace({ held: msg.method }); return; }
  trace(msg);
  // The client answering one of OUR requests.
  if (msg.id !== undefined && msg.method === undefined) {
    const resolve = pendingClient.get(msg.id);
    if (resolve) { pendingClient.delete(msg.id); resolve(msg); }
    return;
  }
  const reply = (result) => { if (msg.id !== undefined) out({ jsonrpc: '2.0', id: msg.id, result }); };
  const fail = (code, message) => {
    if (msg.id !== undefined) out({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    else process.stderr.write('Error handling notification ' + msg.method + ' { code: ' + code + ", message: '" + message + "' }\\n");
  };
  const p = msg.params || {};
  switch (msg.method) {
    case 'initialize':
      reply(agy ? agy.initialize : {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'fake-acp-agent', title: 'Fake ACP agent', version: '1.0.0' },
        agentCapabilities: { loadSession: LOAD_SESSION, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
        ...(env.ACP_FAKE_STEERING && { _meta: { steering: { supported: true } } }),
        authMethods: AUTH_REQUIRED ? [{ id: 'copilot-login', name: 'Log in with Copilot CLI',
          description: 'Run \`copilot login\` in the terminal',
          _meta: { 'terminal-auth': { command: '/fixture/bin/copilot', args: ['login'], label: 'Copilot Login' } } }] : [],
      });
      return;
    case 'session/new': {
      if (AUTH_REQUIRED) { fail(-32000, 'Authentication required'); return; }
      const sessionId = 'fake-sess-' + (++sessionSeq);
      reply(openSession(sessionId, p.cwd, false));
      return;
    }
    case 'session/load': {
      if (AUTH_REQUIRED) { fail(-32000, 'Authentication required'); return; }
      if (!LOAD_SESSION) { fail(-32601, '"Method not found": session/load'); return; }
      if (env.ACP_FAKE_LOAD_FAIL === '1' || !p.sessionId) { fail(-32602, 'Session not found: ' + p.sessionId); return; }
      // History replay, as the spec requires BEFORE the response: the client
      // must not mistake it for a live turn.
      const replay = env.ACP_FAKE_LOAD_REPLAY;
      if (replay?.startsWith('[')) {
        for (const entry of JSON.parse(replay)) out(update(p.sessionId, entry));
      } else if (replay !== 'empty') {
        const id = replay === 'other-session' ? 'unrelated-session' : p.sessionId;
        out(update(id, { sessionUpdate: 'user_message_chunk', content: text('earlier question') }));
        out(update(id, { sessionUpdate: 'agent_message_chunk', content: text('earlier answer') }));
      }
      reply(openSession(p.sessionId, p.cwd, true));
      return;
    }
    case 'session/prompt':
      runPrompt(msg);
      return;
    case '_fixture/next':
      nextBatch();
      reply({});
      return;
    case '_session/steering': {
      if (!env.ACP_FAKE_STEERING) { fail(-32601, '"Method not found": ' + msg.method); return; }
      if (env.ACP_FAKE_STEERING === 'silent') return;
      const turn = running.get(p.sessionId);
      turn?.steered.push(p.prompt[0].text);
      reply({ outcome: turn ? 'injected' : 'promptRequired' });
      return;
    }
    case '_agent_companion/received':
      if (env.ACP_FAKE_RECEIPT === 'disconnect') process.exit(9);
      if (env.ACP_FAKE_RECEIPT === 'silent') return;
      if (env.ACP_FAKE_RECEIPT === 'result') reply({});
      else fail(-32601, 'Method not found: ' + msg.method);
      return;
    case 'session/cancel': {
      const turn = running.get(p.sessionId);
      if (turn) turn.cancel();
      else process.stderr.write('Error handling notification session/cancel Not currently generating\\n');
      return;
    }
    case 'session/set_mode':
      reply({});
      return;
    case 'session/set_config_option': {
      if (env.ACP_FAKE_MODEL_DISCONNECT === '1') process.exit(9);
      const session = sessions.get(p.sessionId);
      if (!session) { fail(-32602, 'Session not found: ' + p.sessionId); return; }
      if (agy) {
        const { configOptions } = session;
        const option = configOptions.find(o => o.id === p.configId);
        if (!option?.options.some(o => o.value === p.value) || env.ACP_FAKE_REFUSE_EFFORT === '1' && p.configId === 'thought_level') {
          fail(-32602, p.configId === 'model' ? 'Unknown model ID: ' + p.value :
            'Thinking level "' + p.value + '" is not offered for model "Gemini 3.8 Flash"');
          return;
        }
        option.currentValue = p.value;
        reply({ configOptions });
        out(update(p.sessionId, { sessionUpdate: 'config_option_update', configOptions }));
        return;
      }
      const thoughtValues = levelsFor(session.model);
      if (thoughtValues && p.configId === (env.ACP_FAKE_THOUGHT_ID || 'reasoning_effort')) {
        thought = thoughtValues.includes(p.value) && env.ACP_FAKE_IGNORE_EFFORT !== '1' ? p.value : 'medium';
        reply(env.ACP_FAKE_MISSING_EFFORT === '1' ? { configOptions: [] } : modelConfig(session.model));
        return;
      }
      if (p.configId !== 'model') { fail(-32602, 'Unknown config option: ' + p.configId); return; }
      if (env.ACP_FAKE_MODELS && !modelValues.includes(p.value)) {
        fail(-32602, "Invalid modelId '" + p.value + "': not one of this session's models.");
        return;
      }
      if (env.ACP_FAKE_IGNORE_MODEL !== '1') session.model = p.value;
      reply(modelConfig(session.model));
      return;
    }
    default:
      fail(-32601, '"Method not found": ' + msg.method);
  }
}

async function runPrompt(msg) {
  const p = msg.params || {};
  const sessionId = p.sessionId;
  const session = sessions.get(sessionId);
  const done = (result) => {
    running.delete(sessionId);
    if (agy && env.ACP_FAKE_USAGE !== 'none') result.usage = (result.stopReason === 'cancelled' ? agy.cancelled : agy.prompt).usage;
    out({ jsonrpc: '2.0', id: msg.id, result });
  };
  if (!session) { out({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Session not found: ' + sessionId } }); return; }
  if (running.has(sessionId)) { out({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'a prompt is already running on ' + sessionId } }); return; }
  if (batches) {
    promptIds.push(msg.id);
    nextBatch = () => {
      const frames = (batches.shift() || []).map(({ promptIndex = promptIds.length - 1, error, ...entry }) => {
        const id = promptIds[promptIndex];
        if (entry.method) return { jsonrpc: '2.0', ...entry, params: { sessionId, ...entry.params } };
        if (error) return { jsonrpc: '2.0', id, error };
        if (entry.stopReason) return { jsonrpc: '2.0', id, result: { ...(agy && { usage: agy.prompt.usage }), ...entry } };
        return update(sessionId, entry);
      });
      if (frames.length) process.stdout.write(frames.map(frame => JSON.stringify(frame)).join('\\n') + '\\n');
    };
    nextBatch();
    return;
  }
  const promptText = (p.prompt || []).map((b) => (typeof b?.text === 'string' ? b.text : '')).join('');
  let cancelled = false;
  let wake = null;
  const steered = [];
  running.set(sessionId, { steered, cancel: () => { cancelled = true; if (wake) wake(); } });
  nextBatch = () => wake?.();
  const waitMs = async (ms) => {
    if (ms <= 0) return;
    await new Promise((r) => { wake = r; setTimeout(r, ms); });
    wake = null;
  };
  session.prompts += 1;

  out(update(sessionId, grok ? { sessionUpdate: 'session_info_update', title: 'Fixture' }
    : { sessionUpdate: 'agent_thought_chunk', content: text('thinking') }));
  if (agy) out(update(sessionId, { sessionUpdate: 'usage_update', used: 10, size: 1000 }));
  if (env.ACP_FAKE_UNKNOWN_UPDATE === '1') {
    out(update(sessionId, { sessionUpdate: 'usage_update', used: 10, size: 1000 }));
    out(update(sessionId, { sessionUpdate: 'notice', text: 'fyi' }));
  }
  if (env.ACP_FAKE_ASK_USER === '1') {
    const questions = [{ question: 'Pick one?', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }], multiSelect: false }];
    out(update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'ask', title: 'ask_user_question', rawInput: { questions } }));
    const answer = await ask('_x.ai/ask_user_question', { sessionId, toolCallId: 'ask', questions, mode: 'default' });
    trace({ askUserAnswer: answer.error });
    out(update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'ask', status: 'failed' }));
  }
  if (env.ACP_FAKE_ASK_FS === '1') {
    const answer = await ask('fs/read_text_file', { sessionId, path: session.cwd + '/README.md' });
    trace({ fsAnswer: answer.result ?? answer.error });
  }
  if (env.ACP_FAKE_ASK_PERMISSION === '1' && !spawnFlags.includes('--dangerously-skip-permissions')) {
    const kind = env.ACP_FAKE_PERMISSION_KIND || 'execute';
    const answer = await ask('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 'call-perm-1', title: 'run \`ls\`', kind, status: 'pending', rawInput: { command: 'ls' } },
      options: agy ? agy.permissionOptions : [
        { optionId: 'proceed_always', name: 'Allow for this session', kind: 'allow_always' },
        { optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'cancel', name: 'Reject', kind: 'reject_once' },
      ],
    });
    trace({ permissionAnswer: answer.result ?? answer.error });
    const outcome = answer.result?.outcome;
    const allowed = outcome?.outcome === 'selected' && (outcome.optionId === 'allow' || String(outcome.optionId).startsWith('proceed'));
    out(update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call-perm-1', title: 'run \`ls\`', kind, status: 'in_progress', rawInput: { command: 'ls' } }));
    out(update(sessionId, {
      sessionUpdate: 'tool_call_update', toolCallId: 'call-perm-1',
      status: allowed ? 'completed' : 'failed',
      rawOutput: allowed ? 'README.md' : { message: 'Tool "ls" was canceled by the user.' },
    }));
    if (agy && !allowed) { done({ stopReason: 'end_turn' }); return; }
  }
  // Scripted echo evidence for the recorder's command scenario; no shell runs.
  const echo = promptText.includes('echo fixture-ok');
  if (grok) {
    if (echo || env.ACP_FAKE_TURN_MS) {
      const command = echo ? 'echo fixture-ok' : 'sleep 15';
      out(update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'run_terminal_command', rawInput: { command, description: 'fixture' } }));
      if (echo) out(update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed',
        rawOutput: { type: 'Bash', output: [...Buffer.from('fixture-ok')], output_for_prompt: 'fixture-ok', exit_code: 0 } }));
    }
  } else {
    out(update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: echo ? 'echo fixture-ok' : 'read README.md', kind: echo ? 'execute' : 'read', status: 'in_progress', locations: [{ path: session.cwd + '/README.md' }], rawInput: echo ? { command: 'echo fixture-ok' } : { path: 'README.md' } }));
    out(update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', rawOutput: echo ? 'fixture-ok\\n' : 'The magic word is BANANA.' }));
  }

  const delay = Number((/sleep:(\\d+)/.exec(promptText) || [])[1] || env.ACP_FAKE_TURN_MS || 0);
  await waitMs(delay);
  if (cancelled) { done({ stopReason: 'cancelled' }); return; }

  const reply = promptText.startsWith('CONTINUATION') ? 'continued' : (env.ACP_FAKE_TEXT || 'ready');
  const messageId = n => env.ACP_FAKE_STEERING && { messageId: 'message-' + n };
  out(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: text(reply), ...messageId(0) }));
  // As Copilot does, another model call answers a steer: a usage update, then its text as a new message.
  for (const [i, extra] of steered.entries()) {
    out(update(sessionId, { sessionUpdate: 'usage_update', used: 10, size: 1000 }));
    out(update(sessionId, { sessionUpdate: 'agent_message_chunk', content: text(extra), ...messageId(i + 1) }));
  }
  const result = { stopReason: 'end_turn' };
  const usageMode = env.ACP_FAKE_USAGE || (agy ? 'agy' : 'quota');
  if (grok) {
    result._meta = { modelId: session.model, usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18,
      cachedReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 } };
  } else if (usageMode === 'quota') {
    result._meta = { quota: {
      token_count: { input_tokens: 1234, output_tokens: 56 },
      model_usage: [{ model: 'gemini-2.5-pro', token_count: { input_tokens: 1234, output_tokens: 56 } }],
    } };
  } else if (usageMode === 'standard') {
    result.usage = { total_tokens: 1300, input_tokens: 1234, output_tokens: 56, thought_tokens: 10, cached_read_tokens: 100 };
  }
  done(result);
}
`;

// Materialise the fake as an executable stand-in for a companion binary. The
// interpreter is this very node, by absolute path, so a suite that narrows
// PATH still spawns it.
export function fakeAcpAgentBin(dir, name = 'acp-agent-fake.mjs') {
  const bin = join(dir, name);
  writeFileSync(bin, `#!${process.execPath}\n${FAKE_ACP_AGENT}`, { mode: 0o700 });
  chmodSync(bin, 0o700);
  return bin;
}
