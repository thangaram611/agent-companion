# Onboarding: plan

Status: approved 2026-12-03; building. Stage 1 lands before the next release.
Stage 2 lands with the Antigravity host. npm is cut.

## Goal

A new user gets from nothing to a first delegated job without a dead end, on
any install path, and every path runs the same code.

## Decisions

Decisions 1 to 6 and 9 are the user's (2026-12-02 and 2026-12-03). The rest
were proposed with the plan and approved with it on 2026-12-03.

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

Not measured: a first real session on a native Codex or Copilot install (hook
trust, lead identity, wake). Step 7 measures it.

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

**First named companion.** The controller saves it where it already saves a
thread's overrides: after the adapter accepts the job. It saves only when no
default exists and no environment override is set. The acknowledgement gains
`default_saved`.

## Steps

Each step starts with a failing test and ends with its module's suites green.

### Step 0: Baseline

- Run the affected suites and record the counts.
- Check: `scripts/onboard.test.mjs`, `scripts/setup-codex-install.test.mjs`,
  `scripts/install-ui-launcher.test.mjs`, `lib/doctor.test.mjs`,
  `test/tools.test.mjs`, `bridge-server/conversation.test.mjs`,
  `hooks/launch-ui.test.mjs`, `hooks/launch-agent-bridge.test.mjs` pass.

### Step 1: Shared readiness evidence

- Store `companion-checks.json` in the shared config directory.
- `--list-companions` and `doctor` write what they checked.
- A cached "not installed" verdict yields when the binary resolves.
- Checks: a bridge started as Codex reads evidence that onboarding wrote; the
  list command writes it; the stale verdict yields; "catalog is ownerless,
  spawns no process" stays green unchanged.

### Step 2: Messages every install can follow

- Add the helper; use it in `COMPANION_UNCONFIGURED`, the readiness hint, the
  catalog and doctor.
- Checks: each text is asserted; a guard fails on `node scripts/` in any
  user-facing string under `bridge-server/` and `lib/`.

### Step 3: The plugin writes the launcher

- Move the writer into `lib/`; `scripts/install-ui-launcher.mjs` becomes its
  command-line entry. Call it from bridge start.
- Checks: missing, target gone, older target, same version (no write), a
  file without the sentinel (kept), a companion job (skipped), no stdout
  output. Under `node --test`, a write beneath the real home throws.
- Live check: `agent-companion defaults` and `agent-companion ui` run from a
  native Codex install and a native Copilot install in throwaway homes.

### Step 4: `setup` and `doctor`

- Add both commands to `hooks/launch-ui.sh`.
- Add the rank to the registry, and the rule and the table to the planner.
- Remove jq from doctor's verdict; add the per-host section.
- Checks: several ready companions give a recommendation, not exit 2; the
  reason is printed; a failed readiness check saves nothing (existing tests
  stay); doctor passes without jq; the command list test is updated.

### Step 5: First named companion becomes the default

- Save after the adapter accepts; add `default_saved`; list known readiness in
  the refusal.
- Checks: saved once; a second send changes nothing; an environment override
  saves nothing; a failed start saves nothing; the exact acknowledgement test
  is updated first.
- Live check: an isolated Codex host with the scripted model writes the
  shared settings file. Codex's sandbox refused a model-run write there
  ([Defaults plan](DEFAULTS_PLAN.md)); the bridge is a different process and
  this must be seen.

### Step 6: `setup.sh`

- Tests run only with `--with-tests`. Remove `--skip-tests` and update the two
  host probes and the docs that pass it.
- Copilot steps print pass or fail and verify the MCP entry.
- Checks: the default run starts no `node --test`; `--with-tests` does; the
  three "failed install keeps the old default" tests stay green.

### Step 7: Native installs documented and qualified

- README Quick start: native commands for Claude, Codex and Copilot; clone
  with its command for all four; update and removal for both paths; what each
  host asks on first use.
- Qualify by hand, in throwaway homes, at no cost: Codex native install with
  the scripted model; Copilot native install on local Ollama. Each must show
  the bridge starting, the lead identified, a send acknowledged and the wake.
- Claude marketplace: `claude plugin validate .`, an isolated install and
  first-start packages. A real session uses the owner's login, so it is asked
  for first.
- Check: results recorded in [Release readiness](RELEASE_READINESS.md).

### Step 8: Docs

- [Architecture](ARCHITECTURE.md): where readiness lives and who writes it;
  the bridge writes the launcher; the default saved on a first named send.
- [Live view plan](LIVE_VIEW_PLAN.md): the launcher is no longer setup's alone.
- [Defaults plan](DEFAULTS_PLAN.md): the bridge is a second writer of settings,
  once, when no default exists.
- `CLAUDE.md` module table and [tracker](MVP_TRACKER.md).

## Later

- **Stage 2, with the Antigravity host:** host registration moves from
  `setup.sh` into the host registry, so `setup.sh` and
  `agent-companion setup --host <id>` are one implementation. OpenCode's
  native install is decided there.
- **Cut:** an npm package. Revisit when users ask and a name is chosen.

## After merge

- Restart Claude sessions; run `bash setup.sh --host codex` and re-trust its hooks.
- Run `agent-companion doctor` once to write the shared readiness file.

## Risks

- **A second writer of settings.** The bridge writes once, only when no
  default exists, through the same atomic edit the command uses. A person
  saving at the same instant can still lose one of the two writes.
- **A plugin writing outside its folder.** The launcher is three lines in
  `~/.local/bin`, announced once, documented under removal.
- **The recommendation is a judgement.** The rank lives in the registry and
  each row prints its reason, so a user can disagree and pick another row.
- **Native installs depend on each vendor's install command.** Step 7's
  checks rerun after each host upgrade, beside the upgrade check.
