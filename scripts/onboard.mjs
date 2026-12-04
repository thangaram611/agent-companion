#!/usr/bin/env node
// onboard.mjs — first-class companion onboarding for agent-companion.
//
// "Attach your companion." This is the
// one place that selects today's companion id, explains how to get it ready, and
// (with --set-default) persists the choice and optional per-companion model. It never prompts for or stores
// provider secrets — auth is delegated to the vendor tools (`opencode` /connect,
// `copilot login`, `agy acp --login`).
//
// Usage:
//   node scripts/onboard.mjs --host <host|both> --companion <id|auto|none> [--model <id|inherit>] [--set-default] [--yes] [--json]
//   node scripts/onboard.mjs --list-companions [--json]
//   node scripts/onboard.mjs --companion opencode --smoke
//
// Exit codes: 0 ready / host-only / informational; 1 unhandled error; 2 usage error
// (unknown companion, missing companion under
// --yes); 3 companion chosen but not ready (actionable next steps printed),
// unless --no-companion-check is passed.

import { launcherCommand } from '../lib/ui-launcher.mjs';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import readline from 'node:readline/promises';

import { RECOMMENDATION_ORDER, COMPANION_IDS, getCompanionById, modelHint } from '../lib/companion-registry.mjs';
import {
  readyLabel,
  lastCompanionChecks,
  memoizeProbe,
  probeCommand,
} from '../lib/companion-diagnostics.mjs';
import { writeDefaultCompanion, readDefaultCompanion, writeCompanionChecks,
  readDefaultModel, readDefaultEffort, writeDefaultModel, clearDefaultModel, isModelAllowedFor } from '../lib/state.mjs';
import { loadSettings, readSettings, settingsPath } from '../lib/settings.mjs';
import { Controller } from '../bridge-server/controller/controller.mjs';
import { createProviders } from '../bridge-server/providers.mjs';
import { inspectHosts, hostInUse, inspectCompanionsWithVerification } from '../lib/doctor.mjs';
import { HOSTS } from '../lib/hosts/index.mjs';
import { Records } from '../bridge-server/controller/records.mjs';
const VALID_HOSTS = new Set([...Object.keys(HOSTS), 'both', 'all']);
const VALID_COMPANION_OPTS = new Set([...COMPANION_IDS, 'auto', 'none']);

export function parseArgs(argv) {
  const opts = {
    companion: undefined,
    setDefault: false,
    yes: false,
    json: false,
    smoke: false,
    listCompanions: false,
    noCompanionCheck: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const valueOf = (inline) => (inline !== undefined ? inline : argv[++i]);
    const [flag, inline] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    switch (flag) {
      case '--host': opts.host = valueOf(inline); break;
      case '--companion': opts.companion = String(valueOf(inline) || '').trim().toLowerCase(); break;
      case '--model': opts.model = String(inline ?? (argv[i + 1]?.startsWith('-') ? '' : argv[++i]) ?? '').trim(); break;
      case '--set-default': opts.setDefault = true; break;
      case '--yes': case '-y': opts.yes = true; break;
      case '--json': opts.json = true; break;
      case '--plan': opts.plan = true; break;
      case '--smoke': opts.smoke = true; break;
      case '--list-companions': opts.listCompanions = true; break;
      case '--no-companion-check': opts.noCompanionCheck = true; break;
      case '-h': case '--help': opts.help = true; break;
      default: opts.unknown = a; break;
    }
  }
  return opts;
}

