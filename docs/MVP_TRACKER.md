# MVP Tracker

Last updated: 2026-11-24

The bridge runs one cold companion process per job. Release qualification is
tracked in [Release Readiness](RELEASE_READINESS.md).

## Current State

- **Done (2026-11-23).** The Claude Code and Codex CLI leads call the six bridge
  tools directly. A send with a task and absolute cwd starts a thread. The lead
  uses its id for follow-ups and in-flight interventions.
- A session hook, a host wake or a bounded wait brings the result back.
  `companion_read` pages long answers. Status lists the lead's threads.
  Claude's band and `/companion` pane show the running work. [Thread plan](THREAD_PLAN.md)
- The catalog reports companions, defaults, saved and last-reported model and
  effort, capabilities, cached readiness and the last checked version.
- Defaults (2026-11-18, docs/DEFAULTS_PLAN.md): one shared `settings.json` for all four hosts
  holds the default companion and each companion's model and effort.
  - A new thread uses the lead's explicit choice, then the model env knob,
    then the saved default, then the companion's own configuration; follow-ups
    keep theirs.
  - `agent-companion defaults` and the live view's `d` panel list, validate, save
    and clear them, and show what inherit resolves to.
  - Onboarding and setup still save the companion and model with
    `--companion <companion> --model <id|inherit>`.
  - Copilot's model is selected through the session's model option.
