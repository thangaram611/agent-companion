// Tests for scripts/onboard.mjs. Pure helpers (parseArgs/planOnboard) are
// exercised directly; the CLI exit-code paths run in a subprocess with a
// temp HOME so all settings stay in the fixture.

import '../test/sandbox-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { writeUiLauncher } from '../lib/ui-launcher.mjs';
import { listCompanionIds } from '../lib/companion-registry.mjs';
import { parseArgs, planOnboard } from './onboard.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'onboard.mjs');

function companion(id, ready, extra = {}) {
  return { id, displayName: id, ready, installed: ready, blockers: [], warnings: [], nextSteps: [], ...extra };
}

test('parseArgs reads flags, inline values, and toggles', () => {
  const o = parseArgs(['--host', 'codex', '--companion=opencode', '--set-default', '--yes', '--json']);
  assert.equal(o.host, 'codex');
  assert.equal(o.companion, 'opencode');
  assert.equal(o.setDefault, true);
  assert.equal(o.yes, true);
  assert.equal(o.json, true);
  assert.equal(parseArgs(['--list-companions']).listCompanions, true);
  assert.equal(parseArgs(['--bogus']).unknown, '--bogus');
});

test('planOnboard: explicit companion none → host-only', () => {
  const plan = planOnboard({ options: parseArgs(['--companion', 'none']), companions: {} });
  assert.equal(plan.kind, 'host-only');
});

test('planOnboard: explicit ready companion is chosen', () => {
  const companions = { opencode: companion('opencode', true), copilot: companion('copilot', false) };
  const plan = planOnboard({ options: parseArgs(['--companion', 'opencode', '--set-default']), companions });
  assert.equal(plan.kind, 'chosen');
  assert.equal(plan.id, 'opencode');
  assert.equal(plan.ready, true);
  assert.equal(plan.writeDefault, true);
});

test('planOnboard: explicit not-ready companion is still chosen (write intent), ready=false', () => {
  const companions = { opencode: companion('opencode', false), copilot: companion('copilot', false) };
  const plan = planOnboard({ options: parseArgs(['--companion', 'opencode']), companions });
  assert.equal(plan.kind, 'chosen');
  assert.equal(plan.ready, false);
  assert.equal(plan.writeDefault, false);
});

test('planOnboard: explicit ready codex companion is chosen', () => {
  const companions = { opencode: companion('opencode', false), copilot: companion('copilot', false), codex: companion('codex', true) };
  const plan = planOnboard({ options: parseArgs(['--companion', 'codex', '--set-default']), companions });
  assert.equal(plan.kind, 'chosen');
  assert.equal(plan.id, 'codex');
  assert.equal(plan.ready, true);
  assert.equal(plan.writeDefault, true);
});

test('planOnboard: unknown companion errors', () => {
  const plan = planOnboard({ options: parseArgs(['--companion', 'goose']), companions: {} });
  assert.equal(plan.kind, 'error');
  assert.equal(plan.code, 'unknown_companion');
});

test('planOnboard: auto picks the single ready companion', () => {
  const companions = { opencode: companion('opencode', true), copilot: companion('copilot', false) };
  const plan = planOnboard({ options: parseArgs(['--companion', 'auto', '--set-default']), companions });
  assert.equal(plan.kind, 'chosen');
  assert.equal(plan.id, 'opencode');
  assert.equal(plan.autoSelected, true);
});

const codexReason = 'Codex: ready, signed in, and a different product from Claude Code';