export function recommendCompanion(host, companions) {
  const hosts = host === 'both' ? [HOSTS.claude.id, HOSTS.codex.id]
    : host === 'all' ? Object.keys(HOSTS) : Array.isArray(host) ? host : [host];
  const ready = RECOMMENDATION_ORDER.filter(id => companions[id]?.ready);
  if (!ready.length) return null;
  const different = ready.filter(id => !hosts.includes(id));
  const verified = different.find(id => companions[id].authenticated === true && !getCompanionById(id).auth.presenceOnly);
  const id = verified ?? different[0] ?? ready[0];
  const name = getCompanionById(id).shortName;
  // A reason uses its heading's word for a sign-in that is not checked.
  const label = (qualifier = '') => readyLabel(companions[id], { qualifier, verification: ', but sign-in is unverified' });
  // No host with the plugin was found: there is no product to differ from.
  if (!hosts.length) return { id, reason: verified ? `${name}: ready and signed in` : `${name}: ${label()}` };
  const hostName = host === 'all' ? 'the selected hosts' : hosts.map(h => HOSTS[h].displayName).join(' and ');
  if (verified) return { id, reason: `${name}: ready, signed in, and a different product from ${hostName}` };
  if (different.length) return { id, reason: `${name}: ${label(` and a different product from ${hostName}`)}` };
  const reason = `${name}: ${readyLabel(companions[id])}, but all ready companions are host products`;
  return { id, reason: Array.isArray(host) ? `${reason} (${hostName})` : reason };
}

// Pure planner: given parsed options + inspected companion readiness, decide the
// outcome without performing any IO. Returns one of:
//   { kind: 'host-only' }
//   { kind: 'chosen', id, ready, report, writeDefault }
//   { kind: 'ask', candidates }            // interactive selection required
//   { kind: 'error', code, message, candidates? }
export function planOnboard({ options, companions, configuration }) {
  const t = options.companion;

  if (options.model !== undefined) {
    if (!COMPANION_IDS.has(t)) return { kind: 'error', code: 'model_companion_required', message: '--model requires an explicit --companion <companion> (not auto or none).' };
    if (!options.model) return { kind: 'error', code: 'model_required', message: '--model requires a value: <id|inherit>.' };
    if (!companions[t]?.capabilities?.modelSelection) {
      return { kind: 'error', code: 'CAPABILITY_UNAVAILABLE', message: `companion "${t}" cannot select a model` };
    }
    if (options.model !== 'inherit' && !isModelAllowedFor(t, options.model)) {
      // Mirror resolveRouting's hints without importing the MCP server during setup.
      const hint = modelHint(t);
      return { kind: 'error', code: 'MODEL_NOT_ALLOWED', message: `model "${options.model}" is not valid for ${t}. ${hint}` };
    }
  }

  const current = companions[COMPANION_IDS.has(t) ? t : configuration?.defaultCompanion?.companion]?.defaultModel
    ?? configuration?.defaultModel;
  const model = { requested: options.model ?? null,
    action: options.model === undefined ? 'none' : options.model === 'inherit' ? 'clear' : 'set',
    current: current?.model ?? null, source: current?.source ?? 'unset' };
  if (t === 'none') return { kind: 'host-only', model };
  if (!t && configuration?.exists) return { kind: 'preserved', model };

  if (t && COMPANION_IDS.has(t)) {
    if (options.setDefault && configuration) {
      if (configuration.defaultCompanion.source === 'env' && configuration.defaultCompanion.companion !== t) {
        return { kind: 'error', code: 'env_override', message: 'AGENT_COMPANION_DEFAULT_COMPANION overrides this choice. Change or unset it first.' };
      }
    }
    const report = companions[t];
    return { kind: 'chosen', id: t, ready: !!report?.ready, report, writeDefault: options.setDefault, model };
  }

  if (t && !VALID_COMPANION_OPTS.has(t)) {
    return { kind: 'error', code: 'unknown_companion', message: `unknown companion "${t}". Supported: ${[...COMPANION_IDS].join(', ')}, auto, none.` };
  }

  // t is 'auto' or undefined → choose by readiness.
  const readyIds = Object.values(companions).filter((r) => r.ready).map((r) => r.id);
  const recommendation = recommendCompanion(options.host ?? options.hosts ?? [], companions);
  if (recommendation && (readyIds.length === 1 || options.yes)) {
    const chosen = planOnboard({ options: { ...options, companion: recommendation.id }, companions, configuration });
    return { ...chosen, autoSelected: true, recommendation };
  }
  if (readyIds.length === 0) {
    if (options.yes) {
      return { kind: 'error', code: 'no_ready_companion', message: 'no companion is ready. Install/authenticate one, use --companion none for host-only setup, or explicitly defer readiness with --companion <id> --no-companion-check.' };
    }
    return { kind: 'ask', candidates: Object.keys(companions), recommendation };
  }
  return { kind: 'ask', candidates: readyIds, recommendation };
}

