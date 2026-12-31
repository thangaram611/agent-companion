# Agent Companion

![Agent Companion](assets/readme/hero.png)

Ask a companion to work in a repo or worktree from your own conversation.
The companion gets your task word for word and returns its answer to you.
You can keep working, then follow up on the same thread.

- **Host** — Claude Code, Codex CLI, OpenCode or GitHub Copilot CLI.
- **Lead** — your conversation in the host.
- **Companion** — OpenCode, GitHub Copilot CLI, Codex CLI, Google Antigravity, Grok Build or Claude Code.
- **Thread** — one ongoing conversation with one companion in one directory, owned by one lead. Its id looks like `th-0123456789`.
- **Job** — one run on a thread, identified by `job_id`.

## Quick start

You need Node.js `>= 26`, npm, your host CLI and, for delegation, a companion ready to use.
Sign in through the companion's own CLI, which handles your credentials.

**Install from your host.** Claude Code, Codex CLI and GitHub Copilot CLI install the plugin with their own commands.

| Host | Install | First session |
| --- | --- | --- |
| Claude Code | `claude plugin marketplace add thangaram611/agent-companion`<br>`claude plugin install agent-companion@agent-companion` | Open a fresh session and approve the bridge tools when Claude asks. |
| Codex CLI | `codex plugin marketplace add thangaram611/agent-companion`<br>`codex plugin add agent-companion@agent-companion` | Open a fresh session. Codex asks once to review the plugin's hooks. Trust them. |
| GitHub Copilot CLI | `copilot plugin marketplace add thangaram611/agent-companion`<br>`copilot plugin install agent-companion@agent-companion`<br>`copilot config experimental true` | Open a fresh session. Copilot asks to trust the folder, to launch the notice extension and, at the first call, to use the bridge's tool. |

Copilot's experimental mode applies to the whole profile. It lets a finished job wake your session. Without it the lead waits with a tool.
The bridge installs its packages when it first starts and adds the `agent-companion` command to `~/.local/bin`.
Run `agent-companion doctor` to check the install and `agent-companion setup` to choose a default companion.

**Or start with Homebrew.** It installs the `agent-companion` command with Node.js and the bridge's packages. It installs no host plugin.

```bash
brew install thangaram611/tap/agent-companion
agent-companion doctor
```

Doctor lists the install commands for each host that lacks the plugin. A host's bridge still writes its launcher to `~/.local/bin`.
If that directory comes before Homebrew's on your PATH, the launcher runs in place of Homebrew's command.

OpenCode can register Homebrew's copy in place of a clone:

```bash
bash "$(brew --prefix agent-companion)/libexec/setup.sh" --host opencode
```

Homebrew's copy serves OpenCode only. Claude Code, Codex CLI and GitHub Copilot CLI install with their own commands above.

**Or install from a clone.** OpenCode installs this way or from Homebrew's copy, and the other hosts can. Source setup also needs jq.

```bash
git clone https://github.com/thangaram611/agent-companion.git
cd agent-companion
bash setup.sh --host opencode
```

| Host | Source setup | After setup |
| --- | --- | --- |
| Claude Code | `bash setup.sh --host claude` | Start a session with `claude --plugin-dir "$PWD"`. |
| Codex CLI | `bash setup.sh --host codex` | Open a fresh session and approve the plugin hooks. |
| OpenCode | `bash setup.sh --host opencode` | The next service launch loads the plugin. If the service is running, restart it after jobs finish. |
| GitHub Copilot CLI | `bash setup.sh --host copilot` | Open a fresh session and approve agent-bridge. |

For host-only setup, pass `--companion none` to preserve defaults.

From your lead, try “Ask Codex to review the staged changes in /abs/path.”
Use the absolute path to your repo. A running acknowledgement includes the thread and job IDs. A job that ends before acknowledgement can return its terminal result immediately.
A wake can bring the lead back for the answer. On OpenCode the lead reads it with a tool.

## Using it