for (const [scenario, host, reports, id, reason] of [
  ['Claude host', 'claude', { claude: true, opencode: true, codex: true }, 'codex', codexReason],
  ['Codex host', 'codex', { antigravity: true, opencode: true, codex: true }, 'opencode',
    'OpenCode: ready, signed in, and a different product from Codex'],
  ['both hosts', 'both', { claude: true, codex: true, antigravity: true }, 'antigravity',
    'Antigravity: ready, signed in, and a different product from Claude Code and Codex'],
  ['unverified behind verified', 'codex', { copilot: 'unknown', claude: true }, 'claude',
    'Claude Code: ready, signed in, and a different product from Codex'],
  ['different product fallback', 'codex', { codex: true, copilot: 'unknown', grok: true }, 'copilot',
    'Copilot: installed and a different product from Codex, sign-in not checked'],
  ['unchecked sign-in on its own host', 'copilot', { copilot: 'unknown' }, 'copilot',
    'Copilot: installed, sign-in not checked, but all ready companions are host products'],
  ['Grok credential presence', 'claude', { claude: true, grok: true }, 'grok',
    'Grok: ready and a different product from Claude Code, but sign-in is unverified'],
  ['same product fallback', 'both', { claude: true, codex: true }, 'codex',
    'Codex: ready, but all ready companions are host products'],
  ['all hosts', 'all', { codex: true, opencode: true, antigravity: true }, 'antigravity',
    'Antigravity: ready, signed in, and a different product from the selected hosts'],
]) {
  test(`recommendation for ${scenario}`, () => {
    const companions = Object.fromEntries(Object.entries(reports).map(([key, authenticated]) =>
      [key, companion(key, true, { authenticated })]));
    const plan = planOnboard({ options: parseArgs(['--host', host, '--yes']), companions });
    assert.equal(plan.kind, 'chosen');
    assert.equal(plan.id, id);
    assert.deepEqual(plan.recommendation, { id, reason });
  });
}

test('without hosts the rule keeps its sign-in preference and names no host', () => {
  const copilot = companion('copilot', true), claude = companion('claude', true, { authenticated: true });
  assert.deepEqual(planOnboard({ options: parseArgs(['--yes']), companions: { copilot, claude } }).recommendation,
    { id: 'claude', reason: 'Claude Code: ready and signed in' });
  assert.deepEqual(planOnboard({ options: parseArgs(['--yes']), companions: { copilot } }).recommendation,
    { id: 'copilot', reason: 'Copilot: ready, but sign-in is unverified' });
  // The reason uses the heading's word: unchecked sign-in reads as not checked until a job has finished.
  const unchecked = companion('copilot', true, { authenticated: 'unknown' });
  assert.deepEqual(planOnboard({ options: parseArgs(['--yes']), companions: { copilot: unchecked } }).recommendation,
    { id: 'copilot', reason: 'Copilot: installed, sign-in not checked' });
  const finished = { ...unchecked, verifiedAt: '2026-12-01T12:00:00.000Z' };
  assert.deepEqual(planOnboard({ options: parseArgs(['--host', 'codex', '--yes']), companions: { copilot: finished } }).recommendation,
    { id: 'copilot', reason: 'Copilot: ready and a different product from Codex, but sign-in is unverified' });
});

test('planOnboard: auto with none ready under --yes errors', () => {
  const companions = { opencode: companion('opencode', false), copilot: companion('copilot', false) };
  const plan = planOnboard({ options: parseArgs(['--companion', 'auto', '--yes']), companions });
  assert.equal(plan.kind, 'error');
  assert.equal(plan.code, 'no_ready_companion');
});

test('no ready companion offers no recommendation or Enter default', () => {
  const companions = { codex: companion('codex', false, { authenticated: true }) };
  const plan = planOnboard({ options: parseArgs([]), companions });
  assert.equal(plan.kind, 'ask');
  assert.deepEqual(plan.candidates, ['codex']);
  assert.equal(plan.recommendation, null);
});

test('planOnboard: no companion, interactive → ask', () => {
  const companions = { opencode: companion('opencode', true), copilot: companion('copilot', true) };
  const plan = planOnboard({ options: parseArgs([]), companions });
  assert.equal(plan.kind, 'ask');
  assert.deepEqual(plan.candidates.sort(), ['copilot', 'opencode']);
});

// --- CLI exit-code paths (subprocess) ---

