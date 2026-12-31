# Probes

Hand-run harnesses, outside `node --test` and the shipped plugin. They exercise
real runtimes and can spend host or companion tokens. They test process
lifetimes, sandbox enforcement, restart recovery and control behavior that unit
fakes cannot establish. Measurement evidence lives in
[`docs/RELIABILITY_REMEDIATION.md`](../docs/RELIABILITY_REMEDIATION.md).

Smoke jobs use temporary workspaces but write live job records in `jobs/` and runtime state and Codex
rollouts. These are not read-only checks. The `free-backends/` runner below keeps
all companion homes, workspaces and bridge state in its own temporary directory.

## Upgrade check

After any CLI upgrade run `node probes/upgrade-check/run.mjs`. The six probes
run in parallel in throwaway homes. Each row shows the tool, pinned version,
installed version, verdict and elapsed milliseconds. A version bump alone passes.
A probe without a verdict after 30 seconds fails.
Antigravity is partial because signed-out ACP exposes only initialization.
Copilot opens a session using offline BYOK, and its pin includes the steering capability that steer depends on. It also runs one scripted turn and pins the updates that the adapter reads of it. Grok opens one with a custom loopback model in a disposable config. Its pin records the launch arguments, capabilities, auth methods and session options. Model ids depend on the config. OpenCode starts a private
server on an ephemeral port and reads its fresh database; its operations and
events are filed under `used` (what the adapter reads) or `other`. Claude runs the
adapter argv against a loopback Messages stub. Codex generates its schema.

Review removed and changed entries first, then additions. Use
`node probes/upgrade-check/run.mjs copilot --accept` to accept a selected
surface, or omit the tool names to select all six. A failed probe prevents
all writes. Acceptance reports the comparison against the previous pins, so
rerun without `--accept` to verify exit 0. Codex keeps its existing pin and
prints the generator command. For Copilot and Grok follow the ACP re-record procedure below.

For Grok, run these in order from an unsandboxed shell. A missing pin or
surface drift exits 1. Acceptance writes `probes/upgrade-check/pins/grok.json`
and still reports the original comparison. For the first pin, inspect that file
before committing it.

```sh
node probes/upgrade-check/run.mjs grok
node probes/upgrade-check/run.mjs grok --accept
node probes/upgrade-check/run.mjs grok
node probes/upgrade-check/run.mjs --live grok
```

### Live pass

The live pass sends jobs to the installed CLIs through one real bridge, the way a
lead does. A scripted model answers, so it costs nothing. When the static surface
changes, run it for the changed CLI. Run it after every OpenCode upgrade: the guard that
keeps a job out of the owner's automations fails silently. `scripts/release.mjs` runs all
five before a release. From the repository root:

```sh
node probes/upgrade-check/run.mjs --live
node probes/upgrade-check/run.mjs --live codex
node probes/upgrade-check/run.mjs --live codex --only interrupt
node probes/upgrade-check/run.mjs --undo
```

The default order is Claude, Codex, Copilot, OpenCode and Grok. Tool names select a
subset and `--only` selects one scenario. For each scenario of each CLI,
`upgrade-check/live.mjs` starts:

- the scripted model, on a loopback port;
- a throwaway root with a home, the CLI's settings that name that model, the bridge's
  state and a work folder, which is a Git repository with one commit;
- a stand-in for the inbox socket of a Claude session, which records every notice;
- a bystander, a process that belongs to no job;
- one real bridge with Claude as its host. `AGENT_COMPANION_REPO` selects the bridge of
  another checkout. A scenario can end that bridge and start another on the same state.

The scenario plays the lead: `companion_send`, the notice on the socket, then
`companion_wait` and `companion_status`. A result must pass three checks: what the
scenario requires, the fixed rules and the expected file.

#### Scenarios

