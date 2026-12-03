// Companion readiness diagnostics.
//
// Answers "is this user's machine ready to delegate to <companion>?" without
// spending AI quota or running a task. Readiness is deliberately explicit:
//
//   installed   — binary resolves and a version command succeeds.
//   authenticated — proven cheaply (true), proven-not-configured (false), or
//                   unprovable-without-a-task ('unknown'). Never false-green.
//   permission.readyForNonInteractive — can the bridge run unattended without
//                   hanging on an approval prompt?
//   ready       — usable by companion_send with no hard blockers.
//
// `run` and `env` are injectable so tests can simulate any machine state.

import {
  getCompanionById,
  listCompanionIds,
  COMPANION_IDS,
} from './companion-registry.mjs';
import { readDefaultCompanion, readCompanionChecks } from './state.mjs';
import { accessSync, constants, statSync } from 'node:fs';
import { join } from 'node:path';
import { probeCommand, PROBE_TIMEOUT_MS } from './command-probe.mjs';

export { probeCommand, PROBE_TIMEOUT_MS } from './command-probe.mjs';

// Every diagnostics probe in the plugin funnels through this one function —
// companion readiness and the doctor report all use it — so
// the timeout below cannot be present on one probe path and missing on another.
//
// The timeout is load-bearing, not hygiene. A synchronous child blocks the calling
// thread, and the bridge only has one: a companion binary that hangs (stalled
// on a TTY auth prompt, a wedged network call, an unresponsive provider probe)
// would otherwise wedge `companion_status({diagnostics:true})` forever and take
// every in-flight job on that bridge down with it. Both agent templates tell
// the subagent to call that tool, so it is a routine call, not a rare one.
//
// 120s matches the smoke budget in scripts/onboard.mjs, which shells out to the
// same class of binary.
// Collapse repeat probes of the same command within a diagnostics pass.
export function memoizeProbe(run) {
  const cache = new Map();
  return (cmd, args = [], opts) => {
    // NUL-joined: a space separator would make ('a b', []) and ('a', ['b'])
    // collide into one cache entry. `opts` is part of the key because
    // probeCommand takes a per-call timeout, and two probes of the same command
    // under different budgets are not interchangeable results.
    const key = [cmd, ...args].join('\u0000') + (opts ? `\u0000${JSON.stringify(opts)}` : '');
    if (!cache.has(key)) cache.set(key, run(cmd, args, opts));
    return cache.get(key);
  };
}

const defaultRun = probeCommand;
const checkedCompanions = new Map();

// The evidence as inspected, for the commands that save their checks.
export function lastCompanionChecks() {
  const checks = { ...readCompanionChecks() };
  for (const [id, report] of checkedCompanions) {
    const verifiedAt = checks[id]?.verifiedAt;
    checks[id] = verifiedAt ? { ...report, verifiedAt } : report;
  }
  return checks;
}

// What the bridge's catalog, status and refusals read. A saved "not
// installed" entry is left out once its binary resolves, so that companion
// reads as not checked. The bridge must never run an installation or sign-in
// probe itself: nothing here starts a process or writes state.
export function currentCompanionChecks(env, checks = lastCompanionChecks()) {
  for (const [id, check] of Object.entries(checks)) {
    if (missingBinaryNowResolves(id, check, env)) delete checks[id];
  }
  return checks;
}

// Resolve which binary name(s) to probe: an explicit env override wins,
// otherwise every known candidate name is tried in order.
function binaryCandidates(descriptor, env) {
  const override = String(env[descriptor.binaryEnv] || '').trim();
  if (override) return { candidates: [override], source: 'env' };
  return { candidates: descriptor.binaryNames.slice(), source: 'path' };
}

// Whether companion_send may start a job for a companion. Refusal
// (CAPABILITY_UNAVAILABLE) needs evidence: a saved verdict decides, unless it
// says not installed and the binary now resolves. Without a verdict, a
// companion whose binary resolves (env override or a PATH candidate) is ready.
// Nothing here starts a process or writes state.
export function companionReady(id, env = process.env, checks = lastCompanionChecks()) {
  const check = checks[id];
  if (typeof check?.ready === 'boolean') return check.ready || missingBinaryNowResolves(id, check, env);
  return companionBinaryResolves(id, env);
}

