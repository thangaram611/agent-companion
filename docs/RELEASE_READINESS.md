# Release Readiness

Last updated: 2027-01-01

Release metadata is `1.5.0` in the plugin manifests and the private bridge
package. Readiness requires the gates below on the reviewed candidate commit;
installed versions and a matching wire fixture do not establish live transport
qualification. Product vocabulary and supported capabilities belong in
[ARCHITECTURE.md](ARCHITECTURE.md).

Since 1.0.0 the lead calls the bridge itself: it owns threads, and results
reach it by hook, `companion_wait` or a host wake ([THREAD_PLAN.md](THREAD_PLAN.md)).
There is no subagent role. In-flight bridge survival stays retired; cold history
resume, verified cleanup and host-identified leads are the acceptance contract. The
[Claude report](../probes/host-qualification/claude/REPORT-2026-11-05.md) (2.1.318)
and [Codex report](../probes/host-qualification/codex/REPORT-2026-11-05.md) (0.166.0)
are measured host inputs, not installed-form cleanup qualification. Codex desktop
and operator-only TUI rows remain open. Those older reports establish Claude as a host,
not Claude as a companion.

## Source-Backed Compatibility Notes

Installed versions on 2026-12-19, macOS, Node 26.15.1. These version checks do
not establish release qualification.

| Component | Version | Evidence |
| --- | --- | --- |
| Claude Code | 2.1.353 | `claude --version` |
| Codex CLI | 0.179.0 | `codex --version` |
| OpenCode | 2.5.1 | `opencode --version` |
| GitHub Copilot CLI | 1.0.129 | `copilot --version` |
| Antigravity CLI | 1.6.1 | `agy --version` |
| Grok Build | 2.0.25 | `grok --version` |