| Scenario | CLIs | Required through the bridge |
|---|---|---|
| `command` | all five | The job completes with `fixture-done`. The model asked for `echo fixture-ok` in the CLI's own shell tool and got `fixture-ok` back. Copilot and OpenCode are sent a model by name. |
| `cold-follow-up` | all five | A second job on the same thread, in a new process. The first request of its turn holds the first prompt and its answer before the new prompt. It runs `echo second-ok`, a command the first job did not run, and its summary lists that command alone. |
| `interrupt` | all five | The lead cancels two jobs. In the first the model's answer stays empty, so there is nothing a CLI could count. In the second a command has written its marker file and still runs. Each cancel returns the job as `cancelled`, its status then shows no active command, and the summary lists the stopped command as `unfinished`. The usage counts the call that asked for the command, or is marked `partial`. OpenCode's snapshots are off here, because with them the step's end comes before the adapter's limit in one run and after it in the next. |
| `after-failure` | all five | The model refuses the first job with HTTP 400. That job ends as `failed` with the model's reason. The second job on the thread has the first task in its history, completes with its own answer, lists its own command alone and carries none of the first job's error. |
| `interventions` | all five | The lead sends new text to a running job, whose command runs until the lead removes its marker file. A steer reaches the model in the call after the command and reads `answered`; Grok refuses it and names what it offers. A queued message gets a turn of its own after the first answer, and the usage equals the calls the model answered. On Copilot and Grok the send returns before the model's first word, and a queued message whose first word takes 12 seconds is still delivered. A message the model read before a cancel reads `unanswered`, and the one waiting behind it `not_delivered`. |
| `subagent` | all five | The model starts a subagent, which runs a command and answers. On Codex and Grok a subagent also starts one of its own, and on Grok a later job continues one. The work summary lists that command once, as the job's work. Beyond that the lead hears the parent alone: its answer, its refusal after the subagent's answer, and on Copilot, Grok and OpenCode the answer it gives once a background subagent has reported. The usage equals the calls answered or says that it is incomplete. |
| `edits` | all five | An edit whose text is not in the file fails, then the model creates one file and changes another. The summary lists exactly the files that changed, its worktree equals what Git sees, and each failed call shows once with the CLI's reason in the job's transcript. On Codex and Copilot a patch also stops partway, and only the file it wrote is listed. |
| `bridge-lost` | all five | The lead's session ends while two jobs run, and a new bridge starts on the same state. It returns both as `cancelled` by `bridge_loss`, and the lead's next prompt names each once, through the bridge's own hook. The thread that had a finished job goes on with its first prompt in history. The thread that lost its first job runs its follow-up with that task, or, where a hanging prompt hook kept the task from being saved (Claude, Copilot, Grok), is refused with the advice to start a new thread. On Claude a steer and a queued message wait at the close, and neither reaches the model. |
| `bridge-killed` | all five | The bridge is killed, so nobody stops the CLI. While Claude and OpenCode live on, a new bridge refuses status, wait, cancel and a follow-up. Once they are gone, the next send settles the old job, tells the lead once and runs. Codex, Copilot and Grok leave by themselves, and the new bridge saves the end at its start. On Codex the thread's lock is left behind first, as by a kill inside a write: a bridge still starts, and refuses the thread with `RECORD_BUSY` until the lock is gone. |
| `two-bridges` | all five | A bridge is held before it saves a finished job's end, by a `git` of the scenario's own. A second bridge that starts then refuses status, wait, cancel and a follow-up and does not take the job for lost: the lead hears of it once. A bridge lost at that point leaves the job `completed` by `bridge_loss` with its full answer, saved by the cleanup watcher or, when the watcher dies too, by the next bridge, and the thread goes on. |
| `slow-start` | all five | The CLI needs 20 seconds to start, through a wrapper. In a second job every second process listing stalls for 3 seconds. Both jobs complete, and the second one's end is verified. |
| `background` | all five | The CLI's own background command. Copilot and Grok wake the model with its result: the job lasts until the model has answered it, the usage counts that call, and a refused wake fails the job with the reason. Codex and OpenCode's explicit background end with the turn, and the command is stopped and listed as `unfinished`. A foreground command of OpenCode that outlasts its timeout holds the job. Claude refuses the argument inside a job. |
| `helper` | all five | An ordinary command leaves a process behind, and it is gone after the job: when the shell stayed through one process listing on all five, and when it returned at once on Codex and OpenCode. On Copilot, so is one left by an MCP server. |
| `refused-call` | all five | The provider refuses a call for good after a command, once, and for as long as the CLI asks. The lead gets the reason, the command and the usage of the answered calls. A passing refusal leaves the job completed without errors. While a CLI asks again, `companion_status` shows a `retry`, and a job the lead cancels then names the refusal once, as a `retrying` error: the reason on Codex, OpenCode and Grok, the class on Claude. Copilot says so only in a line of text, so both stay empty there. A job cancelled after its retry succeeded lists no error. On Grok the final refusal is xAI's answer for a used-up allowance, and on OpenCode a 500 that says not to retry, after which OpenCode asks no more. |
| `automations` | OpenCode | A saved automation is overdue and no other OpenCode runs. First the doctor and then a job leave it active with run count 0, and the model gets no request for it. An unguarded server then runs it within 30 seconds, which shows that both could have. |

