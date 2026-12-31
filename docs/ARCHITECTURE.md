# Agent Companion Architecture

Last updated: 2026-11-24

## Goal

The lead in Claude Code, Codex CLI, OpenCode or GitHub Copilot CLI calls the bridge directly. The
companion receives the lead's task verbatim in the requested directory. The
bridge keeps the thread, runs each job and returns the answer to the conversation
that started it. The lead can work on something else or end its turn.

## Product Vocabulary

| Product term | Current implementation term | Meaning |
| --- | --- | --- |
| Host | `host` | The app the user talks to, Claude Code, Codex CLI, OpenCode or GitHub Copilot CLI. |
| Lead | `lead` | Calling host conversation, identified by the host on each call. |
| Thread | `thread` | Bridge-issued id for a linear conversation with one companion in one directory. |
| Companion | `companion` | The runtime that does the work, currently OpenCode, GitHub Copilot CLI, Codex CLI, Google Antigravity, Grok Build, or Claude Code. |
| Job | `job_id` | One run on a thread, from send to result. |
| Model preference | optional `companion_send` `model` | An explicit choice for this thread; a new thread uses configured defaults when omitted. |
| Catalog | `companion_catalog` | Read-only companion/model configuration, capabilities and readiness. |

`setup.sh --host claude|codex|opencode|copilot|both|all` selects the host, and
`companion_send({ companion })` names a companion runtime directly (see Private MCP Surface).

## Flow

```mermaid
flowchart TD
  Lead[Lead conversation] -->|send task and cwd| Bridge[Host MCP bridge]
  Bridge -->|thread and job id| Lead
  Bridge --> Controller[Job controller]
  Controller --> Adapter[Provider protocol adapter]
  Adapter --> Provider[Per-job process group]
  Controller --> Records[Thread, job and result records]
  Records --> Delivery[Result delivery]
  Delivery -->|host wake or hook| Lead
  Records -->|wait or paged read| Lead
  Bridge -->|SIGINT / SIGTERM / EOF| Watcher[Cleanup watcher]
  Watcher -->|terminate and verify| Provider
  Watcher -->|fenced result| Records
```

A job runs native turns on its own companion process while accepted input remains.
A later send to the thread starts a new process and loads its saved history
where supported. Each job has its own process group and protocol connection.

[Illustrated job lifecycle](../assets/readme/architecture.png)

### MCP registration boundary

The OpenCode plugin registers one bridge per open directory. Sessions share
the process and identify each call with `_meta["ai.opencode/sessionID"]`.
A managed-service bridge wakes a root session through its prompt API. Private
servers and subagents use wait. [OpenCode host plan](OPENCODE_HOST_PLAN.md)

The Copilot marketplace loads the checkout in place. A bridge belongs to its
`COPILOT_AGENT_SESSION_ID`. The native pre-tool hook signs the event's session
and agent with its tool-call ID. Thread operations verify that stamp. A joined
extension owns a private Unix socket registered under that root's runtime
directory. Completion sends one bounded request and the extension acknowledges
after `session.send`. Reads and delivery receipts follow the shared rules. The
companion's ACP argv disables only the bundled server. [Copilot host plan](COPILOT_HOST_PLAN.md)

The Claude and Codex plugin manifests register `agent-bridge` at session scope. Their launcher
selects the host and resolves Node and the bridge dependencies. Claude sets
`timeout: 1320000` in milliseconds. Codex sets `tool_timeout_sec: 1320` and
pre-approves the tools for headless sessions, subject to user and managed policy.
Claude exposes the installed tools as `mcp__plugin_agent-companion_agent-bridge__companion_*`.
Codex exposes deferred tools as `mcp__agent_bridge__companion_*`. Its manifest
registers the server and hooks directly. A root `.mcp.json` would also register
the server with Claude.

For installed plugins, Claude uses a
`bridge-server/node_modules` link. Codex rejects symlinks in installed bundles,
so its launcher resolves imports from the data directory. A source checkout can use its installed bridge dependencies.

`lib/hosts/` derives the lead identity for every call that needs it. On Claude,
PreToolUse replaces any supplied `lead` with the hook's `session_id` and optional
`agent_id`. It matches bare and plugin-qualified bridge tool names and uses
`onFailure: "block"`. On Codex the lead comes from
`_meta["x-codex-turn-metadata"]`: the root uses `session_id`. A
`thread_source` of `subagent` also binds the caller's `thread_id`. Missing
lead identity gives `LEAD_REQUIRED`. Only the catalog is exempt.

A native subagent can own threads and use `companion_wait` for results. Wakes target
the main conversation only. Before starting work, the bridge checks recorded
native companion sessions across host state homes. A matching caller gets
`RECURSION_REFUSED`.

SIGINT, SIGTERM and stdin EOF share one awaited `onBridgeLoss()` hook, guarded
against duplicate or racing loss events before exit. The registered controller calls `bridgeLost()`, hands each recorded tree to
the cleanup watcher and stops its own writers. The watcher terminates and verifies
that tree, writes its immutable result, then exits; it owns no provider protocol.
Uncatchable bridge SIGKILL cannot run this handoff. A new bridge never adopts
a live job and cannot claim cleanup until absence is verified.

## Private MCP Surface

The lead uses the six tools defined in `bridge-server/tools.mjs`. For wait,
status and cancel, a thread alone selects its latest job. A job ID selects
that specific run. If both are supplied, the job must belong to the thread.
All three tools check thread ownership.