function inspectConfiguration(defaultCompanion, companions) {
  const ready = defaultCompanion.companion ? companions[defaultCompanion.companion]?.ready : null;
  const summary = defaultCompanion.companion
    ? `${defaultCompanion.companion} (${defaultCompanion.source})${ready === false ? '; needs attention' : ''}`
    : 'no default; select a companion before delegating';
  return { exists: !!defaultCompanion.companion, defaultCompanion, summary };
}

// The heading's state, also sent to setup.sh's preview in the plan.
const stateLabel = report => report.ready ? readyLabel(report) : 'not ready';

function printCompanionReport(report, recommendation, print = console.log) {
  const recommended = recommendation?.id === report.id;
  print(`\n${report.displayName}: ${stateLabel(report)}${recommended ? ' [recommended]' : ''}`);
  if (recommended) print(`  ${recommendation.reason}`);
  if (report.defaultModel) print(`  default model: ${report.defaultModel.model || 'inherit'} (${report.defaultModel.source})`);
  if (report.binary) print(`  binary: ${report.binary}${report.version ? ` (${report.version})` : ''}`);
  for (const b of report.blockers || []) print(`  ✗ ${b.message}`);
  for (const w of report.warnings || []) print(`  ! ${w.message}`);
  if (report.nextSteps?.length) {
    print('  next steps:');
    for (const s of report.nextSteps) print(`    - ${s}`);
  }
}

function modelIntent(model) {
  const intent = model?.action === 'set' ? `model ${model.requested}`
    : model?.action === 'clear' ? 'model inherit (clear saved default)' : 'model settings preserved';
  return model?.action !== 'none' && model?.source === 'env'
    ? `${intent}; effective model ${model.current} (environment override)` : intent;
}

// Opt-in smoke: one controller-owned job, with a two-minute budget.
export async function runSmoke(id, env, controllerOptions = {}, selection = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agent-onboard-smoke-')));
  const controller = new Controller({ env, records: new Records({ dir: join(dir, 'state') }),
    providers: createProviders(env),
    ...controllerOptions });
  const abort = new AbortController();
  const timer = controller.clock.setTimeout(() => abort.abort(), 120_000);
  const thread = `onboard-${process.pid}`;
  let jobId;
  try {
    ({ jobId } = await controller.send({ thread, companion: id, cwd: dir, ...selection,
      text: 'Reply with the single word: ready', signal: abort.signal }));
    await controller.wait({ thread, jobId, timeoutMs: 120_000, signal: abort.signal });
    const result = controller.status({ jobId })?.result;
    const message = result?.text?.trim() || '';
    return { supported: true, passed: result?.outcome === 'completed' && /^ready[.!]?$/i.test(message),
      detail: message || result?.detail || result?.outcome || 'smoke budget expired' };
  } catch (err) {
    return { supported: true, passed: false, detail: String(err.message || 'smoke failed').trim() };
  } finally {
    controller.clock.clearTimeout(timer);
    if (jobId) await controller.cancel({ thread, jobId });
    rmSync(dir, { recursive: true, force: true });
  }
}
const help = setup => `agent-companion onboarding

  ${setup} [--companion <id|auto|none>] [--yes] [--plan]
  ${setup} --companion ${[...VALID_COMPANION_OPTS].join('|')} [--host ${[...VALID_HOSTS].join('|')}]
      [--model <id|inherit>] [--yes] [--json] [--plan] [--smoke] [--no-companion-check]
  ${setup} --list-companions [--json]

Attach your companion. Supported now: ${new Intl.ListFormat('en').format([...COMPANION_IDS])}. Onboarding never
asks for or stores provider secrets — authenticate with the vendor tools.
With no --companion, existing configuration is preserved. --companion none also preserves it.
--plan previews selection without changing defaults. Native CLI probes can initialize profiles, caches or databases.
--model requires an explicit companion; inherit clears its saved default.
${setup} saves the selected default and any requested model change.
In a terminal, setup offers one verification job before saving. It uses the companion's quota.
--yes skips the offer. --smoke explicitly requests the job without prompting.
When running the script directly, pass --set-default to save a noninteractive choice.
Defaults are written only after readiness/smoke succeeds; --no-companion-check explicitly
allows an unready companion, but never overrides a failed smoke.`;

