# Onboarding: plan

Status: approved 2026-12-03. Stage 1 is built on `feat/onboarding` (2026-12-04) and lands
before the next release. The install reruns from GitHub in [Release readiness](RELEASE_READINESS.md)
wait for the merge to `main`. Stage 2 lands with the Antigravity host. npm is cut.
A Homebrew install was added on 2026-12-19; see [Homebrew](#homebrew).

## Goal

A new user gets from nothing to a first delegated job without a dead end, on
any install path, and every path runs the same code.

## Decisions

Decisions 1 to 6, 9 and 13 are the user's (2026-12-02 and 2026-12-03). The
rest were proposed with the plan and approved with it on 2026-12-03.

1. **Onboarding comes before the next release**, and before the Antigravity host.
2. **Two install paths are first-class:** each host's own install from GitHub,
   and a clone with `setup.sh`. The `agent-companion` command is a third entry point.
3. **One implementation behind every entry point.** Entry points may differ in
   how they start, never in what they run.
4. **Our flow shows the whole catalog with a clear recommendation.** That is
   `agent-companion setup` and `setup.sh`.
5. **An install we do not control saves the first named companion.** With no
   default saved, the first send that names a companion saves it and says so.
   A send that names none is refused with what is known and the command to run.
6. **Scope:** stage 1 now; stage 2 with the Antigravity host; no npm package.
   The npm name `agent-companion` belongs to another project, so
   `npx agent-companion` would run someone else's code.
7. **The catalog still starts no process.** Readiness stays explicit evidence
   ([Architecture](ARCHITECTURE.md), line "Catalog requires no lead identity,
   starts no process and writes no state"). A synchronous probe in the bridge
   can stall every running job. Stage 1 fixes where the evidence is kept and
   who writes it.
8. **Defaults are still saved only after install and readiness succeed.**
   Setup's order stays. Its tests become opt-in, which removes the common way
   to finish without a default.
9. **Recommendation rule.** The recommended companion is the first that is
   ready with a verified sign-in and is a different product from the host, in
   a rank kept in the registry: Codex, OpenCode, Antigravity, Copilot, Claude,
   Grok. The two that run without a sandbox come last. A Claude host gets
   Codex; a Codex host gets OpenCode. Each row shows its reason.
10. **The launcher points at one install and never moves backwards.** The
    bridge writes it when it is missing, when its target is gone, or when its
    target is an older version. It never touches a file it did not write.
11. **OpenCode stays on clone and `setup.sh` in stage 1.** Its plugin folder
    needs the rest of the repo, so a subfolder install cannot work. Its native
    install is a stage 2 question.
12. **No migration.** A readiness file in the old place is ignored; one
    `agent-companion doctor` rewrites it.
13. **Ready means a job has started.** (The user's, 2026-12-03: "Verify with
    one real start".) An installed CLI with a passing sign-in check is not
    proof: on 2026-12-03 two companions that counted as ready could not start
    a job. Guided setup asks before running one small job on the chosen
    default, then saves it. The job uses that companion's quota, so setup
    never runs it unasked. Doctor and the catalog say "not verified" for a
    companion that has not started a job yet.

## Evidence (measured 2026-12-02, throwaway profiles)

| Fact | How it was established |
| --- | --- |
| Claude marketplace install lands in `plugins/cache/agent-companion/agent-companion/<version>`, writes no launcher and no default, and has no packages until a session starts | Isolated `CLAUDE_CONFIG_DIR` install |
| Codex 0.173.0 accepts this repo as a marketplace: `codex plugin marketplace add thangaram611/agent-companion`, then `codex plugin add agent-companion@agent-companion` | Isolated `CODEX_HOME`, from GitHub |
| Copilot 1.0.118 installs from GitHub; a direct `owner/repo` install warns it is deprecated, the marketplace form is the lasting one | Isolated `COPILOT_HOME`, from GitHub |
| The bridge installs its own packages at first start on a native install | Launcher started from a Codex-installed copy and from a bare export as Copilot; both answered `initialize` |
| `setup.sh` runs 993 tests by default: 243 s, 1,116 lines of output | A real setup run |
| The catalog reports all six companions as `not checked` | `companion_catalog` in the installed plugin |
| Readiness is written under `~/.claude/agent-companion` for every host, so the other three bridges never read it | Code: `scripts/onboard.mjs` never sets the host; `lib/hosts/index.mjs` falls back to `claude` |
| `--list-companions`, which the catalog recommends, writes no readiness | Code: only `--set-default` calls `writeCompanionChecks` |
| A cached `ready: false` keeps refusing after the user installs that CLI | Code: `companionReady` in `lib/companion-diagnostics.mjs` |
| Refusals and doctor name `node scripts/onboard.mjs`, which only a clone has | `bridge-server/tools.mjs`, `lib/doctor.mjs` |
| `--yes` with several ready companions exits 2 with no default; there is no recommendation logic | `scripts/onboard.mjs` |
| Doctor fails without jq, which only `setup.sh` needs | `lib/doctor.mjs` |
| The README has no clone command and no native commands for Codex or Copilot | README |
| No host has a post-install hook or puts plugin files on the user's shell PATH | Vendor docs for all five |
| An installed companion can count as ready and still be unable to start: OpenCode with no default model failed in 3 s with `ModelSelectionUnverified`; Copilot on an account without Copilot access; neither job told the lead why | Two real jobs from another session, 2026-12-03: bridge records and Copilot's own log |
| With our Copilot host plugin enabled and experimental mode on, a Copilot companion job never opened its session on Copilot 1.0.118 and 1.0.119 (24 ms with no extension, no answer in 30 s with one; a plain user extension without our plugin does the same). The first fix, `--no-experimental`, was saved to the profile and turned the host's wake off. Fixed on main in `aaa80fe`: the job's environment sets `COPILOT_PLUGIN_DIR_ONLY=true`, which hides installed plugins from that process | Throwaway homes, local Ollama, 2026-12-03 |

Not measured: a first real session on a native Codex or Copilot install (hook
trust, lead identity, wake). Chunk G2 measures it.

## Design

**Readiness evidence** moves beside `settings.json` in the shared config
directory, so every host's bridge reads the same file. Every explicit check
writes it: `setup`, `doctor` and `--list-companions`. The catalog and status
keep reading it without probing. A cached "not installed" verdict gives way
once the binary resolves, which needs no process. A finished job is evidence
too: the catalog already shows each companion's last run.

**One way to name the CLI.** A helper returns `agent-companion <command>` when
the launcher exists and its target does, otherwise
`bash "<plugin root>/hooks/launch-ui.sh" <command>`. Every refusal, hint and
doctor line uses it.

**The launcher** is written by one module with two callers: `setup.sh` and the
bridge at start. The bridge skips it inside a companion job and prints nothing
(stdout belongs to MCP). The launcher line carries the packages folder the
bridge resolved, so `agent-companion ui` finds `ink` on every host.

**`agent-companion setup`** is the guided flow on the existing onboarding
code: a table of all six companions (installed, version, sign-in, risk), one
recommended row with its reason, a prompt in a terminal, the recommendation
under `--yes`. It saves the default after readiness succeeds and writes the
evidence. `setup.sh` calls the same planner.

**`agent-companion doctor`** runs from any install and needs no jq. It reports
each host (CLI found, plugin installed, what the host still needs, such as
Copilot's experimental mode) and each companion, prints the native install
commands for a host without the plugin, and writes the evidence.

**First named companion.** The bridge saves it once the companion has
accepted the job, and only when no default exists and no environment override
is set. The acknowledgement gains `default_saved`.

## Chunks

The work is cut into small chunks. Each chunk is one change with its own
check, sized for one coding job and one review. A chunk starts with a failing
test, ends with its suites green, and is committed before the next begins.
The order matters: a later chunk uses what an earlier one added.

Baseline (2026-12-03, before any change): the ten affected suites pass,
163 tests, no failures.

### A. Readiness evidence

| Chunk | Change | Check |
| --- | --- | --- |
| A1 | Readiness evidence is one file beside `settings.json`, read by every host's bridge | A process running as Codex reads what a process running as Claude wrote |
| A2 | `--list-companions` and `--doctor` write what they checked | The file exists after each, with a check time |
| A2b | One doctor command: `scripts/doctor.mjs` saves what it checked, and `onboard.mjs --doctor` is removed. Found in review of A2: the README's doctor command saved nothing and the other one probed every companion twice | The documented doctor command writes the file; no second copy of the saved shape remains |
| A3 | A cached "not installed" verdict gives way once the CLI is on the PATH | That case sends; a cached sign-in blocker still refuses; "catalog spawns no process" stays green, unchanged |

### B. Launcher

| Chunk | Change | Check |
| --- | --- | --- |
| B1 | The launcher writer moves into `lib/`; setup's behaviour is unchanged | Existing launcher and setup suites pass without edits to their assertions, except the sentinel text |
| B2 | The bridge writes the launcher at start: when missing, when its target is gone, or when its target is older | Each case, plus: same version elsewhere is left alone, a newer target is left alone, a foreign file is kept, a companion job writes nothing, stdout stays empty, a path under the real home throws under test |
| B3 | `agent-companion ui` finds its packages on every host | The launcher names the packages folder; the UI starts from a copy whose packages live outside it |

### C. Guided setup

| Chunk | Change | Check |
| --- | --- | --- |
| C1 | Recommendation: a rank in the registry; the planner takes it under `--yes` and shows it when it asks | Several ready companions give a choice and a printed reason, not exit 2; a failed readiness check still saves nothing |
| C2 | `agent-companion setup` and `agent-companion doctor` exist; doctor no longer needs jq | Both run from the launcher; doctor passes without jq; the command list test is updated |
| C2b | `agent-companion setup` saves what it chooses, as `setup.sh` does: measured 2026-12-03, `agent-companion setup --yes` picked the recommendation, saved nothing and exited 0. A run with a saved default shows the companions, the default and how to change it | `setup --yes` and `setup --companion <id>` save after readiness succeeds; a failed readiness check saves nothing; a saved default is kept and shown |
| C2c | `agent-companion setup` run with no `--host` recommends against the hosts in use, from the doctor's host facts (plugin installed, or set up from a clone); with none found the rule keeps its sign-in preference and names no host | A Copilot-only install is not treated as a Claude and Codex host; an explicit `--host` works as before |
| C3 | Doctor reports each host: plugin installed, what the host still needs, and the native install commands when the plugin is absent | A host without the plugin shows its two commands; Copilot without experimental mode is reported |

| C3b | The doctor finds each host's CLI the way companion discovery finds the same binary (its `*_BIN` variable, then the known install paths); today only Codex does, and the other three read PATH alone | A host CLI outside PATH that its companion check finds is reported as found |
| C4 | Guided setup asks before running one small job on the chosen default (the existing `--smoke` check), and saves the default only when that job finishes | Yes runs the job and saves on success; a failed job saves nothing and prints the job's reason; no runs nothing and says the default is not verified; `--yes` never runs it |
| C4b | `setup.sh` in a terminal asks the same question, through the same code | A terminal run of `setup.sh` without `--yes` reaches the question; `--yes` and a run without a terminal never do |
| C5 | Doctor and the catalog say "not verified" for a companion that has never started a job, and "verified" with the time of its last finished job | A companion with a finished job reads verified; one with only an install and sign-in check reads not verified |
| C5b | A ready companion whose sign-in cannot be checked without a job reads "installed, sign-in not checked" in the doctor, the catalog, guided setup, `setup.sh`'s preview and the recommendation's reason, until a job has finished on it. Found 2026-12-03: Grok and Copilot read "ready" in a home with no sign-in | Unknown sign-in and no finished job shows the new words; a finished job, or a known sign-in, keeps today's text |

### D. First use

| Chunk | Change | Check |
| --- | --- | --- |
| D1 | With no default saved, the first accepted send that names a companion saves it; the acknowledgement says so | Saved once; a second send changes nothing; an environment override saves nothing; a failed start saves nothing |

### E. Messages

| Chunk | Change | Check |
| --- | --- | --- |
| E1 | Refusals, hints and doctor name a command that exists in every install; the "no default" refusal lists what was ready at the last check | Each text asserted with and without a launcher; no `scripts/onboard.mjs` in a user-facing string |

| E2 | A job that fails before its first turn says why and what to do. Found 2026-12-03: an OpenCode job with no default model and a Copilot job that never opened its session both reached the lead as `history_create_failed` with no next step | OpenCode without a model names the missing model and how to pass or save one; a companion that does not answer session creation in time says so and names the limit; a sign-in refusal keeps its steps |

### F. `setup.sh`

| Chunk | Change | Check |
| --- | --- | --- |
| F1 | Tests run only with `--with-tests`; `--skip-tests` is removed along with its uses in the host probes and docs | A default run starts no test process; `--with-tests` does; "a failed install keeps the old default" stays green |
| F2 | Copilot's steps print pass or fail and verify the MCP entry | A failed Copilot step ends setup with its message |
| F3 | `setup.sh` picks Node through the hooks' resolver. Found 2026-12-03: it took the first `node` on PATH and refused an old one while the installed plugin ran on a newer Node elsewhere | An old `node` first on PATH with a qualifying Node elsewhere reaches the usage text; with none, the shared refusal |

### G. Native installs, by hand

| Chunk | Change | Check |
| --- | --- | --- |
| G1 | README Quick start: native commands for Claude, Codex and Copilot; the clone command for all four; update and removal for both paths; what each host asks on first use | Every command in it was run in a throwaway profile |
| G2 | Qualify a native Codex install (scripted model) and a native Copilot install (local Ollama): bridge starts, lead identified, send acknowledged, wake, default saved | Recorded in [Release readiness](RELEASE_READINESS.md) |
| G3 | Claude marketplace: validate, isolated install, first-start packages. A real session uses the owner's login and is asked for first | Recorded in [Release readiness](RELEASE_READINESS.md) |

### H. Docs

| Chunk | Change | Check |
| --- | --- | --- |
| H1 | [Architecture](ARCHITECTURE.md), [Live view plan](LIVE_VIEW_PLAN.md), [Defaults plan](DEFAULTS_PLAN.md), `CLAUDE.md` and the [tracker](MVP_TRACKER.md) say what the code now does | A read of each changed claim against the code |

A to F are coding jobs. G and H are done by hand.

## Homebrew

Added 2026-12-19. The user's decision: Homebrew installs the command first,
then OpenCode registers from Homebrew's copy. The other hosts keep their own
installs.

14. **A tap, not homebrew-core.** The formula lives in
    `thangaram611/homebrew-tap`. Homebrew's audit asks 75 stars, 30 forks or
    30 watchers of a core formula's repository. This one has 1, 1 and 0.
15. **The formula installs the release tree** with its packages and puts
    `agent-companion` on the PATH, run by Homebrew's Node. The keg holds what
    a clone holds, so both run the same code.
16. **Claude, Codex and Copilot are not served from Homebrew's copy.** Claude
    and Codex copy the plugin into their own caches at install, so
    `brew upgrade` could not update them. Copilot loads a local marketplace in
    place; whether that survives an upgrade is not measured.

Measured 2026-12-19 on Homebrew 7.0.21:

| Fact | How it was established |
| --- | --- |
| The v1.2.0 tag archive needs no change: `npm ci` installs 134 packages with no native module, and the command and the bridge run from the copy | A copy of the archive, an empty home and Homebrew's Node 26.15.1 as the only Node |
| Homebrew refuses to load a formula from a tap it does not trust; `brew install` with the formula named in full trusts that formula | `brew audit` before the install was refused; the install printed `Trusted formula` |
| Homebrew moves `README.md` and `LICENSE` from `libexec` to the keg's root. `scripts/build-codex-marketplace.mjs` copies both, so Codex setup from the keg cannot build its package | The installed keg; the script's file list |
| `brew upgrade` deletes the old keg at once. Before the fix, `setup.sh` and the launcher saved the versioned Cellar folder: after the upgrade the OpenCode link dangled, the launcher exited 127, a rerun of setup refused with an unlink instruction, and a bridge start rewrote the launcher to the new Cellar folder | A throwaway formula in a local tap at two versions, a sandbox home and a fake `opencode`, on `c3542e9` |
| With `stableRoot`, both go through `opt/<name>/libexec`: after the upgrade the link resolves, the launcher runs, a rerun of setup exits 0 and a bridge start leaves the launcher unchanged | The same probe on the fixed tree |
| A host's bridge writes `~/.local/bin/agent-companion`. Where that directory comes first on the PATH it runs in place of Homebrew's command, and Homebrew says so at install | The install on a machine with both |

| Chunk | Change | Check |
| --- | --- | --- |
| I1 | Done 2026-12-19. The formula, the tap and the README's Homebrew commands | `brew install thangaram611/tap/agent-companion`, `brew test`, `brew style` and `brew audit --strict --online` pass on the published tap |
| I2 | Done 2026-12-19, released in 1.3.0. `stableRoot` in `lib/hosts/runtime.mjs` maps a keg's folder to Homebrew's `opt` path. `setup.sh` uses it for the OpenCode link and `lib/ui-launcher.mjs` for the launcher. The user runs `bash "$(brew --prefix agent-companion)/libexec/setup.sh" --host opencode` | A link and a launcher made from one keg work from the next version's keg, and a rerun of setup after the upgrade exits 0: in the suites with a keg-shaped fixture, and live with Homebrew |
| I2b | Done 2026-12-19, released in 1.3.0. From a keg, `setup.sh` refuses `--host claude`, `codex`, `copilot`, `both`, `all` and a detected host other than OpenCode, with exit 2 and the pointer to the doctor. The doctor's OpenCode hint from a keg is `bash "<opt path>/setup.sh" --host opencode` | Twelve refusals in the setup suite, each with no npm call and no launcher; the hint for a plain and a keg-shaped root; both seen live from a throwaway keg |
| I3 | Done 2026-12-19. The formula points at 1.3.0, depends on jq where the system has none, and its caveats print the OpenCode command | `brew upgrade` from 1.2.0, `brew test`, `brew style` and `brew audit --strict --online` pass on the published tap; from the installed keg `setup.sh` refuses another host and registers a real OpenCode service through the `opt` path |

A real OpenCode 2.5.1 service loaded the plugin through the `opt` link
(2026-12-19, isolated homes and service port, no model turn): the plugin was
active and the bridge connected, from the first version's folder and, after
the keg moved to a second version, from that one.

Open, found 2026-12-19 and not fixed: an OpenCode link that already points
into the Cellar folder is kept on a rerun, because it resolves to the same
plugin. Only a keg at 1.2.0 could have made one, and no release told anyone
to run setup from it.


## Later

- **Stage 2, with the Antigravity host:** host registration moves from
  `setup.sh` into the host registry, so `setup.sh` and
  `agent-companion setup --host <id>` are one implementation. OpenCode's
  native install is decided there.
- **Cut:** an npm package. Revisit when users ask and a name is chosen.
- **Backlog, found 2026-12-03:**
  - The upgrade check's live pass runs Copilot with our host plugin enabled.
    The session-creation hang on Copilot 1.0.118 passed that check because
    its throwaway home has no plugin.
  - Copilot's `403 ... not authorized to use this Copilot feature` at session
    creation is reported as a sign-in refusal with its steps. Today only the
    protocol's own sign-in code is.
  - A Copilot login without Copilot access can still run a local model, but
    only with `COPILOT_OFFLINE=true` in the companion's environment. Decide
    whether the bridge should carry per-companion environment.
  - The Copilot host flow on 1.0.118 is rerun: in ACP mode our extension did
    not join even without the job marker (throwaway home, not the host's own
    interactive mode).

## After merge

- Restart Claude sessions; run `bash setup.sh --host codex` and re-trust its hooks.
- Run `agent-companion doctor` once to write the shared readiness file.

## Risks

- **A second writer of settings.** The bridge writes once, only when no
  default exists, through the same atomic edit the command uses. A person
  saving at the same instant can still lose one of the two writes.
- **A plugin writing outside its folder.** The launcher is three lines in
  `~/.local/bin` (four for an install that keeps its packages elsewhere), logged when written, shown by doctor and documented under
  removal.
- **The recommendation is a judgement.** The rank lives in the registry and
  each row prints its reason, so a user can disagree and pick another row.
- **Native installs depend on each vendor's install command.** Chunk G's
  checks rerun after each host upgrade, beside the upgrade check.