- `companion_send` starts a thread, follows up or intervenes in a running job.
- `companion_wait` requires `thread` or `job_id` and an optional numeric
  `max_wait_sec`. See [Host budgets](#host-budgets) for the default and cap. A result,
  a user intervention or the budget ending returns control to the lead.
- `companion_read` takes a thread and optional `after` (job id), character `offset`
  and `limit`. It reads posts in generation order. The default page is 8,000
  characters and the maximum is 40,000. An empty `after` starts before the first
  post. Both character counts are integers, with `offset` ≥ 0 and `limit` ≥ 1.
  Pass only `thread` for the first read. Continue with the footer's exact `after` and `offset`, even when an earlier
  page advanced the read cursor.
- `companion_status` with no arguments lists the caller's threads, one short
  row each: `thread`, `title`, `companion`, `cwd`, `state`, `job_id`, `started_at`
  and `unread`. Running jobs sort first, then newest start time. The response
  also carries `default_companion`. Unread counts completed posts remaining at the read cursor.
  A running job can include the latest 512 characters of partial text. With a thread or job id, status
  returns `transcript`: `{ companion, kind, path, session_id }` for the companion's native history,
  while the job runs and after it ends. `kind` is `jsonl` or `sqlite`; OpenCode keeps every session in
  one database, so `session_id` selects the session. When the file is not there the field is
  `{ available: false, reason }`, never a guessed path. The thread list carries no transcript. Diagnostics add
  cached readiness verdicts, blockers and next steps. For a job they include native
  references, stop evidence and the Codex contract verdict when applicable.
- `companion_cancel` takes a thread or job id and stops the job. The thread remains
  available for a supported follow-up.

`companion_catalog` takes no arguments. It returns `default_companion` with its source. Each entry in
`companions` includes model configuration, effort selection and levels,
`permission: { mode, source, risk }` (null without a permission descriptor),
intervention/resume/cancel/model/effort-selection capabilities, readiness and the installed version seen at the last check.
Both `model` and `effort` include `saved` from `settings.json` and `last_run` from the
newest job across hosts that reported that field. Either can be null.
`last_run` contains `{ value, at, age_ms, host }`, with an ISO start time.
`model.model` and `model.source` account for the environment override.
When a readiness check is missing, catalog points to `agent-companion doctor` if the launcher works,
otherwise `bash "<plugin root>/hooks/launch-ui.sh" doctor`.
Catalog requires no lead identity, starts no process and writes no state. If model enumeration needs a
session, it reports "not enumerable without a session". A missing catalog entry
alone does not prove an explicitly requested model invalid.

`companion_send` requires `task` and an absolute existing `cwd` to start a thread.
Optional fields are `companion`, `model`, `effort` and `title`. Pass the returned
`thread` to continue. A send with new text to a running thread can also specify
`mode`. The companion sees the exact task text.
The bridge adds no task instructions or required answer format. On a new thread,
omitted `companion` uses `AGENT_COMPANION_DEFAULT_COMPANION`, then the shared settings file. If neither
exists, the send returns `COMPANION_UNCONFIGURED`. An explicit `model` overrides
per-companion configuration; with no override or configured default, the native
configuration is inherited. Codex receives no model key in that case.

`effort` is a thread override like `model`, stored as `effortOverride` on
thread and job records. A new thread uses the requested effort,
then the companion's saved default, then native configuration. Follow-ups retain
the override when effort is omitted. Both `start` and `openHistory` omit the key
when inherited. Registry `capabilities.effortSelection`
is true for all six companions. Claude has `capabilities.effortLevels` of `low`,
`medium`, `high`, `xhigh`, `max`; its adapter passes `--effort`. Codex has null
static levels: its adapter calls `model/list` with `includeHidden: true`, following
`nextCursor` on the job's connection only when an effort override exists.
Before `thread/resume`, it validates levels against the explicit model override,
or the saved `thread.model` from a non-loading `thread/read`. Resume persists
config even without a turn, so a refused level must never reach it. Fresh
`thread/start` validates levels against the response model; refused new threads
are never saved on the thread. Both paths send `config.model_reasoning_effort`
and check the response's reported `reasoningEffort`.
Invalid levels for listed models refuse `EFFORT_NOT_ALLOWED` with a level hint;
a reported effort mismatch refuses `CAPABILITY_UNAVAILABLE`.
These checks precede `turn/start` and saving the new history id.
Levels are unverified for models outside Codex's catalog. For an unlisted model,
start/resume passes the effort and still requires matching `reasoningEffort`.
Resume without an explicit model override still reads the saved model first;
an explicit override is checked directly. With no catalog entry, there is no
pre-write vocabulary check: resume can persist the selection before a backend
rejects it during `turn/start`/observation. That failure carries the backend message.

OpenCode has null static levels. It uses the model selected by routing,
then the saved session model or native default. With an effort override, it reads
`/api/model?directory=<cwd>` and validates the level against that model's variants
**before** POSTing `/api/session/{id}/model`. Effort chooses the variant even when
the model string carries a different `#variant`; selected and effective model
fields make the result visible. The reported variant confirms the selection and
its advertised `settings.reasoningEffort` supplies effective effort. Without an
effort override, `/model` is not queried and effective effort stays null.
Only `ModelSelectionUnacknowledged` and `ModelSelectionMismatch` become
`CAPABILITY_UNAVAILABLE` for effort selection; HTTP, transport and session errors
remain `HistoryUnavailable`.

Copilot, Antigravity and Grok select the session's `model` option and check its
`currentValue`. A refused or unconfirmed model returns `MODEL_NOT_ALLOWED`.
All three discover effort levels at runtime. The adapter reads the selected model's
`thought_level` option, validates the requested level against its offered values,
then writes it with `session/set_config_option`. A missing option or a
`currentValue` mismatch returns `CAPABILITY_UNAVAILABLE`. Inherited effort also
comes from `currentValue`. ACP preserves -32000 as `AUTH_REQUIRED` and reports
transport failures during session setup as `HistoryUnavailable`.

Antigravity's model list depends on the account. Measured 2026-11-22 on agy
1.5.13, macOS, this account offered `gemini-3.8-flash`, `claude-sonnet-4-6`,
`claude-opus-4-6-thinking` and `gpt-oss-120b-medium` in the `model` option.
The separate `models.availableModels` list still had suffixed Gemini ids.
The adapter uses the session options. Gemini 3.8 Flash offered `low`, `medium`
and `high` as thought levels. A reload reset effort to the default, so the
adapter reapplies both overrides after each load. On agy 1.6.2 (2026-12-23) the
same account offered only `gemini-helium`, the default, and `gemini-4-hydrogen`,
each with `low`, `medium`, `high` and `xhigh`. `gemini-3.8-flash` was refused
with `MODEL_NOT_ALLOWED`.
Copilot receives no spawn effort flag. The bridge reapplies its model override after a cold load.
Claude rejects off-enum effort before spawn. Its CLI selection persistence
was not measured here.

`records.begin` records the attempted model and effort on the job and retains the thread’s previous selections. The controller saves new overrides only after
`openHistory` succeeds. A refused send therefore leaves omitted follow-ups on the
previous override or inheritance. While validation is pending, duplicate sends
compare against the active job's requested selections. Refusals use the existing terminal
result: the code is `detail`, the explanation is `text`, projected as send/wait
`meta.detail` and the answer text block, and in status `detail`. A failure before delivery returns an MCP error with
`ok: false`, its job ID and the provider explanation.

Provider failures use the same text path. The controller appends the provider's
explanation after a blank line when partial assistant text exists; an identical
explanation is not repeated. Wrapped runtime/history/delivery errors contribute
their innermost nonempty `message` string; `AUTH_REQUIRED` carries no cause, its
message is the native one followed by the descriptor's `auth.nextSteps`. Native explanations collapse whitespace to one
line and are capped at 500 characters, including a trailing ellipsis when truncated.
An ACP `MODEL_NOT_ALLOWED` with advertised model choices carries the bridge's
full list in the reply and retains the provider error as its cause. Only message
strings are copied, never error data, headers or response bodies. Grok is the
one exception: its prompt error's message is only a class such as "Rate limited",
so its descriptor reads the reason and the prompt counters from the error's data.
OpenCode supplies the failed turn's idle error, falling back to its assistant
error, and retains that turn's latest nonempty assistant text. Codex supplies
turn/error notification messages; ACP supplies prompt errors and, for Grok, the
error that ends a refused background wake.
Codex ends a failed turn itself 1 to 2 ms after its last error (9 of 9 runs on 0.180.0), and the job ends at that
`turn/completed`, or 1 s after the error when none follows. Until 2027-01-01 the job ended on the error, so the bridge
closed Codex in between, and in one live pass under load a failed job's summary then listed no error.
Claude supplies `result.result` and `errors[]`, including failures before init.

After native delivery acknowledgement, send returns `status: still_running`. A
successful intervention returns `status: intervened`, `mode` and `intervention_id`.
The send acknowledgement includes `thread`, `job_id`, `delivery`, `companion`, `selected_model`, `selected_effort`,
`effective_model`, `effective_effort` and `permission_mode`. The controller resolves
these from records and history/delivery metadata, including Claude's init model;
the server does not inspect adapters. Overrides are distinct from provider reports:
Claude's effective effort stays null; Copilot reports its session thought level. Results publish `selected_effort` alongside
`effective_effort`; status also carries `selected_effort` and `permission_mode`.
The pure exported `probePermission(descriptor, env)` is shared with diagnostics,
catalog and the job's permission snapshot; changing env later cannot change
an existing job's reported permission mode.

Status adds `activity`. Claude reports `thinking` for thinking deltas/counters,
`responding` for text, `running <command>` for an active Bash tool and `retrying`
during a retry. Thinking content is never retained. Other adapters may omit
activity; the server falls back to active command, then partial text, then null.
An explicit native null is preserved. `retry` shows a refused call that Claude,
Codex, OpenCode or Grok is asking again, on Grok with the attempt, the limit and the
reason. It stays null on Copilot, which says so only in an English line of text, and on
Antigravity, whose recorded frames never name a retry. Once the job has ended, `activity`,
`active_command` and `retry` are null. Digest and progress publication are unchanged.

New text on a running thread accepts `mode: steer|queue|interrupt`, defaulting to the job's
saved `interventionModes.default`. Unavailable modes return `intervention_unavailable` when the state or capability prevents delivery. Native delivery failures can also supply a reason. Status projects `interventions:
{ default, steer, queue, interrupt }`: the saved default and three booleans for
modes usable now. All booleans are false after closure or when the bridge does
not own the live job. Catalog reports the registry's
`capabilities.interventions`: supported modes, with queue `false` or
`bridge`. Job status reports whether those modes are usable now. Copilot's steer
is in the catalog, but a job has it only when its own Copilot advertised it.

Terminal tool responses map stored outcomes to three statuses. `completed` stays
`completed`, `interrupted` and `stopped` become `cancelled`, and `failed` and
`delivery_unknown` become `failed`. The second text block carries `meta.cause`, optional detail and a cleanup summary with process absence, signal and survivor
counts and elapsed cleanup time. Terminal metadata omits null values and empty collections. Job status with diagnostics includes the full stop evidence.

### Turn loop, interventions and user inbox

`intervene({ jobId, from: 'caller'|'user', mode, text })` records the sender,
mode, text, acceptance time and delivery state before reaching the adapter.
Record mutations take the thread lock; native writes are serialized on
the job's input chain. The tool checks the caller's lead identity. The live view uses the job inbox. Unsupported modes and unavailable
states are refused before recording input.

After each native result, the controller settles accepted writes and continues
while the adapter has pending input or the bridge holds messages. The bridge holds every queued message
and starts the next turn on the same session with it, one turn for each. Claude has a queue of its own, which the
bridge does not use: Claude answered two waiting messages in one turn (4 of 4 runs on 2.1.358, 2026-12-31) and could
start one after its job had ended, as described below.
Interrupt ends the active turn natively, then sends the new text without the cut-off task, ahead
of held queues. On Claude a steer that a running command still held back goes in the same request,
ahead of the new text (6 of 6 on 2.1.358). A Copilot steer that finds the turn over also starts the next turn,
after an interrupt and ahead of held queues. Its acknowledgement carries `nextPrompt: true`.
Failure ends the job.

A message's state is `accepted` while the bridge holds it. The bridge saves `unanswered`
before it writes the message to the companion, so a stop or a crash in between is
recorded right. An acknowledgement makes it `delivered` or `joined`, and the completed
turn `answered`. Two states end a message without an answer:

- `unanswered`: the companion had it or may have had it. Its turn was cut off by a cancel,
  an interrupt, a failure or bridge loss, or no acknowledgement came. It may be in the
  companion's saved session, so a follow-up can still carry it.
- `not_delivered`: the companion's model never had it. The bridge still held it, the
  companion refused it, or the bridge withdrew a steer that Claude still held.

The bridge resends neither. An adapter marks an error `notTaken` when the message was not
written or the companion refused it.

A queued message goes to the companion only as the next turn, so after a failure, a cancel or a bridge loss
its model never gets one that still waited. Until 2026-12-31 the bridge wrote it to Claude's own queue at once: on 2.1.358
Claude then started it after a closed and after a killed bridge in 36 of 36 runs. After a failed turn Claude had it in the
saved session, and the thread's next job sent it to the model (4 of 4 runs). Held by the bridge it reached the
model in 0 of 54 runs, 18 each after a failed turn, a closed and a killed bridge.

A steer can still wait in Claude, for the end of a command or of an answer. A cancel withdraws it. After a failed turn
Claude starts it within about 1 ms as a turn of its own and saves it like any prompt, before the same request can arrive.
The request only cuts that turn off: on 2.1.358 its model call still went out in 3 of 76 runs, and none ran a command.
The thread's next job has the steer in its history (25 of 25 runs), also when the bridge waits for Claude's `cancelled`
report before it closes Claude (18 of 18). A steer that Claude started during the stop reads
`unanswered`, because the model may have had it.

A closing bridge withdraws it too, before the handoff and without waiting for Claude's answer, so it reads `unanswered`.
Until 2026-12-31 it did not, and Claude gave the steer to the model in 78 of 78 runs on 2.1.358 if the running command or
answer ended before the cleanup stopped Claude. Since then the model got it in 0 of 54 runs with the turn still running at
the close. A turn that ends in the last milliseconds before the close can still start it. A killed bridge withdraws
nothing: Claude gave the steer to the model, and ran its command, in 9 of 9 runs. Codex, OpenCode and Copilot also hold a
steer themselves, and there a closing bridge leaves it. Their models still got it after the close in
7 of 24, 22 of 24 and 5 of 16 runs, and its command ran in 0, 11 and 5 (0.180.0, 2.5.1, 1.0.129).

The result lists each turn's answer once, labelled with the message(s) it answers,
and sums per-turn usage. The terminal envelope's optional `meta.interventions`
contains `{ from, mode, state, first_line }` for each message; the first line is
capped at 80 characters.

The user writes an atomic mode-0600 request to the owning host's state directory:
`inbox/<jobId>/<requestId>.json`, containing
`{ requestId, jobId, mode, text, at }`. Mode is steer, queue, interrupt or
cancel; cancel omits text. On each live job's tick, the controller processes its inbox. It reads regular
files only, without following symlinks, bounded to 64 KiB of JSON and 8000 text
characters. Request identity, mode and timestamp are checked. Bad input returns
a reason such as `invalid_file`, `invalid_request`, `request_too_large` or
`text_too_long`; unavailable modes return `capability`, unavailable jobs
return `state`. The controller applies valid messages as `from: 'user'` and
cancels with cause `user_cancel`. Acceptance time comes from the controller clock.

The outcome is an atomic mode-0600 `<requestId>.outcome.json` containing
`{ requestId, ok, status, reason?, interventionId? }`; success is `accepted`
(cancel: `cancelling`). The controller removes the request after writing the
outcome. The terminal view deletes each outcome it reads. The Claude pane can also poll a submitted request by ID after a delayed acknowledgement. Saving a terminal result removes the job's
whole inbox, including requests left behind, in normal close, recovery and watcher
cleanup. Late native acknowledgements do not recreate it. Each job saves
its adapter's `interventions` as `interventionModes` at creation, and again once the
runtime has started, when a mode it did not advertise becomes unavailable.

An accepted user message resolves a pending wait with `status: user_intervened`
and `intervention: { from, mode, text, at }`, without `content` or terminal `meta`.
Acceptance is recorded before native acknowledgement, so this is a notice of
input, not delivery or an answer. If no wait is pending, the next wait returns
the notice first, even if the job has since closed. Under the thread lock,
`intervention-notices/<jobId>.json` records reported ids before returning
them, independently of the runtime's writer fence and immutable result. Concurrent
waits claim each notice once; status never consumes it. Cancel itself generates no such notice;
its normal terminal result carries `user_cancel`, including a native completion
that races the cancellation.

## Companion Matrix

All six companions support send, bounded wait, observational status and cancel.
Each job owns a new process, including the HTTP and ACP providers.

| Companion | Per-job runtime | Follow-up by cold resume | In-flight messages (default first) | Model selection | Native history |
| --- | --- | --- | --- | --- | --- |
| Codex CLI | `codex app-server` over stdio | `thread/resume` | Steer, queue, interrupt; steer accepted and confirmed are separate | Explicit override, otherwise inherited; effective model/effort recorded | Saved thread id and vendor rollouts |
| OpenCode 2.x only | Private `opencode serve` on loopback | Saved session id | Steer, queue, interrupt | `provider/model`, optional variant; resolved model verified | Vendor-persisted session |
| GitHub Copilot CLI | `copilot --acp` | `session/load` with history replay | Queue (default), steer (1.0.125 or later), interrupt | Inherit or select an advertised session model | Native session under `$COPILOT_HOME` |
| Google Antigravity | `agy acp` over stdio | `session/load` with history replay | Steer (default), queue, interrupt | `model` and `thought_level` after new and load | SQLite under `~/.gemini/antigravity-cli/conversations/` |
| Grok Build | `grok agent --always-approve stdio` | `session/load` with history replay | Queue (default), interrupt | Session model and thought level | Native `session.sqlite` |
| Claude Code | `claude -p` stream-json over stdio | `--resume` saved session id | Steer, queue, interrupt | Explicit override, otherwise inherited | Native session id and transcripts |

OpenCode validates the 2.x authenticated `/api` contract and runtime pid. Its
bootstrap password stays only in adapter memory. The OS cwd and `PWD` both match
the canonical requested directory; the historical 2.0.25 tool-runtime cwd issue
is why both are set. Events are filtered by session id; terminal transcript
projection is bounded by this job's admitted user message and idle outcome.
OpenCode 1.x is dropped. Permissions follow OpenCode's own server configuration.
The server shares the owner's database, so it has their logins and they can open
its sessions. `opencode-guard.mjs` runs inside it before OpenCode and keeps it from
taking the owner's saved automations. The doctor's sign-in check, `opencode auth list
--standalone`, starts a server too; `automationsGuard` in `lib/opencode-cli.mjs` gives both
the same guard. OpenCode's Node build does not load the guard, and
in any other program the guard does nothing; see [Negative Results](#negative-results).

Codex selects an executable/helper pair before each runtime starts, using
`lib/codex-install.mjs`. The configured `CODEX_BIN` or PATH anchors the version;
the resolver retains invoked and canonical identity and may select a complete,
same-version pair under `$CODEX_HOME/plugins/.plugin-appserver/`. It does not
change Homebrew links or quarantine attributes. `approvalPolicy: never` is fixed;
the default sandbox is `workspace-write` with network enabled. A busy native
history is refused before `turn/start`. The advisory schema probe runs once per
bridge. A Codex job’s status with diagnostics exposes `contractStatus` as
`match|drift|unverified`. A version-only change is not schema drift.

ACP pins protocol v1. The descriptor supplies argv, permissions, usage and model
rules. The adapter handles `session/request_permission` itself. Measured 2026-11-23 on local Ollama in an isolated
home, Copilot CLI 1.0.114 advertised `loadSession: true` and the `close` and
`list` session capabilities at initialization. A fresh `copilot --acp` process
replayed `session/update` notifications, including `user_message_chunk`, before
answering `session/load`. The next model request included that history and the
model recalled a code word from the first job. Copilot stores sessions in
`$COPILOT_HOME/session-state` and `$COPILOT_HOME/session-store.db` (default
home `~/.copilot`). The bridge requires a replayed user message from the saved
session. A load without one fails the job with `history_unavailable`. GitHub-hosted models still
returned 403 on `session/new` for this account.

A second Copilot `session/prompt` cancelled the running prompt
(`stopReason: cancelled`) and answered the new one, and 1.0.129 still does. By
default the bridge holds the message until the turn ends, then sends the next
prompt on the same connection. Interrupt sends `session/cancel` first.

Steer sends `_session/steering`, which joins the running turn. The first prompt
still gives the one answer. The bridge uses it only when `initialize` returned
`_meta.steering.supported: true`. Without that, steer is refused as
`intervention_unavailable` with reason `capability`. `injected` means Copilot took the
message into the turn, so the lead reads `accepted: true, confirmed: false` and
the record says `joined`. `promptRequired` means no turn was running and Copilot
did nothing. No answer in 10 s is `DeliveryUnknown`, recorded `unanswered` and
never resent. A late `injected` still makes it `joined`, and a late `promptRequired`
`not_delivered`. Text after a steer gets its own paragraph, as each new Copilot
message does: every one has its own `messageId`.

Copilot sends more than its answer as agent text (1.0.129, 2026-12-24, scripted
model). Only the model's text has a `messageId`. Copilot's own lines have none:
`Info: <file>` for a created file, `Info: … Retrying...`, `Info: Operation cancelled
by user`, `Warning: …` and `Error: …`. A subagent's text and lines carry
`_meta["github.com/copilot"].agentId`. The descriptor's `aside` names these and the
adapter keeps them out of the answer and the partial text. An `Error:` line is still
the text of a turn with no answer. When a reply is cut off and retried, the next
message replaces it, as in Copilot's saved session, also when a background subagent
worked in between or the session's title or a setup update arrived. One limit: a `usage_update` never says whose it is. A subagent's
right before the cut looks like the end of the parent's message, so the cut text stays. That session keeps an error, so
the work summary lists it, and keeps nothing about a retry that worked.

Measured on 1.0.129 through the controller (2026-12-23, scripted model): in 48 jobs
steered around the turn's end, 13 messages joined, 8 became the next prompt and
27 were refused because the job had ended. The model read each of the 21 once.
Three limits. A slow MCP server start held the answer for 14.9 s, past the deadline,
and Copilot then read the message. The sender is told `DeliveryUnknown`, and the result
says `answered`. A steer cut off by a stop is recorded
`unanswered`, and Copilot can keep it in the session: the next prompt's model
call then carries it. With 50 ms between steer and cancel that happened in 6 of 6
runs. With no gap it was 0 of 6 after a cancel and 4 of 24 after an interrupt.
A command that a steer moved to the background can outlive an interrupt sent right
after it. The next turn then stays open until the command ends and also reports it.

Grok Build 1.0.98 (2026-12-02) queues a second ACP prompt even with steer enabled.
The bridge queues by default and supports interrupt. A cold load replays history
and retains the model and reasoning effort. The unsupported `ask_user_question`
client request fails that tool call and the turn continues.

Grok can answer `end_turn` while a shell command, monitor or subagent runs.
Grok Build 2.0.25 names each background command in `_x.ai/task_backgrounded` and `_x.ai/task_completed`.
A foreground command that exceeds its wait becomes a background command.
Each finished command or subagent and each monitor event can start another
parent turn. Status shows the running command. After background work, the
adapter waits through each running parent prompt and lets the queue settle
between wakes. Each command that ends with `will_wake: true` holds the job until its wake
runs or Grok's model learned of the end another way: it awaited the command, another
wake's text names it, or the bridge's next prompt starts. Parent answers are separated by a blank line. There is no time
cap. A never-ending command holds the job until cancellation. A recurring
schedule runs a subagent on each fire. Between fires the schedule alone does
not hold the job and it ends with the job.

Antigravity steers with a second `session/prompt` on the running session. The CLI
answers the first prompt with `end_turn` at once and continues the work under the
new prompt. The bridge sums usage from both responses into the same turn. Queue
waits for the turn to finish. Interrupt sends `session/cancel`, then the bridge
prompts with the new text. All three were measured 2026-11-22 on agy 1.5.13,
macOS, and steer again on 1.6.2 (2026-12-23). A steer that is not acknowledged in 10 s is
`DeliveryUnknown` and `unanswered`, like Copilot's, so an interrupt behind it can run. It stays the
turn's prompt, since agy may still read it: a later answer to it makes it `answered` and ends the job.
Without one the job waits for a cancel. A fixed-choice question arrives as plain reply text and ends the turn.
The parent answers with a follow-up.

Claude Code pins a UUID with `--session-id` for fresh history and uses `--resume`
for saved history. Each user message also has a UUID, returned as `nativeTurnId`
once `system/init` confirms the expected session id after the write. The replayed
user message is not the acknowledgement. Results are filtered by session id;
`is_error: true` fails even with `subtype: success`. A result ends observation,
not necessarily the process; the controller owns close and termination.
Interruption sends a stdin `control_request` with subtype `interrupt`; after an
adapter-requested interrupt, `aborted_streaming` and `aborted_tools` map to
`interrupted`. Measured 2026-11-23 with the bridge's own `claude -p` stream-json
arguments, Claude Code 2.1.330 joined a user message with `priority: "next"`
at the next tool boundary. Omitting priority did the same. The bridge sends `next` for
steer (the default). A queued message is an ordinary user message, written after the result.
Its `started` lifecycle event acknowledges it: the init of a later turn comes only after the
owner's prompt hooks, 3.6 s after the start behind a hook of 3 s (2.1.358).
Interrupt uses the `send_now` control request. A cancel sends `cancel_queued` instead:
without it Claude starts a steer it holds as soon as the turn is cut off (measured
2026-12-31 on 2.1.358: the waiting message reached the model in 36 of 36 runs, and in 0 of 36
with the field). Native UUID lifecycle
events identify joined messages and pending turns.

The Claude companion denies
`mcp__plugin_agent-companion_agent-bridge__*` and `mcp__agent-bridge__*` through
`--disallowedTools`. User/project settings, hooks, plugins and CLAUDE.md remain
loaded; `--bare` is never used. The adapter strips inherited `CLAUDECODE`,
`CLAUDE_PID`, `CLAUDE_EFFORT` and `CLAUDE_CODE_*`, then sets
`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` and `PWD` to the requested cwd.
`--permission-prompts none` disables prompts; the registry resolves
`AGENT_COMPANION_CLAUDE_PERMISSION`, defaulting to `bypassPermissions`.
Tokens come from `result.model_usage_since_last_result`, which includes a subagent's calls
(measured on 2.1.358), else from per-turn `result.usage`; cumulative `modelUsage` is not used.
The cost of a job on fresh history comes from `total_cost_usd`. A job on resumed history adds up `costUSD` in
`model_usage_since_last_result` (measured on 2.1.358, 2026-12-31; the published package names it since 2.1.309), and
reports no cost when Claude does not send it.

## Routing Contract

The bridge mints a thread id on the first send. Its thread record binds
the id to the host, session and optional native subagent id. Every tool that takes a thread
or job id checks that binding. A different lead gets `THREAD_NOT_YOURS`.

The first send fixes the companion and canonical directory. Follow-ups retain
both. A conflicting companion or cwd returns `companion_mismatch` or `cwd_mismatch`
with the bound route. Omit the thread to start independent work. Model and
effort defaults apply on creation. An explicit selection can change for a
later job on that thread.

On a running thread, repeating the task with the same selections returns the
existing acknowledgement. New text (up to 8,000 characters) uses the job's
default intervention mode or the requested mode. A refused intervention includes the current job state, supported modes and a next step.
An attempt to change model or effort while the job runs returns `thread_busy`.

Companion/model refusals include `COMPANION_UNCONFIGURED`, `COMPANION_UNSUPPORTED`,
`CAPABILITY_UNAVAILABLE`, `MODEL_NOT_ALLOWED` and `EFFORT_NOT_ALLOWED`. The bridge returns the refusal to the lead.
ACP authentication refusals use `AUTH_REQUIRED`: relay them as setup problems
with the sign-in steps; do not retry or switch companion.
See historical substitution failure [F5](RELIABILITY_REMEDIATION.md#1-incident-and-exec-evidence).
A follow-up whose saved history cannot be opened fails as `history_unavailable`;
a generic failure to create a new companion session is `history_create_failed`.
A refused model has its own `MODEL_NOT_ALLOWED` detail.
`FOLLOWUP_UNSUPPORTED` is reserved for companions without saved history.
No shipped companion returns it.
A missing delivery acknowledgement produces `delivery_unknown`, terminates the
runtime and is never automatically resent.

## Companion Adapter Contract

The controller owns processes, records and results. Adapters implement
only the provider protocol; they never write durable job state or kill
processes. The provider factories create an adapter with this interface:

| Method / property | Contract |
| --- | --- |
| `start({ cwd, env, model, effort, supervisor, historyId })` | Spawn via `supervisor.spawn(argv, opts)`; return `{ runtime }`. Startup failure becomes `failed: runtime_unavailable`. |
| `openHistory({ historyId, model, effort })` | Null id creates history; a saved id must load unchanged or throw `HistoryUnavailable`. ACP -32000 from new/load or subsequent model/effort selection throws `AUTH_REQUIRED`: the native message and the descriptor's sign-in steps. Apply model/effort rules and return `{ historyId, effectiveModel }`, plus effective effort and `nativeRefs` where reported (Codex supplies `transcriptPath` from both start and resume). |
| `deliver({ text, messageId })` | Send verbatim once; return `{ nativeTurnId, acknowledged?, nativeRefs?, effectiveModel?, effectiveEffort? }` on native acknowledgement; a native turn id implies acknowledgement, otherwise `acknowledged: true` and `nativeTurnId: null` are required, carrying newly reported launch metadata. Ambiguous failure throws `DeliveryUnknown`; never retry delivery. |
| `observe({ next, onProgress, onInput })` | Resolve one native outcome (`completed`, `failed`, `interrupted`) with text, usage, native refs and cause. `next` observes an already queued native turn; `onInput` reports message lifecycle. Progress carries `lastActivityAt`, `activeCommand`, `retry`, `partialText` and optional `activity` (string or null). Transport loss throws `ProviderLost`. |
| `interrupt({ drain } = {})` | Request native turn interruption; `drain: true` waits for the turn boundary before another prompt. Stop-time interruption publishes an outcome inside the controller's 500 ms. Never signal a process. |
| `close()` | Close protocol channels; process termination belongs to the supervisor. |
| `capabilities` | `{ followUp, modelSelection, loadsHistory, interventions }`; `interventions` references the companion registry's `{ default, steer, queue, interrupt }`, with queue `false` or `bridge`. After `start` it can offer less than the registry, never more. Unsupported history load refuses follow-up. |
| `steer({ text, id })` | Supported by Codex, OpenCode, Antigravity and Copilot. Codex reports acceptance separately from observed confirmation. Copilot reports acceptance only. `{ nextPrompt: true }` means no turn was running and nothing was delivered; the controller sends the message as the next prompt. |
| `intervene(input)`, `hasPendingInput()` | Native steer and interrupt delivery and pending-turn observation, used for Claude. The controller holds every queued message. |

The one startup exception is Claude: `start` receives the saved `historyId` so it
can choose `--session-id` versus `--resume` at spawn. Other adapters ignore that
argument. Claude's `openHistory` checks that a saved transcript exists; delivery
then checks the session id from init. Init cannot be awaited before sending input.

The controller owns the deadlines. `start`, `openHistory` and a job's first `deliver`
get 60 s each. The first delivery is still part of the start: Claude prints nothing
before the first message, so its servers and hooks load inside it. A later `deliver`, a
native `intervene` and an interrupt get 10 s, because the runtime is already up. When a
start or delivery bound passes, the job fails closed, its tree is removed and the lead
reads which step timed out and after how many seconds.

An adapter adds no timer to these steps. It sets one only where the controller has none:
Codex, OpenCode, Copilot and Antigravity on a steer, and OpenCode on requests about a
running turn. OpenCode's cancel also gives the turn's end 400 ms, because an adapter that is
still waiting at the controller's 500 ms leaves the result without text and usage. Three
shorter limits remain in the start. The process listings are described below. Codex's
executable check allows 5 s for each `--version` and `xattr` call, because it blocks the
whole bridge while it runs. OpenCode's catalog wait ends after 10 s, because an empty
answer is also how OpenCode says that no default model exists.

For Copilot, Antigravity and Grok the adapter writes a receipt request immediately after
each prompt. Its answer proves the CLI read past the prompt. Only that answer or the
prompt's own response acknowledges delivery. A refusal is such a response: the job fails with
its reason, not as `delivery_unknown`. A session update never does, because setup
and earlier work can still send one after the prompt is written. ACP has no native turn id:
its JSON-RPC prompt id is retained as `nativeRefs.promptRequestId`. Retryable provider
errors remain progress. Usage uses `lib/usage.mjs`'s shared counters and optional
model/cost fields; absent usage is never invented as zero.

Each job gets its own supervisor: `spawn`, `recordDescendant`, `census`,
`terminate` and `verifyGone`. It records pid/pgid and samples descendants every 2 s.
A command pid that OpenCode reports brings that sample forward. The process is
adopted when the listing shows it as a descendant of one the job owns, and never
because of its number. If the process has exited, its number still names the group it
led (below). Codex reports no pid, and the sample finds its commands.
A `ps` that fails or exceeds its 1 s cap while recording a reported pid is noted
as `censusError`, as the periodic census notes its own, and never ends the job.
Before 2026-11-18 such a failure failed three healthy Codex jobs as `ProviderLost`.
A zombie, which `ps` lists with state `Z`, has exited: it is no survivor and owns no job.
Linux lists `Zl` for a process that lost only its first thread; its other threads run, so it is alive.
The start and the close cannot go on without a listing, so each step that needs
one asks up to five times. The first census reads the root's birth identity and
its descendants from the same listing. Five misses fail the start after 5 s, well
inside its 60 s bound; a close or bridge loss stops the asking. Cleanup then asks
again and can still identify the root and its descendants. If it cannot, it kills
the root through its child handle and reports `cleanup_unverified` with the `ps`
error, about 10 s after the spawn. Before 2026-12-23 one missed listing failed
the start, and one missed during the close could leave the tree running.
Once a parent has exited, ancestry no longer finds what it left. Each listing then
adopts by group, but nothing older than the root. The root's own group counts once the
root has exited. A CLI starts a command in a group of its own (measured on all but
Antigravity), so the record also keeps, as `groups`, the groups of the job's living
processes. They count while the CLI runs too. A listing that shows another process at the root's pid means that the group died
and its number was reused. The record then drops the group number for good, so the
watcher and recovery adopt nothing by it either. A command's group is dropped the same
way, and also when a listing shows it empty. A listing never drops a group that was
recorded while it ran, because it can be too old to show it. If no listing ever
named the root, the second before the spawn stands in for its birth. Adopted
processes are signalled by pid, not by group, and verified like any recorded
process. The cleanup watcher does the same from the saved record when the root it
names is missing from the listing, and adds what it finds to that record.
Recovery applies the same rule to a saved record, but signals nothing and saves
nothing about a survivor: a living helper in one of these groups means the tree is not gone.
Neither the watcher nor recovery verifies the tree of a root that was never named: a pid
without a birth time cannot be told from a later process with the same number.
Recovery runs at bridge start and before a follow-up whose previous job is not closed.
It asks up to five times when the listing fails, which adds at most about 5 s to
that send, and does not ask again when it shows a survivor.
The bridge or watcher that runs the job can write to its record during that listing. So
recovery reads the record again afterwards. If the processes or the owner changed, it
checks the new record, three checks at most, and then leaves the job alone.
A job without a saved result belongs to the process that writes it. Each census records
the process that took it as the owner, by pid and birth: the bridge from the listing
that names the root, then the cleanup watcher from its first one. Recovery writes
nothing while another living process owns the job, because the tree can be gone
while that owner still reads the transcript. When the owner is gone or this same process,
or the record is from a release that named none, a gone tree is enough. A saved result
needs no owner. Between a handoff and the watcher's first listing recovery can write the
result once the tree is gone; it has the outcome and text the watcher would write.
One rule, `isClosed` in `records.mjs`, decides for status, recovery and a new job whether
the last one is over: its result is saved, and its processes were verified gone, in the
result or on the job record. A tree verified gone before a bridge loss therefore counts
even when the watcher could list nothing. A gone tree without a result is not enough,
because the process that ended it is still saving the answer.
A previous job that is not closed after that check refuses the send
with `previous_job_unverified`. Recovery keeps a saved result as it was, so its detail
stays `cleanup_unverified`; without one it writes and publishes a `bridge_loss` result.
Closure attempts native interrupt
and protocol close with bounded waits, then SIGTERM to the group and recorded
pids, SIGKILL to survivors after 2 s, and absence verification by pid plus birth
identity. The cleanup target is at most 5 s on an awake machine after the close
decision, plus up to 1 s for each missed listing. A signal acknowledgement
alone is never proof of exit.

## State

All hosts share `${XDG_CONFIG_HOME:-$HOME/.config}/agent-companion/settings.json`,
or `$AGENT_COMPANION_HOME/settings.json` with the override set. `lib/state.mjs`
stores the companion and per-companion model and effort there. Environment overrides
apply to companion and model.
Settings writes atomically replace the private file. Unreadable or invalid settings
produce a warning and block updates.
`companion-checks.json` sits beside it: the readiness evidence saved by setup, doctor and `--list-companions`.
Every host's catalog and status read it without probing. A saved “not installed” verdict
becomes “not checked” once the binary resolves. The catalog also reports whether a job
completed and when.

`AGENT_COMPANION_HOME` overrides the state home. Otherwise each host keeps
records under `agent-companion/` in its config directory. The defaults are
`~/.claude`, `~/.codex`, `~/.config/opencode` and `~/.copilot` for Claude, Codex, OpenCode
and Copilot. Codex, OpenCode and Copilot honor `CODEX_HOME`, `XDG_CONFIG_HOME`
and `COPILOT_HOME` respectively when the bridge receives them.

| Path | Meaning |
| --- | --- |
| `threads/<thread>.json` | `thread`, `companion`, latest `jobId`, lead (`host`, `session`, optional agent id), title, canonical cwd, model/effort overrides, native history and generation. The title defaults to the first task line. |
| `jobs/<id>.json` | `thread`, `jobId`, `companion`, task, interventions, turns, native references, snapshots, process identities with the owner's, progress and writer authority. |
| `results/<id>.json` | `thread`, `jobId`, `companion`, immutable answer, outcome, usage, work summary and cleanup evidence. |
| `reads/<thread>.json` | Last fully read job id and generation. A separate cursor under the thread lock survives controller rewrites of the thread record. |
| `locks/<thread>.lock` | Exclusive lock for thread mutations. A second writer waits up to 200 ms for a live holder. A stale lock then fails closed with `RECORD_BUSY`. A bridge killed inside a write leaves one. Nothing removes it: every later send on that thread is refused, its last job is never settled, and a starting bridge passes over the thread and names it as `locked` in its `startup.results` line. Until 2027-01-01 that bridge ended at its start instead, once the job's processes were gone. Deleting the file frees the thread. |
| `inbox/<id>/<requestId>.json`, `<requestId>.outcome.json` | User input and its outcome. Closing the job removes its inbox. |
| `intervention-notices/<id>.json` | User intervention ids already reported by waits. |
| `results/<id>.json.delivery` | Exclusive receipt containing `tool` or `hook`, installed by the first claimant. |
| `runtime/news/<session>` | Empty marker that prompts the hook to check for results. Unsafe session names are encoded. |
| `runtime/sessions/<socket-hash>.json` | Claude's current socket path, session id and registration time. The token stays in the environment. |
| `runtime/agent-bridge.log` | Bridge log, including each `bridge.startup`. |

When a job finishes, `delivery.mjs` marks its lead's session as having news.
Unless a live wait already covers that job, the finishing bridge attempts a
wake. Claude writes to its current session's inbox socket. Codex runs
`codex queue --thread <id> --message <notice>` for a root conversation. OpenCode posts a session prompt and Copilot queues a
message through the joined extension. The notice gives the thread, job, companion, status and read reference. Sending it
does not claim delivery. The send acknowledgement's `delivery` field describes
the available adapter and names `companion_wait` as fallback.

Claude and Codex call `hooks/hook.sh` on SessionStart, UserPromptSubmit and PostToolUse.
On ordinary prompt and post-tool events with a recognizable session id and no
news marker, the shell exits without starting a process. Otherwise
`hooks/hook.mjs` checks the lead's unclaimed results. The wake itself fires
UserPromptSubmit, so the hook can deliver the answer in that turn. It includes
up to 4,000 characters per result and reserves room for references in a batch.

The hook and a terminal send, wait or cancel race for one receipt. A hook win
makes later terminal calls return a read reference and `meta.delivered_by` of
`hook`. A tool win suppresses the hook, and repeat calls can still read the
answer. An aborted tool call leaves the receipt available. Terminal tools
return two text blocks: the answer (up to 8,000 characters) or reference, then
JSON metadata. Status observes. Only `companion_read` advances the paging cursor
used for the thread listing's unread count.

`onboard.mjs --companion <companion> --model <id|inherit> --set-default` saves or
clears that companion's model default after the companion passes readiness/smoke
checks, or after an explicit readiness deferral with `--no-companion-check`. A failed smoke still blocks the save.
`--plan` leaves defaults untouched. The launcher passes `--set-default` for guided setup.
When the script runs directly, picking a companion at the prompt also saves the choice.
`setup.sh --model` saves the shared choice once after the selected hosts finish. Codex does
not forward shell model env knobs to the bridge; pin its model with a saved default.

Record writes are atomic and private, with thread-generation and writer
fences. A native terminal outcome is persisted before cleanup; the final immutable
result includes cleanup evidence. Startup reconciliation reads watcher results
or verifies process absence. It never adopts old live work; until absence is
proven, an observing bridge reports `job_not_controlled` and names both ways on: status, which shows the end once it is saved, and a send, which checks the job again. Status does not
reconcile or publish a completion. The bridge log records `job.start`, `job.end` and wake decisions. Each entry carries
`event`, `job`, `thread`, `host`, `transport` and `reason`. Two entries of a start count jobs instead of naming them, because every
start meets the same ones again: `startup.results` says how many saved results the scan looked at and how many of them it left alone, by host and
reason, and one `wake.ineligible` with `jobs` covers a lead with several unread results that startup cannot wake. An open `companion_wait`,
`companion_cancel` or `companion_send` whose answer will carry that job's result suppresses its completion wake
and logs `wake.skipped` with `covered_by_wait`, `covered_by_cancel` or `covered_by_send`. A call the host
abandoned does not count, nor does a send once the companion has taken the task: its answer is the acknowledgement. Successful transport events report the socket write,
queue exit, prompt API return or extension acknowledgement. A watcher failure records a bounded code. On successful cleanup the watcher writes its fenced result. The startup scan restores pending news from stored results. It passes over a result that has a delivery receipt and whose processes are gone,
without reading the job record and without counting it in `found`: of 1,417 saved jobs, 1,101 were such jobs (measured 2026-12-31). A delivered result whose processes
were not proven gone is checked again. OpenCode can also wake an eligible lead for results beyond its read cursor that have no delivery receipt.

The watcher tells no one about its result. A bridge that starts after it has finished finds the
result in the startup scan. A bridge that starts while it still works, as an MCP reconnect does,
looks for the result file once a second for 60 s beside its other work, and announces the result
as the startup scan does: it restores the news, and only OpenCode wakes the lead, from the bridge
in the lead's own directory. A send whose check meets a new `bridge_loss` result announces it
like that of a job that just finished, whoever saved it. Each bridge announces such a job once,
by the first of these two ways. A job that a living bridge still runs is not followed, because
that bridge announces it. After the 60 s the next send or bridge start reconciles the job.

Threads consist of jobs in
generation order with their results and interventions. There is no second event log.

### Job digests and work summaries

`job-digest://<jobId>` is rendered on demand by `lib/digest.mjs` from
job/result records and the companion's own transcript. Resource listing
uses job records. Reads write nothing. The renderer uses the same
turn selection as the work summary, collapses preamble to a count, and caps each
item's output at about 2 KB with a truncation marker and the native path for more.
It presents the request, selected and effective model and effort, status, timestamps,
final or partial answer, work summary and
ordered transcript items; running reads add the in-flight progress line. Missing
or unrecognized transcripts are explicit. Terminal metadata includes `work_summary` and `digest_uri`.

The controller starts a bounded worktree snapshot alongside runtime startup and
awaits it before delivery. It copies the worktree index and rounds the copy’s modification time
down to the original index second so Git rechecks same-size files at the timestamp boundary.
It stages changes in the temporary index and writes a tree. The real index, HEAD, refs
and working files stay intact. Loose objects remain for git gc. A snapshot's commands get 5 s together, counted in 100 ms ticks of
the bridge's own loop: while something blocks the loop, a Git that has ended goes unseen, and that time does not count. A Git that hangs is
killed after 5 s, and the summary says `timeout`. After terminating the
provider tree, the controller takes the end snapshot and reads the native transcript.
The summary's commands, edits and errors are that saved history, plus errors the
history omits. The ACP adapter hands those over: Grok's refusal of the background wake
that failed the job, and each Antigravity request the bridge denied that no saved
command shows. The controller adds one: a job cancelled while its companion asked a refused
call again lists that refusal once, as an error of type `retrying`. It did not end the
job. The message comes from the `retry` that `companion_status` showed: the
provider's reason on Codex, OpenCode and Grok, and on Claude only a class such as
`server_error`, with the reason left in its saved history. Copilot reports no `retry`, so
its cancelled job names nothing, and neither does a Codex job cancelled before the fifth refused call, the
first that Codex reports. A retry that had succeeded before the cancel is not listed (2026-12-31,
Claude Code 2.1.358, Codex 0.180.0, OpenCode 2.5.1, Grok 2.0.31, Copilot 1.0.129).
It records a locator after acknowledgement, retrying at terminal if none was found.
Terminal envelopes expose the immutable result's `workSummary` as `meta.work_summary` with empty collections and null values omitted,
including after hook delivery. Commands (20), deduplicated
edits (50), errors (20) and diff files (50) have omitted counts. Each command is cut to 200
characters as a whole, so a heredoc cannot fill the lead's context; the native transcript keeps the full text. Binary diff entries
have `binary: true` and null line counts. The diff includes changes by any writer
between snapshots and excludes ignored files. Read/snapshot failures produce
unavailable sections. Unverified cleanup produces no end snapshot. The bridge-loss
watcher does not compute a summary, so a job lost while its companion asked a refused call again names no
error. `companion_status` showed the retry until the loss.

Codex and OpenCode items are selected by native turn ID. Claude also includes joined input IDs.
Copilot saves every job of a thread in one session, so its items are selected by the job's
time window, from the job's start until its stop is decided (2026-12-23; the whole session
was used before, and one failed job failed every later job on its thread).
Its edits are the `fileEdits` a finished tool reports, whatever the tool's name: an edit
that failed stays a failed tool call, and a patch that failed partway also lists what it
changed. A background command stays open until a read, a stop or Copilot's notice says how
it ended. A subagent's records share the file, marked by `agentId`: its commands, edits and
errors belong to the job, but its text is not the answer and its error does not end the job.

On Claude, Grok, Codex and OpenCode too, an edit that failed is a failed tool call with its
reason, not an edit: the text was not found, the file was missing, the folder was read-only,
or a rule, a hook or a missing approval refused it (2026-12-24, scripted model). A Claude
edit that a `PostToolUse` hook objects to did happen and stays an edit. Antigravity's reader
follows the same rule, inferred from a denied command: no failed edit has been recorded there.
It also keeps an edit that was cancelled, still running or waiting for approval as a tool call.
The summary's edits leave out one that has no result yet, during the job and after it ends
(2026-12-24, synthetic histories). The live view and the digest's transcript still show the
call, marked running or unfinished.

A patch that failed partway also lists what it changed. OpenCode names those files in its
reason, joined by ", ", so a file name that contains ", " is split there and listed wrongly.
Codex records every file the patch named, in no order, and only where it stopped.
It applies files in the patch's order (measured on 0.180.0), so the reader takes that order
from the call that carried the patch. Only the start of a patch's own line names a file: the
same words in an added or context line are file content. A script that builds the file names, or
joins the patch from several strings, leaves no order;
the failed call then says that the record does not tell which files changed. Codex writes no
`FileChange` record for a patch it refused before starting, such as a write outside the
workspace. The refusal is only in the call's output.

A moved file is the new path added and the old one deleted, as on Copilot. Codex records an
update of the old path with a `move_path`. OpenCode lists the new path, and the reader takes
the old one from the patch text, which a failed patch has too. A move that could not remove the old file lists only the new one.
Neither record says whether the new path already existed.

A shell call that never started is a failed tool call, not a command: bad arguments, or on
OpenCode a missing folder. OpenCode's part then has an error and no metadata. Codex writes
such a refusal, and one of an unknown tool, session or image, only as the call's output. For a missing folder
Codex records a failed command with exit code -1, and the reader keeps it as one.

Grok selects the job's time window from
`$GROK_HOME/agent-host/sessions/<sessionId>/session.sqlite` (`GROK_HOME`
defaults to `~/.grok`). This includes parent wake answers. Grok's synthetic
wake prompts are transcript preamble. A subagent has a session of its own there. The result
of the call that started it names it, and
`agent-host/projects/<folder>/agent-transcripts/<sessionId>/subagents/` lists it, also when it
was cancelled (2.0.31, 2026-12-31). Only that call says why a subagent failed, so the reader
takes the error from there.

Antigravity selects items from job start through finish (through the latest read for a running job). Its live view, work summary and digest read
`~/.gemini/antigravity-cli/conversations/<sessionId>.db`, a SQLite database
keyed by `cascade_id` with protobuf step payloads. Step 14 is user input, 15 a
planner response, 132 any tool, 17 an error and 101 a system message. Status 2
means running, 3 done, 6 cancelled, 7 failed, 8 generating and 9 waiting for
approval. A subagent has its own database, named by an id that the parent lists in
`brain/<sessionId>/.system_generated/subagents/`. The reader adds its tool calls and
errors after the call that started it (1.6.2, 2026-12-23). Its text is not the answer and
its error does not end the job. One whose database cannot be read is an unrecognized record.
A subagent that another subagent started is not read.

For any companion, a native error marked as ending the turn changes a completed
outcome to `failed` with cause `companion_error` and the native error type and
message. On agy a corrupt image returned `end_turn` with
`INVALID_ARGUMENT (code 400)` as reply text and a final error step. An error
retried before an answer stays in the work summary and the turn stays completed.
For Copilot and Antigravity only an error that ends the job's last turn counts:
a queued message that is answered after a refused turn completes the job. A later prompt,
reply or error of the companion itself shows that it went on. A shutdown, a notice or a
subagent's work does not. A Copilot error without a message is an unrecognized record.

Claude keeps its own transcripts under `~/.claude/projects` (or
`CLAUDE_CONFIG_DIR/projects`). The bridge stores only the native session id as
`historyId`, not a copy of the transcript; it does not remove native transcripts.
Each subagent has a file below `<sessionId>/subagents/` (2.1.358, 2026-12-31).

On Codex each subagent has a rollout of its own below `$CODEX_HOME/sessions`, in the folder of
the day it began. Its first record names the thread that it descends from (`session_id`), and
its turn names the turn of that thread that led to it (`root_turn_id`), which decides the job.
A forked subagent's file starts with a copy of its parent's records, which the reader passes
over (0.180.0, 2026-12-31).

OpenCode saves a subagent as a session of its own in the same database, which names its parent
(`parent_id`). The subagent's report is a `synthetic` message of the parent's session, and the
reader treats it as preamble. A command that ended with OpenCode itself can be saved with the
error `aborted` alone and reads as unfinished (2.5.1, 2026-12-31).

On Claude, Codex, Grok and OpenCode the reader adds a subagent's tool calls and errors to the session's by
time, and those of its own subagents too. Its prompt and text are left out and its error does
not end the job. A subagent that the history names but whose own history is missing is an
unrecognized record. Claude names only one that answered, Codex names one that the job started,
continued or waited for, OpenCode's call names the one it started, and Grok's list has every one.

### Live view

`agent-companion ui` reads all hosts' job records and follows the selected
job's native transcript. The job title comes from the thread. The view writes
user messages and cancels to the inbox and saves defaults through
`bridge-server/ui/defaults.mjs`. In Claude Code, `hooks/mod.ts` lists running
threads above the prompt. `/companion` opens the session's cards. Selecting a
card opens that thread's newest job in the pane.

The terminal view's performance test compares the cost of appending, scrolling, typing, resizing and expanding output at about
500 and 10,000 transcript items. Median append, scroll and keystroke times may
grow by at most a factor of three. Expand and resize times may grow in proportion
to transcript size. After an intentional UI change, regenerate and
review `bridge-server/ui/ui.test.mjs.snapshot` with
`node --test --test-update-snapshots bridge-server/ui/ui.test.mjs`.
[Live view measurements](LIVE_VIEW_PLAN.md#step-2-read-only-terminal-ui)

### Job usage

`lib/usage.mjs` normalizes native counters for stored results, status, terminal
metadata and digests. A missing breakdown stays null. The total uses the native
value when available, otherwise the sum of reported input and output. Input
includes cache reads. A result without counters can omit `usage` or carry
`usage: null`. Cost comes from provider reports. Check actual charges with the provider.

| Companion | Source and scope |
| --- | --- |
| Codex CLI | The difference from the thread's usage before the turn's first model call. A follow-up counts only its new work. A subagent's thread reports its own tokens on the same connection, and the adapter adds them. Usage is `partial` when a subagent is still at work as a turn ends: the job's end stops it without a report. If a queued message keeps the job going, the later turn counts the rest and the mark stays (0.180.0, 2026-12-31). |
| OpenCode | Native turn events and messages supply tokens and cost when reported. OpenCode reports a step's tokens only as the step ends. A cancelled job counts the step that the cancel cut off when that end comes within 400 ms, and is marked `partial` when it does not or when the end names no tokens, as for an answer cut off in the middle. In a git repository OpenCode takes a snapshot first, so the end came 175 to 441 ms after the interrupt there and 5 to 8 ms elsewhere; a command that ignores TERM holds it for 500 ms (2.5.1, 2026-12-31). The steps of a job's subagents count too, from their own events. A job that ends while one works is `partial`. |
| GitHub Copilot CLI | Prompt counters take precedence over the prompt's OTEL span. They are totals of the process, so the adapter subtracts what the connection reported before (1.0.129, 2026-12-31). Streamed `usage_update` measures context occupancy. |
| Google Antigravity | Sum the counters from the job's prompt responses. They leave out a subagent's tokens (1.6.2, 2026-12-23), and later streamed work can lack counters. Either marks usage `partial`. An upstream error can leave usage absent. |
| Grok Build | Prompt counters come from `result._meta.usage`, or from a refused prompt's `error.data.promptUsage`, plus the counters each background wake carries in the `turn_completed` that ends it. The prompt counts a subagent its model waited for (2.0.25, 2026-12-24), but not one that another subagent started or one that was continued (2.0.31, 2026-12-31). Usage is `partial` after either of these, a background subagent, which Grok marks incomplete only while it runs, a refused call, which Grok marks, interrupted background work, or a wake that ended without counters. Grok's own side requests are in no counter and leave no mark. Whether input tokens include cache reads is unverified. |
| Claude Code | Per-turn tokens and fresh-history cost follow the [companion protocol](#companion-matrix). |

## Host budgets

The [Claude 2.1.318 report](../probes/host-qualification/claude/REPORT-2026-11-05.md)
and [Codex 0.166.0 report](../probes/host-qualification/codex/REPORT-2026-11-05.md)
measure a **1320.0 s hard per-call wall on both hosts**, silent or with progress
every 10 s (Claude 132 frames; Codex 131). Claude requested 1980 s and Codex
1800 s. Progress does not extend that wall. The installed settings are Claude
`timeout: 1320000` and Codex `tool_timeout_sec: 1320`; wait defaults to 480 s
and caps at 1200 s, leaving 120 s below the configured wall.

`companion_send` returns after the first acknowledgement and holds the lead's turn until
then. A CLI that hangs in one start step is reported after 60 s plus cleanup. Three steps
that each just pass take up to 180 s, far inside the wall.

Esc, a cancelled wait or a stopped background wait ends the wait alone. The job
continues until its native work ends, a lead or user cancels it, or the bridge
is lost. The lead can end its turn while work runs.

## Negative Results

Things that are **not** true, that a reader of this repo would reasonably assume are.
The measured evidence is in [`RELIABILITY_REMEDIATION.md`](RELIABILITY_REMEDIATION.md)
and the harnesses are in [`probes/`](../probes/README.md). They are listed as negatives
because the cost of re-deriving them is a day each.

The `plan_path`, profile-selection, exec, broker and daemon measurements below
are historical evidence for designs retired on 2026-11-05. They are not current
components or survival guarantees. Implementation-specific entries are labelled;
full measurements remain in [RELIABILITY_REMEDIATION.md](RELIABILITY_REMEDIATION.md).

**Direct lead calls and delivery** ([evidence and versions](THREAD_PLAN.md#evidence))

- **A heartbeat cannot keep an idle OpenCode directory loaded (2026-11-23).**
  The original plan assumed a durable session metadata event reset the timer.
  With a one-minute timeout, repeated metadata PATCHes, session views and a held
  `/api/shell` command all unloaded at 118–120 s alongside the idle control.
  The bridge has no heartbeat. Set the directory timeout and reload OpenCode.
  [OpenCode measurements](OPENCODE_HOST_PLAN.md)
- **OpenCode has no switch that keeps a server out of automations (2.5.1, 2026-12-23).**
  Every server process asks for the role with a lease row, `automation:leader` in the
  database's `kv` table, and the holder runs every saved automation until it exits.
  With the owner's OpenCode closed, or opened during a job, the job's server ran a
  one-time automation and killed it midway; it was recorded as done. The guard drops
  that row in the job's own connection, and the owner's server then ran it to the end
  in all three states. The job wrote the same tables as before. What did not work:
  - `automations: false` for the job marked the owner's overdue automation `disabled`
    and postponed it an hour.
  - A separate `OPENCODE_DB` has none of the owner's logins, which live in that
    database, and they cannot see the job's sessions. A copy has the logins, but a
    login refreshed during the job is saved only in the copy, which can leave the
    owner's own copy dead (read in the source, not measured).
  - A lease held by the bridge also stops the owner's server when it opens.
  - A server plugin loads only after the lease is taken. `serve --stdio` takes it too.
  - A job in the owner's background service would start that service when it is
    closed, leave it running and give up the owned process tree and the job marker.
  - `BUN_OPTIONS` is ignored, because OpenCode's build ends its runtime options with
    `--`. `BUN_INSPECT_PRELOAD` still works.
- **The guard's variable can reach a program that is not the job's server (2026-12-24).**
  The guard deletes the variable, so a command its server starts does not get it. A server
  that ignores the variable, as on Node, keeps it and hands it to every command. A `bun`
  program among them loaded the guard, which dropped the row `automation:leader` from that
  program's own database (reproduced with stand-ins for both, not with OpenCode's Node
  build). Now the guard acts only in a process with the adapter's own `serve` arguments
  and elsewhere only deletes the variable. A test fails when the two files disagree.
- **The doctor's sign-in check starts an OpenCode server too (2.5.1, 2026-12-31).**
  `opencode auth list --standalone --format json` starts `opencode serve --stdio --port 0`.
  That server took the automations lease, started an overdue automation in 5 of 5 runs and
  was stopped with it midway; it was recorded as done. (One saved for a Git folder loaded too
  slowly to start in time.) The doctor now passes the guard, which keeps the variable in that
  one command and acts in its server. In 5 of 5 runs the automation was left alone, and the
  owner's server then ran it. What did not fit:
  - Asking a guarded server of our own. Its first answer listed no connection in 5 of 5 starts
    that had one, and was right 0.1 s later, so the check would need polling of its own. The
    command answered right each time.
  - Counting rows in the database's `credential` table starts no process, but a provider key
    from the environment is a connection too and has no row there.
- **The shared launcher must ignore `AGENT_COMPANION_JOB` (2026-11-23).**
  Codex requires the bridge at startup. Exiting the launcher in a marked Codex
  companion would stop the job. OpenCode skips registration in its plugin, and
  Copilot disables the MCP server in ACP and skips marked hooks and extensions.
  The bridge also refuses delegation from recorded companion sessions.
  [Copilot recursion measurements](COPILOT_HOST_PLAN.md)
- **`--no-experimental` is not per process (2026-12-03).** A Copilot companion
  job must not load the host plugin's extension, or its session never opens.
  Turning experimental mode off for the job with the flag looked right, but
  Copilot 1.0.119 saves the flag to the profile: `experimental` read true
  before the job and false after, and the host lost its wake. The job's
  environment sets `COPILOT_PLUGIN_DIR_ONLY=true`, which hides installed
  plugins from that process and writes nothing.
- **The main conversation can call the bridge itself (2026-11-22).** Claude
  Code 2.1.330 supplied a session id without an agent id. A 150-second OpenCode
  job returned to that lead and all owned processes exited. On Codex CLI
  0.171.0 the root supplied equal thread and session ids with source `user`.
- **A plain socket line cannot start a Claude turn (2026-11-22).** The bridge
  inherits the session's socket and token. After a line of JSON containing
  `type: "auth"` and the token, only the JSON user line
  `{"type":"user","message":{"role":"user","content":"…"}}` woke the idle
  lead. Plain text started no turn, with or without authentication.
- **The socket sender matters (2026-11-22).** In bypass-permissions mode a
  post from the session's MCP child arrived. An unrelated process with the
  same token was held for approval. The bridge posts from its own process.
- **A wake can arrive while Claude is busy (2026-11-22).** A socket post was
  delivered inside the current turn 0.2 s after a 25 s tool call returned.
  Two back-to-back posts produced two turns. A wake attempt cannot serve as
  proof the answer was read.
- **A Claude socket survives `/clear` (2026-11-22).** SessionEnd and
  SessionStart changed the session id but kept the socket and bridge process.
  An unchecked post landed in the new conversation. The adapter checks the
  current registration again after connecting. Old jobs continue and remain
  on the companion page, outside the new lead's listing.
- **Compaction preserves identity (2026-11-22).** Claude fired SessionStart
  with source `compact` and the same session id. The lead can list its threads
  again without rebinding them.
- **The wake runs the result hook (2026-11-22).** Both Claude's socket user
  message and Codex's queued user message fired UserPromptSubmit. A short
  notice can therefore bring the stored answer into the same turn.
- **Cancelling a wait is a tool cancellation (2026-11-22).** Claude sent
  `notifications/cancelled` for Esc during a foreground wait and for TaskStop
  on a background wait. Cancelling either wait must leave the job running.
- **Hook and tool output have different budgets (2026-11-22).** Claude showed
  30.9k characters inline. It saved 71.8k and 307k to files with matching
  checksums. Its documented hook context limit was 10,000 characters. Hook
  excerpts use 4,000 per answer and share a bounded batch.
- **A mod matcher can keep a Claude wait in the foreground.** The 2026-11-22
  probe saw a direct wait move to the background at 120 s and wake the idle
  lead at completion. Claude's mod API types specify that any tool a mod hook
  can match loses that behavior. The mod matches only `companion_send`.
- **Codex needs an explicit wake (2026-11-22).** A root tool call blocked the
  turn and a background shell exit started no turn. `codex queue` woke an idle
  root at once, or started a new turn after a busy one. Two queues gave two
  turns. The adapter addresses the lead's thread id.
- **Codex can silently cut tool output (2026-11-22).** Of 71.8k characters,
  a model unknown to Codex saw about 12k, with the middle replaced and no
  recovery file. A tool output limit of 40,000 tokens delivered the whole
  sample. The default `companion_read` page is 8,000 characters.
- **Adding `structuredContent` hides the answer.** The Codex source read
  recorded on 2026-11-22 showed that `structuredContent` replaces the text
  the model reads. Terminal results use text blocks only, including metadata.
- **The lead can end its turn (2026-11-22).** A Stop hook could hold the turn
  for 12 minutes and continue it. The direct wake probes also reached idle
  leads after 65 minutes. Keep the Stop hook out of delivery and let the user
  and lead continue while the job runs.
- **A Codex window does not own the bridge (2026-11-23).** By default a
  managed daemon per Codex home runs conversations. Each conversation has its
  own bridge. Multiple windows use the same daemon. Codex's MCP environment
  also omitted the host's relocated `CODEX_HOME` on 0.171.0, so the queue
  command cannot wake a lead in that home.
- **Leaving Codex does not unload the conversation immediately (2026-11-23).**
  After `/new` or `/quit`, queueing to the old conversation started a turn
  unseen, including its prompt hook. Once idle without subscribers for
  `thread_unload_delay_secs` (default 60), Codex closed its bridge. A
  still-running job ended in bridge loss 62 s after `/new`. Leaving did not
  stop a running turn, and a wake restarted the delay (quit at 0 s, wake at
  53 s, unload at 113 s). The old threads remain on the companion page.
- **The wake into a left Codex conversation has no gate (2026-11-23).**
  Status, read state, `canAcceptDirectInput`, the loaded list, files, locks
  and the daemon log were the same for a watched and a left conversation, and
  Codex has no subscriber API. A blocking prompt hook works but loses the wake
  for a watching user too. `setup.sh --codex-unload-delay` changes the window
  instead. The daemon reads the key at start; an override on `thread/resume`
  of a loaded conversation was ignored. At 0 the conversation unloaded 1.3 s
  after `/new` and its job stopped at 1.8 s.
- **The Codex bridge is a required MCP server (2026-11-23).** As an optional
  server, a prompt given at launch on a cold daemon, or in an in-process
  window, reached the model without the bridge's tools: Codex logged "omitting
  pending optional MCP server" and the bridge answered 145 ms later. A warm
  daemon reused its cached tool catalog. With `required: true` the first
  request carried all six tools. A bridge that cannot start then fails
  `thread/start`, so Codex does not open; `-c` cannot disable a plugin, but
  `enabled = false` in `config.toml` can.
- **Codex subagents skip SessionStart (2026-11-23).** Each had its own MCP
  server. Its hooks carried the root session id and its own thread id as
  `agent_id`. Subagent leads own separate threads and use `companion_wait`.

**Antigravity ACP (measured 2026-11-22 on agy 1.5.13, macOS)**

- **Answering permission requests cannot keep a run unattended.** In the
  default session mode a subagent waited for tool approval, but its
  `session/request_permission` never reached the client. The bridge's default
  policy, `all`, launches `agy acp --dangerously-skip-permissions`. With `edit`
  or `none`, the bridge answers the parent's requests with `allow` or `deny`.
  A denied call ends the turn with no reply text. Diagnostics mark both
  policies unready for unattended work because a child can wait indefinitely.
  On 1.6.2 the child's request does arrive; see the next section.
- **`end_turn` can arrive while work is running.** A command that outlasted
  its model-chosen `WaitMsBeforeAsync` (3–10 s) went to the background. A
  subagent launch did the same. The prompt returned a placeholder, then the
  real answer streamed later with no prompt open and no response frame.
  The model can instead poll the command inside the prompt and end normally
  with full usage (measured at the default thinking level).
  At `end_turn`, check for a command still running, a background task still
  running, or a subagent that has not reported back. If any remain, keep the
  turn open. Otherwise end normally.
  A non-daemon `execute` call stays open until completed, failed or cancelled.
  A native subagent stays open until its report appears in the parent's
  messages directory or its record is marked killed. A child can still be
  `ALIVE` after reporting. Neither an `IsDaemon` command nor a pending
  `ask_question` holds the turn. Once nothing is open, a `usage_update` with
  no subsequent tool call ends the turn after 3 s of quiet. A reply that ends
  as text with no usage update, as an upstream error does, ends the turn after
  120 s of quiet. Silence with no reply text never ends it: the companion may be
  retrying upstream. Interrupt sends `session/cancel` and ends the turn. The
  CLI killed the command without a reply.
- **A successful `session/load` can open an empty session.** A fresh process
  replayed known history before answering the load. An unknown id also
  succeeded, with zero replayed updates. The adapter requires a replayed user
  message for the requested id before the response or returns `HistoryUnavailable`.
  Other updates prove nothing: Copilot 1.0.129 (2026-12-23) replayed a title, and
  a saved error as agent text, from sessions that never saved the first task.
  `session/resume` worked but replayed nothing. The bridge uses `session/load`.
- **The first session update cannot prove prompt delivery.** Setup updates can
  cross the prompt write. The wire then stayed silent until first model output,
  normally 2–4 s, or 70 s while Google retried "No capacity available". After
  each prompt the adapter writes `_agent_companion/received`. The CLI answered
  "Method not found" immediately while the prompt ran, proving it read past
  the prompt. Since 2026-12-24 no update acknowledges; see the next section.

**Antigravity ACP (measured 2026-12-23 on agy 1.6.2, macOS)**

- **The hold after `end_turn` looks unnecessary, and is not.** 1.6.2 kept the one
  prompt open for a command that outlasted `WaitMsBeforeAsync` and for a working
  subagent, and answered with the prompt's usage. 1.5.13 answered `end_turn` early
  in both cases. The bridge does not refuse older versions, so the hold stays.
- **A denied child never reports, so waiting for its report never ends.** A
  subagent's permission request now reaches the bridge under the parent's session
  id. Only its call id names it: `<child conversation id>:call_…`. The parent's own
  ids have no prefix. After the bridge's `deny` the call failed and the parent's
  prompt answered `end_turn` 4 ms later. The child's file stayed
  `SUBAGENT_STATE_ALIVE` with no report, and the job waited until it was cancelled.
  agy cancelled that child alone: it saved a `system` notice naming it, not the
  notice a `session/cancel` leaves for all children. So a denial drops the child it
  names, and another child is still waited for. The companion's own denial, whose id
  has no prefix, ends the hold for all of them. A
  denial that leaves nothing open ends a wait at once, because no answer follows one.
- **A denial ends one agent's turn, not the prompt (2026-12-24).** The prompt
  answered 4 ms after the denial only when nothing else in the session was working.
  With a second child still writing files, it stayed open, that child finished and
  the parent answered after 60 s. With the companion's own call denied while a child
  worked, it stayed open for 33 s until the child had finished, then answered
  `end_turn` with no reply text: the companion's turn was over and nobody read the
  child's report. A child's own child sends its request under its own id, which is no
  child of the session. There the prompt ended 4 ms after the denial, and the direct
  child stayed `ALIVE` without a report, so only the rule for a denial that names no
  child ended the job. Nothing says which child that was, so the rule drops each child
  there was at the denial, and a child started later is waited for (2026-12-30). Its result named the request as a `permission_denied` error.
- **`ALIVE` is not evidence of work.** The child's file also stayed `ALIVE` after
  `session/cancel` and after the process exited. Reading it on a later job would
  hold that job forever. Only children that appear after the prompt is sent count.
- **The result names what the bridge denied.** A saved command shows its refusal in
  `commands`. Any other denied request, or a child's command that was not saved in
  time, is listed in `errors` as `permission_denied` with its kind and title.
- **A setup update acknowledged every job's prompt.** `config_option_update` came
  0 to 7 ms after the prompt on 9 of 9, before the receipt's answer (4 to 88 ms).
  `available_commands_update`, `usage_update` with `used: 0` and, on a loaded
  session, the saved title as `session_info_update` also crossed it.
  **Superseded 2026-12-24:** a list of those four kinds was not enough. In review, with
  synthetic frames, the end of an interrupted turn's background command acknowledged the
  next prompt, and text from the running prompt acknowledged a steer, before the CLI had
  read either. Now only the receipt's answer or the prompt's own response acknowledges,
  on every ACP companion.
- **A denial can leave a command running, and then nothing ends the wait (2026-12-24).**
  Older versions answer `end_turn` early. If the companion's own call is denied during
  that hold, no answer or usage follows, also not after the command ends. The turn now
  ends when the command does. A denied child is different: its parent still answers. A
  steer starts another reply, which waits for commands and children as usual. That wait
  leaves out a denied child, and the children there were when a child's child was denied. Found in review with synthetic frames.

**Grok wakes (measured 2026-12-24 on 2.0.25 and 2026-12-30 on 2.0.31, scripted loopback model)**

- **Two seconds of quiet does not mean that no wake is coming.** `task_completed` carries
  `will_wake`. When it was `true` and no prompt ran, a wake followed 54 of 54 times,
  7 to 93 ms later. But nothing bounds that gap, and past the 2 s settling delay the job
  ended without the wake's answer and usage (found in review with synthetic frames). A
  promise now holds the job with no deadline.
- **A promise during a prompt or a wake can have no wake of its own, and the wire says why.**
  8 of 15 had none on 2.0.25. 1.4.0 therefore held the job only for a promise made while no
  prompt ran, and the first wake ended that hold for every command. A later wake was then
  lost if it started more than 2 s after the turn before it. In 102 promises over 119
  captures each one ended in a visible way: its own wake, a wake whose text names
  it with others, a `TaskOutput` result because the model awaited it, or a cancel. Reading
  the output file, polling the command while it ran and killing it all left the wake in place.
  The bridge now holds the job for each command until one of these is seen.
- **A wake's `prompt_id` does not name its command.** After a monitor match and the end of a
  second command in one prompt, the wake's id named the monitored command, which still ran,
  and its text reported the second. The wake for the monitored command's end then carried the
  second one's id. The text was right both times: `Background task "<shell id>" completed`,
  where the shell id is the name of `output_file`. The bridge reads the text. A Grok that words it differently would
  hold a job until a cancel, and the `background` scenario of the live upgrade check
  fails on that.
- **Nothing else names a coming wake.** `entries` in `_x.ai/queue/changed` listed only the
  bridge's own prompt, queued behind a wake. A subagent's `subagent_finished` said
  `will_wake: false` 7 of 7 times, also when its wake came after it.
- **A wake can start before its promise.** 1.0.98 sent the queue change first. The wake's
  text comes after both and ends the hold.

**Historical measurements of caller silence (2026-11-19, Claude Code 2.1.328, codex-cli 0.170.0)**

- **A quiet owner is not a gone owner.** The retired 120 s timer closed a
  job whose subagent made no bridge call for 120 s. With
  `CLAUDE_CODE_RETRY_WATCHDOG=1`, a Claude subagent waiting out a network outage
  stays alive for hours with no call open. Through an outage proxy the default
  gave up after ~3 min (10 retries, backoff capped near 35 s) with
  `ERR_PROXY_TUNNEL`; the watchdog survived 8 min and answered 23 s after the
  network returned. Live gaps between bridge calls were median 2.2 s, p99
  14.2 s, max 14 s (448 gaps), with no `owner_lease_expired` in 300 executions,
  so the timer could only misfire on a healthy owner or catch a stop no host
  signalled. A gap between calls cannot establish that work stopped.
- **Transcript growth is not a cross-host liveness signal.** A Claude subagent
  writes an `api-request` record per retry attempt to its own transcript, but a
  Codex rollout stayed silent for a whole 7.7 min outage (`codex exec`), so
  renewing on growth would protect one host only.

**Codex effort selection (2026-11-12, codex-cli 0.167.1)**

- **`model/list` is not the custom provider's catalog.** With local Ollama 0.40.16
  and `gpt-oss:20b`, app-server reported `modelProvider: ollama-proxy` and confirmed
  requested effort, but `model/list` contained only OpenAI models. Rejecting every
  unlisted model blocks valid custom providers. The bridge retains catalog checks
  where available; levels are unverified for models outside Codex's catalog.
  A recording proxy measured `reasoning.effort: low` on `/v1/responses`.

- **Accepted effort does not mean valid effort.** Codex accepted both `bogus` and
  a level unsupported by the selected model. The bridge checks the model that
  will run against the paginated `model/list`; `isDefault` is the catalog default,
  not the user's configured or remembered model.
- **Resume config persists without a turn.** On 0.167.1, `thread/resume` with
  `config.model_reasoning_effort: 'high'`, followed by close without a turn, made
  a new app-server's plain resume report `high`. Deferring the bridge's stored
  override cannot undo that provider write. Before sending resume config, the
  bridge validates effort for the explicit model override, or reads the saved
  model with `thread/read { threadId }`. That read returns `thread.model` and
  `thread.reasoningEffort` with status `notLoaded` without loading or changing
  the thread. Unsupported effort on listed models is refused before `thread/resume`;
  unlisted models rely on confirmation and later backend validation.
- **`turn/start effort` has no response confirmation.** It changes the turn and
  subsequent turns, but the earlier thread response still reports its old value.
  `config.model_reasoning_effort` on `thread/start` and `thread/resume` both applies
  the override and reports it as `reasoningEffort`. The bridge uses that path and
  checks the reported value before delivery. This catches an ignored or renamed
  key that the free-form config schema cannot pin. Inheritance sends no config key.

**Other companion effort findings (2026-11-12, zero-token measurements)**

- **OpenCode 2.2.7 effort is a model variant.** `/api/model?directory=<cwd>`
  advertised variants for 23 of 38 models; their level sets differ. Variant ids
  equalled `settings.reasoningEffort` in this measurement, but the bridge also
  handles aliases. Select the advertised variant and verify the session's report.
  Pre-turn persistence was not measured; validate before the session model POST.
- **Antigravity 1.1.1 effort lives in the model id.** The model option advertises
  `gemini-3.8-flash-high`, `-medium` and `-low`, with no separate effort option.
  `session/load` forgets the selected model. Reapply after load, validating the
  family and level before any config-option write. Pre-turn durability was not
  measured; the ordering protects native history if the write persists.
  **Superseded 2026-11-22:** agy 1.5.13 offers a separate `thought_level`
  option. The adapter no longer derives effort from a model id suffix.
- **Copilot's CLI enum is not its model's effort support (1.0.109, 2026-11-12).**
  Local Ollama BYOK bypassed the account's GitHub-hosted `session/new` 403. The
  session advertised thought levels `low|medium|high|xhigh|max`. Both spawn
  `--reasoning-effort none` and `session/set_config_option` with `none` silently
  reported `medium`; neither returned an error. The bridge now validates offered
  values before writing and confirms `currentValue`. The proxy measured
  `reasoning_effort: low` on `/v1/chat/completions`. GitHub-hosted qualification
  remains blocked by 403; BYOK evidence does not qualify that backend.

**Claude companion findings (2026-11-09, Claude Code 2.1.319)**

These operator-run protocol measurements do not qualify installed delegation
on either host. Step 4 will publish the companion qualification report.

- **Init-before-input does not exist.** A fresh process held silent for eight
  seconds until the first user line. The following `system/init` confirms
  identity and delivery; the replayed user message arrives with the first model
  response and can be delayed by the API. Init may repeat each turn.
- **`--bare` is not the right headless flag here.** It skips OAuth/keychain.
  The adapter leaves it out to preserve the user's own login and configuration.
- **An empty `permission_denials` does not prove the recursion guard missed.**
  `Agent(agent-companion)` was refused in the tool result while that field stayed
  empty; the agent also remained listed in init. Verify the tool result.
- **Resumed `total_cost_usd` is not this turn's cost.** It includes the restored
  conversation, as does `modelUsage`. Use `model_usage_since_last_result`, else
  per-turn `result.usage`, which leaves out a subagent's calls. That record also has
  the turn's own cost; without it, report no cost on resumed history.
- **A terminal result is not process exit or necessarily success.** Background
  work kept the measured process alive after a result, and a logged-out result
  had `subtype: success` with `is_error: true`. Disable background tasks, honor
  the error flag, and still close and verify the process tree.

**Codex host environment (2026-11-09)**

- Codex does not pass the parent shell environment to the bridge it launches. In
  the installed-plugin run, `AGENT_COMPANION_CLAUDE_MODEL=haiku` and a relocated
  `CODEX_HOME` were both invisible to the bridge: the companion ran on the account's
  default model and the controller records landed in the real `~/.codex/agent-companion`.
  Only the plugin manifest's own `env` block and the saved state reach the bridge
  on that host.

**Provider-reported pids (2026-11-09)**

- A pid reported by the provider is not proof of a descendant. Codex's
  `commandExecution` item carried `process_id` 1129 for a `node --test` command
  right after the machine's pids wrapped past 99164; pid 1129 was a macOS
  CryptoTokenKit daemon born eleven days earlier. The supervisor adopted it,
  SIGTERM/SIGKILL returned EPERM, cleanup was `cleanup_unverified`, and the
  conversation refused every follow-up as `unknown_job`. The guard was birth
  order (nothing we spawned predates the root); the refusal now has its own
  code, `previous_job_unverified`.
- **Codex's command `processId` is not a pid at all (2026-12-24).** The wrap above was a
  coincidence. In 138 saved Codex sessions on one Mac, 21,349 ids were random numbers
  from about 1,000 to 99,999 and never followed the machine's pid sequence. Birth order
  only refused older processes. Saved results hold four attempts to signal a process of
  another user (EPERM), three on 2026-11-09 and one on 2026-12-18, after the guard. A
  process of the same user would have been stopped without a trace. The Codex adapter no
  longer reports the number, and ancestry decides about every reported pid. Since
  2026-12-31 a reported number whose process has exited also names a group of the job, so
  only an adapter whose provider reports real pids may call `recordDescendant`. OpenCode does.

**Historical Phase 2 host findings (2026-11-05)**

The [Claude report](../probes/host-qualification/claude/REPORT-2026-11-05.md) and
[Codex report](../probes/host-qualification/codex/REPORT-2026-11-05.md) establish:

- A stop during a pending request is attributable; a stop between dispatch and
  wait or between waits gives no cancellation signal. Normal completion gives
  SubagentStop only. Those measurements informed the retired child lifecycle.
- Neither host terminates provider descendants. Claude graceful exit gives
  SIGINT (~235 ms before exit); Codex gives SIGTERM. Parent SIGKILL gives EOF
  without SessionEnd. A surviving sibling connection remains usable.
- Progress does not extend the 1320 s per-call wall; see [Host budgets](#host-budgets).
- `/clear` on Claude 2.1.318 is not a bridge-loss trigger: session id changed
  after 0.5 s, the servers and pending child continued, and inherited session
  environment became stale. Addressability of the old child was not established.
- A headless Claude parent has no TaskOutput. Background-only work was cut off
  when the parent exited about ten minutes later; foreground children were used
  for long-call measurements.
- Same-child resume after stop works. Claude completed-child resume requires
  session persistence. Busy-child messages are queued until wait returns
  (Claude measured 39.6 s and 40.1 s delays for 40 s waits).
- In the retired design, gaps between Claude calls were typically 1.5–7 s to first wait and 2–6 s
  between waits, with maxima of 18.5 s and 20 s respectively; 119–126 s gaps
  were deliberately held. Compaction/suspend and remaining TUI cases require
  operator qualification; the unattended `/compact` command was not evidenced.

These passive fixtures establish host signals, not the shipped cleanup implementation.

- **Historical test timing is not current runtime qualification.** The former
  fake-OpenCode-CLI test in `bridge-server/server.test.mjs` had a 5 s poll budget;
  it failed under full-suite concurrency and passed in about 0.6 s alone. The
  CLI runtime has been retired; preserve that observation as test history.

**Transport and process lifetime**

- **One `ps` past its cap does not mean the machine cannot list processes
  (2026-12-23).** Under a CPU load test (load average 60 to 130, macOS) three of
  four jobs failed at about 2 s with `cleanup_unverified` and
  `ps timed out after 1000 ms`, before any request was sent. Minutes later, at
  load 62, the same listing took 0.07 to 0.09 s. The stall is not specific to
  `ps`: at load 14, three launches of `/usr/bin/true` within seven seconds took
  1.3 to 2.0 s, and the `ps` started right after each took about 0.1 s. The
  cause is not known. The supervisor keeps the 1 s cap and asks again.
- **A CLI that has not answered in 10 s is not stuck (2026-12-23).** On a Mac with
  15 cores at load average 90 to 106, three Codex CLI 0.180.0 jobs in a row failed at
  the bridge's 10 s start bound: one loading a session, two creating one. Half an hour
  earlier a job had completed. A one-word Codex run timed by hand under that load
  took 21 s. Each failed tree held 16 to 22 processes: the app-server, its MCP servers
  and our own bridge, which Codex waits for. At load 17 to 27 six real Grok Build
  starts failed at the same bound and five passed on a rerun. At load 182 to 211 Grok
  2.0.25 on a scripted provider completed eight runs of eight, but opening the session
  took up to 9.9 s and one whole start 16.4 s. In the 855 Codex jobs on
  record that were acknowledged, the start took 1.6 s at the median and 10.7 s at most.
  Two more Codex follow-ups had failed the same way on 2026-12-17. The bound is now
  60 s per step, about three times that 21 s run. A CLI that never answers still fails,
  with the step and the seconds in the message.
- **A root that exited does not mean its tree is gone (2026-12-23).** With
  `sh -c 'sleep 60 & exit 0'` as the root, cleanup reported `gone: true` with the
  helper alive in 57 of 60 runs on macOS. In 23 the root had exited before the
  first listing was read, so nothing was recorded. In 34 the listing named the root
  before it started the helper, which then had no living parent to be found
  through. After a bridge loss the watcher left the helper of a root that exited
  after the handoff in 20 of 20 runs. All three now adopt the group.
- **A living CLI does not mean its commands left nothing (2026-12-31).** With
  `sleep 5; sleep 320 & echo $!` as the command, the shell's group was on record in
  6 of 6 jobs on each of Claude, Copilot, OpenCode and Grok. The helper started after the
  last listing that showed its shell, so ancestry never found it. It outlived all 24 jobs,
  each reported `gone: true` with no survivor. With the groups on record none of 24 did.
  A shell that returns at once is on record only by chance: its helper outlived 9 of 9
  jobs on Claude, 11 of 11 on Copilot, 7 of 9 on Grok and 6 of 7 on OpenCode. OpenCode
  reports the shell's pid, and with that number kept none of 6 did. Codex stopped the
  helper itself, before the model's next request. The other three name the pid of an
  ordinary command in no event; Copilot's log has it. macOS `ps` prints 0 for every session
  id, and hides the environment of its own programs such as `/bin/sleep`, so neither finds
  the helper.
- **A group signal is no surer than a signal per pid once the root has exited
  (2026-12-23).** With a helper that ignores SIGTERM and starts a process every
  20 ms, one process outlived the group's SIGKILL in 12 of 12 runs on macOS, and
  SIGKILL by pid in 5 of 12 interleaved runs. Both report it as a survivor. The
  cause is not known. Signals by pid cannot reach a process older than the root.
- **Linux `ps` can print a birth one second early.** procps 4.0.4 adds whole
  seconds since boot to a boot time without its fraction (source read 2026-12-23,
  not measured). A root that was never named is therefore dated to the second
  before its spawn, on every platform. On macOS 60 of 60 births read the spawn's
  own second.
- **A gone tree does not mean nobody is finishing the job (2026-12-24).** A close ends
  the tree, then takes the end snapshot and reads the transcript before it saves the
  result. With that snapshot held for 3 s, a second bridge that started meanwhile
  recorded the completed job as `bridge_loss` in 5 of 5 runs (two real bridges, real
  `ps`, a fake Codex). The answer text survived. The work summary did not, and the lead
  was never woken, since the first bridge no longer had a result to report. The writer
  fence did not help: both bridges write as `controller`. With the owner on the record
  the second bridge left the job alone in 10 of 10 runs, five of them with a follow-up
  sent from it, and the lead was woken once.
- **A record after an error does not mean the companion went on (2026-12-24).** An error
  used to end the job only as the last item in the job's time window. Closing Copilot makes
  it save a `session.shutdown`, in one recorded job 8 ms after the stop was decided. With
  the stop 8 ms later that refused job read as completed, with the error as its answer. A
  warning did the same, and so did a system message on Antigravity (synthetic step). Now
  only a later prompt, reply or error of the companion itself counts. Copilot's
  `assistant.turn_end` does not count: it closes a refused turn as well.
- **A coverage report can fail a run whose tests all passed (2026-12-23).** On Node
  26.15.1, `node --test --experimental-test-coverage` exits 1 when one file in its
  coverage folder is empty or cut off. A run of CI's command at a load average of 25
  to 28 ended that way: 1,203 of 1,203 tests passed, "Could not report code coverage
  … coverage file is empty", exit 1. A two-line test beside a planted empty file
  named `coverage-<pid>-<13-digit time>-<n>.json` reproduced the exit. Every Node
  process a test starts inherits `NODE_V8_COVERAGE` and writes such a file as it
  exits, and these suites stop real processes on purpose. Which process left the
  empty file is not known: 32 runs of the four controller suites at a load of 47
  left none. The report had no threshold and gated nothing, so CI runs the tests
  without it.
- **Historical (retired design): Exec's resume limit is not a Codex limit.** App-server `thread/resume` rejoins
  a running turn across bridge death. See
  [`RELIABILITY_REMEDIATION.md` §2](RELIABILITY_REMEDIATION.md#running-thread-recovery--measured-2026-08-10).
- **`detached: true` is not what makes a child survive.** File-backed stdout is;
  the measured 2×2 matrix is
  [`RELIABILITY_REMEDIATION.md` S3](RELIABILITY_REMEDIATION.md#0-host-and-process-constraints).
- **Historical (retired design): No signal reaches a codex child when its bridge dies.** It dies at its next
  stdout write, so pid liveness does not prove recoverability. See
  [`RELIABILITY_REMEDIATION.md` F1](RELIABILITY_REMEDIATION.md#1-incident-and-exec-evidence).
- **Historical (retired design): `codex app-server` over stdio buys no survival by itself.** The detached broker
  owns that lifetime. Both durability tiers are measured in
  [`RELIABILITY_REMEDIATION.md` §2](RELIABILITY_REMEDIATION.md#broker-lifetime-and-routing).
- **Historical (retired design): A present socket is not a live broker.** Only a definitive absent verdict
  authorises unlink; an indeterminate probe must refuse. The measured stale-socket
  case and error classes are in
  [`RELIABILITY_REMEDIATION.md` §2](RELIABILITY_REMEDIATION.md#broker-lifetime-and-routing).
- **`thread not found` does not mean the thread is gone.** Resume before steering
  or interrupting a thread this connection did not start; see
  [`RELIABILITY_REMEDIATION.md` Error taxonomy](RELIABILITY_REMEDIATION.md#error-taxonomy).
- **`turn/start` on a busy thread does not reject.** It can double-dispatch work;
  the adapter checks activity first. See
  [`RELIABILITY_REMEDIATION.md` §2](RELIABILITY_REMEDIATION.md#error-taxonomy).
- **Historical (retired design): A thread being loaded does not mean it is active.** Both reapers need positive
  idle/terminal evidence, not list length. See
  [`RELIABILITY_REMEDIATION.md` §2](RELIABILITY_REMEDIATION.md#broker-lifetime-and-routing).
- **Historical (retired design): An alive broker is not necessarily the installed broker.** A detached
  app-server can keep a deleted Homebrew Caskroom image mapped across
  `brew upgrade codex`. Socket readiness therefore proves transport liveness,
  not executable freshness; version, canonical path and stat identity are
  compared separately before a send.
- **`--code-mode-host` is not a local helper-path override.** In Codex 0.152.x it
  selects a remote HTTP(S)/gRPC endpoint ([source](https://github.com/openai/codex/blob/rust-v0.152.0/codex-rs/app-server/src/code_mode_host.rs#L8-L78)).
  No supported key in the [Codex configuration reference](https://developers.openai.com/codex/config-reference)
  or environment variable redirects a local helper. The
  [local resolver](https://github.com/openai/codex/blob/rust-v0.152.0/codex-rs/install-context/src/lib.rs#L172-L202)
  checks packaged
  resources, the canonical package `bin` directory, then the invoked executable
  directory; selecting a colocated complete Codex/helper pair is the supported
  local mechanism.

**Host budgets and observability**

- **An idle budget is not the only limit.** The older measured stdio default
  was 1800 s; the configured per-call wall now controls the 1200 s wait cap.
  See [Host budgets](#host-budgets) for the newer measurements.
- **Historical documentation snapshot: two Claude Code budget variables** (docs read 2026-09-11; both names are
  present in the 2.1.268 binary; neither has been set or measured on this host).
  `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT` (v2.1.187+, stdio servers included from v2.1.203) is
  the idle window above, in ms: default 1,800,000 for stdio, 300,000 for HTTP/SSE/WebSocket,
  `0` disables the check. It is a host-shell variable, read where `claude` is launched; an
  `env:` entry on the server reaches only the bridge child, like `MCP_TOOL_TIMEOUT`. The
  default is the measured value, so nothing sets it. The documented interaction that does
  matter: from v2.1.203 a per-server `timeout` of at least 1000 ms also floors the idle
  window for that server, so the per-server `timeout: 1320000` is now carried by the
  Claude plugin manifest (Codex: `tool_timeout_sec = 1320`). `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS`
  (v2.1.212+): an MCP call in the **main conversation** still running after 120,000 ms
  becomes a background task and the model receives a task id instead of the result; `0`
  turns it off. The direct wait measurement above confirmed this on 2.1.330.
- **`env: { MCP_TOOL_TIMEOUT }` in agent frontmatter is inert.** The variable reaches the
  bridge child; the host ignores it. The fields that work are a sibling `timeout` (Claude,
  milliseconds) and `tool_timeout_sec` in the Codex plugin manifest (seconds).
- **MCP progress notifications are not a model channel.** The older idle-watchdog measurement showed
  them reaching the spinner; they do not extend the measured per-call wall. The silent/progress control is in
  [`RELIABILITY_REMEDIATION.md` §0](RELIABILITY_REMEDIATION.md#0-host-and-process-constraints).
- **Historical (retired design): A digest is not a salvage artefact on the exec transport.** The answer arrives
  atomically at turn end. App-server `thread/read` salvages messages, not a measured
  tool-activity history. See
  [`RELIABILITY_REMEDIATION.md` F7 and evidence limits](RELIABILITY_REMEDIATION.md#1-incident-and-exec-evidence).
- **Historical (retired design): Protocol completion is not always a task verdict.** Codex can emit
  `turn/completed` after its subordinate command runner failed before any command
  executed. Conversely, many valid conversational turns use zero tools and
  restart recovery has no tool history. The bridge therefore requires a live
  `turn/completed`, zero observed tool calls, and a universal pre-execution
  command blocker; for recovered `thread/read`, it requires an explicit
  named-runner-unavailable message instead. Prose merely quoting such an error
  is not enough.
- **Historical (retired design): `--output-last-message` is not a salvage channel.** Neither it nor the exec
  event stream reliably records an aborted turn; see
  [`RELIABILITY_REMEDIATION.md` F7](RELIABILITY_REMEDIATION.md#1-incident-and-exec-evidence).
- **`setTimeout` counts suspend on macOS, but not Linux.** The measured wake timing
  and libuv clock difference are in
  [`RELIABILITY_REMEDIATION.md` S5 / F9](RELIABILITY_REMEDIATION.md#0-host-and-process-constraints).
- **The host session id does not identify the caller.** It names the *main* session, which
  every subagent in it shares. Companion continuity keyed on it put four reviewers and an
  author, each spawned separately in one Claude session, on a single codex thread; one job
  carried 2.1M input tokens. Measured 2026-10-26:
  - Claude Code 2.1.310 shows the bridge only main's `CLAUDE_CODE_SESSION_ID` in its env, and
    `claudecode/toolUseId` and `progressToken` in `_meta`.
  - Claude Code exposed a subagent's `agent_id` to hooks. It differed per spawn
    and stayed the same across `SendMessage`.
  - On codex-cli 0.164.0 the session id was also shared. Turn metadata's
    `thread_id` distinguished the caller. The bridge now keeps the host's lead
    identity separate from the id it issues for a companion thread.

**Blast radius**

- **A worktree diff does not attribute edits to the companion.** Snapshots use
  git with a temporary index and write loose objects, never the real index, refs
  or working files. Changes from any writer are included. An index hash alone
  does not identify its mutator; see the incident's git-command and stat-cache
  evidence in [`RELIABILITY_REMEDIATION.md` F4](RELIABILITY_REMEDIATION.md#1-incident-and-exec-evidence).
- **Status only observes.** Reading records does not write a result, claim
  delivery or spawn a provider.
  Cleanup signals only recorded process identities for one execution; siblings
  of the same provider have independent process groups and connections.
- **Historical (retired design): "No thread id" does not mean "broadcast".** Read against
  the codex source (rust-v0.150.1, 2026-08-28): codex has three delivery paths, not two — thread
  subscribers, **one connection** (`send_server_notification_to_connection`), and broadcast —
  and five pinned notifications take the middle one: `mcpServer/event/stream/notification`
  (`subscriptionId`), `command/exec/outputDelta` (`processId`), `process/outputDelta` /
  `process/exited` (`processHandle`), `fs/changed` (`watchId`). Through a broker that owns the
  single connection they are addressed to nobody, and "global" would have handed one job's
  process output or hosted-app events to every other job. They have a third routing class,
  `connection`: declined at the handshake via `capabilities.optOutNotificationMethods` (honoured
  per connection; unknown capability fields are ignored — both measured) and dropped with a WARN
  if one arrives anyway. Dormant today — `mcpServer/event/stream/*` is `#[experimental]` and the
  broker never opts in; nothing here calls `command/exec`, `process/*` or `fs/watch` — but the
  owner-key rule is a table (`subscriptionId`, `processId`, `processHandle`, `watchId`), not a
  shape heuristic: `sessionId`, `loginId` and `importId` look identical and codex genuinely
  broadcasts those.
- **Historical (retired design): A superseded broker that never retires is not a reaper bug.** The idle reaper held a
  pre-upgrade broker alive for hours on the machine that ran the test suite, because
  a hook test wrote fixture-session heartbeats into the operator's
  real runtime directory. The reaper counted them as live hosts for 30 minutes
  (2026-08-28). The real-home guard remains in `lib/hosts/` and the hook stub.
- **Auto-accepting an approval defeats the sandbox.** The adapter pins `never`;
  the read-only write experiment is in
  [`RELIABILITY_REMEDIATION.md` §2](RELIABILITY_REMEDIATION.md#sandbox-and-configuration).
- **Historical (retired design): Confining `plan_path` to the plans dir is not a boundary.** The path only reaches the
  companion *inside a prompt*, and every shipped companion reads the whole filesystem on its
  own (Copilot runs `--allow-all-paths`; codex `workspace-write` confines writes, not reads;
  OpenCode is unsandboxed) — and the caller is the subagent, which has `Bash` and copies the
  file in anyway. Measured 2026-08-28: the check cost one bounced dispatch per scratchpad plan
  plus a duplicate under `~/.claude/plans` that the host then edited out of sync with the
  copy the companion reviewed. An explicit `plan_path` is accepted anywhere (still
  absolute, existing, a file, and realpath-canonicalised); the plans dir remains only the
  lookup scope for `plan_path: "latest"`.
- **A codex version bump is not a wire-contract change.** Measured 2026-08-28:
  0.147.0 → 0.150.1 added nine notifications, widened enums and added one required
  `Thread` field without moving routing. The schema, not the version string,
  identifies what changed; the version is provenance only. The current fixture and
  drift policy are in
  [`RELIABILITY_REMEDIATION.md` §2](RELIABILITY_REMEDIATION.md#transport-and-contract).
- **Config inheritance works — do not pin the model.** Omit the key unless a
  request or configuration selects an override; see
  [`RELIABILITY_REMEDIATION.md` §2](RELIABILITY_REMEDIATION.md#sandbox-and-configuration).
- **A companion's yolo flag is not yolo.** Measured 2026-09-11 on Gemini CLI 0.59.0 under
  `--acp`: "Approval mode
  overridden to \"default\" because the current folder is not trusted", after which
  every edit and shell call arrives as a `session/request_permission` request. A
  client that only passes a flag leaves its companion waiting on the first tool; the ACP adapter
  therefore answers the request itself, from the descriptor's policy, whatever any
  flag said.
- **`notifications/initialized` is not ACP.** It is MCP's post-handshake notification.
  Copilot ignores it, but Gemini's SDK answers `-32601 "Method not found"` on stderr
  (measured 2026-09-11). ACP uses `clientCapabilities`, not `capabilities`.
- **Stream occupancy is not per-turn usage.** Copilot CLI 1.0.83's `usage_update`
  reports context occupancy (`used`/`size`). Its native prompt response on 1.0.94
  supplies counters (measured 2026-10-09), which are totals of the process: a later
  prompt reports the earlier ones again (1.0.129, measured 2026-12-31). The descriptor
  reads the difference through `usageFromAcp`, with OTEL `invoke_agent` spans as fallback. Gemini 0.59.0
  reports turn tokens under the response's `_meta.quota.token_count`, not an
  update. Google's agy_acp_server 1.1.1 reports neither: its response is only
  `{stopReason}` and internal usage frames appear on stderr, which the bridge
  does not parse (measured 2026-09-11). Antigravity jobs carried no `usage`.
  **Superseded 2026-11-22:** on agy 1.5.13, `usage_update` reports context
  occupancy. Prompt responses report input, output, cache read, cache write,
  thought and total tokens. The bridge includes cache reads in input.
  Work continuing after `end_turn` has no further prompt
  counters, so the bridge marks usage partial. The corrupt-image turn had no usage.
- **A companion advertising `loadSession: true` does not mean its sessions survive its
  process.** Copilot CLI 1.0.83 advertised it (measured) and its sessions were
  process-local (github/copilot-cli#1767). The bridge disabled cold load for that version.
  It requires both the descriptor's `acp.loadSession` and the CLI's advertisement.
  A fresh Antigravity `agy_acp_server.par` process loaded the id, replayed twelve
  history updates and answered the follow-up from memory.
  **Superseded 2026-11-22:** `agy acp` replays its own saved histories. A load
  with no replay is refused, including a follow-up to an old `.par` conversation.
  **Copilot 1.0.114, measured 2026-11-23:** A fresh process on local Ollama
  replayed the saved session and recalled its code word. The bridge now enables
  cold load for Copilot and requires replay for the requested session.
- **A v2 `initialize` request is answered with `protocolVersion: 1`.** By both agents
  measured (Copilot 1.0.83, Gemini 0.59.0; the spec says an agent answers with the
  latest version it supports), so a client cannot probe for v2 support by asking — and
  the pin can be enforced at the handshake, where refusing costs nothing. Google's
  agy_acp_server 1.1.1 does the opposite: it answers 1 when asked 1 and 2 when asked 2
  (measured 2026-09-11), so a forum report that it "negotiates protocolVersion 2" was
  the client asking for 2. Either way the pin holds at the handshake.
  **Superseded 2026-11-22:** agy 1.5.13 answers version 1 when asked for 1 or 2.
- **Antigravity's CLI and ACP server are different products.** Measured 2026-09-11:
  `agy` has no ACP mode; the registry's `antigravity-acp` launches Google's signed
  `agy_acp_server.par`, which is the second ACP companion. The Gemini CLI comparison
  also depends on distribution and authentication: Homebrew supplied 0.46.0 while
  npm supplied 0.59.0, and consumer “Login with Google” was refused. The distribution,
  authentication and terms evidence belongs in `docs/MVP_TRACKER.md` item 8.
  **Superseded 2026-11-17:** Homebrew `agy` 1.5.9 has an `acp` subcommand, and
  Google's ACP page registers `agy acp` for every client except Android Studio.
  **Superseded 2026-11-22:** the companion now launches Homebrew `agy acp`
  (tracker decision 8). The CLI has its own login and conversation store.
- **A model is not always a spawn flag.** Google's agy_acp_server 1.1.1 takes the model
  as a session config option (`session/set_config_option`, id `model`; `session/set_model`
  answers too) and a `session/load`ed session comes back on the default model (measured
  2026-09-11: set to `gemini-3.8-flash-low`, killed, loaded, `currentValue` back to
  `gemini-3.7-flash-high`). So the descriptor names the request (`acp.setModel`) and the
  adapter sends it after `session/new` and again after `session/load`; an unknown id is
  refused with -32602 naming the available ones and fails the prompt, never a silent
  fallback to the default. On Copilot CLI 1.0.113, passing `--model bogus-model`
  makes `session/new` advertise that id. The bridge starts Copilot without the
  flag and uses the same `acp.setModel` hook. The session refuses unadvertised
  ids with -32602. The bridge checks the returned `currentValue` before delivery.
  **Superseded 2026-11-22:** agy 1.5.13 takes the model and
  effort as separate session options. The bridge reapplies both after a load.
- **A codex role file accepting `mcp_servers` does not mean the child gets it.** The Codex
  subagents docs say a custom agent file may declare `mcp_servers`. Read against rust-v0.153.4
  (2026-09-09): the role parser (`codex-rs/agent-roles/src/agent_role_config.rs`) flattens the
  whole `ConfigToml` into the role file, so `[mcp_servers.x]` is accepted without error — and
  `codex-rs/core/src/agent/role.rs`'s `apply_role_to_config_inner` then copies a closed list
  (developer_instructions, model, reasoning effort/summary/verbosity, personality,
  service_tier, features, skills) and drops `mcp_servers` on the floor. This explained the old role's reliance on plugin registration.
  The lead now calls the plugin's bridge directly.

## Codex Upgrade Incident Evidence (2026-09-02)

Historical evidence for the retired broker design; remediation claims in this
section describe that implementation, not the current controller. Root-caused
from process/file inspection, persisted jobs and upstream Codex source:

- The detached broker outlived its launching terminal with a deleted 0.151.0
  Caskroom image still mapped. Terminal loaded threads kept it alive. Socket
  readiness alone cannot establish executable freshness or turn activity.
- The affected local 0.152.0 payload had no `codex-code-mode-host`. Codex's
  resolver consequently reached its final invoked-directory candidate,
  `/opt/homebrew/bin/codex-code-mode-host`, which Homebrew had not installed.
  There is no local helper-path setting to inject instead.
- Job `codex-mtjptuj4-89gw` persisted `completed` even though its terminal text
  said every command failed before execution and explicitly withheld a review
  verdict. Protocol completion alone cannot establish that a review ran; the
  runtime-blocker classifier requires the specific evidence described above.

Evidence boundaries retained as inference or unknown:

- The configuration `EPERM` is consistent with macOS Files-and-Folders/TCC's
  [responsible-code model](https://developer.apple.com/forums/thread/125438)
  losing its original process context after a detached broker
  outlives the terminal, but the incident's responsible audit token was not
  recoverable. The bridge treats that exact `thread/start` signature as
  recoverable once; it does not claim the OS mechanism was proven.
- The user's controlled A/B established that removing quarantine from the cask
  parent and restarting stopped the Gatekeeper dialog, while changing the helper
  did not. The exact Gatekeeper responsibility/inheritance mechanism remains an
  inference, so quarantine is detected and surfaced rather than rewritten.
  Homebrew 6.0.22 has no `--no-quarantine` option (Homebrew/brew#20755;
  `HOMEBREW_CASK_OPTS` fails on it), so the attribute returns with every
  cask upgrade and the doctor and inspector warnings name the operator's
  `xattr -d` as the remedy (checked 2026-09-11).
- The inspected [0.152.0](https://github.com/openai/codex/releases/tag/rust-v0.152.0)
  and [0.152.1](https://github.com/openai/codex/releases/tag/rust-v0.152.1)
  package archives both contain the helper and use the same lookup
  implementation. Why the historical local
  0.152.0 payload lacked it is not established; 0.152.1 must not be described as
  an upstream helper-lookup fix.