After a companion CLI upgrade, run the [maintainer upgrade check](../probes/README.md#upgrade-check)
first; it compares each installed CLI's wire surface with the accepted pin. Its
[live pass](../probes/README.md#live-pass) then sends scripted jobs through one real bridge,
as a lead does, and compares each whole result with a reviewed file.

Claude Code plugins:

- The plugin registers the bridge at plugin scope and its hooks identify the
  lead. The MCP boundary is documented in
  [ARCHITECTURE.md](ARCHITECTURE.md#mcp-registration-boundary).

Codex plugins:

- This package uses `.codex-plugin/plugin.json` with `interface` metadata
  for install-surface copy:
  <https://developers.openai.com/codex/plugins/build>.
- Codex plugins can bundle lifecycle hooks through the manifest or the default
  `hooks/hooks.json` path, and plugin-bundled hooks still go through trust
  review:
  <https://developers.openai.com/codex/hooks>.
- Agent Companion declares its bridge in the Codex-only plugin manifest, so the
  root conversation and any child inherit it, and marks it `required` (1.0.0)
  so a first turn never starts without its tools; measured in
  [Negative Results](ARCHITECTURE.md#negative-results). Codex agent roles
  cannot add MCP authority:
  <https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/core/src/agent/role.rs#L33-L44>,
  <https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/core/src/agent/role_tests.rs#L497-L526>.
- Codex 0.164.0 supports the inline native `mcpServers` object and resolves a
  relative `cwd` against the installed plugin root. This preserves the 1320s
  tool timeout and avoids a root `.mcp.json` that Claude might also discover:
  <https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/core-plugins/src/manifest.rs#L413-L438>,
  <https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/codex-mcp/src/plugin_config.rs#L301-L309>.

OpenCode companion:

- Only OpenCode 2.x is supported. Each execution starts a private authenticated
  loopback HTTP server, sets OS cwd and `PWD`, and validates the native pid/version.
  Permissions follow server configuration. Cold follow-up loads a saved session.
  Steer sends a prompt during the turn. The current wire tests are
  `bridge-server/adapters/opencode*.test.mjs`.
- Native provider connections establish local configuration, not provider
  availability or quota. Model validation can remain `unknown` until a real
  run; onboarding smoke requires a completed assistant `ready` reply.

GitHub Copilot CLI companion:

- The ACP adapter prefers native prompt usage and falls back to
  OTEL. Its `usage_update` event is context occupancy, not per-turn tokens.
  Qualify usage on the installed CLI rather than assuming the wire shape from
  its version number.
- Copilot CLI 1.0.114 replayed saved history on local Ollama (2026-11-23).
  The bridge requires replay on cold load and reapplies the model override.
  GitHub-hosted models still get 403 on `session/new` on this account. No critic footer or answer classification is added.
  Supported model ids belong in `lib/state.mjs`.

Codex CLI companion:

- **Wire contract generated from codex-cli 0.180.0**:
  `lib/codex-app-server-contract.json` records provenance. The sibling test
  compares the installed CLI's schema; a version-only change passes, a schema
  change fails. The adapter reports `contractStatus: match|drift|unverified`
  and keeps serving. Regenerate only with
  `scripts/gen-codex-app-server-contract.mjs` and inspect the classified diff,
  especially routing changes.
- The app-server adapter uses the shared sandbox resolver. The bridge defaults to
  `workspace-write` with network enabled; app-server pins `approvalPolicy`
  to `never`. Live acceptance must verify applied network policy and the selected
  executable/helper pair after an upgrade. Transport and
  sandbox rationale belong in [Negative Results](ARCHITECTURE.md#negative-results).

Claude Code companion:

- Agent Companion runs the user's installed, unmodified Claude Code binary.
  The binary handles the end user's own authentication; the bridge does not
  implement login, extract credentials or proxy Anthropic requests. This uses
  the CLI, not the Agent SDK. The [vendor terms](https://code.claude.com/docs/en/legal-and-compliance)
  require an unmodified binary and end-user authentication/billing under the
  applicable terms. This records the integration boundary, not individualized
  vendor approval.
- The [support article updated 2026-10-07](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
  says signed-in `claude -p` use draws subscription limits; a linked Console
  API key can use included API credits. Billing follows native configuration;
  a reported result cost does not establish a dollar charge.
- Operator-run measurements on 2026-11-09 cover Claude Code 2.1.319. Older
  versions are **UNVERIFIED**; `--permission-prompts` requires at least 2.1.259.
  Cold resume, init-after-input delivery, interruption, recursion denial and
  per-turn tokens are implemented and tested with fake processes. Installed
  smoke, including Claude-host nesting with user hooks/plugins loaded, is
  still required. See [Negative Results](ARCHITECTURE.md#negative-results).

Antigravity companion:

- Install with `brew install --cask antigravity-cli` and sign in with
  `agy acp --login`. Record `agy --version` on the candidate. Check history
  replay, model and effort after load, prompt usage and the selected permission
  policy. agy 1.6.2 was measured signed in on 2026-12-23
  ([findings and gaps](ARCHITECTURE.md#negative-results)). Access and terms boundaries are in [tracker item 8](MVP_TRACKER.md).

Grok Build 1.0.98 was measured separately on 2026-12-02. The five recorded
ACP sessions cover a shell command, effort, interrupt, signed-out refusal and
a background wake. Model and effort are confirmed session options. Wake answers
carry no prompt counters. The signed-in smoke also checks cold memory and
verified process exit. [Recordings](../test/fixtures/acp/grok/) ·
[Account terms and folder trust](MVP_TRACKER.md#grok-build)

Grok Build 2.0.25 was measured on 2026-12-19 with a scripted model; the bridge
supports 2.x only. Seven recorded ACP sessions add a background subagent and a
monitored command. Background commands are followed by `task_backgrounded` and
`task_completed`. The saved session is `agent-host/sessions/<id>/session.sqlite`,
read while a turn runs and after. The signed-in smoke was not rerun: Grok is
signed out on the operator host.

## Release Gates

One command releases, and only it creates the tag:

```bash
node scripts/release.mjs
```

It refuses to start when the work tree has a changed or unknown file, when the versions in the
three manifests, `bridge-server/package.json` and its lockfile disagree, or when the tag exists
here or on `origin`. Then it runs the required gates below, in order, on that commit. The first
failure stops it: it names the gate and the file with its output, and there is no tag. When all
pass, it creates the annotated tag `v<version>`. The tag's message is the record: the commit, the
versions of macOS, Node and the six CLIs, and each gate with its result, time and counts. The
command pushes nothing. Read a record with `git show --no-patch v<version>`.

`--dry-run` runs the same gates and prints the record without a tag. It also runs with uncommitted
changes. The live pass takes about 17 minutes and the undo proofs about 13, so leave the Mac alone.

CI runs `node scripts/release.mjs --verify <tag>` on a pushed tag. It fails for a tag without a
record and for a record of another commit, of another version, of a dry run, or with a required
gate that did not pass. The tags up to 1.4.2 have no record. 1.5.0 is the first tag that this step
checks on GitHub.

### Required gates

They cost nothing. They need the network and all six CLIs ready in the doctor's eyes, `agy` signed in among them.

| Gate | Command | What it proves |
| --- | --- | --- |
| **Shell syntax** | step of `ci.yml` | Every `.sh` file parses. |
| **JavaScript syntax** | step of `ci.yml` | Every `.mjs` file parses. |
| **Tests** | step of `ci.yml` | All tests, found from the repository root so that the guards in `test/` are among them. With Codex installed, its live schema is compared with the pinned contract, which GitHub's runner skips. |
| **Production dependency audit** | step of `ci.yml` | No shipped package has a known advisory of moderate level or above. |
| **Codex package** | `node scripts/validate-codex-release.mjs` | The Codex package builds and installs into an isolated `CODEX_HOME`, with the right contents and MCP registration. It checks that the README images exist, not what they show. |
| **Claude plugin** | `claude plugin validate .` | Claude accepts the plugin and marketplace manifests. |
| **Pane tests** | `claude plugin test .` | The `/companion` pane and the band, which `node --test` cannot load. |
| **Front door** | `node probes/smoke/front-door.mjs` | The doctor calls all six CLIs ready on the real profile, and one job goes through the real bridge to a signed-in Antigravity. `agy` answers it without a model. |
| **Static pins** | `node probes/upgrade-check/run.mjs` | Each installed CLI still has the accepted wire surface. A `changed` pin fails. Antigravity is always `partial`, because a signed-out `agy` shows only its initialization. |
| **Live pass** | `node probes/upgrade-check/run.mjs --live` | [Every scenario](../probes/README.md#live-pass) on the five scriptable CLIs, through the bridge, as a lead plays it. |
| **Undo proofs** | `node probes/upgrade-check/run.mjs --undo` | Each scenario can fail: with a fix undone it goes red for the stated reason. |
| **Real model job** | `front-door.mjs` with OpenCode's free model | One real model turn through the bridge. It saves one session in your OpenCode profile. |

The script reads the first four from `ci.yml`, so a step added there becomes a gate here. They read
the files that Git tracks and new ones that it does not ignore: a draft in an ignored folder of the
checkout is not checked, and a draft test does not run.

Any red row fails its gate, also one whose reason is a slow machine, such as a worktree snapshot
that timed out. In that case run the command again when the Mac is quieter. For any other reason
find the cause first: [a red row](../probes/README.md#a-red-row).

### Optional gates

They need a sign-in, model tokens, a person at a terminal or another machine. The record lists each
as `not run`. If you did one on this commit, say so with a note:

```bash
node scripts/release.mjs --manual "Grok smoke=grok 2.0.31, five jobs" --manual "Claude smoke=2.1.358, four turns"
```

| Gate | How | What it would prove |
| --- | --- | --- |
| **Setup** | `bash setup.sh --host all --companion none` from a source checkout, twice | The install on each real host. Shared defaults survive a rerun, and a partial install reports its completed stages and recovers. The tests cover this with fake CLIs. |
| **Claude install** | Marketplace install or `claude --plugin-dir`, then one job | The installed hooks identify the lead for Claude's plugin-qualified tool names. |
| **Codex send** | Onboarding with Codex as the default, then a job with a network step, such as a small `npm install` | `AGENT_COMPANION_CODEX_NETWORK` reaches the sandbox. |
| **OpenCode send** | Onboarding with OpenCode as the default, then one job from a host | The first job of a new OpenCode user. |
| **Copilot send** | Onboarding with Copilot as the default, then a job, a cold follow-up that recalls a value and a steer during a command | Usage on the first send, saved history, and one answer to both messages. |
| **Codex smokes** | `node probes/smoke/smoke.mjs`, `node probes/smoke/orphan.mjs` | Signed-in work with history, usage, digest and runtime exit; cleanup by the watcher after the bridge's stdin closes. |
| **Claude smoke** | `node probes/smoke/claude.mjs` | Signed-in work with usage, cost and a cold follow-up. |
| **Antigravity smoke** | `node probes/smoke/acp-antigravity.mjs <model>` | Seven signed-in jobs: usage and digest, cold history, steer, cancel, a background command, model selection and bridge loss. |
| **Grok smoke** | `node probes/smoke/acp-grok.mjs <model> [effort]` | Five signed-in jobs: digest, cold memory, a background wake, cancel, model and effort. |
| **OpenCode threads** | By hand | Canonical folder and worktree through a symlink, a model changed or inherited on a follow-up, and two jobs at once: each has its own processes, and one goes on when the other stops. |
| **Host wakes** | `node probes/direct-lead/live.mjs <claude\|codex> <scenario>`, [`opencode-host/`](../probes/README.md#opencode-host), [`copilot-host/`](../probes/copilot-host/README.md) | On each of the four hosts a real lead calls the bridge and is woken with the result. |
| **Host matrix** | By hand, in the terminals and in Codex desktop | Two parents, siblings, repeated status calls, races at start, during a turn and at a bridge replacement, every way to stop or lose a job, and sleep. Record when the stop was noticed apart from the cleanup time. Headless rows say nothing about these. |
| **Linux** | By hand | Jobs with the real CLIs on Linux. |

Use isolated state and runtime folders for these, and stop every process a probe started. After a
Codex upgrade, record the executable and helper pair, and `contractStatus` from the status
diagnostics of a Codex job:

```bash
node --input-type=module -e "import {inspectCodexAppServerInstallation as inspect} from './lib/codex-install.mjs'; console.log(inspect())"
```

### The order of a release

1. **The version commit**, on a branch: the four version files, the lockfile's two version lines, the
   version named at the top of this file and in [tracker item 10](MVP_TRACKER.md). Push the branch and
   wait for CI. CI runs on Ubuntu with Node 26, where a test that passes on macOS can fail, as in 1.4.0.
2. **The command**, on that commit. A gate that needs a fix needs a new commit, so go back to step 1.
3. **main.** Move it to the same commit by fast-forward, push it and wait for CI. A push to main also
   reaches installed copies: Codex refreshes a Git marketplace by itself, and its hooks then wait to
   be trusted again.
4. **The tag.** `git push origin v<version>`, then wait for CI on the tag. If that run is red, stop here.
5. **The Homebrew formula.** In a checkout of `thangaram611/homebrew-tap`, set `url` and `sha256` in
   `Formula/agent-companion.rb` and push. The hash, then the checks of the published formula:

   ```bash
   curl -fsSL https://github.com/thangaram611/agent-companion/archive/refs/tags/v<version>.tar.gz | shasum -a 256
   brew update && brew upgrade agent-companion
   brew test agent-companion
   brew audit --strict --online thangaram611/tap/agent-companion
   ```

6. **The GitHub release**, with notes: the changes, the tested versions and the open limits.
7. **The installed copy.** Update the hosts, then send both front-door jobs through it:

   ```bash
   AGENT_COMPANION_REPO=~/.local/share/agent-companion node probes/smoke/front-door.mjs
   AGENT_COMPANION_REPO=~/.local/share/agent-companion node probes/smoke/front-door.mjs opencode 'Reply with exactly this one word and nothing else: quillofern' quillofern opencode/deepseek-v4.1-flash-free
   ```

If the commit has to change after step 2, delete the tag with `git tag --delete v<version>` and start
again. Never create or move a release tag by hand.

### What stays by hand

- Everything in the order above except step 2. The command never pushes.
- The optional gates.
- The README images: regenerate them from `assets/readme/PROMPTS.md` and read every label.
- The release's own section in this file, for what the tag cannot say: the defects behind the
  release, how they were measured and the limits that stay. The gates and versions are in the tag.

Require the green Node 26 baseline and every required gate on the exact commit. Claim nothing for a
capability that no gate and no measurement covers.

## Past Qualification

Records of what was qualified once, on the versions they name. The command does not run them again.

| Gate | Status | Evidence / next check |
| --- | --- | --- |
| Hermetic adapter and integration suite | Done | 503 tests green at `c8612ae` on Node 22 and 26, including the supervisor pid guard and the normalized-model default fix. |
| Documentation | Done 2026-11-23 | The role templates are gone in 1.0.0. The 1.0.0 manifests and README named the five companions shipped then and described threads; `docs/THREAD_FEATURES.md` walks every shipped behaviour to its pinning test or the plan's by-design table. |
| Grok Build companion | Done 2026-12-02 | Grok Build 1.0.98. The first static pin was accepted and re-verified. The four scripted live scenarios passed: command, cold follow-up, interrupt and background. The signed-in smoke passed on `grok-4.7` at effort `low`, in two runs because a probe assertion was fixed after the second step: recall with usage and digest, cold follow-up in a new process on the same history, a background wake with the turn kept open after `end_turn` and partial usage, interrupt during a command with the owned tree verified gone, and confirmed model and effort. Those first real turns also showed thinking chunks and text around a tool call arriving with no whitespace; both are handled and tested. A send from the installed Claude Code plugin passed the same day; see the 1.1.0 record. Grok Build 2.0.25, 2026-12-19: the pin was accepted again and the four scripted live scenarios passed, now with the saved transcript read in `command`; the signed-in smoke was not rerun. See the 1.3.0 record. [Commands](../probes/README.md#upgrade-check) |
| Thread design on both hosts (1.0.0) | Done 2026-11-23 | `probes/direct-lead/live.mjs` scenarios on Claude Code 2.1.330 and Codex 0.171 (daemon mode), both idle hours, and installed-form runs on the operator's hosts; see the 1.0.0 record below. |
| Native Codex install | Done 2026-12-03 | Codex CLI 0.173.0, a throwaway `HOME` with its default `.codex`, a scripted model and a clean clone of `feat/onboarding` at `5412993` as the marketplace. `codex plugin marketplace add` and `codex plugin add agent-companion@agent-companion` copied the plugin to `plugins/cache`. The first session asked once to review 4 hooks and asked for no tool approval. The bridge was up within 4 s of trusting the hooks, including its package install. The lead's send was acknowledged with `default_saved` and the `codex_queue` wake, and the finished job woke the idle lead (`queue_exited_zero`) with the result. The doctor and the live view ran through the launcher the bridge wrote. A relocated `CODEX_HOME` does not reach the bridge, as the README says: the bridge then reads `~/.codex` and refuses a Codex companion as signed out. |
| Native Copilot install | Done 2026-12-03 | Copilot CLI 1.0.119, a throwaway profile, local Ollama and a clone of `feat/onboarding` at `2203aeb` as a local marketplace, which Copilot loads in place. `copilot plugin marketplace add`, `copilot plugin install agent-companion@agent-companion` and `copilot config experimental true`. The first session asked for folder trust, to launch the notice extension and, at the first call, to use `companion_send`. The bridge was up within 15 s including its package install. The hook identified the lead, the send was acknowledged with `default_saved` and the `copilot_session_send` wake, and the wake arrived as a user message (`extension_acknowledged`). The doctor and the live view ran from that install. Control: the clone's manifest pinned the provider variables, because Copilot strips `COPILOT_OFFLINE` and `COPILOT_PROVIDER_*` from an MCP server's environment. |
| Native Claude install | Done 2026-12-04 | Claude Code 2.1.334, a throwaway `CLAUDE_CONFIG_DIR` and home, and a clean clone of `feat/onboarding` at `409c306` as a directory marketplace. `claude plugin validate` passed with two notes: the folder also holds a marketplace manifest, and the hooks module is outside those checks. `claude plugin marketplace add` and `claude plugin install agent-companion@agent-companion` listed the plugin as 1.1.0, enabled, user scope. `claude mcp list` started the bridge with no session and no sign-in: it connected within 4 s, including 130 packages into plugin data, the `node_modules` link and the launcher. The doctor ran through that launcher and reported the plugin installed. A directory marketplace runs the plugin in place although Claude also keeps a copy under `plugins/cache`. A session from a marketplace install was measured after the 1.2.0 release, on the operator's profile with the plugin installed from GitHub at 1.2.0 (Claude Code 2.1.337, 2026-12-06 to 12-07). Its bridge ran from `plugins/cache/agent-companion/agent-companion/1.2.0` and it led 10 Codex jobs. Each job record carries the session id the identity hook stamps, outcome `completed`, state `closed` and a delivery time. Not read: how each result was delivered (wake, hook or tool) and what Claude asked on first use. |
| Native update and removal | Done 2026-12-04 | Throwaway profiles, with the local clone served as a Git marketplace through git's own URL rewrite, so each host copied the plugin as it does from GitHub. Codex 0.173.0: `codex plugin marketplace upgrade agent-companion` replaced the installed 1.1.0 with a newer version; `codex plugin remove` and `codex plugin marketplace remove` left no plugin listed. Claude Code 2.1.334: `claude plugin update` alone reported the old version as latest; after `claude plugin marketplace update agent-companion` it updated, and the bridge ran from the copy under `plugins/cache`; uninstall and marketplace removal succeeded. Copilot 1.0.119: `copilot plugin update agent-companion@agent-companion` alone updated; uninstall and marketplace removal succeeded. |
| Native installs from GitHub | Done 2026-12-04 | `main` at `d77253a` (CI run 47257209977 green), throwaway profiles. Codex 0.173.0: `codex plugin marketplace add thangaram611/agent-companion` registered a Git source and `codex plugin add` copied 1.1.0 to `plugins/cache`. Claude Code 2.1.334: the marketplace and install commands succeeded and `claude mcp list` connected to the bridge from the copy under `plugins/cache` within 3 s. Copilot 1.0.119: the marketplace and install commands copied the plugin to `installed-plugins` and `copilot mcp get agent-bridge` showed its entry. On Codex and Copilot the bridge was started the way the manifest starts it, without a session: it answered `initialize` within 3 s on its first start, with its 130 packages in the host's data folder and nothing written into Codex's copy. The doctor reported the plugin installed on all three. Not run from these installs: a host session with a job. |
| Homebrew install | Done 2026-12-19 | Homebrew 7.0.21 and the formula `agent-companion` 1.2.0 in the tap `thangaram611/homebrew-tap`, built from the v1.2.0 tag archive. `brew install thangaram611/tap/agent-companion` tapped, trusted the formula named in full, ran `npm ci` and installed in 7 s. `brew test` passed: the command's help, and the bridge started from the keg answered `initialize` and listed `companion_send`. `brew style` and `brew audit --strict --online` passed. Under an empty home with no `node` on PATH the command ran on Homebrew's Node 26.15.1. Homebrew passes `--min-release-age=1` to npm; a lockfile entry published within a day is not measured. Upgrade, measured the same day with a throwaway formula at two versions, a sandbox home and a fake `opencode`: with `stableRoot` the OpenCode link and the launcher made from the first keg work from the second, a rerun of `setup.sh` exits 0 and a bridge start leaves the launcher unchanged; without it the link dangled, the launcher exited 127 and the rerun refused. A real OpenCode 2.5.1 service with isolated homes and its own port, and no model turn, loaded the plugin through the `opt` link: plugin active and bridge connected, before and after the keg moved to a second version. From a keg, `setup.sh --host claude` exited 2 with no launcher written, and the doctor's OpenCode hint named the keg's `setup.sh`. After the 1.3.0 tag the formula moved to 1.3.0 (tap commit `4563a16`): it depends on jq where the system has none and its caveats print the OpenCode command. `brew upgrade` took the installed 1.2.0 to 1.3.0, and `brew test`, `brew style`, `brew audit --strict --online` and `brew livecheck` passed. From that keg, in an isolated home on its own port, `setup.sh --host claude` exited 2, `setup.sh --host opencode` linked `/opt/homebrew/opt/agent-companion/libexec/opencode-plugin` and wrote a launcher that runs the `opt` path, and a real OpenCode 2.5.1 service showed the plugin active and the bridge connected. Not run: a job from a host session on a Homebrew install, Linux. |
| Live Claude companion smoke from Codex CLI | Done 2026-11-09 | [Report](../probes/host-qualification/claude-companion/REPORT-2026-11-09.md): installed branch plugin on codex-cli 0.167.0; send, relayed follow-up on the same history, refusal, interrupt verified gone. Codex does not forward the shell environment to the bridge, so model env knobs are inert there. |
| Live Claude companion smoke from Claude Code | Done 2026-11-09 | Same report: nested Claude parent → Claude child, configured default model applied, follow-up relayed, TaskStop interrupt verified gone. |
| Older Claude Code versions | UNVERIFIED | 2.1.319 measured; the 2.1.259 flag minimum is not full compatibility proof. |

## 1.5.0 record (2027-01-01)

- Candidate: `ba0f2df` (1.4.2) plus the 71 commits of the verification run and this version
  commit. CI must be green on that exact commit before main moves and again on the tag. The gates
  and the versions of the six CLIs are in the tag's message.
- What it is: the first release made by `scripts/release.mjs`. Its live pass sends scripted jobs
  through a real bridge, 15 scenarios on five CLIs in 71 rows, each compared with a reviewed file,
  and 62 undo files each show a row failing when a fix is taken out.
- The defects: 34 fixes. The new scenarios and their probes found all but three, which answer
  two things seen in use: a log that filled with skip lines and a slow start. By the age of the lines each fix
  changed, 21 repaired code more than 30 days old. By kind: 13 where a CLI does something by itself
  that the bridge had not modelled (Claude's own queue, subagents on five CLIs, retries), 11 in
  reading the CLIs' saved histories and protocols, 6 in the bridge's own handling of a cancel, a
  crash and load, and 4 in speed and logs.
- Two of them showed once each, in the last full live pass under load, and were not reproduced on
  demand. Codex ends a failed turn 1 to 2 ms after its last error (9 of 9 runs), and the bridge had
  closed Codex before that: one failed job's summary then had no error. A bridge killed inside a
  write leaves the thread's lock, and a lock left by hand then ended every later bridge at its
  start, in 1.4.2 and earlier too.
- The limits that stay are in the [tracker](MVP_TRACKER.md): a thread locked by a killed bridge,
  a steer that a CLI still holds when the bridge is lost, a background subagent on Codex and an
  agent of Claude's `Workflow` tool that the job's end stops, a steer sent to Claude just before
  its turn fails, and a lost job that names no refusal. The owner decided on 2027-01-01 to
  document them and not to build their fixes.
- The bar from this release on: a defect is fixed when a lead meets it in ordinary use, when it
  loses work or leaves processes running, or when it turns a required gate red. One that needs a
  kill, a crash or a race of milliseconds becomes a line in the tracker's limits.
- CI failed once on the first version commit, on a test of the install lock that raced its own
  stand-in on the Linux runner. The test is fixed and the race it showed is in the tracker's limits.
- Not run: the optional gates, which need a sign-in or spend model tokens. The tag says so for each.

## 1.4.2 record (2026-12-30)

- Published 2026-12-30 from `ba0f2df`, with CI green on main (52721164789) and on the tag
  (52721950603). A thread's lock left by a killed bridge ends each later bridge at its start
  there, which 1.5.0 fixes.
- The defect: a new sign-in on agy 1.6.5 removes the keychain item `antigravity`
  and saves `antigravity-unified`. The sign-in check knew only the first name, so
  the doctor saved "not ready" and the bridge refused each new Antigravity job with
  `CAPABILITY_UNAVAILABLE`, while `agy` itself worked. 1.4.0 and 1.4.1 have it too.
- Why the 1.4.1 checks missed it: the signed-in run built its adapter with
  `ready: true`, the live upgrade pass does not cover a signed-in Antigravity, and the
  manual gates that send a real job were not rerun. The new front-door gate runs the
  doctor, the bridge and `companion_send`. It fails on 1.4.1 with that refusal and
  passes on the fix.
- After updating, run `agent-companion doctor` once. The bridge reads the saved check
  and does not repeat it.
- CI's steps locally: the affected files only, 108 tests. The whole suite ran on
  GitHub for the fix and for this commit.
- Not rerun for this release: the scripted live pass, which ran on 1.4.1's code the
  same day, and the manual smoke gates that spend model tokens.

## 1.4.1 record (2026-12-30)

- Published 2026-12-30 from `4dd7daa`, with CI green on the branch, on main
  (52714211114) and on the tag (52714972506). It has the Antigravity sign-in
  defect that 1.4.2 fixes.
- What it carries: fixes for the three limits written down for 1.4.0. A Grok job
  waits for every wake Grok promised. After a subagent's own subagent is denied,
  an Antigravity job still waits for a subagent started later. A message the
  companion had, or may have had, without an answer is `unanswered`, and a late
  acknowledgement of a steer settles it. No tool argument changed.
- Each fix starts from tests that fail on the code before it: 3 for Grok, 2 for
  Antigravity and 21 for the message states. The Antigravity limit was also
  there without a steer, which the 1.4.0 record did not say.
- CI's steps locally on Node 26.15.1, before the version commit: 1,436 of 1,436
  tests pass in 72 files and the audit is at 0 vulnerabilities. The three slowest
  files ran in parts beside the rest, and the parts add up to the whole.
- Upgrade check, static: Claude Code 2.1.358 and Grok Build 2.0.31 are `same`,
  Antigravity 1.6.5 is `partial` as always, and their pins changed only in the
  version. Grok's ACP fixtures were recorded again on 2.0.31: one new `_meta` key
  that the bridge does not read. Codex CLI 0.180.0, OpenCode 2.5.1 and Copilot CLI
  1.0.129 did not move.
- Upgrade check, scripted live pass on the installed CLIs: 18 of 18 scenarios.
- Grok Build 2.0.25 and 2.0.31 with a scripted model: 102 promised wakes in 119
  captured wires. On the new rule no wake starts unheld and no job stays held.
- Antigravity on agy 1.6.5, signed in on the operator's account: one steer during
  a command, answered with the task in one turn.
- Not rerun for this release: setup on the operator host, manual smoke gates 3
  and 4, the direct-lead host scenarios, a denied call on a signed-in agy, and a
  Grok job on a signed-in model.

## 1.4.0 record (2026-12-24)

- Candidate: main at `8cf9d87`, 40 commits after the 1.3.1 tag, plus the 1.4.0
  version commit `d20bd28` and the test fix after it. Published 2026-12-24 from that
  last commit, `44ccf59`, with CI green on main (51546902322) and on the tag
  (51549091172).
- GitHub's run on `d20bd28` (51544517604) failed one of 1,421 tests on its Linux
  runner: the new test that makes a real zombie and reads it from `ps`. Its
  child had exited before the shell became `sleep`, and dash collects such a
  child after its next builtin, so no zombie was left to read. The test's child
  now outlives the shell. The supervisor did not change.
- What it carries: steer for a running Copilot job, the accepted pins for all
  six CLIs with the Codex 0.180.0 contract, and a hardening pass over job
  control, delivery acknowledgement, Grok and Antigravity turn ends, the
  OpenCode automations guard, and the transcript readers and views.
- Reviews of the candidate. Two independent reviews of main at `44af6ed`
  found about sixteen defects. The gravest: Codex's command `processId` is a
  random number, not a process id, and the supervisor signalled whatever
  process had it at a job's end; saved results on the operator host hold four
  such attempts that the system refused. The fixes are `4ca5964` through
  `67ec1e4`. A second review of only those fixes found nine more items: six
  are fixed in `ced21d9` through `765d83d` and three are written down as
  limits in [MVP_TRACKER.md](MVP_TRACKER.md) (an Antigravity steer of unknown
  delivery, a subagent started after a subagent's own subagent was denied,
  and one flag for every promised Grok wake). Each fix starts from a test
  that fails on the code before it.
- CI's own command on the 1.4.0 version tree, locally on Node 26.15.1:
  1,421 of 1,421 pass in 72 files, with Codex CLI 0.180.0 installed and its
  contract comparison passing. The audit first reported one low advisory,
  GHSA-fchq-xxfc-3c5m in hono's AWS Lambda adapter. hono comes in through the
  MCP SDK's HTTP transports and the bridge, which serves stdio only, never
  loads that adapter. `8cf9d87` moves hono from 4.13.18 to 4.13.28 in the
  lockfile and the audit is at 0 vulnerabilities. The full run used the
  installed packages with 4.13.18; on a clean `npm ci` of the new lockfile the
  nine test files that load the bridge server pass, 120 of 120.
- Upgrade check on the candidate, static: Codex CLI 0.180.0, Claude Code
  2.1.357, OpenCode 2.5.1, Copilot CLI 1.0.129 and Grok Build 2.0.25 are
  `same`, and Antigravity 1.6.2 is `partial` as always, since a signed-out
  `agy` exposes only its initialization. The check exits 0.
- Upgrade check on the candidate, scripted live pass on the same installed
  CLIs: 18 scenarios green. Command, cold follow-up and interrupt on Claude,
  Codex, Copilot, OpenCode and Grok, OpenCode's HTTP 500 and its new
  `automations` scenario, and Grok's background wake. With the guard's
  argument check broken on purpose, the `automations` scenario fails.
- Grok Build 2.0.25 with a scripted model and a throwaway home: a wake
  promised while no prompt ran started in 54 of 54 cases, one promised during
  a prompt or a wake had no wake of its own in 8 of 15. Ten sequences ended
  by themselves on the final code: a command the model reads during its
  prompt, two commands together and staggered, a subagent ending during the
  turn, and an interrupt. A subagent the model waited for was counted in the
  prompt's usage (100,003 output tokens of 100,003); one in the background
  was not.
- Antigravity on agy 1.6.2, signed in on the operator's account: new and
  cold follow-up jobs, a long command, a steer, a subagent and five denial
  cases each ended by themselves with the denial in the result. Not rerun on
  the final code: a steer under the receipt-only acknowledgement, which rests
  on unit tests and the receipt answers captured in those runs.
- Two real bridges on one state folder, with the end snapshot held for 3 s:
  the second bridge saved the finished job as lost in 5 of 5 runs before the
  job-owner fix, and the lead was woken once with the right result in 10 of
  10 after it.
- Packaging on the 1.4.0 manifests: the Codex package validator passes and
  installs `1.4.0` into its isolated home. `claude plugin validate .` on Claude
  Code 2.1.357 passes with two warnings: the `CLAUDE.md` at the plugin root is
  not loaded as plugin context, and an untracked `assets/.DS_Store` on the
  operator's disk, which no clone holds. `claude plugin test .` passes, 18 of
  18.
- Not rerun for this release: the Homebrew upgrade probes (the formula moves
  to 1.4.0 after the tag), setup on the operator host, manual smoke gates 3
  and 4, the direct-lead host scenarios, a real delegated send to an OpenCode
  and to a Copilot default, and a Grok job on a signed-in model.

## 1.3.1 record (2026-12-19)

- Candidate: main at `6e92110` plus the doctor fix `372db93` and the 1.3.1
  version commit; CI on that exact commit is required before publication.
- The defect, found on the operator host after 1.3.0: on Codex CLI 0.179.0
  `codex plugin list --json` without a marketplace filter asked the remote
  catalog and had not returned after 3 minutes, with and without the host's
  proxy. The doctor and setup waited the 120 s probe limit on it and reported
  Codex's plugin as unknown; a doctor run took 124 s. Codex changed this
  listing upstream the same day (openai/codex #69288) and still consults the
  catalog for a listing without a marketplace filter.
- The fix: the Codex listing names the `agent-companion` marketplace, and
  every host's plugin listing has 20 seconds. On the operator host the doctor
  then took 7 s and reported Codex's plugin installed. `--marketplace` is in
  Codex's plugin command since at least October 2026.
- CI's own command on the 1.3.1 version tree, locally on Node 26.15.1:
  1,183 of 1,184 pass, with the audit at 0 vulnerabilities. The one failure
  is the Codex contract comparison on 0.179.0, as in the 1.3.0 record.
- Upgrade check on the candidate: the static check is unchanged from the
  1.3.0 record and exits 1 on the four pins that release did not accept. The
  scripted live pass is 17 scenarios green on the same installed CLIs.
- Packaging on the 1.3.1 manifests: the Codex package validator passes and
  installs `1.3.1` into its isolated home, and `claude plugin validate .`
  passes with the same two notes.
- Measured once on the operator host, Codex CLI 0.179.0: when a companion job
  started a Codex thread, Codex refreshed the Git marketplace snapshot by
  itself, reinstalled the plugin from main's head and reported its four hooks
  `modified`. No upgrade command had been run. Every earlier update on that
  host had been an explicit command.
- Not rerun for this release: the Grok Build 2.0.25 measurements, the Homebrew
  upgrade probes, setup on the operator host, manual smoke gates 3 and 4 and
  the direct-lead host scenarios. The 1.3.0 record below is from the same day.

## 1.3.0 record (2026-12-19)

- Candidate: main at `c3542e9` plus the Homebrew, Grok Build 2.0 and
  transcript commits through `7ea3888`, and the 1.3.0 version commit; CI on
  that exact commit is required before publication.
- Published 2026-12-19 from `6f63bf2`. CI on Node 26 on that commit (run
  50473497614) and on the tag (run 50475711099): 1,183 tests, 1,182 pass and
  one skips, the contract drift test with no Codex on the runner.
- CI's own command on the 1.3.0 version tree, locally on Node 26.15.1:
  1,182 of 1,183 pass, with the audit at 0 vulnerabilities. The one failure
  is `the committed contract still matches the installed codex`: Codex CLI
  0.179.0 against the contract generated from 0.172.0. GitHub's runner has no
  Codex and skips that comparison. The run shared the machine with another
  job at a load average of 35 to 77.
- Upgrade check on the candidate, static: Claude Code 2.1.353 and Grok Build
  2.0.25 are `same`. Codex CLI 0.179.0, OpenCode 2.5.1, Copilot CLI 1.0.129
  and Antigravity 1.6.1 are `changed` against the pins accepted for 0.172.0,
  2.4.3, 1.0.118 and 1.5.21, and the check exits 1. Codex added one
  notification and changed four shapes; no thread routing moved. OpenCode
  changed or added 28 entries the adapter reads and added seven tables.
  Copilot's update kinds lost `config_option_update` and gained
  `available_commands_update`. Antigravity removed one auth method, turned
  audio prompts on and added six capability entries. This release accepts
  Grok's pin only.
- Upgrade check on the candidate, scripted live pass on the same installed
  CLIs: 17 scenarios green. Command, cold follow-up and interrupt on Claude,
  Codex, Copilot, OpenCode and Grok, OpenCode's HTTP 500 and Grok's background
  wake. `command` now also reads the saved transcript: it must be recognized
  and hold the command with exit code 0. Before this release that read
  reported unrecognized records on Claude Code 2.1.353 and Copilot CLI 1.0.129
  and found no transcript on Grok Build 2.0.25.
- The static probe and each live scenario now have 30 seconds, up from 15.
  Grok Build 2.0.25 unpacks a 360 MB runtime on its first start in a fresh
  home: 5.4 s to a session against 1.2 s in a reused home. On a loaded machine
  its static probe took 15.2 s and its `command` scenario 13.9 s.
- Grok Build 2.0.25 with a scripted model: a background command, a monitored
  command, a foreground command that outlived its wait and a background
  subagent each held the job and returned their wake answers. The saved
  session was read while a command ran, after Grok exited and after a cold
  resume. Seven ACP sessions and four saved sessions are recorded as fixtures.
  A signed-in turn was not run: Grok is signed out on the operator host.
- Homebrew 7.0.21: see the Homebrew install row above. From a keg,
  `setup.sh` saves Homebrew's `opt` path for the OpenCode link and the
  launcher. A throwaway formula upgraded from one version to the next kept
  both working; before the fix the link dangled and the launcher exited 127.
  A real OpenCode 2.5.1 service in an isolated home on its own port loaded the
  plugin through the `opt` link before and after the keg changed. From a keg
  `setup.sh` refuses Claude, Codex and Copilot and names each host's own
  commands. The formula moved to 1.3.0 after the tag; see that row.
- Packaging on the 1.3.0 manifests: the Codex package validator passes and
  installs `1.3.0` into its isolated home. `claude plugin validate .` passes
  with two notes: the folder also holds a marketplace manifest, and the
  command does not check the hooks module.
- Two tests that depended on machine load were fixed. A Codex adapter test
  waited forever when a job's start passed the controller's 10 s deadline:
  the test's control request went to a fake that the failed job had already
  stopped. It now fails with `fake codex app-server exited`. Thirty copies at
  once reproduced it in 16 of 90 runs; after the fix all 90 finished, 77
  passing. The `ps` exit-message test reported a timeout when its fake `ps`
  took over a second; that case now runs without the deadline.
- Not rerun for this release: setup on the operator host, manual smoke gates
  3 and 4 (a real delegated send to an OpenCode and to a Copilot default) and
  the direct-lead host scenarios on the four hosts. A send to Grok from the
  installed Claude Code plugin was refused `AUTH_REQUIRED`, as designed for a
  signed-out Grok. Codex desktop and older Claude Code versions remain open.

## 1.2.0 record (2026-12-04)

- Candidate: main at `949c672` plus the 1.2.0 version commit; CI on that exact
  commit is required before publication.
- CI on `d77253a` (run 47257209977) and `949c672` (run 47259077693), Node 26:
  green. CI's own command passed locally 1,147/1,147 at `c4b9e8a`, the tree
  that `d77253a` merged, and again on the 1.2.0 version tree, with the audit
  at 0 vulnerabilities.
- Upgrade check at `949c672`, static: Codex CLI 0.173.0, Claude Code 2.1.334
  and Grok Build 1.0.98 are `same`. OpenCode 2.4.4 and Copilot CLI 1.0.119 are
  `changed` against the pins accepted for 2.4.3 and 1.0.118, and the check
  exits 1: 24 entries the OpenCode adapter reads changed fingerprint, and
  Copilot's update kinds lost `config_option_update` and gained
  `available_commands_update`. Antigravity 1.5.22 is `partial`, as designed.
  This release accepts no pins.
- Upgrade check at `949c672`, scripted live pass on the same installed CLIs:
  17 scenarios green. Command, cold follow-up and interrupt on Claude, Codex,
  Copilot, OpenCode and Grok, OpenCode's HTTP 500 and Grok's background wake.
- Native installs, update and removal: see the five gate rows above.
- Packaging on the 1.2.0 manifests: the Codex package validator passes and
  installs `1.2.0` into its isolated home. `claude plugin validate .` passes
  with one warning: the `CLAUDE.md` at the plugin root is not loaded as plugin
  context.
- Operator host at `949c672`: `bash setup.sh --host all --yes` finished
  installed for Claude, Codex, OpenCode and Copilot. Codex's `hooks/list`
  reported the plugin's four hooks `modified` after the refresh and `trusted`
  after "Trust all and continue". The doctor reported all four plugins and
  exit 0. No job was sent from a session started after that setup.
- Manual smoke gates 3 and 4, a real delegated send to an OpenCode and to a
  Copilot default, were not rerun for this release. On the operator host the
  doctor dates OpenCode's last finished job 2026-12-03 and has none for
  Copilot, whose sign-in it cannot check.
- Not rerun for this release: the direct-lead host scenarios on the four
  hosts. A Claude session with a job from a marketplace install was not run
  before the release; it was measured afterwards, see the Native Claude
  install row. Codex desktop and older Claude Code versions remain open.

## 1.1.0 record (2026-12-02)

- Candidate: main at `21544ad` plus the 1.1.0 version commit; CI on that exact
  commit is required before publication.
- CI on `23fb090` (run 46928434262, Node 26): 992 tests, 991 pass and one skips
  (the Codex wire-contract drift test, with no Codex on the runner). Locally the
  33 suites the Grok companion and the transcript location touch passed 596/596,
  and the 12 suites the three later fixes touch passed 188/188 at `21544ad`.
- Upgrade check at `21544ad`: the static pins match for Codex CLI 0.172.0,
  Claude Code 2.1.334, OpenCode 2.4.3, Copilot CLI 1.0.118 and Grok Build 1.0.98;
  Antigravity 1.5.21 is `partial`, as designed for a signed-out ACP start. The
  scripted live pass ran 17 scenarios green: command, cold follow-up and
  interrupt on Claude, Codex, Copilot, OpenCode and Grok, OpenCode's HTTP 500
  and Grok's background wake.
- Grok Build on the operator's grok.com login: see the gate row above.
- Packaging on the 1.1.0 manifests: the Codex package validator and
  `claude plugin validate .` pass.
- Installed form, operator host: a Claude Code 2.1.334 lead on the plugin at
  `6721387` sent a read-only review to Grok (`grok-4.7`, effort `medium`). The
  acknowledgement armed the inbox-socket wake. `companion_status` returned
  `transcript` for the running job with an existing `updates.jsonl`. The result
  came once through `companion_wait` and the owned tree was verified gone. The
  hook delivery after a wake was not exercised on this run. Grok's first model
  call was rate limited (HTTP 429) and retried by Grok; that run produced the
  two fixes at `65c56b7` and `21544ad`.
- Not rerun for this release: the direct-lead host scenarios on the four hosts.
  Codex desktop and older Claude Code versions remain open.

## 1.0.0 record (2026-11-23)

- Candidate: the merge of `feat/threads` into main plus the 1.0.0 version
  commit; CI on that exact commit is required before publication.
- Hermetic suite: 898/898 at `ecc9038` (402 s, Node 26.13.0); the required
  Codex bridge change added suites run green (31/31). Release validator and
  `claude plugin validate .` OK.
- Installed form, operator hosts: Claude Code 2.1.330 lead sent to OpenCode's
  free model, was woken through its inbox socket and got the result once by
  hook. Codex 0.171 through its daemon: lead identity, `codex queue` wake, hook
  delivery 0.6 s after the job ended, and `/quit` with
  `thread_unload_delay_secs = 0` ending a running job in bridge loss after
  3.5 s.
- Live bridge check, 2026-11-23 (isolated homes, local Ollama `gpt-oss:20b`, 32k context): Copilot CLI 1.0.114 recalled the code word on the same thread and refused steer with `intervention_unavailable` (reason `capability`). Claude Code 2.1.330 steer joined two messages in one turn. On both companions, queue ran a second turn. Interrupt ended the first turn as `interrupted` and answered in the second.
- Codex desktop and older Claude Code versions remain open. Gates 3, 4 and
  7 to 11 were not rerun in full for this release.

### Copilot CLI host

On 1.0.114 in a disposable profile, two setup runs produced one enabled local
marketplace plugin and one bridge. A plain TUI joined its notice extension.
The installed launcher advertised six tools and refused both direct status
calls (missing and forged lead) with `LEAD_REQUIRED`. Two open roots had
separate registrations. A forged read of the other root's actual thread
returned `THREAD_NOT_YOURS`; the owner listed it. Clearing one replaced its
registration while the other root survived. A marked ACP session started the
unrelated control MCP with no additional bridge startup or notice registration. The independent
post-tool hook's canary accompanied a successful native status result. Doctor
pinged three live registrations; with extension loading disabled in a fresh
TUI, doctor reported zero. Disable, enable, update and uninstall were exercised
in a separate isolated profile.

The installed bridge delivered a failed job's completion to the idle owning
root. The shared jobs view displayed that failed job. The process census
returned EPERM in this sandbox. In a separate model-driven send the local
model supplied an invalid `mode: "sync"` and invented a thread ID; the bridge
refused the call. The send description now specifies the first-send fields
and exposes the supported modes in its schema. A controlled wake
was acknowledged 759 ms into a separate 12 s native tool call that then
completed successfully. Acknowledgement measures acceptance by the session.
GPU qualification remains open for successful supervised send, wait/read,
follow-up and cancellation across reachable companions; model receipt after a
queued busy/background wake; concurrent completions and wait races; sibling
and nested subagent ownership and wait; disabled or late extension fallback;
one-hour idle retention, the full 1,200 s wait, cancelled wait and job survival;
clear, crash and exit during work; and recursion on a real start and resume.
Private Ollama stopped after this run. Port 11435 refused connections.
[Installed-product checks](../probes/copilot-host/README.md#installed-product)