function missingBinaryNowResolves(id, check, env) {
  return check?.ready === false && check.installed === false && companionBinaryResolves(id, env);
}

function companionBinaryResolves(id, env) {
  const descriptor = getCompanionById(id);
  if (!descriptor) return false;
  return binaryCandidates(descriptor, env).candidates.some((candidate) => executableResolves(candidate, env));
}

function executableResolves(candidate, env) {
  const isExecutable = (file) => { try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; } };
  if (candidate.includes('/')) return isExecutable(candidate);
  return String(env.PATH || '').split(':').filter(Boolean).some((dir) => isExecutable(join(dir, candidate)));
}

export function probeInstall(descriptor, env, run) {
  const { candidates, source } = binaryCandidates(descriptor, env);
  for (const name of candidates) {
    const res = run(name, descriptor.versionArgs || ['--version']);
    if (res.ok) {
      return {
        installed: true,
        binary: name,
        binarySource: source,
        version: res.output.split('\n')[0] || null,
      };
    }
  }
  return { installed: false, binary: null, binarySource: source, version: null };
}

// OpenCode's descriptor checks the v1 model list or v2 native connections.
// Copilot: no cheap probe, so we stay honest with 'unknown'.
// Codex (`descriptor.auth.checkByExitCode`): `codex login status` prints its
// verdict to STDERR with empty stdout in BOTH the logged-in and logged-out
// case (live-verified on 0.145.0) — the stdout-based rule below would
// false-red a logged-in machine, so exit code alone decides authenticated.
// Antigravity checks for the CLI's macOS keychain item.
function probeAuth(descriptor, env, run, install, platform) {
  if (!install.installed) return { authenticated: 'unknown', detail: null };
  if (typeof descriptor.auth?.probe === 'function') {
    const verdict = descriptor.auth.probe({ env, run, platform, install });
    return { authenticated: verdict?.authenticated ?? 'unknown', detail: verdict?.detail ?? null };
  }
  const checks = descriptor.auth?.checkCommands || [];
  if (checks.length === 0) return { authenticated: 'unknown', detail: null };
  const byExitCode = !!descriptor.auth?.checkByExitCode;
  for (const [cmd, args] of checks) {
    // A checkCommand that invokes the companion's own binary must use the
    // resolved binary (which may be an OPENCODE_BIN/CODEX_BIN override), not
    // the bare PATH name baked into the descriptor — otherwise an override
    // that isn't on PATH makes the auth check spuriously fail.
    const bin = cmd === descriptor.binaryNames[0] ? install.binary : cmd;
    const res = run(bin, args);
    if (byExitCode) {
      if (res.ok) return { authenticated: true, detail: null };
      continue;
    }
    if (res.ok && res.output) return { authenticated: true, detail: null };
  }
  return { authenticated: false, detail: 'check command returned no configured result' };
}

// A knob that is a closed set of named modes (Codex's sandbox, Antigravity's
// permission policy — unlike OpenCode's binary prompt/skip). The set lives on
// the descriptor (`permission.modes`), and `permission.dangerousModes` names
// the members to flag: two for Codex (danger-full-access, bypass —
// independently dangerous), none for Antigravity (see its descriptor).
function probeSandboxPermission(perm, env) {
  const raw = String(env[perm.bridgeEnv] || '').trim().toLowerCase();
  const recognized = (perm.modes || []).find((mode) => mode.toLowerCase() === raw);
  const mode = recognized || perm.safeDefault;
  const source = !raw ? 'default' : recognized ? 'env' : 'fallback';
  const risk = perm.dangerousModes.includes(mode) ? 'dangerous' : 'normal';
  // A descriptor lists the modes that can leave a run waiting on an approval nobody is asked for.
  return { mode, source, readyForNonInteractive: !perm.attendedModes?.includes(mode), risk };
}

export function probePermission(descriptor, env) {
  const perm = descriptor?.permission;
  if (!perm) return null;
  if (Array.isArray(perm.dangerousModes)) return probeSandboxPermission(perm, env);
  return { mode: 'managed', source: 'companion', readyForNonInteractive: 'unknown', risk: 'normal' };
}

function dangerousPermissionMessage(descriptor, permission) {
  if (descriptor.runtime.dangerousPermission) return descriptor.runtime.dangerousPermission;
  const modeDesc = permission.mode === 'bypass'
    ? 'sandbox disabled entirely (bypass)'
    : `full disk+network access (${permission.mode})`;
  return `${descriptor.displayName} is set to run with ${modeDesc}.`;
}