function run(args, env = {}, files = {}, script = SCRIPT, installed = false) {
  const home = mkdtempSync(join(tmpdir(), 'agent-onboard-home-'));
  try {
    for (const [name, bytes] of Object.entries(files)) writeFileSync(join(home, name), bytes);
    const bin = join(home, '.local/bin');
    if (installed) writeUiLauncher(bin, join(HERE, '..'));
    const r = spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env: {
        HOME: home, TMPDIR: home, CODEX_HOME: join(home, '.codex'), AGENT_COMPANION_HOME: home,
        AGENT_RUNTIME_DIR: join(home, 'runtime'), PATH: bin + ':/usr/bin:/bin',
        NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
        OPENCODE_BIN: '/missing-opencode', COPILOT_BIN: '/missing-copilot',
        GROK_BIN: '/missing-grok', CODEX_BIN: '/missing-codex', ANTIGRAVITY_BIN: '/missing-antigravity', CLAUDE_BIN: '/missing-claude', ...env,
      },
    });
    const stored = Object.fromEntries(Object.keys(files).map(name => [
      name, existsSync(join(home, name)) ? readFileSync(join(home, name), 'utf8') : null,
    ]));
    const file = join(home, 'settings.json');
    const settings = existsSync(file) ? JSON.parse(readFileSync(file)) : {};
    const checksFile = join(home, 'companion-checks.json');
    const checks = existsSync(checksFile) ? JSON.parse(readFileSync(checksFile)) : null;
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, stored, settings, checks };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const severalReady = { CODEX_BIN: '/usr/bin/true', COPILOT_BIN: '/usr/bin/true' };

test('several ready under --yes print the reason and save the recommendation', () => {
  const r = run(['--host', 'claude', '--set-default', '--yes'], severalReady);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes(`[OK] Recommended: ${codexReason}\n`));
  assert.equal(r.settings.companion, 'codex');
});

test('recommendation is present in plan and apply JSON', () => {
  for (const args of [['--plan'], []]) {
    const r = run(['--host', 'claude', '--yes', '--json', ...args], severalReady);
    const out = JSON.parse(r.stdout || '{}');
    assert.deepEqual((out.plan ?? out).recommendation, { id: 'codex', reason: codexReason });
  }
});

function terminalEnv(jobAnswer = 'n') {
  // Feed a terminal reply to each real readline question, including the model prompt.
  const terminal = `
    const { PassThrough } = await import('node:stream');
    const input = new PassThrough();
    input.isTTY = true;
    Object.defineProperty(process, 'stdin', { value: input });
    const output = process.argv.includes('--json') ? process.stderr : process.stdout;
    const write = output.write.bind(output);
    output.write = (chunk, ...args) => {
      if (String(chunk).includes('Companion [') || String(chunk).includes('Model for ')) {
        setImmediate(() => input.write('\\n'));
      } else if (String(chunk).includes('[Y/n]') || String(chunk).includes('[y/N]')) {
        setImmediate(() => input.write(${JSON.stringify(jobAnswer + '\n')}));
      }
      return write(chunk, ...args);
    };
  `;
  return { NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(terminal).toString('base64') };
}