#### Fixed rules

Every job of every scenario must pass these. `--accept` cannot relax them.

| Rule | Protects against |
|---|---|
| The result and `companion_status` have the status the scenario names, and a completed job's answer is exactly the scripted text. | A turn that ended another way, and a CLI's own messages in the answer. |
| The job's processes are gone, by the bridge's evidence and by a `ps` from outside, and the bridge has no child left. | A CLI or a command that goes on after its job. |
| The bystander is alive. | A signal to a process that was never the job's. |
| The lead is told once, or not at all when a call already returned the end. Nothing else reaches its socket. | A result the lead never hears of, and a second notice, which costs a turn. |
| A completed job has usage above zero and a saved transcript that is recognized, with nothing unrecognized in it. | A CLI that changed its counters or its saved format. |

After a scenario the bridge stops, and each job's end must be verified. If one is not,
that CLI's other scenarios are not played and fail with `previous cleanup unverified`.

#### Expected files

The acknowledgement, notice, result and status of each job must equal
`upgrade-check/expected/<tool>/<scenario>.json`. This finds what no rule names, such
as an edit nobody made. Only what differs between two runs of the same code is masked:

- thread, job and native session ids, which get a number each, so equal ids stay equal;
- the times, the length of the cleanup and the number of stop signals, which is none
  when the CLI exits by itself first;
- the throwaway root, the model's address and the date in the name of a Codex session file;
- the version in the transcript: the CLI's, or OpenCode's last migration.

Token counts are compared, because the scripted model always reports the same. A CLI
upgrade that changes only its version stays green, as with the pins. One that changes a
default model or effort, a price, a counter, how a command is recorded or where the
history is saved is a difference, even if every job still works. The files were
recorded on macOS with zsh, and some name that shell.

To take over a changed result, record it and read the diff:

```sh
node probes/upgrade-check/run.mjs --live codex --only interrupt --accept
git diff probes/upgrade-check/expected
```

`--accept` plays the scenario three times. It writes the file only when all three pass
the rules and are equal. It does not judge the change: your reading of the diff is the gate.
Name the CLI change or the commit behind each line. A line without a cause is a defect
until you find one.

#### A red row

Each scenario prints its tool, name, pass or fail, elapsed milliseconds including
cleanup, and the reason. Any failure exits 1. An example, with the long lines cut:

```text
codex command fail 3463ms the result is not the expected one
  0.result.meta.work_summary.commandsOmitted: expected 1, got 0
  model request {"path":"/v1/responses","model":"fixture","tools":["exec_command", ...
  2026-12-31T03:03:46.904Z [INFO] bridge.startup host_detected=claude
```