- The bridge sends the lead's task verbatim. Refusals preserve the requested route.
- Claude Code, Codex CLI, OpenCode and Copilot CLI hosts share the same six
  companion options. The
  [companion matrix](ARCHITECTURE.md#companion-matrix) records transport capabilities.
- One controller owns the job's process group and immutable result. Bridge
  loss hands its tree to the cleanup watcher. Native history survives for a
  supported cold follow-up.
- CLI host measurements are recorded in the
  [Claude 2.1.318 report](../probes/host-qualification/claude/REPORT-2026-11-05.md)
  and [Codex 0.166.0 report](../probes/host-qualification/codex/REPORT-2026-11-05.md).
  They establish ownership/signals and the 1320 s per-call wall, not cleanup.

- Step 6 (2026-11-09) closes the first-use feedback on invoker effort selection
  for Claude, launch transparency, silent-thinking activity and companion/cwd
  mismatch remedies. The send and status tools expose these fields. Selected effort survives cold follow-up and bridge-loss results;
  provider-reported effective effort remains separate. No new state files.

- Done — Live-view Step 1 (2026-11-15): native transcript readers for the original five
  companions, work summary on terminal results, and on-demand `agent-digest://`
  rendering without a second transcript copy. Terminal metadata carries the summary and transcript pointer. Copilot in-turn native failures override an apparent ACP
  success; ACP acknowledgements no longer mistake protocol request ids for native
  turn ids.
  Fixture and local suite checks are separate from installed-host qualification.

- Done — transcript location (2026-12-02): `companion_status` for a thread or job
  returns `transcript` (`companion`, `kind`, `path`, `session_id`) for the
  companion's native history, running or finished, or `available: false` with a
  reason. The tool description says so in one line, because Copilot hides server
  instructions. The digest, the controller and status share one lookup.

- Grok Build 1.0.98 (2026-12-02) uses the shared ACP adapter. Cold load replays
  history and keeps model and effort. Queue is the default. Interrupt stops the
  active turn. A second prompt queues, so steer is unavailable.
- Grok Build 2.0.25 (2026-12-19, scripted model) replaced 1.x support. The
  bridge follows its `task_backgrounded` and `task_completed` notices and reads
  its `session.sqlite`. Cold load, interrupt, effort confirmation and the
  background, monitor and subagent wakes were repeated. A signed-in turn was not.

## MVP Limitations

- Codex `/new` and `/quit` leave the old conversation loaded until idle for
  `thread_unload_delay_secs` (60 s by default). A job that finishes then can
  wake it unseen. A job still running when Codex closes the bridge ends in
  bridge loss. The threads stay on the companion page, and resuming the
  conversation delivers unread results. `setup.sh --codex-unload-delay`
  changes the delay (opt-in); Codex offers no way to tell whether a window
  still shows a conversation (openai/codex#58423).
- A native subagent acting as lead gets no wake. Use `companion_wait`.
- Interrupt & Send on OpenCode stops the running turn, not a subagent it started. The
  subagent works on, but no longer holds the job. If the job ends first, the usage is
  `partial`. Sent while the job only waits for the subagent, it stops the subagent
  (2.5.1, 2026-12-31).
- On Codex a bridge that cannot start keeps Codex from opening, because the
  plugin marks it required so a first turn never runs without its tools.
  Rerun `setup.sh --host codex`, or disable the plugin in `config.toml`.
- Claude's inbox wake needs Claude Code 2.1.228 or later and the current
  session's socket and token. On 2026-12-03, Codex 0.173.0 started the bridge without the
  relocated `CODEX_HOME`. The bridge kept its packages and records under `~/.codex`
  and checked the Codex companion's sign-in there. It refused a send as signed out
  although `codex login status` in the relocated home said configured. The wake
  does not reach the lead. Use `companion_wait` there.

- All six companions accept conversation-level effort, and a saved effort
  default applies to a new thread when the lead names none. Codex catalog models, OpenCode, Antigravity and Grok validate
  advertised levels before delivery and verify the reported selection. Levels are
  unverified for models outside Codex's catalog: start/resume confirms the reported
  effort, with vocabulary checked by the backend during the turn. Resume can persist
  an unlisted model's selection before that check. Claude validates its CLI enum.
  Copilot validates the session model's ACP `thought_level` before writing, confirms
  the value, and reports inherited effort. It is now testable via local Ollama BYOK;
  qualification against GitHub-hosted models remains blocked by this account's 403.
  The 2026-11-12 measurements establish backend behavior, not installed-host
  qualification. `probes/free-backends/run.mjs` provides isolated homes and optional
  wire-effort assertions; implementation validation is hermetic, with live execution
  left to the reviewer.

- Copilot loads saved history on follow-up and fails with `history_unavailable`
  if the session replays nothing. Its bridge queue is the default. It supports
  interrupt, and steer on a version that advertises `_session/steering` (built
  2026-12-23 on 1.0.129; Copilot's changelog dates it to 1.0.125). Older versions
  refuse steer, because a second prompt cancels the running turn. GitHub-hosted
  models are unverified. Three measured limits:
  - Copilot can hold the answer to a steer while it starts: 14.9 s behind a slow MCP
    server. The bridge gives up at 10 s and reports the delivery as unknown, though
    Copilot then reads the message. The record says `unanswered`, and `answered` once
    the late answer came and the turn completed.
  - A steer cut off by a cancel or interrupt is recorded `unanswered`. Copilot can
    keep it in the session, and the next prompt's model call then carries it.
  - A steer moves a running command to the background. An interrupt right after it can
    leave that command running, and the next turn waits for it and reports it too.

  Claude Code, Codex, OpenCode and Antigravity default to steer and support queue
  and interrupt.
- A Copilot companion job runs without the person's installed Copilot plugins
  (`COPILOT_PLUGIN_DIR_ONLY=true`). With experimental mode on, Copilot 1.0.119
  does not open an ACP session while any extension is available, and our host
  plugin installs one. 1.0.129 opens it (2026-12-23). A person's own extension
  now loads in the job; one that never joins delays the first turn by 30 s.
- Live bridge check, 2026-11-23 (isolated homes, local Ollama `gpt-oss:20b`, 32k context): Copilot CLI 1.0.114 recalled the code word on the same thread and refused steer with `intervention_unavailable` (reason `capability`). Claude Code 2.1.330 steer joined two messages in one turn. On both companions, queue ran a second turn. Interrupt ended the first turn as `interrupted` and answered in the second.
- OpenCode 1.x is dropped; only the authenticated 2.x HTTP contract is shipped.
- Codex desktop remains unqualified. TUI-only rows require operator actions:
  compaction, UI stop/restart, native close, suspend/wake and clock observation.
  Claude `/clear` preserves the bridge and changes the session id. Compaction
  preserves the id.
- In-flight survival across bridge replacement is deliberately given up.
  SIGINT/SIGTERM/EOF trigger watcher handoff; uncatchable bridge SIGKILL cannot
  execute that handoff. Startup never adopts a live/unverified tree.
- A bridge killed inside a write of a thread's records leaves that thread's lock. Every later send on the thread is
  refused with `RECORD_BUSY`, and its last job stays `job_not_controlled`. Start a new thread, or delete
  `locks/<thread>.lock` in the state folder. Seen once, in a live pass under load (2026-12-31).
- When the dependency install ends in the instant in which a second caller's one-second wait ends, that caller can
  take the install lock before the first has taken it back. It then reports the install as still held, and the
  launcher asks again, or it runs `npm ci` a second time. Seen once, on GitHub's runner (2027-01-01).
- A steer that still waits in the companion when the bridge is lost can reach the model afterwards, and its
  commands can run until the cleanup stops the companion. On Claude a closing bridge withdraws it first and only a killed
  one cannot. On Codex, OpenCode and Copilot nothing withdraws it (2026-12-31).
- A Codex subagent that nobody waits for is stopped when its job ends, and so is an agent that Claude Code's `Workflow`
  tool runs in the background. The job reads `completed`. On Codex the summary lists the command that was cut off as
  `unfinished` and the usage is `partial`. On Claude nothing in the result says so. OpenCode, Copilot, Grok Build and
  Antigravity hold the job until the subagent has reported (scripted model, Codex 0.180.0 and Claude Code 2.1.358, 2026-12-31).
- A steer sent to Claude Code just before its turn fails reads `unanswered` in the failed job, and the thread's next job
  has it in its history (18 of 18 runs on 2.1.358, 2026-12-31).
- A job lost with its bridge while its CLI asked a refused call again names no error. `companion_status` showed the
  retry until the loss.
- After a reconnect an idle Claude, Codex or Copilot lead is not woken for a job lost with the old
  bridge. It learns of the job at its next prompt or tool call (2026-12-24).
- A job is not followed if its old bridge was still alive when the new one looked and handed the
  job off only afterwards (2026-12-24). The lead learns of it when it waits for, checks or reads
  that thread, with its next delivered result, or at the next bridge start.
- On a very busy machine a job still fails at its start if five process listings
  in a row exceed 1 s each (2026-12-23). Five in a row at one step of a close
  keep the job's outcome but report `cleanup_unverified`. The next send checks the
  processes again and is refused only while one is alive or the listing still fails.
  If the processes were already verified gone before a bridge loss, it is not refused
  (2026-12-24). How long such a stall can last is not measured.
- Two kinds of thread refuse every follow-up, even after a bridge restart, because no
  check can prove their last job gone: one whose companion was never named in a listing
  (ten missed in a row, or a bridge killed right after the spawn), and one whose bridge
  was killed before the spawn. Start a new thread.
- A job whose record its bridge can no longer write stays with that bridge while it
  lives: a follow-up from there closes it, one from another bridge is refused (2026-12-24).
- Each start step (runtime, session, first delivery) may take 60 s since 2026-12-23;
  before, three healthy Codex jobs in a row failed at 10 s at load 90 to 106. The
  slowest healthy step under such load is not measured, only a whole run of 21 s.
  A queued message, an interrupt and a steer keep 10 s; no recorded job failed there.
  A Codex `--version` or `xattr` call over 5 s still fails a start.
  The same evening the Mac had stalls in which a plain `uptime` took over two minutes;
  a start in such a stall still fails.
- On Claude, Copilot and Grok a helper is missed if the command that left it started and
  ended between two process listings, because the bridge never saw the command's process
  group. Cleanup then reports the tree gone. With a shell that returned at once
  (`sleep 300 & echo $!`) the helper outlived 9 of 9 jobs on Claude, 11 of 11 on Copilot
  and 7 of 9 on Grok (2026-12-31). Codex stops such a helper itself. On OpenCode it is
  found through the pid that OpenCode reports for the shell. Antigravity is not measured. On every companion a helper
  that moved to a group of its own is missed if no listing showed it before its parent exited.
- After a bridge SIGKILL no watcher runs. Recovery then finds a helper left in a process
  group on record but does not stop it, so the thread refuses a follow-up until that
  helper exits (2026-12-24; the groups of commands since 2026-12-31).
- A group number that is reused and given up again between two listings cannot be told from
  the job's own group. A process left in that group is taken for the job's and stopped. This
  holds for the companion's group once it has exited (2026-12-24), and for the group of a
  command that a listing has shown (2026-12-31). Listings are 2 s apart while a job runs. After a
  bridge SIGKILL the next one can be much later, but recovery stops nothing: it refuses
  follow-ups until that process exits.
- Catalog readiness reflects the last check unless a missing binary now resolves.
  The catalog then reports “not checked”. Models requiring a session to
  enumerate are reported as such; reading the catalog starts no session.
- Usage is present only when reported by the provider. Antigravity reports
  prompt counters only, so its usage is partial if the turn continues after `end_turn`
  or a subagent ran. The subagent's own database holds its tokens for each model call
  (1.6.2, 2026-12-23); the bridge does not add them yet.
  Execution and result records have no one-hour expiry.
- Esc, including stopping a background wait, leaves the job running. A hung
  turn continues until cancellation or bridge loss.
- A follow-up job on Claude reports its own cost only when Claude sends
  `model_usage_since_last_result` (measured on 2.1.358, in the package since
  2.1.309). Without it the job has no cost, because the native total includes
  the earlier jobs. Tokens are per turn. User hooks and plugins load in the
  child; hooks and MCP servers that need over 60 s before the first answer fail
  the job. Claude transcripts remain under `~/.claude/projects` (or the
  configured Claude directory) without bridge cleanup, and follow-ups need those
  files.
- Codex rollouts accumulate under `$CODEX_HOME/sessions` without automatic
  cleanup. Sandbox boundaries are in [Architecture](ARCHITECTURE.md#negative-results).
- Antigravity open measurements (2026-11-22, agy 1.5.13, macOS):
  - A corrupt image reproduced an upstream error returned as `end_turn` with
    the error as reply text. The native terminal error now fails the job.
    Quota exhaustion remains unreproduced here. t3code reports `refusal`. The
    adapter fails stop reasons other than `end_turn` and `cancelled`.
  - The reported roughly 1 GB temporary unpack per launch was not observed on
    the macOS Homebrew build. The auth probe reports unknown outside macOS.
  - The reader handles `SUBAGENT_STATE_KILLED`, unseen here. `schedule`
    timers have not been measured and do not hold a turn open.
- Antigravity on agy 1.6.2 (measured 2026-12-23 and 2026-12-24, macOS, signed in): new
  and cold follow-up jobs, a command, a long command, steer, a subagent, and a denied
  command for the companion, for its subagent, for one of two subagents, for the
  companion while a subagent works, and for a subagent's own subagent. Each job ended
  by itself and its result showed the denial. [Findings](ARCHITECTURE.md#negative-results).
  Two limits:
  - A subagent started by a subagent is not read into the summary. Its denied command is
    named as a `permission_denied` error; a command it ran is not listed.
  - A steer that agy does not acknowledge in 10 s is reported as unknown and recorded
    `unanswered`, as for Copilot. agy may still read it, so the turn waits for its
    answer: a late one makes it `answered` and ends the job as usual, and without one the
    job runs until it is cancelled (2026-12-24, synthetic frames; no agy version was seen
    to do this).

  Steer again on agy 1.6.5, signed in (2026-12-30): sent while `sleep 15` ran, it was
  acknowledged in under 0.1 s, the turn answered both messages and the record says `answered`.
  An earlier run that day was refused by Google with `PERMISSION_DENIED` (403, #3501, "You do
  not have a valid license of this product"). That job failed after 8 s with the reason in its
  text and its work summary.

### Grok Build

Measured 2026-12-02 on 1.0.98. In an untrusted folder Grok silently skips
`AGENTS.md`, `CLAUDE.md`, project MCP servers and hooks. There is no trust flag
for `grok agent`. Run `grok` in the repo once and grant trust (`/hooks-trust`).
Grok also loads MCP servers from Claude and Cursor configs and hooks from
Claude settings under its own switches. The bridge leaves these settings alone.

The bridge launches the unmodified CLI with fixed `--always-approve` and speaks
ACP. It never reads `~/.grok/auth.json`, calls xAI's backend, drives Grok as a
bare model endpoint or writes Grok's trust store or config. Readiness checks
for the file's existence or a set `XAI_API_KEY`. Without either, the companion reads “installed, sign-in not checked” until a job completes,
because custom models work without sign-in. Without either sign-in or a custom
model, a new session fails with `AUTH_REQUIRED`.

A free grok.com login is rate limited. On 2026-12-02 the first model call of an
installed-host job got HTTP 429 ("sending requests too quickly"). Grok sent the
call again by itself (attempt 1 of 15) and the job finished. Its history keeps
one `retry_state` row, which the result's work summary lists as a
`rate_limited` error. That one read-only review used 497,313 tokens, 414,336
of them cached input.

Grok Build 2.0.25 saves a session in `session.sqlite`. Measured 2026-12-23 with
a scripted model answering HTTP 429: Grok announces 15 retries, makes one after
about 2 s, or after `Retry-After` up to 120 s, and then fails the turn. The
job reports Grok's full reason, not only "Rate limited". It reports usage, marked
`partial`, when an earlier model call in the turn succeeded. A failed turn has no
end in the store, but its metadata keeps the reason, which the work summary lists
as an error. HTTP 500 is saved and reported the same way. A 429 that the retry
recovers leaves no record. A background wake refused on its first call leaves
nothing in the store. One refused after an answered call leaves its text and
command there, but no end or reason. A monitor's wakes behave the same. The job
waits for the other background work. The last wake to end decides: a refused one
fails the job with Grok's reason, which the work summary lists as an error, and an
answered one completes it without reporting an earlier refusal. A job cancelled while Grok
asks a refused call again lists the reason as a `retrying` error (2.0.31, 2026-12-31).

Each command that ends with `will_wake: true` holds the job until its wake runs, also when
it ended during a prompt or another wake (2026-12-30, 2.0.25 and 2.0.31). The hold also ends
when the model awaited the command, when another wake's text names it or when the bridge's next prompt
starts. The bridge recognises a wake by Grok's own text, `Background task "<id>" completed`.

Each wake ends with its own token counters, and the job's usage adds them to the
prompt's. Usage is `partial` when a subagent, call or wake goes uncounted. The prompt's
counters include a subagent its model waited for, but not one in the background, one that
another subagent started, one that was continued (2.0.31, 2026-12-31) or a refused call.
Grok marks a refused call. It marks a background subagent only when one is
still running as the prompt ends, so the bridge marks the others (2026-12-24). An interrupted wake sent its counters
29 ms after the cancel, when the turn had ended, so they stay uncounted. Grok also makes 2
or 3 short model requests of its own per job. Its counters never include them, and usage is
not marked for them.
What xAI's own backend sends to 2.x is unmeasured.

Read on 2026-12-02, xAI's consumer terms (updated 2026-10-27) prohibit sharing
account credentials and are silent on third-party clients. Its acceptable use
policy (effective 2026-08-14) prohibits unauthorized automated access. Grok's
guide documents ACP use in other apps. We infer that driving the unmodified CLI
in its documented ACP mode is permitted. Unlike Google's Antigravity terms,
xAI's terms do not expressly grant that permission.
On that date `x.ai/legal` redirected to `spacexsi.com/legal`.
[xAI consumer terms](https://spacexsi.com/legal/terms-of-service) ·
[Acceptable use policy](https://spacexsi.com/legal/acceptable-use-policy) ·
[Grok Build guide](https://docs.grok.com/build/overview)

## Decisions

1. Release validation belongs in [RELEASE_READINESS.md](RELEASE_READINESS.md):
   readiness must be established on the candidate commit and installed versions.
   Since 2026-12-31 `scripts/release.mjs` does this and alone creates the tag.

2. **Historical, superseded 2026-11-05:** strength-routed profiles selected a
   configured route. Phase 1 replaces them with companion/model preferences and
   the catalog. Explicit refusal and no silent substitution remain the rule.
   Routing contract: [ARCHITECTURE.md](ARCHITECTURE.md#routing-contract).

3. **Historical, superseded 2026-11-05:** OpenCode used a shared HTTP server
   for reply/resume/streaming beside a CLI transport. It now starts a private
   2.x server per execution, cold-loads history, and supports steer, queue and interrupt.

4. **Historical, superseded 2026-11-05:** Codex used a detached app-server
   broker for survival and an exec transport for single-shot work. It now uses
   one owned app-server per answer; history resumes cold and live work stops
   when its bridge is lost.

5. **Historical, superseded 2026-11-05:** the review loop required parsed
   verdicts. Reviews now use ordinary conversation and the parent's requested
   answer format. Same-conversation follow-ups remain supported by the transports
   documented above. Former criteria: [DIRECTION_ASSESSMENT.md §5](DIRECTION_ASSESSMENT.md#5-review-loop).

6. Keep vendor-reported usage in one shared shape; model and cost are carried
   only when reported, so routing decisions cannot rely on invented prices.

7. Copilot, Antigravity and Grok share the descriptor-driven ACP protocol adapter, with separate
   per-execution processes. It pins
   protocol v1 and refuses a different answer; protocol changes need explicit
   adapter qualification.

8. **Antigravity terms boundary (2026-12-02).** The companion launches the
   unmodified Homebrew `agy acp` over stdio as `agent-companion`, never as an
   editor, on the user's personal Google login and default `agy` profile.
   Google's [terms §6](https://antigravity.google/terms) and
   [FAQ](https://antigravity.google/docs/faq), read on 2026-12-02, permit
   "running the unmodified Antigravity harness through its supported
   interfaces", "wrapping it with a third-party UI (e.g., via agent client
   protocol)", "calling it as a tool or subagent from another harness" and
   headless mode. Its [ACP page](https://antigravity.google/docs/ide/extensions/acp/)
   still says "Any ACP client can launch Antigravity CLI". A violation suspends
   Antigravity access with an appeal path and "no impact on your broader
   Google account".

   Still prohibited: using the login's entitlements or OAuth token directly in
   third-party software, modifying or bypassing the runtime, using the harness
   as "a raw model proxy for an external agent loop or inference backend", and
   sharing or pooling entitlements. So the bridge never reads the token, never
   calls Google's backend and never drives `agy` as a bare model endpoint.
   Usage comes from ACP prompt responses. The sign-in probe checks that the
   macOS keychain item exists and does not read it. agy 1.6.5 saves a new sign-in
   under another account name, and the probe accepts both (2026-12-30). t3code
   [removed](https://github.com/pingdotgg/t3code/issues/43730) its direct calls
   to Google's quota API by 2026-11-26 as an account risk; add none here.

   Neither page carries a date or defines "supported interfaces", and Google's
   account-security checks act apart from these terms. Re-read both pages
   before widening what the bridge does with that login.

   **Historical, superseded 2026-12-02.** The first integration used Google's
   `agy_acp_server.par` from the
   [registry entry](https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json),
   which named Google as the publisher; Google's
   [Zed instructions](https://antigravity.google/docs/ide/extensions/zed)
   documented that install with personal OAuth. Until Google rewrote its terms
   and FAQ around 2026-11-30, the FAQ read: "Why can't I use third-party
   software (such as Claude Code, OpenClaw, or OpenCode) with my Antigravity
   login? … a violation of our Terms of Service … can result in suspension or
   termination", and "Wrapping `agy` inside third-party coding agents or
   applications … is not supported under consumer plans". On 2026-11-17 the
   user chose Homebrew `agy acp` and the personal login, accepted the account
   risk and paused work. They resumed on 2026-11-22 and the switch was
   completed with that wording unchanged.

9. Additional companions or transports require recurring use and an adoption
   check; the available paired-review evidence is insufficient to justify expansion.
   **Accepted scope, 2026-11-09:** the user approved Claude Code as the fifth
   companion, with `bypassPermissions` by default and recursive Agent Companion
   delegation denied. Steps 1–2 implement the adapter and integration with
   hermetic tests; Step 3 adds role parity and documentation. This accepted
   addition does not remove the adoption policy for further expansion.
   Step 4 (2026-11-09) ran the live probe and installed runs on both hosts; see the
   [companion report](../probes/host-qualification/claude-companion/REPORT-2026-11-09.md).
   Claude Code 2.1.319 was measured; older versions are **UNVERIFIED**.
   `--permission-prompts` needs at least 2.1.259; that flag minimum does not
   qualify older versions of the complete integration.

10. The plugin manifests and private bridge package declare `1.5.0`.
    Build release artifacts from the reviewed commit; version metadata alone
    does not establish that the release gates pass.

11. **Direction, 2026-11-19.** The USP: a lead in any host delegates to any companion
    natively, from whichever host the owner starts in. About 20% of 300 recent
    jobs used something OpenAI's codex-plugin-cc lacks (follow-ups to a thread
    other than the repo's latest, non-Codex companions, Codex as host). The claim
    is only as true as the qualified host × companion pairs. Copilot follow-up
    and Antigravity were known gaps on November 19. agent-companion stays
    TypeScript in its own repo: no merge with vigil, no Rust rewrite, no pause
    feature. No new work on
    Claude-host steering or Copilot until records show use. The user resumed
    Antigravity work on 2026-11-22 (decision 8). The next milestone is walk-away
    reliability.

12. **Silence never ends a job (2026-11-19).** A caller waiting out a network
    outage can leave long gaps between calls. The thread redesign keeps this
    rule. Only a terminal outcome, explicit cancel or bridge loss ends work.

## Next Backlog

- **Host coverage.** OpenCode and Copilot CLI hosts are built. OpenCode registers
  MCP through its plugin and wakes the lead with a prompt. Copilot uses its
  notice extension to send the wake. [OpenCode host](OPENCODE_HOST_PLAN.md) · [Copilot host](COPILOT_HOST_PLAN.md)
- **Antigravity host.** Check adoption under decision 9, then qualify the plugin
  MCP entry, idle wake with an allowed waiter command and delivery through
  wait without it. Decision 8's boundary applies: confirm `agentapi` is a
  supported interface before shipping the wake.
- Walk-away reliability (decision 11):
  1. Outage through the bridge, 8 and 50 min, Codex companion first (`codex exec`
     waited for the network; app-server through the adapter is unmeasured).
  2. Suspend/wake mid-`companion_wait`, including a cancel right after wake.
  3. Confirm the Claude companion child inherits `CLAUDE_CODE_RETRY_WATCHDOG`.
  4. Vigil must count a running delegated job as work so a closed Mac stays awake
     for it; measured 2026-11-19 as only sometimes. Tracked in vigil's ROADMAP Open.
  5. Check the Claude adapter's wait for the final lifecycle event of a steer or an interrupt
     (`hasPendingInput` in `bridge-server/adapters/claude.mjs`) for an unbounded wait.
- Code Mode and browser parameters for companions (`code_mode`, `browser` on
  `companion_send`): researched and decided 2026-11-20, then parked to see whether
  Claude Code ships a browser for Code Mode. Decisions, measurements, open
  decisions and steps are in the [Code Mode plan](CODE_MODE_PLAN.md); run its
  re-verify list before building.
- Study codex-plugin-cc's design (app-server wrapper, rescue subagent, resume)
  for improvements; the user runs it as a trial later, not now.
- Vercel Board (read 2026-11-21: `@vercel/board` 0.50, experimental, launched
  2026-11-18; [docs](https://vercel.com/docs/board), [repo](https://github.com/vercel/board)).
  It is a hosted message store: agents post in threads, claim tasks for a
  renewable time limit and wait on one ordered event log by cursor. It starts
  and supervises no agent. Parked; nothing here is committed work. The user is
  interested in two of its ideas as possible later improvements:
  1. Agents talking many-to-many. Today each thread connects one lead with one companion. The candidate is Board as a host, not a store of our own:
     a foreground worker claims a task, runs it through the controller, renews
     the claim from the controller process (a process, not a model, so decision
     12 holds), posts the result and work summary to the thread, and turns
     thread replies into inbox requests. Spike at $0 before any design: a local
     `npx @vercel/board serve` board (SQLite under `.board/`, nothing leaves the
     machine), isolated homes, a free OpenCode model, one task end to end.
     Re-read the API first; its 0.x releases break often.
  2. The thread as the job record. One append-only event log per execution,
     read by cursor, might replace `intervention-notices/` and inbox outcomes.
     That remains unverified. `results/<id>.json.delivery` is a claim between two deliverers, not a
     cursor, and would stay. No defect drives this. Size it against
     `records.mjs`, `controller.mjs` and `server.mjs` before touching them.

  Not adopted, each for a measured reason: a claim the model must keep renewing
  (Board's lease, decision 12); identity the agent
  names itself with `--as` (ours comes from the host, see Negative Results: the
  host session id does not identify the caller); a `blocked` state (0 of 344
  completed answers ended in a question by a last-line check, and the Codex
  adapter refuses `item/tool/requestUserInput`); watchers and schedules (they
  need an always-on store). Measured the same day over 367 executions from
  2026-11-06 in both state homes: 344 completed, 13 provider errors, 1 bridge
  loss; 109 ran alongside another job of the same lead session (10 of 38
  sessions, 5 with four or more); 63 of 237 conversations had follow-ups.
  Whether a lead loses its plan when its session ends or compacts is unmeasured;
  count that before building job groups. The MCP instructions tell the lead to include the context the companion needs.
- Refresh the README artwork and demo for direct threads and the six current
  companions. The architecture diagram and recording still show the former role.
- Measure whether the bridge can learn a relocated `CODEX_HOME` from a hook or another source. Codex does not pass it to the bridge.
- Doctor's text omits the last verified time for a companion that is not ready now; its JSON has it (found 2026-12-04).
- Qualify Codex desktop and finish operator-only TUI rows.
- Qualify GitHub-hosted Copilot models once this account can open a session.
  It still gets 403 on `session/new`.
- Copilot local providers (found 2026-12-03 on 1.0.119): Copilot removes `COPILOT_OFFLINE` and `COPILOT_PROVIDER_*` from an MCP server's environment, so a Copilot lead cannot run a Copilot companion on a local provider.
- Copilot ACP and extensions (found 2026-12-03 on 1.0.119, fixed upstream by
  1.0.124, rechecked 2026-12-23 on 1.0.129): with our plugin and experimental mode
  on, `session/new` answers within 0.15 s without `COPILOT_PLUGIN_DIR_ONLY`, and
  another tool that starts `copilot --acp` gets a session and a turn in 0.5 s. A
  marked job's first turn then waits 30 s, new or loaded, because our extension
  leaves without joining. Exiting the process there instead took 0.5 s. Dropping
  the variable needs that change, would load the person's installed plugins into
  each job, and would stop jobs on 1.0.118 and 1.0.119. Decide before dropping it.
- OpenCode automations (fixed 2026-12-23, measured on 2.5.1): a job's server took
  over the owner's saved automations and cut one short when the job ended. A
  [guard](ARCHITECTURE.md#negative-results) now keeps it out. Still open:
  - The guard relies on `BUN_INSPECT_PRELOAD`, which Bun does not document, on the
    server's own arguments and on OpenCode's lease row. If one changes, jobs still work
    but the take-over returns. `run.mjs --live opencode` fails its `automations` row
    when that happens.
  - OpenCode also publishes a Node build, `@opencode/cli-node`. Node ignores the
    variable, so the guard cannot work there. Not measured. A `bun` command of such a
    job inherits the variable, and the guard does nothing in a program whose arguments are
    not exactly those of a server we start (2026-12-24).
  - Ask OpenCode for a `serve` switch that leaves automations to other servers, then
    drop the guard.
- Phase 5: include a workspace-diff summary on failure, with explicit observation
  limits; partial assistant text does not establish what changed on disk.
- Permission mirroring remains a separate decision: align companion access
  with the caller only after the desired policy and acceptance checks are agreed.
- Defaults from inside a host (deferred 2026-11-18; the CLI and the live-view
  panel come first, see [Defaults plan](DEFAULTS_PLAN.md)):
  1. Codex skill `agent-companion:companion`. Measured on codex-cli 0.170.0: a
     plugin cannot add slash commands, because `commands/*.md` was not exposed on
     install under either manifest layout. A plugin skill appears as
     `<plugin>:<name>`, is invoked with a `$` mention or `/skills`, and the model
     carries it out in a turn. `.codex-plugin/plugin.json`
     `"skills": "./codex-skills/"` keeps it out of Claude. Under
     `workspace-write`, the turn's shell cannot write the settings file (any
     `$HOME` path outside the workspace is denied), so a save asks for
     escalation; a show does not.
  2. Claude `/companion` subcommands (`/companion defaults …`). The mod's
     `command.run` receives everything typed after the name as `e.args` and
     `CommandSpec.argumentHint` shows a hint
     (`.claude-plugin/types/claude-code/index.d.ts:2112`). It runs with no
     model turn and would call `launch-ui.sh defaults …` through
     `$.process.run`. Plain `/companion` keeps opening the pane.
- Generic ACP companions (deferred 2026-11-17): run a companion from the
  [ACP registry](https://agentclientprotocol.com/get-started/registry) (about 45,
  e.g. Gemini, Goose, Cursor, Qwen) or a local ACP command through the shared ACP
  adapter, as t3code does ([providers-acp.md](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-acp.md)).
  Each companion has its own quirks (see Negative Results: approval flags,
  advertised `loadSession`, usage shapes), so an unqualified companion would get
  conservative defaults: no cold follow-up, cancellation without in-flight messages, no usage. Needs decision
  9's adoption check and a named companion the user would actually use.
- Newer local probe model (parked 2026-12-02): the Ollama-backed probes (Copilot
  recorder, free-backend effort checks, Copilot host probes) run on `gpt-oss:20b`
  from August 2025. `inkling-2-mini` was the first ask and is out on a 24 GB Mac:
  its tags are 17.7 to 18.8 GB and its page says 32 GB+. Candidates read from
  the Ollama library that day, none pulled or measured: `mimo-v2.6:9b-nvfp4`
  first (8.1 GB, MLX, MIT, tools and thinking), then `bonsai-2:27b` (7.7 GB,
  Apache 2.0, no MLX tag). Before switching, measure on the candidate that
  `/api/show` lists `low`, `medium` and `high` under `thinking.values` (gpt-oss
  does; no candidate's page states its levels), a tool call through each CLI's
  wire, and memory at a 32768 context. The switch is `localModel` in
  `probes/free-backends/run.mjs` plus a Copilot re-record, since the fixtures
  name the model. The scripted live pass needs no model either way.

## Validation Commands

`node scripts/release.mjs` runs the [release gates](RELEASE_READINESS.md#release-gates) and creates the
tag. The gates are listed in that script, which reads CI's own steps from `ci.yml`.