test('interactive prompt marks the recommendation and Enter accepts it', () => {
  const env = { ...severalReady, ...terminalEnv() };
  const r = run(['--host', 'claude'], env);
  assert.ok(r.stdout.includes(`[recommended]\n  ${codexReason}\n`), r.stdout + r.stderr);
  assert.ok(r.stdout.includes('Enter for codex'));
  assert.equal(r.settings.companion, 'codex');
  const json = run(['--host', 'claude', '--json'], env);
  assert.deepEqual(JSON.parse(json.stdout).recommendation, { id: 'codex', reason: codexReason });
  assert.equal(json.stderr.split(jobQuestion).length - 1, 1);
  assert.match(JSON.parse(json.stdout).smoke.detail, /not verified.*launch-ui\.sh" setup/);
});

function saved(companion, models = {}) {
  const companions = Object.fromEntries(Object.entries(models).map(([id, model]) => [id, { model }]));
  return { 'settings.json': JSON.stringify({ companion, companions }) };
}

const jobQuestion = "Run one small job to verify Codex CLI? It uses Codex CLI's quota. [Y/n]";
const readyCodex = { CODEX_BIN: '/usr/bin/true' };
const chooseCodex = ['--set-default', '--companion', 'codex', '--model', 'gpt-5.4'];

function runWithJob(args, env, files) {
  return run(args, { ...readyCodex, ...env }, files, join(HERE, '../test/fixtures/onboard-job.mjs'));
}

test('Enter runs one verification job before saving the named companion and model', () => {
  const r = runWithJob(chooseCodex, terminalEnv(''));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.split(jobQuestion).length - 1, 1);
  assert.equal(r.stderr.trim(), 'fixture job started model=gpt-5.4 effort=-');
  assert.equal(r.settings.companion, 'codex');
  assert.equal(r.settings.companions.codex.model, 'gpt-5.4');
  assert.match(r.stdout, /\[OK\] Codex CLI verified\./);
  assert.ok(Number.isFinite(Date.parse(r.checks.codex.verifiedAt)));
  assert.equal(r.checks.claude.verifiedAt, undefined);
});

test('a failed verification prints the job reason and leaves settings and evidence untouched', () => {
  const reason = 'Fixture session could not open.';
  const files = { ...saved('copilot', { codex: 'previous' }),
    'companion-checks.json': JSON.stringify({ codex: { verifiedAt: '2026-12-01T12:00:00.000Z' } }) };
  const r = runWithJob(chooseCodex, { ...terminalEnv('yes'), FIXTURE_JOB_ERROR: reason }, files);
  assert.equal(r.code, 3, r.stderr);
  assert.equal(r.stderr.trim(), 'fixture job started model=gpt-5.4 effort=-');
  assert.ok(r.stdout.includes('[FAIL] ' + reason), r.stdout);
  assert.deepEqual(r.stored, files);
});

// A first send to a new thread uses the saved model and effort, so the job that
// verifies the default must start with them too.
test('the verification job starts with the model and effort a first send would use', () => {
  const files = { 'settings.json': JSON.stringify({ companions: { codex: { model: 'saved-model', effort: 'low' } } }) };
  const choose = ['--set-default', '--companion', 'codex'];
  for (const [args, started] of [
    [choose, 'model=saved-model effort=low'],
    [[...choose, '--model', 'gpt-5.4'], 'model=gpt-5.4 effort=low'],
    [[...choose, '--model', 'inherit'], 'model=- effort=low'],
  ]) {
    const r = runWithJob(args, terminalEnv(''), files);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr.trim(), 'fixture job started ' + started);
  }
});

test('declining the job on the sole recommendation saves it and explains how to verify later', () => {
  const r = runWithJob(['--host', 'claude', '--set-default'], terminalEnv('n'));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.split(jobQuestion).length - 1, 1);
  assert.equal(r.stderr, '');
  assert.equal(r.settings.companion, 'codex');
  assert.equal(r.checks.codex.verifiedAt, undefined);
  assert.match(r.stdout, /Codex CLI is not verified.*launch-ui\.sh" setup --companion codex --smoke/);
});

test('setup skips the verification question and job under --yes, without a terminal, in preview, or when unready', () => {
  for (const [flags, env, status] of [
    [['--yes'], terminalEnv(), 0], [[], {}, 0], [['--plan'], terminalEnv(), 0],
    [[], { ...terminalEnv(), CODEX_BIN: '/missing-codex' }, 3],
  ]) {
    const r = runWithJob([...chooseCodex, ...flags], env);
    assert.equal(r.code, status, r.stderr);
    assert.ok(!r.stdout.includes(jobQuestion));
    assert.equal(r.stderr, '');
    assert.equal(r.checks?.codex.verifiedAt, undefined);
  }
});