**Start a thread.** Give the lead the task, an existing absolute directory and any
constraints the companion needs. Name the companion or use your default. You can ask
for a model, an effort level or a thread title. The first line of the task supplies
the title (up to 80 characters) if you omit it. Start a new thread for a different directory or companion.

**Follow up.** Ask “On that same thread, which test would catch the bug?”
The lead reuses the thread id. A follow-up after completion starts a new job with saved history
where supported. It keeps the model and effort unless you change them. A refused effort preserves the old choice.

**Change running work.** Send new text (up to 8,000 characters) on the thread.
Steer joins the current turn. Queue holds the message for the next turn. Interrupt stops the turn and sends the new text.
The result lists each message with its state. `unanswered` means the companion had the message, or may have had it, and gave no answer to it. `not_delivered` means its model never had it.
Omit the mode to use the companion's default. Status shows which modes work now.
An unavailable mode returns `intervention_unavailable` with the current state and available modes.
Changing model or effort
mid-job returns `thread_busy`. Repeating the original send returns the existing job.

**Get the answer.** Check the send acknowledgement. If it includes a terminal result,
handle it immediately. If `delivery.wake` is null, wait using the returned job ID.
With an armed wake you can end your turn or continue other work. On Claude Code,
Codex and Copilot, hooks check for results at session start, at your next prompt
and after a tool call. OpenCode delivers the wake as a prompt, and the lead then
calls `companion_read` to get the answer. Claude inbox wakes
need Claude Code 2.1.228 or later. With a relocated `CODEX_HOME` the Codex wake does not reach the lead ([Hosts](#hosts)).
A lead inside a native subagent also uses wait. Each wait defaults to 480 seconds
and allows up to 1,200. If a message from the live view returns `user_intervened`,
wait again for the answer.

**Read or stop.** A hook includes up to 4,000 characters per answer, or a reference
when several finish together. A tool returns up to 8,000. Ask the lead to read the
rest with `companion_read` and follow the next call in each page footer. You can reread delivered answers.
If you asked for tests, check the commands and exit codes. Ask the lead to cancel a job to stop it.

| Tool | What it does |
| --- | --- |
| `companion_catalog` | Show companions, capabilities, defaults, last-checked readiness and installed versions. Some model lists need a live session. |
| `companion_send` | Start a thread, follow up or send new text to running work. |
| `companion_status` | List this lead's threads and completed posts remaining at the read cursor, or inspect a job. For a thread or job it also returns `transcript`: where the companion's own history is, readable at any time. Diagnostics include cached readiness and native job evidence. |
| `companion_wait` | Wait on a thread or job until an answer, a user message or the time limit. |
| `companion_read` | Read a thread in order, in pages of 8,000 characters by default (up to 40,000). |
| `companion_cancel` | Stop the job by thread or job id. |

| Event | What happens to the job |
| --- | --- |
| End your turn | Work continues. A wake can bring the answer back. |
| Press Esc or stop a foreground or background wait | The wait ends. The job keeps running. |
| Compaction | The lead keeps its identity and can list its threads again. |
| Claude Code `/clear` | Old jobs keep running and remain in the terminal live view. The new lead sees only its own threads and wakes. |
| Codex `/new` or `/quit` | Codex keeps the old conversation loaded until idle for `thread_unload_delay_secs` (default 60 seconds). A wake can reach it unseen and restart the delay. Unloading stops any job still running. Resume the old conversation for unread results at the first prompt. Its threads stay in the live view. |
| Host exits and its bridge closes | The cleanup watcher stops the companion processes and records the outcome. |
| You or the lead cancel | The job stops. Its thread remains available for supported follow-ups. If its companion was asking a refused model call again, the result's errors name the refusal, with type `retrying`. Copilot does not report such retries. |

<details>
<summary>Earlier subagent design (recording)</summary>

![Claude Code receiving a Codex answer through the earlier subagent](assets/readme/demo.gif)

</details>

## Companions

![Companion capabilities](assets/readme/companion-matrix.png)

| Companion | Per-job runtime | Follow-up by cold resume | In-flight messages (default first) | Model selection | History |
| --- | --- | --- | --- | --- | --- |
| OpenCode 2.x | Private authenticated `opencode serve` | Saved session | Steer, queue, interrupt | `provider/model`, optional variant | Vendor-persisted session |
| GitHub Copilot CLI | `copilot --acp` | `session/load` with history replay | Queue, steer (1.0.125 or later), interrupt | Inherit or select an advertised session model | Native session under `$COPILOT_HOME` |
| Codex CLI | `codex app-server` | `thread/resume` | Steer, queue, interrupt | Inherit or explicit override | Native thread and rollouts |
| Google Antigravity | `agy acp` over stdio | `session/load` with history replay | Steer, queue, interrupt | Session model and thought level after new/load | Native SQLite history |
| Grok Build | `grok agent --always-approve stdio` (ACP) | `session/load` replays history | Queue, interrupt | Session model and thought level after new/load | Native `session.sqlite` |
| Claude Code | `claude -p` | `--resume` saved session | Steer, queue, interrupt | Inherit or explicit override | Native transcripts |

**OpenCode.** Run `opencode` and use `/connect` to choose a provider. OpenCode 2.x
supplies its own server permissions. Inherit its model or request a `provider/model`
with an optional variant. An explicit effort selects an advertised variant and takes
precedence over the variant in the model string. Jobs appear among your OpenCode
sessions. They leave your saved automations to your own OpenCode, except on its Node
build (`@opencode/cli-node`). That build ignores the variable that keeps a job out, so
a job there, or the doctor's sign-in check, can run a due automation and cut it short.

**GitHub Copilot CLI.** Run `copilot login` with an account that can use Copilot CLI.
Inherit the session model or pick one it offers. Effort must match that model's
thought levels. Measured on 1.0.114 with local Ollama on
2026-11-23, a fresh process replayed the saved session and recalled a code word.
The bridge reapplies the model override after load. Empty replay fails the job
with `history_unavailable`. Queue is the default. Interrupt cancels, then sends the new text.
Steer needs a Copilot that offers it, dated 1.0.125 in its changelog. On an older version
steer returns `intervention_unavailable`. Measured on 1.0.129 on 2026-12-23, a steered message
joined the running turn, which gave one answer. A running foreground command moved to the
background so the model read the message at once. If the turn has just ended, the message
runs as the next prompt.
A companion job runs without your installed Copilot plugins, so their tools, hooks and
MCP servers are absent in it. With experimental mode on, an extension of your own in
`$COPILOT_HOME/extensions/` loads in the job (measured on 1.0.129). On 1.0.119 it stopped the
job at its start deadline.

**Codex CLI.** Use `codex login` or configure API-key login. Inherit the configured
model or request one explicitly. Codex checks effort for listed models. For an
unlisted model, the backend can refuse the level after saving it on resume.
Configured MCP servers can delay startup. Each start step may take 60 seconds. Rollouts stay under `$CODEX_HOME/sessions`
until you remove them.

**Google Antigravity.** Install with `brew install --cask antigravity-cli`, then run
`agy acp --login` or sign in through `agy`. Use the model ids and thought levels your session offers. The bridge reapplies both on follow-up. The companion runs your own
unmodified `agy acp` with your Google login, which Google's terms permitted from another harness when read on 2026-12-02. The bridge never holds that token or calls Google. [Account terms, item 8](docs/MVP_TRACKER.md)

**Grok Build.** Install with `brew install --cask grok-build`. Run `grok login`
(or `grok login --device-auth`), set `XAI_API_KEY`, or configure a custom model
in `~/.grok/config.toml`. The bridge starts `grok agent --always-approve stdio`.
Run `grok` in the repo once and trust it (`/hooks-trust`) to enable project
instructions, MCP servers and hooks. Grok queues by default and supports interrupt.
A background command, monitor or subagent keeps the job open through its wake
answers. Cancel a job to stop a command that runs indefinitely. Usage adds the
wake answers to the prompt and is marked `partial` when something goes uncounted. [Account and trust boundaries](docs/MVP_TRACKER.md#grok-build)

**Claude Code.** The companion runs your own unmodified `claude -p` with your login
or `ANTHROPIC_API_KEY`. Billing follows your plan or API setup. Inherit your model
or name an id or alias. Effort accepts `low`, `medium`, `high`, `xhigh` or `max`.
Even from a Claude host, the child denies the bridge's tools to itself and disables
background tasks. Your settings, hooks, plugins and CLAUDE.md still load. Installed runs used 2.1.319.
Measured on 2.1.330 on 2026-11-23, steer (the default) joined the turn at its
next tool boundary. The bridge holds a queued message and sends it as the next turn.
Older versions are unverified. The `--permission-prompts` flag needs 2.1.259 or later. [Compatibility and release gates](docs/RELEASE_READINESS.md)

## Hosts

**Claude Code.** The plugin registers the bridge for the session. For a local checkout,
pass its path to the marketplace command or run `claude --plugin-dir /path/to/agent-companion`.
Approve the bridge tools at the first prompt with “Yes, don't ask again”, or run
`node scripts/install-permissions.mjs --host claude --yes` from the checkout to add them
to your user allow-list. For repo-only approval use `.claude/settings.local.json`. Restart
sessions after updates to load the new tools.

**Codex CLI.** Setup builds the marketplace, refreshes the installed plugin even at
the same version and checks bridge registration. Re-trust the hooks in a fresh
session after each update. Codex desktop qualification remains open.
Codex starts the bridge without a relocated `CODEX_HOME`. The bridge then keeps its
packages and records under `~/.codex`, checks a Codex companion's sign-in there, and
its wake does not reach the lead (measured on 0.173.0).

Codex requires `agent-bridge` before its first turn. If Codex reports “required MCP
servers failed to initialize”, rerun the [Codex setup command](#quick-start). To open
Codex with the plugin disabled, set `enabled = false` under
`[plugins."agent-companion@agent-companion"]` in `~/.codex/config.toml`.

Use `--codex-unload-delay` to change how long jobs can run after you leave a Codex
conversation. A shorter delay reduces unseen wakes and stops unfinished jobs sooner.
A longer delay gives them more time. Codex writes the setting to its config file
and preserves comments. Restart Codex to apply it, or run `codex app-server daemon restart`.
Restarting the daemon stops running Codex work.

**OpenCode.** Install with `bash setup.sh --host opencode`. The next service launch loads the plugin. When the lead is idle, jobs
that outlive the directory's idle timeout stop with `bridge_loss`. To allow
longer jobs, pass `--opencode-idle-timeout "8 hours"` during setup. OpenCode's
default is 60 minutes. With `false`, every opened directory keeps its MCP and
language servers loaded until the service stops. Use `default` to remove the
global override. To apply a timeout change to an already running service, wait for
its jobs to finish, then run `opencode reload`. This rebuilds its open directories.

**GitHub Copilot CLI.** Install with Copilot's own commands or run `bash setup.sh --host copilot` from a clone. Setup enables experimental mode for the whole Copilot profile so the notice extension can join your session. On a native install, run `copilot config experimental true` yourself. Approve the bridge when prompted or launch with `--allow-tool=agent-bridge`. A root gets a completion message in its own session. Subagents and sessions without a live extension use `companion_wait`. Doctor reports the profile setting and live registrations.

**Google Antigravity** hosting is planned with a permitted wake command and wait as the fallback. [Host plan](docs/THREAD_PLAN.md#hosts-built-later-1)

## Update

| Host | Native install | Clone |
| --- | --- | --- |
| Claude Code | `claude plugin marketplace update agent-companion`, then `claude plugin update agent-companion@agent-companion`. The second command alone finds nothing new. | `git pull`, then `bash setup.sh --host claude`. |
| Codex CLI | `codex plugin marketplace upgrade agent-companion`. It also replaces the installed plugin. | `git pull`, then `bash setup.sh --host codex`. |
| GitHub Copilot CLI | `copilot plugin update agent-companion@agent-companion`. | `git pull`, then `bash setup.sh --host copilot`. |
| OpenCode | Not available. | `git pull`, then `bash setup.sh --host opencode`. |

Open a fresh session afterwards. Re-trust Codex's hooks when it asks. Restart a running OpenCode service after its jobs finish.

`brew upgrade agent-companion` updates Homebrew's command and an OpenCode registered from Homebrew's copy.
Homebrew deletes the old version's files at once, so upgrade after OpenCode's jobs finish, then restart its service.
Each other host's plugin updates with its row above.

## Removal

Close active sessions after their jobs finish. Use the same host profile you installed into, including `CLAUDE_CONFIG_DIR` for a Claude marketplace install. The commands are the same for a native install and a clone unless the row says otherwise. Run OpenCode's from the original checkout.

| Host | Remove the plugin |
| --- | --- |
| Claude Code | For a source install, drop `--plugin-dir` from your launch command. For a marketplace install, run `claude plugin uninstall agent-companion@agent-companion`, then `claude plugin marketplace remove agent-companion`. |
| Codex CLI | Run `codex plugin remove agent-companion@agent-companion`, then `codex plugin marketplace remove agent-companion`, with the same `CODEX_HOME` used for setup. |
| GitHub Copilot CLI | Run `copilot plugin uninstall agent-companion@agent-companion`, then `copilot plugin marketplace remove agent-companion`, with the same Copilot profile. |
| OpenCode | Check setup's link and unlink it using the commands below. The change takes effect on the next service launch. |

```bash
link="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/plugins/agent-companion"
if [ -L "$link" ] && [ "$link" -ef "$PWD/opencode-plugin" ]; then
  unlink "$link"
fi
```

Removal leaves the checkout, shared launcher (`~/.local/bin/agent-companion`),
saved defaults, host records, install markers and Claude permission entries in place.
Profile overrides also persist, including Copilot experimental mode, the OpenCode
idle timeout and Codex's unload delay. Keep them for other users of the profile
or revert the individual settings you changed. Remove Homebrew's command with
`brew uninstall agent-companion`. If OpenCode is registered from Homebrew's copy, unlink it first:
run the commands above from `$(brew --prefix agent-companion)/libexec`.

## Live view

`agent-companion ui` lists jobs from all installed hosts, running first, then the last 24 hours.
Setup, or the bridge when it first starts, installs the launcher in `~/.local/bin`. If that directory is off your PATH,
run `~/.local/bin/agent-companion ui` or `bash hooks/launch-ui.sh ui` from the checkout.

Each card shows the title, companion and project. Open it for the host and lead session,
model, effort, branch and live transcript. Command output folds to its first and last lines.
A finished job shows its answer, edits, errors and reported tokens. [How usage is counted](docs/ARCHITECTURE.md#job-usage)

In the transcript,
`task` is the original request, `lead` marks follow-ups and `you` marks your messages.
Below 110 columns the list and transcript share one pane. Opening a running job focuses
its message box. Drafts stay in memory. A sent message shows its state until it appears
in the transcript. A refusal shows the reason and restores the text if the box is empty.
In Claude's pane, “acknowledgement pending” means the request was submitted. The pane
checks that request until the bridge answers and preserves any newer draft.

| Where | Keys | Action |
| --- | --- | --- |
| List or transcript | ↑ ↓ or `j` `k`, Enter, Tab, Esc | Select, open, switch pane or return to the list. |
| Transcript | PgUp, PgDn or Space, `g`, `G` | Page up or down, go to the top, or go to the end and follow. |
| Transcript | `e` / `E`, `p`, `f` | Fold one item or all items, toggle the preamble or toggle follow. |
| List | `/`, `o`, `d` | Filter by text, job ID or thread ID (Enter keeps, Esc clears), include older jobs, or edit defaults. |
| List or transcript | `?`, `q` or Ctrl+C | Show keys, or quit. |
| Help | ↑ ↓, PgUp, PgDn, Esc | Scroll the shortcuts or close help. |
| Message box | Enter, Shift+Tab, Ctrl+J | Send, change mode, or add a line. Shift+Enter or Alt+Enter also adds a line where supported. |
| Message box | ↑ ↓, PgUp, PgDn, Ctrl+O | Scroll or fold all outputs. Scrolling to the end resumes follow. |
| Message box | Ctrl+X, Esc, Ctrl+C | Confirm cancel with `y` or decline with `n`. Esc keeps the draft. Ctrl+C clears it, or quits if empty. |

In Claude Code, a band above the prompt shows each running thread's title, companion, model, activity and elapsed time. Open `/companion` for this session's threads.
Select a card to open its latest job. Use the box to send, change mode or confirm
cancel. Select `← jobs` to return to the cards. Press Ctrl+X then Tab to focus the pane. Tab and arrows move focus, Enter
selects, `1`–`9` open cards, `b` returns to the cards and Esc returns to the chat.

## Configuration

All hosts share `${XDG_CONFIG_HOME:-$HOME/.config}/agent-companion/settings.json`.
`agent-companion defaults` shows saved choices, their sources and what each companion
inherits. Codex and OpenCode read native defaults for the current directory. The others
show the last reported model and effort with the age of that run.

```bash
agent-companion defaults
agent-companion defaults companion=codex
agent-companion defaults codex --json
agent-companion defaults codex model=gpt-6.2-astra effort=high
agent-companion defaults codex effort=inherit
```

Every form accepts `--json`. Set either field or both. Use `model=inherit`,
`effort=inherit` or `companion=inherit` to clear a choice. In the live view's `d`
panel, Enter edits and saves. An empty field clears it. A new thread uses your
explicit model, then its environment override, then its saved model, then the native default.
Effort uses the explicit level, the saved level or the native configuration, in that order. Codex hosts do not forward shell model overrides
to the bridge. Use saved defaults or name the model in your request.

| Setup flag | Effect |
| --- | --- |
| `--host` | Install for `claude`, `codex`, `opencode`, `copilot` or `all`. `both` selects Claude Code and Codex. Setup detects a sole host. With multiple hosts present, choose at the prompt or pass the flag for unattended setup. |
| `--companion` | Choose `opencode`, `copilot`, `codex`, `antigravity`, `grok` or `claude`. Omit to preserve existing defaults. On a clean install, setup selects the only ready companion. With several ready it recommends one, with its reason, and asks; `--yes` takes the recommendation. `auto` does the same explicitly. `none` installs the host and preserves defaults. |
| `--model` | Save a model for an explicitly named companion. Use `inherit` to clear it. |
| `--codex-unload-delay` | For `codex`, `both` or `all`, set idle seconds (zero allowed). `default` removes the setting. |
| `--opencode-idle-timeout` | For `opencode` or `all`, set a global idle duration such as `"90 minutes"`. `false` disables idle unloading. `default` removes the setting. Omit to keep the current value. |
| `--no-companion-check` | Allow an explicit selection despite a readiness failure. |
| `--with-tests` | Run the repository unit tests during setup (off by default). |
| `--yes`, `-y` | Apply without the interactive confirmation. |
| `--dry-run` | Preview setup changes using temporary plan files. Native CLI probes can initialize profile settings, backups, databases or caches. An explicit `--companion none` preview skips companion auth probes. |
| `--help`, `-h` | Show setup options. |

Setup checks readiness without a paid turn and saves new defaults after installation
and checks. If a selected host’s agent-companion registration points to another checkout, setup stops before installation
and prints the command to resolve the registration. Its final summary reports dependencies, tests,
the launcher and each selected host. After a partial install, fix the reported stage and rerun.
Setup also reports when an environment override masks a choice.

`agent-companion setup` chooses and saves a default companion from any install.
It accepts the same host, companion, model, readiness, confirmation and help flags.
Use `--list-companions` to see readiness and `--plan --json` to preview; neither saves.
`agent-companion doctor` gives diagnostics. `--smoke` requests a live check and can spend quota. The companion must
finish with “ready” for the check to pass. A failed check blocks the save. Run it separately from preview.

| Environment variable | Effect where the process receives it |
| --- | --- |
| `AGENT_COMPANION_DEFAULT_COMPANION` | Override the saved default companion. |
| `AGENT_COMPANION_CODEX_MODEL`, `AGENT_COMPANION_OPENCODE_MODEL`, `AGENT_COMPANION_CLAUDE_MODEL` | Override that companion's saved model. |
| `OPENCODE_BIN`, `COPILOT_BIN`, `CODEX_BIN`, `ANTIGRAVITY_BIN`, `GROK_BIN`, `CLAUDE_BIN` | Choose a CLI executable. The usual names are `opencode`, `copilot`, `codex`, `agy`, `grok` and `claude`. |
| `AGENT_COMPANION_CODEX_SANDBOX_MODE` | `workspace-write` (default), `read-only`, `danger-full-access` or `bypass`. Both unrestricted settings use full access. Approval stays at `never`. Under workspace-write, `.git`, `.codex` and `.agents` stay read-only even with extra writable roots. |
| `AGENT_COMPANION_CODEX_NETWORK` | Set to `off` to disable network in workspace-write. Default is on. |
| `AGENT_COMPANION_CODEX_STEER_CONFIRM_MS` | Time to observe steer confirmation. Default 5,000 ms, maximum 120,000 ms. |
| `AGENT_COMPANION_CLAUDE_PERMISSION` | `default`, `acceptEdits`, `plan`, `auto`, `dontAsk` or `bypassPermissions`, case-insensitive. Unset or unknown uses `bypassPermissions`, which skips checks. All modes disable prompts. |
| `AGENT_COMPANION_ANTIGRAVITY_PERMISSION` | `all` (default) skips permission checks. `edit` allows file edits and denies other requests; `none` denies every request. On agy 1.6.2 a denied request ends the turn and the result names it. On 1.5.13 a subagent could wait indefinitely for approval, so diagnostics flag both for unattended use. |
| `XDG_CONFIG_HOME`, `AGENT_COMPANION_HOME` | The first selects the shared config root (default `~/.config`). The second overrides the record directory and places `settings.json` directly inside it. |
| `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `COPILOT_HOME`, `GEMINI_HOME` | Locate native histories. Defaults are `~/.codex`, `~/.claude`, `~/.copilot` and `~/.gemini`. |
| `OPENCODE_DB`, `XDG_DATA_HOME` | Set the OpenCode transcript database or its data root. |
| `AGENT_RUNTIME_DIR`, `AGENT_BRIDGE_LOG_FILE` | Override the runtime directory or bridge log path reported for each host. |
| `AGENT_COMPANION_NODE`, `AGENT_COMPANION_NPM` | Select Node and npm executables for the hooks. `setup.sh` also honors `AGENT_COMPANION_NODE`. |
| `AGENT_COMPANION_HOST`, `CLAUDE_PLUGIN_DATA`, `PLUGIN_DATA` | The registration selects the host descriptor. The data variables locate installed dependencies. |
| `CLAUDE_PLUGIN_ROOT`, `PLUGIN_ROOT` | Locate the plugin for the dependency installer. The host or bridge launcher supplies the path. |
| `AGENT_COMPANION_LOCK_WAIT_SEC`, `AGENT_COMPANION_REQUIRE_DEPS` | Dependency installation waits 45 seconds for the lock by default (override 1–54). The bridge launcher sets the second to `1` to retry on contention. |

## Troubleshooting

Run `agent-companion doctor`. If the command is off your PATH, run
`bash hooks/launch-ui.sh doctor` from the plugin folder. Add `--json` for machine-readable
output. Doctor checks prerequisites and reports each host: whether its CLI is found, whether
the plugin is installed, what the host still needs and the install commands when the plugin
is absent. It lists each companion's readiness and the last job that verified it.
A companion whose sign-in cannot be checked without a job reads “installed, sign-in not
checked” until one has finished. Doctor starts no model work.
For the companion’s explanation of a failed job, read its answer. Job status shows the cause and detail code.
For a Codex job, request status with `diagnostics: true` for the last schema check (`match`, `drift` or `unverified`).

- Claude Code keeps bridge records in `~/.claude/agent-companion/`. Its permissions and native transcripts follow `CLAUDE_CONFIG_DIR` when set.
- Codex CLI uses `$CODEX_HOME/agent-companion/` (default `~/.codex/agent-companion/`). The bridge Codex starts always uses the default ([Hosts](#hosts)).
- OpenCode uses `${XDG_CONFIG_HOME:-$HOME/.config}/opencode/agent-companion/`.
- Copilot CLI uses `$COPILOT_HOME/agent-companion/` (default `~/.copilot/agent-companion/`).
- In each home, `.host` records a completed source setup and can survive native removal. Look for `bridge.startup` in `runtime/agent-bridge.log`. [State paths, overrides and recovery](docs/ARCHITECTURE.md#state)

| Refusal | What to do |
| --- | --- |
| `COMPANION_UNCONFIGURED` | Name a companion in the request or set a default. |
| `MODEL_NOT_ALLOWED` / `EFFORT_NOT_ALLOWED` | Use an offered id or level, or omit the choice to inherit. `CAPABILITY_UNAVAILABLE` can mean the companion could not confirm the selection. |
| `AUTH_REQUIRED` | Follow the companion's sign-in instructions, then send again. |
| `THREAD_NOT_YOURS` | Follow up from the lead that owns the thread, or start a new thread here. |
| `previous_job_unverified` | The previous job may still be running, or its processes could not be checked. Send again later, or start a new thread with the context. |
| `history_create_failed` | The companion could not create a new session. Read its explanation and check account access. |
| `history_unavailable` | The companion could not open saved history. Check the native history before deciding to start over. |
| `delivery_unknown` | Check the native history before sending again. The bridge never retries an ambiguous delivery automatically. |

## Development

Run the CI checks from the repository root. [CI workflow](.github/workflows/ci.yml)

```bash
(cd bridge-server && npm ci --silent --no-audit --no-fund)
git ls-files -co --exclude-standard -z -- '*.sh' | xargs -0 -n1 bash -n
git ls-files -co --exclude-standard -z -- '*.mjs' | xargs -0 -n1 node --check
git ls-files -co --exclude-standard -z -- '*.test.mjs' | xargs -0 node --test
(cd bridge-server && npm audit --omit=dev --audit-level=moderate)
```

Keep extra Git worktrees in `.worktrees/`. Git ignores that folder, and the checks above read only files that
Git does not ignore.

Validate the Claude plugin with `claude plugin validate .` and its pane with
`claude plugin test .`. To build and install the generated Codex package in your selected Codex home, run the first
three commands below. The last validates a release in an isolated Codex home.

```bash
node scripts/build-codex-marketplace.mjs --out dist/codex-marketplace
codex plugin marketplace add ./dist/codex-marketplace
codex plugin add agent-companion@agent-companion --json
node scripts/validate-codex-release.mjs
```

Live probes can spend quota. Recheck lead identity, delivery and wakes after host
upgrades. [Probe index](probes/README.md) · [Direct-lead probes](probes/direct-lead/README.md)

Choose the semantic version for the change and make a version commit. On that commit run
`node scripts/release.mjs`. It runs every required release gate and only then creates the tag, with
the record of the gates as its message. Push the tag, wait for CI on it, then publish notes with the
changes, tested versions and open limits. [The order of a release](docs/RELEASE_READINESS.md#the-order-of-a-release)

Use the image specifications when regenerating README bitmaps. Review the labels
visually. CI checks that the files exist. [Image prompts](assets/readme/PROMPTS.md)

## License

MIT. [License text](LICENSE)