The lines under a row are, in this order:

1. The differences, when the row gives them as its reason. A path starts with the job's
   number, from 0.
2. The last ten requests the model received.
3. The last 15 lines of the bridge's log and of its stderr.

The throwaway root is already deleted, so these lines are the evidence. A scenario has 90
seconds without its cleanup. After that the row says `not finished after 90 s` and, if it
still waited for a notice, names the job. Find the cause of a red row before you run it again.
One row names its cause itself: `the worktree snapshot timed out after 5 s`. Git
got too little time on a busy machine, so run that row again. If it repeats on a quiet machine it is
a defect.

#### A new scenario

1. Write one file, `upgrade-check/scenarios/<name>.mjs`. The comment at the top of
   `live.mjs` is the interface. The file plays the lead and imports nothing from
   `bridge-server/` or `lib/`; `live.test.mjs` checks the imports. With `script` it says
   what the model does in each of its turns: a text, a tool call, a command, a refusal
   with an HTTP status, or silence until the scenario lets it answer. Wait for something
   that must happen, such as a request the model received or a file a command wrote,
   and never for a length of time.
2. Record it with `--accept` for each CLI it names, and read each new file in full.
3. Show that it can fail. Write `upgrade-check/undo/<name>.patch`, a diff that undoes the
   fix the scenario guards, or breaks the code it checks. The comment at the top of
   `undo.mjs` gives the four lines above the diff. Then run it:

```sh
node probes/upgrade-check/run.mjs --undo interrupt-notice
```

`--undo` applies the patch in a throwaway copy of the checkout and plays the scenario
against the bridge of that copy. A `red` line is the proof: the scenario failed there for
the reason the file names. A `fail` line says why there is none, for example that the
scenario stayed green and so does not notice the break. A patch that no longer applies must
be refreshed and proven again. Without a name the command runs every undo file, and a
scenario that has none fails it.

#### Requirements and limits

The model speaks Anthropic Messages to Claude, OpenAI Responses to Codex,
and OpenAI Chat Completions to Grok's loopback model, Copilot's offline BYOK and OpenCode's isolated
OpenAI-compatible provider. OpenCode's servers take an ephemeral port. None of these
scripted wires needs Ollama, a model download or sign-in. Codex runs with its plugins off, because with
them every start asks github.com for the curated ones.

Run the **Codex live pass outside a sandboxed agent**. On macOS the CLI applies
its own Seatbelt profile when it executes the shell command. Nesting it inside
an agent sandbox can fail at `sandbox_apply` even when the CLI returns a final
answer and exits zero. All five passes also require permission to run `ps`, which
the bridge and the runner both read.

The pass does not cover:

- signed-in model behaviour, provider-side validation and hosted login;
- Antigravity, which has no custom provider to script;
- Copilot's hosted models;
- Linux with the real CLIs, and Codex desktop;
- the live view;
- the hosts' hooks, and the wakes of the three hosts other than Claude. The stand-in
  shows that the notice was sent, not that a Claude session started a turn.