export async function main(controllerOptions) {
  const options = parseArgs(process.argv.slice(2));
  const env = process.env;

  const setup = launcherCommand('setup', env);
  if (options.help) { console.log(help(setup)); process.exit(0); }
  if (options.unknown) { console.error(`[FAIL] unknown argument: ${options.unknown}`); process.exit(2); }
  if (Object.hasOwn(options, 'host') && !VALID_HOSTS.has(options.host)) { console.error(`[FAIL] --host must be ${[...VALID_HOSTS].join('|')} (got ${options.host})`); process.exit(2); }
  if (options.plan && options.smoke) {
    console.error('[FAIL] --plan cannot be combined with --smoke.'); process.exit(2);
  }

  const settings = readSettings(settingsPath(env)) ?? {};
  const defaultCompanion = readDefaultCompanion(env, console.warn, settings);
  const run = memoizeProbe(probeCommand);
  const hostOnlyPreview = options.plan && options.companion === 'none' && !options.listCompanions;
  const companions = hostOnlyPreview ? {} : inspectCompanionsWithVerification({ env, run, configuredCompanion: defaultCompanion.companion });
  for (const [id, report] of Object.entries(companions)) {
    report.capabilities = getCompanionById(id).capabilities;
    report.defaultModel = readDefaultModel(id, env, console.warn, settings);
  }
  const configuration = inspectConfiguration(defaultCompanion, companions);
  if (hostOnlyPreview && COMPANION_IDS.has(defaultCompanion.companion)) {
    configuration.defaultModel = readDefaultModel(defaultCompanion.companion, env, console.warn, settings);
  }
  // Only a run that selects for the person needs the hosts in use; each
  // host's plugin list is one more process.
  if (options.host === undefined && !options.listCompanions && (!options.companion || options.companion === 'auto')) {
    options.hosts = Object.entries(inspectHosts(env, run)).filter(([, facts]) => hostInUse(facts)).map(([id]) => id);
  }
  let plan = planOnboard({ options, companions, configuration });
  if (plan.code === 'no_ready_companion') plan.message += ` Run ${setup} --list-companions.`;
  const { recommendation } = plan;
  if (options.model !== undefined && plan.kind === 'error' && (!options.plan || options.listCompanions)) {
    console.error(`[FAIL] ${plan.code}: ${plan.message}`);
    process.exit(2);
  }

  // --list-companions: readiness for every supported companion.
  if (options.listCompanions) {
    writeCompanionChecks(lastCompanionChecks());
    if (options.json) {
      console.log(JSON.stringify({ defaultCompanion, companions }, null, 2));
    } else {
      console.log(`default companion: ${defaultCompanion.companion || 'unset'} (${defaultCompanion.source})`);
      for (const r of Object.values(companions)) printCompanionReport(r);
    }
    process.exit(0);
  }

  if (options.plan) {
    if (plan.writeDefault && (plan.ready || options.noCompanionCheck)) {
      try { loadSettings(settingsPath(env)); }
      catch (err) { plan = { kind: 'error', code: 'unreadable_settings', message: err.message }; }
    }
    if (plan.kind === 'error') console.error(`[FAIL] ${plan.code}: ${plan.message}`);
    const ok = plan.kind !== 'error' && plan.kind !== 'ask' && (plan.kind !== 'chosen' || plan.ready || options.noCompanionCheck);
    if (options.json) console.log(JSON.stringify({ ok, hosts: options.hosts, plan, model: plan.model ?? { requested: options.model ?? null, action: 'none', current: null, source: 'unset' }, configuration,
      companions: Object.fromEntries(Object.entries(companions).map(([id, report]) => [id, { ...report, label: stateLabel(report) }])) }, null, 2));
    else {
      console.log(`Current companion: ${configuration.summary}`);
      console.log(`Plan: ${plan.kind === 'chosen' ? `${plan.writeDefault ? 'set default to' : 'check'} ${plan.id}; ${modelIntent(plan.model)}` : plan.message || 'preserve configuration'}`);
      for (const report of Object.values(companions)) printCompanionReport(report, recommendation);
    }
    process.exit(ok ? 0 : plan.kind === 'chosen' ? 3 : 2);
  }

  // Interactive companion selection when required and a tty is available.
  if (plan.kind === 'ask') {
    if (!process.stdin.isTTY) {
      console.error(`[FAIL] no --companion given and not a tty; pass --companion ${[...COMPANION_IDS].join('|')}|none.`);
      process.exit(2);
    }
    const rl = readline.createInterface({ input: process.stdin, output: options.json ? process.stderr : process.stdout });
    const print = options.json ? console.error : console.log;
    print('Select a companion:');
    for (const r of Object.values(companions)) printCompanionReport(r, recommendation, print);
    const hint = recommendation ? `, Enter for ${recommendation.id}` : '';
    const ans = (await rl.question(`\nCompanion [${plan.candidates.join('/')}/none${hint}]: `)).trim().toLowerCase() || recommendation?.id || '';
    let model;
    if (companions[ans]?.capabilities.modelSelection) {
      const answer = (await rl.question(`Model for ${ans} [Enter keeps saved model, inherit clears it]: `)).trim();
      if (answer) model = answer;
    }
    rl.close();
    if (ans === 'none') plan = planOnboard({ options: { ...options, companion: ans }, companions, configuration });
    else if (COMPANION_IDS.has(ans)) plan = planOnboard({ options: { ...options, companion: ans, model, setDefault: true }, companions, configuration });
    else { console.error(`[FAIL] invalid selection: ${ans}`); process.exit(2); }
  }

  if (plan.kind === 'error') {
    console.error(`[FAIL] ${plan.code}: ${plan.message}`);
    process.exit(2);
  }

  if (plan.kind === 'host-only' || plan.kind === 'preserved') {
    const msg = `configuration preserved; companion: ${configuration.summary}.`;
    if (options.json) console.log(JSON.stringify({ ok: true, host: options.host, hosts: options.hosts, companion: null, recommendation, wroteDefault: false,
      model: plan.model, configuration, note: msg }, null, 2));
    else {
      const showChoices = plan.kind === 'preserved' && defaultCompanion.source === 'config';
      if (showChoices) {
        const suggested = recommendCompanion(options.host ?? options.hosts, companions);
        for (const report of Object.values(companions)) printCompanionReport(report, suggested);
      }
      console.log(`[OK] ${msg}`);
      if (showChoices) console.log(`Change the default with ${setup} --companion <id>.`);
    }
    process.exit(0);
  }

  // plan.kind === 'chosen'
  const { id, report } = plan;
  let wrote = false;
  let wroteModel = false;
  if (!options.json) {
    console.log(`Plan: ${plan.writeDefault ? 'set default to' : 'check'} ${id}; ${modelIntent(plan.model)}.`);
  }

  let smoke = null;
  let runJob = options.smoke;
  if (!runJob && report.ready && plan.writeDefault && !options.yes && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: options.json ? process.stderr : process.stdout });
    const answer = (await rl.question(`Run one small job to verify ${report.displayName}? It uses ${report.displayName}'s quota. [Y/n] `)).trim().toLowerCase();
    rl.close();
    runJob = ['', 'y', 'yes'].includes(answer);
    if (!runJob) smoke = { supported: true, passed: null,
      detail: `${report.displayName} is not verified by this run. To verify later, run ${setup} --companion ${id} --smoke.` };
  }
  if (runJob) {
    // The job runs as a first send would once this run has saved its choices.
    const model = plan.model.action === 'set' ? plan.model.requested
      : plan.model.action === 'clear' ? null : readDefaultModel(id, env).model;
    const { effort } = readDefaultEffort(id, env);
    smoke = report.ready ? await runSmoke(id, env, controllerOptions, { ...(model && { model }), ...(effort && { effort }) })
      : { supported: false, passed: null, detail: 'companion not ready; skipping smoke.' };
  }

  const saveDefault = plan.writeDefault && (report.ready || options.noCompanionCheck) && smoke?.passed !== false;
  if (saveDefault) {
    if (readDefaultCompanion({ ...env, AGENT_COMPANION_DEFAULT_COMPANION: '' }).companion !== id) {
      writeDefaultCompanion(id);
      wrote = true;
    }
    if (plan.model.action === 'set') writeDefaultModel(plan.model.requested, id);
    if (plan.model.action === 'clear') clearDefaultModel(id);
    wroteModel = plan.model.action !== 'none';
  }
  if (saveDefault || smoke?.passed) {
    const checks = lastCompanionChecks();
    if (smoke?.passed) {
      report.verifiedAt = new Date().toISOString();
      report.verified = true;
      checks[id] = { ...checks[id], verifiedAt: report.verifiedAt };
    }
    writeCompanionChecks(checks);
  }
  const current = inspectConfiguration(readDefaultCompanion(env), companions);
  const defaultModel = readDefaultModel(id, env);
  const model = { ...plan.model, current: defaultModel.model, source: defaultModel.source };
  report.defaultModel = defaultModel;
  if (options.json) {
    console.log(JSON.stringify({ ok: report.ready && smoke?.passed !== false, host: options.host, hosts: options.hosts, companion: id, recommendation, wroteDefault: wrote, model, autoSelected: !!plan.autoSelected, configuration: current, report, smoke }, null, 2));
  } else {
    if (plan.autoSelected && Object.values(companions).some(r => r.ready && r.id !== id)) console.log(`[OK] Recommended: ${recommendation.reason}`);
    else if (plan.autoSelected) console.log(`[OK] auto-selected the only ready companion: ${id}`);
    printCompanionReport(report);
    if (wrote) console.log(`\n[OK] wrote default companion: ${id}`);
    if (wroteModel) console.log(plan.model.action === 'set' ? `[OK] wrote default model for ${id}: ${plan.model.requested}` : `[OK] cleared saved default model for ${id}`);
    if (!wrote && !wroteModel) console.log(`\n[INFO] configuration unchanged; companion: ${current.summary}.`);
    if (!report.ready && options.noCompanionCheck) console.log('[WARN] readiness deferred by --no-companion-check; companion is not ready.');
    if (!smoke) console.log('[INFO] live companion response remains unverified (no smoke requested).');
    else if (smoke.passed) console.log(`[OK] ${report.displayName} verified.`);
    else console.log(`[${smoke.passed === false ? 'FAIL' : 'INFO'}] ${smoke.detail}`);
  }

  if (smoke?.passed === false || (!report.ready && !options.noCompanionCheck)) process.exit(3);
  process.exit(0);
}

// Only run the CLI when invoked directly, so tests can import the pure helpers.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((err) => { console.error(`[FAIL] ${err.message}`); process.exit(1); });
}