export function inspectCompanion(id, { run = defaultRun, env = process.env,
  platform = process.platform, configuredCompanion } = {}) {
  const descriptor = getCompanionById(id);
  if (!descriptor) {
    return {
      id: String(id || '').trim().toLowerCase() || null,
      displayName: null,
      ready: false,
      installed: false,
      blockers: [{ code: 'unknown_companion', message: `Unknown companion "${id}". Supported: ${[...COMPANION_IDS].join(', ')}.` }],
      warnings: [],
      nextSteps: [],
    };
  }

  const configured = configuredCompanion === undefined ? readDefaultCompanion(env).companion : configuredCompanion;
  const configuredDefault = configured === descriptor.id;

  const install = probeInstall(descriptor, env, run);
  const auth = probeAuth(descriptor, env, run, install, platform);
  const permission = probePermission(descriptor, env);

  const blockers = [];
  const warnings = [];
  const nextSteps = [];

  if (!install.installed) {
    blockers.push({
      code: 'missing_binary',
      message: `${descriptor.displayName} is not installed. Install it: ${descriptor.install.commands[0]} (${descriptor.install.docs})`,
    });
    nextSteps.push(...descriptor.install.commands.map((c) => c));
  }

  if (install.installed && auth.authenticated === false) {
    blockers.push({
      code: descriptor.runtime.missingAuth?.code ?? 'needs_auth',
      message: `${descriptor.displayName} has no configured ${descriptor.runtime.missingAuth?.label ?? 'authentication'}${auth.detail ? ` (${auth.detail})` : ''}. See ${descriptor.auth.docs}`,
    });
    nextSteps.push(...(descriptor.auth.nextSteps || []));
  }

  if (install.installed && auth.authenticated === 'unknown') {
    warnings.push({
      code: 'auth_unknown',
      message: `${descriptor.displayName} authentication could not be verified without starting a task.${auth.detail ? ` ${auth.detail}` : ''} See ${descriptor.auth.docs}`,
    });
    nextSteps.push(...(descriptor.auth.nextSteps || []));
  }

  if (install.installed && permission?.risk === 'dangerous') {
    warnings.push({
      code: 'dangerous_permissions',
      message: dangerousPermissionMessage(descriptor, permission),
    });
  }

  const ready = install.installed && auth.authenticated !== false;

  const report = {
    id: descriptor.id,
    displayName: descriptor.displayName,
    configuredDefault,
    installed: install.installed,
    binary: install.binary,
    binarySource: install.binarySource,
    version: install.version,
    authenticated: auth.authenticated,
    permission,
    smoke: {
      supported: true,
      run: false,
      passed: null,
      safeByDefault: !!descriptor.smoke?.safeByDefault,
    },
    ready,
    blockers,
    warnings,
    nextSteps: [...new Set(nextSteps)],
  };
  checkedCompanions.set(descriptor.id, { ...report, checkedAt: new Date().toISOString() });
  return report;
}

export function inspectCompanions(options = {}) {
  const out = {};
  for (const id of listCompanionIds()) out[id] = inspectCompanion(id, options);
  return out;
}

// The one place that words a ready companion. Sign-in that cannot be checked
// without a job (Copilot always, Grok without a login file) reads as not
// checked until a job has finished; a finished job is the proof.
export function readyLabel(report, { qualifier = '', warnings = '', verification = '' } = {}) {
  if (report.ready && report.authenticated === 'unknown' && !report.verifiedAt) {
    return `installed${qualifier}, sign-in not checked${warnings}`;
  }
  return `ready${qualifier}${warnings}${verification}`;
}

export function companionReadinessSummary(report, verification = '') {
  if (!report) return 'unknown companion';
  const name = report.displayName || report.id || 'companion';
  if (report.ready) {
    const warn = report.warnings?.length ? ` (${report.warnings.length} warning${report.warnings.length > 1 ? 's' : ''})` : '';
    return `${name}: ${readyLabel(report, { warnings: warn, verification })}`;
  }
  if (!report.installed) return `${name}: not installed`;
  const blocker = report.blockers?.[0]?.message || 'not ready';
  return `${name}: not ready — ${blocker}`;
}