For models and login use the [front door and smoke probes](#smoke--end-to-end-against-the-real-bridge),
the Ollama harnesses below or a signed-in run.

## `acp-record/` — Copilot and Grok ACP record and replay

For Grok Build 2.0.31, run `node probes/acp-record/record.mjs grok` to record
`turn-command`, `effort`, `cancel`, `signed-out`, `background`, `subagent` and
`monitor`. Each uses a fresh Grok home and a scripted Chat Completions provider
on loopback. The signed-out case omits the custom model.

`background` follows a shell command from `task_backgrounded` to `task_completed`.
`subagent` follows a background child from spawn to finish. Each captures one
parent wake. `monitor` captures two wakes, one on a matching output line and one
on command exit. All three require more input tokens than the prompt spent and a separate paragraph per wake.

`acp-record/record.mjs` drives the bridge's real `AcpAdapter` and process
supervisor through six fresh Copilot sessions: `turn-command` (`echo fixture-ok` with
tool/output evidence), `effort` (set and confirm `thought_level: low`), `cancel`
(interrupt once the model streams; require `cancelled`), `signed-out`
(no BYOK environment; require `session/new` -32000 and adapter `AUTH_REQUIRED`),
`steer` (steer while `sleep 5; echo fixture-ok` runs; require `injected`, one prompt
and one answer to both messages), and `notices` (one turn with each kind of text that is
not the answer: two retries, a created file, a subagent and a reply cut off). `notices`
uses a scripted loopback provider and needs no Ollama. The local model can skip the command or the
second word; the recorder then saves nothing, so run that scenario again.
It is hand-run, outside `node --test`. Each fixture's first line names the
Copilot version and the time it was recorded; except in `notices`, the model is local `gpt-oss:20b`. Each selects the
requested model after `session/new` and confirms `currentValue` before
prompting. `cancel` interrupts once the model streams (its first thought or
message chunk); 1.0.113 answers that prompt without usage counters.

Install Copilot CLI and Homebrew Ollama, then give the model a 32768-token
context. Ollama's default follows VRAM (4k on a 24 GB machine) and the
OpenAI-style endpoint Copilot calls cannot ask for more, so the model carries
the setting:

```sh
brew install copilot-cli ollama
brew services start ollama
ollama pull gpt-oss:20b
ollama create gpt-oss:20b -f <(printf 'FROM gpt-oss:20b\nPARAMETER num_ctx 32768\n')
```

A later `ollama pull gpt-oss:20b` resets it; repeat the last line. Then, from
the repository root:

```sh
node probes/acp-record/record.mjs copilot
```

That command records all six scenarios. Optional positional scenario names
select a subset. `COPILOT_BIN` may point to a particular CLI executable. The
recorder reuses `free-backends/run.mjs`'s `checkOllama` and `companionEnv`: local
Ollama at `http://127.0.0.1:11434`, model `gpt-oss:20b`, and **$0 provider cost**.
It checks the pulled model and its context setting, and never starts or stops
Ollama.

Every scenario has a disposable HOME, workspace, tmp, companion homes, XDG roots
and bridge state. Only PATH and the binary override come from the operator;
credentials, installed instructions and provider settings are not inherited.
State environment is set before runtime imports. The recorder does not read or
write the operator's `~/.grok`, `~/.copilot`, `~/.codex`, `~/.claude` or `~/.gemini`.
`signed-out` removes all BYOK keys and must fail before a prompt is sent.

A Node tee in `COPILOT_BIN` or `GROK_BIN` forwards the original stdio bytes and records both
directions. It scrubs each frame **before writing even a temporary capture**:
root/home/cwd/tmp/binary paths become `/fixture/...`, even one that a tool title
shortened to `...` and its end. Opaque session, tool, request and agent ids are renumbered consistently, hostnames are scrubbed, and semantic ids and model text are retained.
Token-like text (GitHub tokens, `github_pat_`, `sk-`, Bearer credentials), or a
remaining operator username/home path, refuses the capture. No raw traffic log
is saved. Failed scenarios exit nonzero and leave any previous fixture intact;
temporary homes and captures are removed. Native stderr passes through the tee
unchanged and is discarded by the adapter; it is not recorded.

Successful captures overwrite `test/fixtures/acp/<companion>/<scenario>.jsonl`.
The first line identifies `acp-replay`, companion, the first CLI version
line, ISO recording time, scenario and model (`null` for signed-out); following
lines are `{dir: 'client'|'agent', frame}`. **Re-record after a recorded CLI upgrade;
review the git diff.** Re-run the acceptance suite:

```sh
node --test bridge-server/adapters/acp-replay.test.mjs
```

The suite automatically uses each companion’s recordings when present and explicitly skips
missing live recordings. `ACP_FAKE_REPLAY=<fixture path>` switches the existing
fake to strict method/order replay, including notifications and replies to agent
permission/unsupported-method requests. It maps request and session ids and
returns -32603 plus stderr on mismatch, including errors to pending prompts
when a notification mismatches. It never skips ahead.

Replay preserves recorded order, not timing, pipe chunk boundaries or tool
effects. It checks method/order and id relationships, not arbitrary client
parameters or permission-result contents; it cannot branch on a changed prompt
or reproduce an unrecorded interaction. Only ACP stdout/stdin are captured:
stderr, native session files and the older OTEL usage fallback are not replayed.
Local BYOK recordings do not qualify GitHub-hosted authentication/model behavior.

## `direct-lead/` — the lead calls the bridge and is woken

Host measurements behind `docs/THREAD_PLAN.md`: the lead's own tool calls, result
sizes, background waits and the idle wake on all five hosts. See
[`direct-lead/README.md`](direct-lead/README.md).

## `free-backends/` — isolated free-backend effort checks

| script | asserts |
|---|---|
| `free-backends/run.mjs [codex\|claude\|copilot\|opencode ...]` | Runs the shared effort probe against local Ollama for Codex, Claude and Copilot, checking each turn's proxy wire effort; OpenCode uses `opencode/flint-40b-free` and provider-reported effort. Defaults to these four companions. |
| `free-backends/proxy.mjs` | Runner-owned loopback proxy to local Ollama. Logs only canonical endpoint path and model/effort leaves, without headers, query strings or message content. Importing it opens no listener. |

Install the selected companion CLIs and Ollama using Homebrew. Prepare Ollama
manually (the measured `gpt-oss:20b` download is about 13 GB on a 24 GB RAM machine):

```sh
brew install ollama
brew services start ollama
ollama pull gpt-oss:20b
ollama create gpt-oss:20b -f <(printf 'FROM gpt-oss:20b\nPARAMETER num_ctx 32768\n')
node probes/free-backends/run.mjs
```

Run the last command from the worktree root. Agent system prompts need context
**at least 32768**, which the model carries
([why, and when to repeat it](#acp-record--copilot-and-grok-acp-record-and-replay)).
The runner checks Ollama's reachability and pulled model via `/api/tags` and
that context via `/api/show`; it never starts or stops Ollama.
The live harness has not been run during implementation.

Each companion gets a fresh temporary `HOME`, empty working directory,
`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `COPILOT_HOME`, all four XDG roots, and
`AGENT_COMPANION_HOME`. The bridge always starts from this worktree, independent
of `AGENT_COMPANION_REPO`. Environment construction allowlists only `PATH` and
the selected companion's binary override (`CODEX_BIN`, etc.); it does not import
global instructions, credentials, plugins or config overrides. Codex receives
a custom Responses provider config, Claude receives `ANTHROPIC_BASE_URL` and
the dummy `ANTHROPIC_AUTH_TOKEN=ollama`, and Copilot receives offline OpenAI BYOK
settings. Copilot inherits `COPILOT_MODEL=gpt-oss:20b` without a bridge model override.
These env vars survive the adapters, including Claude's env scrubber.

OpenCode uses its documented [XDG config location](https://opencode.ai/docs/cli/config/)
and explicit [`OPENCODE_DB` override](https://opencode.ai/docs/troubleshooting/),
both inside the temporary home, with isolated XDG data/state/cache paths. Its
free model needs no copied credentials; this isolation choice has hermetic coverage
and awaits live verification. Antigravity uses the signed-in `agy` profile.
This runner skips it and never reads its home.

Every acquired bridge is stopped before advancing, and the proxy closes on success,
failure or handled signals (`SIGINT`, `SIGTERM`, `SIGHUP`). Bridge startup failure
also closes the child; unresponsive exit escalates from EOF to TERM/KILL. The printed
artifact directory is retained for review, including filtered `wire.jsonl`, native
history and isolated bridge records. No global setup is changed.

Codex's custom model is absent from its catalog: this probe checks a backend
vocabulary rejection, then `low` on a fresh and a cold resumed turn. Claude and
OpenCode run two valid turns after a pre-delivery refusal; Copilot runs one and
skips unsupported cold follow-up. BYOK does not qualify GitHub-hosted Copilot
models, still blocked by the measured account 403. The proxy currently accepts
only local Ollama; its upstream could point elsewhere in a future extension.
Cloud API backends are outside this harness's scope.

## `host-qualification/claude/` — Phase 2 host measurements

An isolated, passive fake MCP/provider fixture for Claude Code ownership,
cancellation, connection loss, cwd, follow-up and long-call measurements.
Preparation and `verify.mjs` are offline; live runs require explicit operator
execution and credentials and spend Claude tokens. Each run keeps its own
config, agents, logs and PID cleanup evidence. See the
[runbook](host-qualification/claude/RUNBOOK.md) for the first smoke command,
scenario matrix, TUI actions and limits. No production plugin is loaded. The [2026-11-05 report](host-qualification/claude/REPORT-2026-11-05.md)
records the measured rows and remaining operator actions; it does not qualify
provider cleanup.

## `host-qualification/codex/` — isolated Phase 2 host measurements

The [Codex runbook](host-qualification/codex/RUNBOOK.md) provides a passive fake
MCP/provider tree, hook logger, headless/PTY runners, scenario matrix and analyzer.
The operator runs live Codex sessions in a per-run `CODEX_HOME`; this harness
does not use the installed bridge. Start with `node probes/host-qualification/codex/runner.mjs smoke`.
Offline checks are explicit: `node probes/host-qualification/codex/self-check.mjs`.
Neither the harness nor its checks are discovered by `node --test`. The
[2026-11-05 report](host-qualification/codex/REPORT-2026-11-05.md) records identity,
stop/loss and long-call measurements; desktop remains separate.

## `smoke/` — end-to-end against the real bridge

These scripts drive `bridge-server/server.mjs` over MCP stdio. The repo root is
derived from the script location; override with `AGENT_COMPANION_REPO`.

These Phase 3 probes supply simulated native-child metadata on every owner
request. They test the controller and adapters, not host hook attribution.
They have been updated for the new surface; source checks alone do not qualify
a live provider run.

| script | asserts |
|---|---|
| `front-door.mjs [companion] [task] [expected] [model]` | The path a person takes: the doctor's check of all six companions on the real profile, then the real bridge and `companion_send`. If one is not ready, it names it and sends no job. The defaults send `/usage` to a signed-in Antigravity, which `agy` answers without a model call, so they cost nothing. The release gate's second line runs a real turn on OpenCode's free model and saves one session in the real OpenCode profile. `AGENT_COMPANION_REPO` selects another copy, such as an installed one. Any checkout can run it: its bridge has a job's marker, so it leaves `~/.local/bin/agent-companion` alone. The bridge's state is throwaway. |
| `smoke.mjs` | Six MCP tools, invalid-model refusal, real Codex app-server work, persisted history and turn ids, native usage, digest content and verified runtime exit. Spends one turn. |
| `orphan.mjs` | Bridge EOF hands work to the cleanup watcher; verified stopped result survives restart, and status preserves the digest and result. Spends one Codex turn. Does not test uncatchable SIGKILL. |
| `acp-grok.mjs <model> [effort]` | Five jobs check README recall and digest, cold memory, a background wake, cancel during a command and confirmed model/effort. Prints whether the model waited or the bridge held the job. Requires a signed-in `grok` CLI and an available model id; Grok keeps its own login, and the probe never reads it. |
| `acp-antigravity.mjs` | Completion with prompt usage and a digest, cold history reuse in a new process, default steer during a command, cancel, a background command's file and final reply, confirmed model selection and bridge-loss cleanup. Logs whether the model waited in the prompt or the bridge kept the turn open. Starts seven jobs. Requires a signed-in `agy` CLI and an available model id. |
| `claude.mjs` | Catalog/readiness, invalid-model refusal, fresh usage/cost, cold history reuse in a new process without cost, unsupported reply then cancel, and read-only transcript presence. Requires `claude` installed and signed in; budget four Haiku turns. Writes native transcripts into the operator's `~/.claude/projects` for the temporary cwd. |
| `effort.mjs <companion> [model]` | Invalid effort refused before delivery, lowest advertised level with selected/effective metadata, then cold follow-up omitting effort in a new process. Two trivial turns; Copilot skips unsupported cold follow-up and spends at most one. Refreshes companion readiness; not run as part of implementation. |
| `bridge-client.mjs` | Shared stdio MCP client, owner attribution, bounded waits and durable-record reader; no standalone probe. |

The probes use the selected host's state home, or `AGENT_COMPANION_HOME` when
set. The Grok smoke keeps its bridge state and workspace in one temporary folder and removes it after close; Grok keeps its session databases under `~/.grok/agent-host/sessions/`. Other smoke workspaces remain available for inspection.

The Claude probe refreshes parsed auth-status readiness and skips model work if
Claude is not ready or login is unverified. Use an isolated `AGENT_COMPANION_HOME`
for its bridge records. Native Claude transcripts are not cleaned up by the probe.

Run readiness checks before spending tokens:

```sh
AGENT_COMPANION_HOST=claude node scripts/onboard.mjs --list-companions
AGENT_COMPANION_HOST=claude node probes/smoke/smoke.mjs
AGENT_COMPANION_HOST=claude node probes/smoke/orphan.mjs
AGENT_COMPANION_HOST=claude node probes/smoke/acp-antigravity.mjs <available-model-id>
AGENT_COMPANION_HOST=claude node probes/smoke/claude.mjs
```

For Grok effort selection, run `node probes/smoke/acp-grok.mjs <model> <effort>`.
The separate effort probe obtains dynamic offered levels from the bridge's refusal hint;
static CLI enums come from the catalog. It fails before the valid send when no
levels are advertised. Effective effort is required for Codex, OpenCode,
Antigravity and Copilot; Claude remains unknown unless reported. Copilot and
Antigravity get levels from the session model's `thought_level` option.
GitHub-hosted Copilot session creation can fail with this machine's account 403. A skipped
Copilot cold follow-up is not a pass. To select a model, append its available id
(OpenCode accepts `provider/model#variant`; effort overrides the variant). These commands
are hand-run and spend tokens; they have not been executed for this change:

```sh
AGENT_COMPANION_HOST=claude node probes/smoke/effort.mjs claude
AGENT_COMPANION_HOST=claude node probes/smoke/effort.mjs codex
AGENT_COMPANION_HOST=claude node probes/smoke/effort.mjs opencode
AGENT_COMPANION_HOST=claude node probes/smoke/effort.mjs antigravity
AGENT_COMPANION_HOST=claude node probes/smoke/effort.mjs copilot
```

### OpenCode host

Run `python3 probes/opencode-host/run.py` from the checkout with Node 26+, npm,
jq and OpenCode on PATH. It installs twice in a temporary checkout and home,
sets an isolated service port, checks doctor and the active plugin, then uses
`opencode/flint-40b-free` for a short job and a foreground `sleep 170` job.
It reads the isolated session database while waiting so observation cannot keep
the lead loaded. A Node preload counts bridge launches, including short-lived
children. The probe checks idle unloading, stops its service on exit and
prints its final status. Allow several minutes. The controller needs permission
to run `ps` for the successful-job checks.