test('--smoke explicitly runs one job without a question and records it even without a default write', () => {
  for (const flags of [['--yes'], []]) {
    const r = runWithJob(['--companion', 'codex', '--smoke', ...flags], terminalEnv('n'));
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr.trim(), 'fixture job started model=- effort=-');
    assert.ok(!r.stdout.includes('[y/N]') && !r.stdout.includes('[Y/n]'));
    assert.deepEqual(r.settings, {});
    assert.ok(Number.isFinite(Date.parse(r.checks?.codex.verifiedAt)));
  }
});

test('refreshing readiness preserves the time of the last successful job', () => {
  const verifiedAt = '2026-12-01T12:00:00.000Z';
  const files = { 'companion-checks.json': JSON.stringify({ codex: { verifiedAt, ready: false } }) };
  for (const [script, args] of [[SCRIPT, ['--list-companions']], [join(HERE, 'doctor.mjs'), []]]) {
    const r = run([...args, '--json'], readyCodex, files, script);
    assert.equal(r.checks.codex.ready, true);
    assert.equal(r.checks.codex.verifiedAt, verifiedAt);
  }
});

test('CLI --list-companions --json exits 0 with companion readiness', () => {
  const r = run(['--list-companions', '--json']);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.ok(out.companions.opencode);
  assert.ok(out.companions.copilot);
  assert.ok(out.companions.codex);
  assert.ok(out.companions.claude);
  assert.deepEqual(out.companions.antigravity.nextSteps, ['brew install --cask antigravity-cli']);
  assert.equal(Object.keys(out.companions).length, listCompanionIds().length);
  assert.equal(out.defaultCompanion.companion, null);
});

for (const [command, args, status] of [
  ['onboard.mjs', ['--list-companions'], 0],
  ['doctor.mjs', [], 1],
]) {
  test(`CLI ${[command, ...args].join(' ')} saves each reported check beside settings.json`, () => {
    const r = run([...args, '--json'], {}, saved('codex'), join(HERE, command));
    assert.equal(r.code, status, r.stderr);
    const { companions } = JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(companions).sort(), listCompanionIds().sort());
    assert.ok(r.checks, 'missing companion-checks.json beside settings.json');
    assert.deepEqual(Object.keys(r.checks).sort(), Object.keys(companions).sort());
    for (const [id, report] of Object.entries(companions)) {
      const { checkedAt, ...check } = r.checks[id];
      assert.ok(Number.isFinite(Date.parse(checkedAt)), id);
      const { capabilities, defaultModel, ...diagnostics } = report;
      assert.deepEqual(diagnostics, { ...check, verified: false, verifiedAt: null });
      assert.equal(Object.hasOwn(check, 'verified'), false);
      assert.equal(Object.hasOwn(check, 'verifiedAt'), false);
    }
  });
}

test('CLI onboard.mjs rejects --doctor as an unknown argument', () => {
  const r = run(['--doctor']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown argument: --doctor/);
});

test('CLI --companion none --yes is host-only and exits 0', () => {
  const r = run(['--companion', 'none', '--yes', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).companion, null);
});


test('CLI unknown companion exits 2', () => {
  const r = run(['--companion', 'goose', '--yes']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /unknown companion/);
});

test('CLI unavailable companion fails without replacing an existing default', () => {
  const r = run(['--companion', 'opencode', '--set-default', '--yes', '--json'], {}, saved('copilot'));
  assert.equal(r.code, 3, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.companion, 'opencode');
  assert.equal(out.wroteDefault, false);
  assert.equal(out.report.ready, false);
  assert.equal(r.settings.companion, 'copilot');
});

test('CLI explicit --no-companion-check allows deferred configuration and labels it unready', () => {
  const r = run(['--companion', 'opencode', '--set-default', '--no-companion-check', '--yes', '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).ok, false);
  assert.equal(r.settings.companion, 'opencode');
});

test('CLI plan and ordinary reruns preserve existing defaults and models', () => {
  const files = saved('copilot', { copilot: 'custom-model' });
  for (const args of [['--plan'], [], ['--companion', 'none'], ['--plan', '--companion', 'none']]) {
    const r = run([...args, '--set-default', '--yes', '--json'], {}, files);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.stored, files);
    assert.match(JSON.parse(r.stdout).configuration.summary, /copilot/);
    assert.deepEqual(JSON.parse(r.stdout).model,
      { requested: null, action: 'none', current: 'custom-model', source: 'config' });
  }
});

test('failed smoke and read-only plans never commit a default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'onboard-commit-'));
  const bin = join(dir, 'codex');
  writeFileSync(bin, `#!${process.execPath}
    if (process.argv[2] === '--version') console.log('codex-cli fake');
    process.exit(0);
  `, { mode: 0o700 });
  try {
    for (const flags of [['--smoke'], ['--smoke', '--no-companion-check'], ['--plan']]) {
      const r = run(['--companion', 'codex', '--model', 'gpt-5.4', '--set-default', '--yes', '--json', ...flags],
        { CODEX_BIN: bin }, saved('copilot', { codex: 'previous-model' }));
      assert.equal(r.code, flags.includes('--plan') ? 0 : 3, r.stderr);
      assert.equal(r.settings.companion, 'copilot');
      assert.equal(r.settings.companions.codex.model, 'previous-model');
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('plans explain an overriding environment default', () => {
  const files = saved('copilot');
  const r = run(['--plan', '--companion', 'codex', '--set-default', '--yes', '--json'], { AGENT_COMPANION_DEFAULT_COMPANION: 'opencode' }, files);
  assert.equal(r.code, 2, r.stderr);
  assert.equal(JSON.parse(r.stdout).plan.code, 'env_override');
  for (const [name, bytes] of Object.entries(files)) assert.equal(r.stored[name], bytes);
});


test('Claude onboarding persists a ready companion without a smoke turn and rejects logged-out auth', () => {
  const dir = mkdtempSync(join(tmpdir(), 'onboard-claude-'));
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!${process.execPath}
    const args = process.argv.slice(2).join(' ');
    if (args === '--version') console.log('Claude fake');
    else if (args === 'auth status') console.log(JSON.stringify({ loggedIn: process.env.FAKE_LOGGED_IN === '1', authMethod: 'claude.ai', apiProvider: 'firstParty' }));
    else process.exit(99);
  `, { mode: 0o700 });
  try {
    for (const loggedIn of ['1', '0']) {
      const r = run(['--host', 'claude', '--companion', 'claude', '--set-default', '--yes', '--json'],
        { CLAUDE_BIN: bin, FAKE_LOGGED_IN: loggedIn }, saved('copilot'));
      assert.equal(r.code, loggedIn === '1' ? 0 : 3, r.stderr);
      const out = JSON.parse(r.stdout);
      assert.equal(out.report.authenticated, loggedIn === '1');
      assert.equal(out.report.smoke.run, false);
      assert.equal(r.settings.companion, loggedIn === '1' ? 'claude' : 'copilot');
      assert.equal(out.report.permission.risk, 'dangerous');
    }
    const help = run(['--help']);
    assert.match(help.stdout, /opencode\|copilot\|codex\|claude\|antigravity/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('parseArgs accepts separate and inline model values', () => {
  assert.equal(parseArgs(['--model', 'haiku']).model, 'haiku');
  assert.equal(parseArgs(['--model=inherit']).model, 'inherit');
});

test('model plans describe set, clear and preserve without writes', () => {
  for (const [requested, action] of [['haiku', 'set'], ['inherit', 'clear'], [undefined, 'none']]) {
    const options = parseArgs(['--companion', 'claude', '--set-default', ...(requested ? ['--model', requested] : [])]);
    const companions = { claude: companion('claude', true, {
      capabilities: { modelSelection: true }, defaultModel: { model: 'sonnet', source: 'config' },
    }) };
    const model = { requested: requested ?? null, action, current: 'sonnet', source: 'config' };
    assert.deepEqual(planOnboard({ options, companions }).model, model);
    const r = run(['--plan', '--json', '--no-companion-check', ...['--companion', 'claude', '--set-default'],
      ...(requested ? ['--model', requested] : [])], {}, saved(undefined, { claude: 'sonnet' }));
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).model, model);
    assert.equal(r.settings.companions?.claude?.model, 'sonnet');
    assert.equal(r.settings.companion, undefined);
  }
});

test('model requires an explicit supported companion and a nonempty value', () => {
  for (const args of [[], ['--companion', 'auto'], ['--companion', 'none'], ['--companion', 'goose']]) {
    const r = run([...args, '--model', 'haiku']);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /\[FAIL\].*--model requires.*--companion/);
  }
  for (const args of [['--model'], ['--model='], ['--model', '   '], ['--model', '--yes']]) {
    const r = run(['--companion', 'claude', ...args]);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /\[FAIL\].*--model requires a value/);
  }
});

test('model capability refusal uses the bridge wording', () => {
  for (const model of ['haiku', 'inherit']) {
    const plan = planOnboard({ options: parseArgs(['--companion', 'claude', '--model', model]),
      companions: { claude: companion('claude', true, { capabilities: { modelSelection: false } }) } });
    assert.equal(plan.code, 'CAPABILITY_UNAVAILABLE');
    assert.equal(plan.message, 'companion "claude" cannot select a model');
  }
});

test('invalid model ids fail with companion-specific bridge hints', () => {
  for (const [id, model, hint] of [
    ['claude', 'two words', /Model ids must contain no whitespace\./],
    ['codex', 'two words', /Model ids must contain no whitespace\./],
    ['opencode', 'haiku', /Use a provider\/model id\./],
    ['copilot', 'two words', /Model ids must contain no whitespace\./],
  ]) {
    const r = run(['--companion', id, '--model', model, '--set-default', '--no-companion-check']);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /\[FAIL\].*MODEL_NOT_ALLOWED/);
    assert.match(r.stderr, hint);
    assert.equal(r.settings.companion, undefined);
  }
});

test('model writes and clears share the companion readiness gate, including an unchanged companion', () => {
  const files = saved('claude', { claude: 'sonnet' });
  for (const model of ['haiku', 'inherit']) {
    const args = ['--companion', 'claude', '--model', model, '--set-default', '--json'];
    const blocked = run(args, {}, files);
    assert.equal(blocked.code, 3, blocked.stderr);
    assert.equal(blocked.settings.companions.claude.model, 'sonnet');
    const r = run([...args, '--no-companion-check'], {}, files);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.settings.companions?.claude?.model, model === 'inherit' ? undefined : 'haiku');
    assert.equal(JSON.parse(r.stdout).wroteDefault, false);
    assert.deepEqual(JSON.parse(r.stdout).model, {
      requested: model, action: model === 'inherit' ? 'clear' : 'set',
      current: model === 'inherit' ? null : 'haiku', source: model === 'inherit' ? 'unset' : 'config',
    });
    const preview = run(args.filter((a) => a !== '--set-default'), {}, files);
    assert.equal(preview.settings.companions.claude.model, 'sonnet');
  }
  const fresh = run(['--companion', 'claude', '--model', 'haiku', '--set-default', '--no-companion-check']);
  assert.equal(fresh.code, 0, fresh.stderr);
  assert.equal(fresh.settings.companion, 'claude');
  assert.equal(fresh.settings.companions.claude.model, 'haiku');
  assert.match(fresh.stdout, /wrote default model for claude: haiku/);
});

test('list-companions reports per-companion model and source in JSON and text', () => {
  const files = saved(undefined, { claude: 'haiku' });
  const r = run(['--list-companions', '--json'], {}, files);
  assert.equal(r.code, 0, r.stderr);
  const companions = JSON.parse(r.stdout).companions;
  assert.deepEqual(companions.claude.defaultModel, { model: 'haiku', source: 'config' });
  assert.deepEqual(companions.codex.defaultModel, { model: null, source: 'unset' });
  assert.equal(companions.claude.capabilities.modelSelection, true);
  const text = run(['--list-companions'], {}, files).stdout;
  assert.match(text, /default model: haiku \(config\)/);
  // A row names its companion once and leaves each blocker to its own line.
  assert.doesNotMatch(text, / — /);
  assert.match(text, /\nClaude Code: (ready|not ready)\n/);
  const overridden = run(['--plan', '--companion', 'claude', '--model', 'inherit', '--no-companion-check', '--json'],
    { AGENT_COMPANION_CLAUDE_MODEL: 'opus' }, files);
  assert.equal(JSON.parse(overridden.stdout).model.source, 'env');
});

test('human model plans explain set and clear, even without --set-default', () => {
  for (const [model, text] of [['haiku', /; model haiku/], ['inherit', /; model inherit \(clear saved default\)/]]) {
    const r = run(['--companion', 'claude', '--model', model, '--no-companion-check']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, text);
    assert.equal(r.settings.companions?.claude?.model, undefined);
  }
});

test('each companion saves its model in shared settings and keeps environment precedence', () => {
  for (const [id, model] of [['copilot', 'byok-model:latest'], ['codex', 'gpt-5.4'],
    ['opencode', 'anthropic/claude-haiku-4-5'], ['antigravity', 'gemini-3.8-flash']]) {
    const r = run(['--companion', id, '--model', model, '--set-default', '--no-companion-check', '--json']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.settings.companions[id].model, model);
  }
  const r = run(['--companion', 'claude', '--model', 'inherit', '--set-default', '--no-companion-check', '--json'],
    { AGENT_COMPANION_CLAUDE_MODEL: 'opus' }, saved(undefined, { claude: 'haiku' }));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.settings.companions?.claude?.model, undefined);
  assert.deepEqual(JSON.parse(r.stdout).model, { requested: 'inherit', action: 'clear', current: 'opus', source: 'env' });
});

for (const installed of [false, true]) {
  test('setup recovery messages, launcher installed=' + installed, () => {
    const cli = installed ? 'agent-companion' : 'bash "' + join(HERE, '../hooks/launch-ui.sh') + '"';
    const invoke = (args, env, files) => run(args, env, files, SCRIPT, installed);
    const missing = invoke(['--host', 'codex', '--yes']);
    assert.equal(missing.code, 2);
    assert.ok(missing.stderr.includes('Run ' + cli + ' setup --list-companions.'), missing.stderr);
    const preserved = invoke([], readyCodex, saved('codex'));
    assert.ok(preserved.stdout.includes('Change the default with ' + cli + ' setup --companion <id>.'));
    const skipped = invoke(chooseCodex, { ...readyCodex, ...terminalEnv('n') });
    assert.ok(skipped.stdout.includes('To verify later, run ' + cli + ' setup --companion codex --smoke.'));
  });
}

test('setup sign-in wording follows authentication and finished jobs', () => {
  for (const [verifiedAt, key, expected] of [
    [null, '', 'installed, sign-in not checked'],
    ['2026-12-01T12:00:00.000Z', '', 'ready'],
    [null, 'fixture', 'ready'],
  ]) {
    const r = run(['--plan', '--yes', '--host', 'claude'], { GROK_BIN: '/usr/bin/true', XAI_API_KEY: key },
      { 'companion-checks.json': JSON.stringify({ grok: { verifiedAt } }) });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.split('\n').find(line => line.startsWith('Grok Build:')), 'Grok Build: ' + expected + ' [recommended]');
  }
});

test('setup prints ready for an unchecked sign-in once its verification job passes', () => {
  const r = run(['--companion', 'grok', '--smoke', '--yes'], { GROK_BIN: '/usr/bin/true', XAI_API_KEY: '', FIXTURE_JOB_COMPANION: 'grok', ...terminalEnv('n') },
    undefined, join(HERE, '../test/fixtures/onboard-job.mjs'));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /\[OK\] Grok Build verified\./);
  assert.equal(r.stdout.split('\n').findLast(line => line.startsWith('Grok Build:')), 'Grok Build: ready');
});
