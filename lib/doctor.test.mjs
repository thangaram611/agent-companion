import '../test/sandbox-home.mjs';
import { writeUiLauncher } from '../lib/ui-launcher.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Pin the companion home BEFORE importing doctor so companion diagnostics never
// read the operator's settings.json.
const HOME_SANDBOX = mkdtempSync(join(tmpdir(), 'agent-doctor-home-'));
process.env.AGENT_COMPANION_HOME = HOME_SANDBOX;

const { buildDoctorReport, inspectDoctor, renderDoctorReport } = await import('./doctor.mjs');
const { COMPANIONS } = await import('./companion-registry.mjs');

test.after(() => { rmSync(HOME_SANDBOX, { recursive: true, force: true }); });

function doctorEnv(home, binary) {
  return { HOME: home, PATH: '', ...Object.fromEntries(Object.values(COMPANIONS).map(({ binaryEnv }) => [binaryEnv, binary])) };
}

function withRuntimeHome(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-doctor-test-'));
  const prior = process.env.AGENT_RUNTIME_DIR;
  process.env.AGENT_RUNTIME_DIR = dir;
  try { return fn(dir); }
  finally {
    if (prior === undefined) delete process.env.AGENT_RUNTIME_DIR;
    else process.env.AGENT_RUNTIME_DIR = prior;
    rmSync(dir, { recursive: true, force: true });
  }
}

// codex/codexLoggedIn describe the SAME `codex` binary the real memoized probe
// shares between the HOST arm (report.codex — plugin-host prereq, unconditional
// --version + plugin subcommands) and the COMPANION arm (report.companions.codex —
// downstream companion readiness, gated by `login status`). Defaults preserve
// every pre-existing assertion here (codex found:true, unconditional) while
// defaulting `codexLoggedIn:false` so a codex COMPANION is present-but-unauthenticated
// unless a test opts in — nothing before this change ever asserted on
// report.companions.codex, so that default is a new, safe addition.
function machineRun({ opencode = false, copilot = false, codex = true, codexLoggedIn = false } = {}) {
  return (cmd, args = []) => {
    const a = args.join(' ');
    if (cmd === 'npm') return { ok: true, output: '10.0.0\nextra' };
    if (cmd === 'jq') return { ok: true, output: 'jq-1.7' };
    if (cmd === 'claude') return { ok: false, output: 'not found' };
    if (cmd === 'codex') {
      if (!codex) return { ok: false, output: 'not found' };
      if (a === '--version') return { ok: true, output: 'codex 0.130.0' };
      if (a === 'plugin add --help') return { ok: true, output: 'usage' };
      if (a === 'plugin marketplace add --help') return { ok: false, output: 'missing' };
      // Live-verified (0.145.0): empty stdout in BOTH the logged-in and
      // logged-out case — exit code alone carries the signal.
      if (a === 'login status') return { ok: codexLoggedIn, output: '' };
    }
    if (/opencode/.test(cmd)) {
      if (!opencode) return { ok: false, output: 'not found' };
      if (a === '--version') return { ok: true, output: 'opencode 1.2.3' };
      if (a === 'models') return { ok: true, output: opencode.models || '' };
    }
    if (/copilot/.test(cmd)) {
      if (!copilot) return { ok: false, output: 'not found' };
      if (a === '--version') return { ok: true, output: 'copilot 1.0.61' };
    }
    return { ok: false, output: 'missing' };
  };
}

test('doctor is companion-aware: configured opencode companion ready → ok', () => {
  withRuntimeHome((home) => {
    const run = machineRun({ opencode: { models: 'anthropic/x' }, copilot: true });
    const report = buildDoctorReport({
      run,
      env: { AGENT_COMPANION_DEFAULT_COMPANION: 'opencode', AGENT_RUNTIME_DIR: home },
      nodeVersion: '26.1.0',
    });

    assert.equal(report.ok, true);
    assert.equal(report.node.version, 'v26.1.0');
    assert.equal(report.claude.found, false);
    assert.equal(report.codex.found, true);
    assert.equal(report.defaultCompanion.companion, 'opencode');
    assert.equal(report.companions.opencode.ready, true);
    assert.equal(report.companions.copilot.ready, true);
    assert.match(report.runtime.codex.dir, new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    const rendered = renderDoctorReport(report);
    assert.match(rendered, /agent-companion doctor: ok/);
    assert.match(rendered, /default companion: opencode \(env\)/);
  });
});

test('jq is needed only for setup.sh and a host CLI is still required', () => {
  for (const codex of [true, false]) {
    const machine = machineRun({ codex });
    const run = (cmd, args) => {
      if (cmd === 'jq') return { ok: false, output: 'missing' };
      if (cmd === 'security' || cmd === '/fixture/agy') return { ok: true, output: 'fixture' };
      return machine(cmd, args);
    };
    const report = buildDoctorReport({ run, nodeVersion: '26.1.0',
      env: { ANTIGRAVITY_BIN: '/fixture/agy', AGENT_COMPANION_DEFAULT_COMPANION: 'antigravity' } });
    assert.equal(report.companions.antigravity.ready, true);
    assert.equal(report.jq.found, false);
    assert.equal(report.ok, codex);
    assert.match(renderDoctorReport(report), /^jq: +missing \(needed only for setup\.sh\)$/m);
  }
});

test('opencode-only install is ok without copilot', () => {
  withRuntimeHome(() => {
    const run = machineRun({ opencode: { models: 'anthropic/x' }, copilot: false });
    const report = buildDoctorReport({
      run,
      env: { AGENT_COMPANION_DEFAULT_COMPANION: 'opencode' },
      nodeVersion: '26.1.0',
    });
    assert.equal(report.ok, true);
    assert.equal(report.companions.copilot.ready, false);
    assert.equal(report.companions.copilot.blockers[0].code, 'missing_binary');
  });
});

test('configured companion with a missing binary fails health', () => {
  withRuntimeHome(() => {
    const run = machineRun({ opencode: false, copilot: false });
    const report = buildDoctorReport({
      run,
      env: { AGENT_COMPANION_DEFAULT_COMPANION: 'opencode' },
      nodeVersion: '26.1.0',
    });
    assert.equal(report.ok, false);
    assert.equal(report.companions.opencode.ready, false);
  });
});

test('no saved default companion warns and says how one gets saved', () => {
  withRuntimeHome(() => {
    const run = machineRun({ opencode: { models: 'anthropic/x' }, copilot: true });
    const report = buildDoctorReport({ run, env: {}, nodeVersion: '26.1.0' });
    assert.equal(report.defaultCompanion.companion, null);
    assert.equal(report.ok, true); // a companion is selectable
    assert.ok(report.warnings.some((w) => /No default companion is saved/.test(w)));
  });
});

// --------------------------------------------------------- codex host vs companion

test('codex COMPANION readiness (report.companions.codex) is independent of the codex HOST-prereq arm (report.codex)', () => {
  withRuntimeHome(() => {
    // Binary present (host arm finds it) but not logged in — companion readiness
    // is a SEPARATE axis (auth), never implied by host.found alone.
    const loggedOut = machineRun({ opencode: { models: 'anthropic/x' }, copilot: true, codex: true, codexLoggedIn: false });
    const reportOut = buildDoctorReport({ run: loggedOut, env: { AGENT_COMPANION_DEFAULT_COMPANION: 'opencode' }, nodeVersion: '26.1.0' });
    assert.equal(reportOut.codex.found, true);
    assert.equal(reportOut.companions.codex.installed, true);
    assert.equal(reportOut.companions.codex.authenticated, false);
    assert.equal(reportOut.companions.codex.ready, false);

    const loggedIn = machineRun({ opencode: { models: 'anthropic/x' }, copilot: true, codex: true, codexLoggedIn: true });
    const reportIn = buildDoctorReport({ run: loggedIn, env: { AGENT_COMPANION_DEFAULT_COMPANION: 'opencode' }, nodeVersion: '26.1.0' });
    assert.equal(reportIn.codex.found, true);
    assert.equal(reportIn.companions.codex.ready, true);
  });
});

test('codex-as-default-companion with a missing binary fails health', () => {
  withRuntimeHome(() => {
    const run = machineRun({ opencode: { models: 'anthropic/x' }, copilot: true, codex: false });
    const report = buildDoctorReport({ run, env: { AGENT_COMPANION_DEFAULT_COMPANION: 'codex' }, nodeVersion: '26.1.0' });
    assert.equal(report.companions.codex.ready, false);
    assert.equal(report.companions.codex.blockers[0].code, 'missing_binary');
    assert.equal(report.ok, false);
  });
});

test('Codex host inspection honors CODEX_BIN, matching the companion arm binaryEnv', () => {
  withRuntimeHome(() => {
    const seen = [];
    const run = (cmd, args = []) => {
      seen.push([cmd, args.join(' ')]);
      if (cmd === 'npm') return { ok: true, output: '10.0.0' };
      if (cmd === 'jq') return { ok: true, output: 'jq-1.7' };
      if (cmd === '/custom/codex' && args.join(' ') === '--version') return { ok: true, output: 'codex-cli 0.145.0' };
      if (cmd === '/custom/codex' && args.join(' ') === 'plugin add --help') return { ok: true, output: 'usage' };
      return { ok: false, output: 'not found' };
    };
    const report = buildDoctorReport({ run, env: { CODEX_BIN: '/custom/codex' }, nodeVersion: '26.1.0' });
    assert.equal(report.codex.found, true);
    assert.equal(report.codex.version, 'codex-cli 0.145.0');
    assert.ok(seen.some(([cmd, args]) => cmd === '/custom/codex' && args === 'plugin list --json --marketplace agent-companion'));
    assert.ok(!seen.some(([cmd]) => cmd === 'codex'), 'doctor must not fall back to bare PATH `codex` once CODEX_BIN is set');
  });
});

// Measured 2026-12-19 on codex-cli 0.179.0: an unfiltered `codex plugin list
// --json` asked the remote catalog and did not return, so the doctor waited its
// whole probe limit and reported the plugin as unknown.
test('a host plugin listing names the marketplace for Codex and has 20 s', () => {
  withRuntimeHome(() => {
    const listings = [];
    const run = (cmd, args = [], opts) => {
      if (args[0] === 'plugin' && args[1] === 'list') {
        listings.push([cmd, args.join(' '), opts?.timeoutMs]);
        return { ok: true, output: cmd === 'codex' ? '{"installed":[{"pluginId":"agent-companion@agent-companion","installed":true}]}' : '[]' };
      }
      return { ok: true, output: 'fixture' };
    };
    const report = buildDoctorReport({ run, env: { HOME: HOME_SANDBOX }, nodeVersion: '26.1.0' });
    assert.equal(report.codex.installed, true);
    assert.deepEqual(listings.sort(), [
      ['claude', 'plugin list --json', 20_000],
      ['codex', 'plugin list --json --marketplace agent-companion', 20_000],
      ['copilot', 'plugin list --json', 20_000],
    ]);
  });
});

for (const [id, bin, env] of [
  ['opencode', '/fixture/open', { OPENCODE_BIN: '/fixture/open' }],
  ['copilot', '/fixture/cop', { COPILOT_BIN: '/fixture/cop' }],
  ['copilot', '/opt/homebrew/bin/copilot', {}],
]) {
  test(id + ' host and companion discover ' + bin, () => {
    const home = mkdtempSync(join(HOME_SANDBOX, 'discovery-'));
    const plugin = join(home, '.config/opencode/plugins/agent-companion');
    mkdirSync(plugin, { recursive: true });
    writeFileSync(join(plugin, 'package.json'), '{"name":"agent-companion"}');
    const seen = [];
    const run = (cmd, args) => {
      seen.push([cmd, args.join(' ')]);
      if (cmd !== bin) return { ok: false, output: '' };
      return { ok: true, output: args[0] === 'plugin'
        ? '[{"name":"agent-companion","marketplace":"agent-companion"}]' : 'fixture' };
    };
    const report = buildDoctorReport({ env: { HOME: home, ...env }, run });
    assert.equal(report.companions[id].binary, bin);
    assert.equal(report[id].found, true);
    assert.equal(report[id].version, 'fixture');
    assert.equal(report[id].installed, true);
    assert.deepEqual(seen.filter(([cmd]) => cmd === id), Object.keys(env).length ? [] : [[id, '--version']]);
    if (id === 'copilot') assert.ok(seen.some(([cmd, args]) => cmd === bin && args === 'plugin list --json'));
  });
}

test('doctor reports no job cutoff when retired timeout knobs are set', () => {
  withRuntimeHome(() => {
    const report = buildDoctorReport({ run: machineRun({ opencode: true }), env: {
      AGENT_COMPANION_DEFAULT_COMPANION: 'opencode',
      AGENT_COMPANION_CODEX_TIMEOUT_MS: '1', AGENT_COMPANION_OPENCODE_TIMEOUT_MS: '1',
    } });
    assert.doesNotMatch(JSON.stringify(report) + renderDoctorReport(report), /timeout_ms|timeoutEnv|40 minutes|AGENT_COMPANION_(CODEX|OPENCODE)_TIMEOUT_MS/);
  });
});


test('Claude companion readiness and configured default stay distinct from the host version probe', () => {
  withRuntimeHome(() => {
    for (const auth of [true, false, 'unknown']) {
      const seen = [];
      const run = (cmd, args = []) => {
        seen.push([cmd, args]);
        if (cmd === '/fake/claude' && args[0] === 'plugin') return { ok: true, output: '[{"id":"agent-companion@agent-companion"}]' };
        if (cmd === '/fake/claude') return { ok: true, output: args[0] === '--version' ? 'companion Claude fake'
          : auth === 'unknown' ? '' : JSON.stringify({ loggedIn: auth, authMethod: 'claude.ai', apiProvider: 'firstParty' }) };
        return machineRun()(cmd, args);
      };
      const report = buildDoctorReport({ run, env: { CLAUDE_BIN: '/fake/claude', AGENT_COMPANION_DEFAULT_COMPANION: 'claude' } });
      assert.deepEqual(report.claude, { found: true, version: 'companion Claude fake', installed: true, installMarkerPresent: false, installCommands: [], needs: [] });
      assert.equal(report.companions.claude.version, 'companion Claude fake');
      assert.equal(report.companions.claude.authenticated, auth);
      assert.equal(report.companions.claude.ready, auth !== false);
      assert.equal(report.ok, auth !== false);
      assert.ok(!seen.some(([cmd]) => cmd === 'claude'));
      assert.ok(seen.some(([cmd, args]) => cmd === '/fake/claude' && args.join(' ') === 'plugin list --json'));
      assert.ok(seen.some(([cmd, args]) => cmd === '/fake/claude' && args.join(' ') === 'auth status'));
      assert.match(renderDoctorReport(report), /claude/);
    }
  });
});

for (const [version, ok] of [['24.22.3', false], ['26.13.0', true]]) {
  test(`doctor enforces the Node 26 floor for ${version}`, () => {
    withRuntimeHome(() => {
      const report = buildDoctorReport({
        run: machineRun({ opencode: { models: 'anthropic/x' } }),
        env: { AGENT_COMPANION_DEFAULT_COMPANION: 'opencode' },
        nodeVersion: version,
      });
      assert.equal(report.node.ok, ok);
      assert.equal(report.ok, ok);
      assert.equal(report.node.required, '>=26');
      const rendered = renderDoctorReport(report);
      if (!ok) {
        assert.match(rendered, /requires >=26/);
        assert.ok(rendered.includes('agent-companion: Node.js 26 or newer is required (found v24.22.3). Upgrade with `brew upgrade node`, or install the current LTS from https://nodejs.org.'));
      } else {
        assert.match(rendered, /node:    v26.13.0 \(ok\)/);
      }
    });
  });
}

test('native registration and marker evidence survive independent changes', () => {
  const env = { HOME: HOME_SANDBOX, CODEX_HOME: join(HOME_SANDBOX, '.codex'),
    AGENT_COMPANION_DEFAULT_COMPANION: 'codex' };
  for (const host of ['codex', 'copilot']) {
    const dir = join(env.HOME, '.' + host, 'agent-companion');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.host'), host + '\n');
  }
  for (const installed of [true, false]) {
    const run = (cmd, args) => {
      if (args.slice(0, 3).join(' ') === 'plugin list --json') {
        const list = cmd === 'codex'
          ? { installed: installed ? [{ pluginId: 'agent-companion@agent-companion', installed }] : [] }
          : installed ? [{ name: 'agent-companion', marketplace: 'agent-companion' }] : [];
        return { ok: true, output: JSON.stringify(list) };
      }
      return machineRun({ codexLoggedIn: false, copilot: true })(cmd, args);
    };
    const report = buildDoctorReport({ env, run });
    for (const host of ['codex', 'copilot']) {
      assert.equal(report[host].installMarkerPresent, true);
      assert.equal(report[host].installed, installed);
      assert.equal(report.runtime[host].bridgeLog, join(env.HOME, '.' + host, 'agent-companion/runtime/agent-bridge.log'));
    }
    assert.match(renderDoctorReport(report), /Next: .*codex login/i);
  }
});

test('doctor help and argument errors precede native probes', () => {
  const stamp = join(HOME_SANDBOX, 'probed');
  const binary = join(HOME_SANDBOX, 'fake-cli');
  writeFileSync(binary, '#!/bin/sh\n: > "$HOME/probed"\n', { mode: 0o755 });
  for (const [arg, status] of [['--help', 0], ['--unknown', 2]]) {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, '../scripts/doctor.mjs'), arg], {
      env: doctorEnv(HOME_SANDBOX, binary), encoding: 'utf8',
    });
    assert.equal(r.status, status);
    assert.ok((r.stdout + r.stderr).includes('Usage: bash "' + join(import.meta.dirname, '../hooks/launch-ui.sh') + '" doctor [--json] [--help]'));
    assert.equal(existsSync(stamp), false);
  }
});

const installCommands = {
  claude: ['claude plugin marketplace add thangaram611/agent-companion', 'claude plugin install agent-companion@agent-companion'],
  codex: ['codex plugin marketplace add thangaram611/agent-companion', 'codex plugin add agent-companion@agent-companion'],
  opencode: ['git clone https://github.com/thangaram611/agent-companion.git', 'cd agent-companion', './setup.sh --host opencode'],
  copilot: ['copilot plugin marketplace add thangaram611/agent-companion', 'copilot plugin install agent-companion@agent-companion'],
};

function hostMachine(lists = {}) {
  const machine = machineRun({ opencode: true, copilot: true, codexLoggedIn: true });
  return (cmd, args) => {
    if (args.slice(0, 3).join(' ') === 'plugin list --json') {
      const empty = cmd === 'codex' ? { installed: [] } : [{ id: 'agent-companion@builtin' }];
      return { ok: true, output: JSON.stringify(lists[cmd] ?? empty) };
    }
    if (cmd === 'claude' && args[0] === '--version') return { ok: true, output: '2.1.334' };
    return machine(cmd, args);
  };
}

for (const [id, commands] of Object.entries(installCommands)) {
  test(id + ' with CLI and absent plugin prints the install commands in order', () => {
    const report = buildDoctorReport({ env: { HOME: HOME_SANDBOX }, run: hostMachine() });
    assert.equal(report[id].installed, false);
    assert.deepEqual(report[id].installCommands, commands);
    const rendered = renderDoctorReport(report);
    assert.match(rendered, /CLI found .*plugin absent/);
    assert.ok(rendered.includes('  Install:\n    ' + commands.join('\n    ')));
  });
}

// setup.sh installs nothing into Claude: a clone is loaded per session with
// --plugin-dir, so Claude's plugin list never names it. The other hosts get a
// native install from setup.sh, so there an unlisted plugin is an absence.
test('a clone set up for Claude is loaded per session, not installed from the marketplace', () => {
  const home = mkdtempSync(join(HOME_SANDBOX, 'clone-'));
  for (const dir of ['.claude/agent-companion', '.codex/agent-companion']) {
    mkdirSync(join(home, dir), { recursive: true });
    writeFileSync(join(home, dir, '.host'), dir.startsWith('.claude') ? 'claude\n' : 'codex\n');
  }
  const report = buildDoctorReport({ env: { HOME: home }, run: hostMachine() });
  assert.equal(report.claude.installMarkerPresent, true);
  assert.equal(report.claude.installed, false);
  assert.equal(report.claude.cloneLoad, 'claude --plugin-dir <clone>');
  assert.deepEqual(report.claude.installCommands, []);
  assert.equal(report.codex.installMarkerPresent, true);
  assert.equal(report.codex.cloneLoad, undefined);
  assert.deepEqual(report.codex.installCommands, installCommands.codex);
  const rendered = renderDoctorReport(report);
  assert.match(rendered, /^  CLI found \(2\.1\.334\), plugin loaded per session from a clone \(claude --plugin-dir <clone>\)$/m);
  assert.equal(rendered.includes(installCommands.claude[0]), false);
});

for (const enabled of [true, false]) {
  test('Claude lists the installed plugin with enabled=' + enabled, () => {
    const run = hostMachine({ claude: [{ id: 'agent-companion@agent-companion', enabled }] });
    const report = buildDoctorReport({ env: { HOME: HOME_SANDBOX }, run });
    assert.equal(report.claude.installed, true);
    assert.deepEqual(report.claude.installCommands, []);
    const command = 'claude plugin enable agent-companion@agent-companion';
    assert.deepEqual(report.claude.needs.map(n => n.command), enabled ? [] : [command]);
    assert.equal(renderDoctorReport(report).includes(command), !enabled);
  });
}

test('doctor --json carries each missing CLI with unknown installation and no commands', () => {
  const home = mkdtempSync(join(HOME_SANDBOX, 'missing-'));
  const r = spawnSync(process.execPath, [join(import.meta.dirname, '../scripts/doctor.mjs'), '--json'], {
    env: doctorEnv(home, join(home, 'missing-cli')), encoding: 'utf8',
  });
  assert.equal(r.status, 1);
  const report = JSON.parse(r.stdout);
  for (const id of Object.keys(installCommands)) {
    assert.equal(report[id].found, false);
    assert.equal(report[id].installed, null);
    assert.deepEqual(report[id].installCommands, []);
    assert.deepEqual(report[id].needs, []);
  }
  assert.match(renderDoctorReport(report), /CLI missing.*plugin unknown/);
});

for (const experimental of [false, true]) {
  test('installed Copilot reports automatic delivery need with experimental=' + experimental, async () => {
    const home = mkdtempSync(join(HOME_SANDBOX, 'copilot-'));
    mkdirSync(join(home, '.copilot'));
    writeFileSync(join(home, '.copilot/settings.json'), JSON.stringify({ experimental }));
    const report = await inspectDoctor({ env: { HOME: home, AGENT_COMPANION_DEFAULT_COMPANION: 'codex' },
      run: hostMachine({ copilot: [{ name: 'agent-companion', marketplace: 'agent-companion' }] }), nodeVersion: '26' });
    assert.equal(report.ok, true);
    assert.equal(report.copilot.experimental, experimental);
    const command = 'copilot config experimental true';
    assert.deepEqual(report.copilot.needs.map(n => n.command), experimental ? [] : [command]);
    assert.equal(renderDoctorReport(report).includes(command), !experimental);
  });
}

test('Codex missing plugin add support gives a CLI upgrade step', () => {
  const machine = hostMachine();
  const run = (cmd, args) => args.join(' ') === 'plugin add --help'
    ? { ok: false, output: '' } : machine(cmd, args);
  const report = buildDoctorReport({ env: { HOME: HOME_SANDBOX }, run });
  assert.deepEqual(report.codex.needs.map(n => n.command), ['npm install -g @openai/codex']);
  assert.match(renderDoctorReport(report), /Needs: .*plugin add.*\n    npm install -g @openai\/codex/);
});

for (const installed of [false, true]) {
  test('doctor warnings name the setup command, launcher installed=' + installed, () => {
    withRuntimeHome(home => {
      const root = join(import.meta.dirname, '..'), bin = join(home, '.local/bin');
      if (installed) writeUiLauncher(bin, root);
      const setup = installed ? 'agent-companion setup' : 'bash "' + join(root, 'hooks/launch-ui.sh') + '" setup';
      for (const ready of [true, false]) {
        const { warnings } = buildDoctorReport({ env: { HOME: home, PATH: bin }, run: machineRun({ codexLoggedIn: ready }) });
        assert.ok(warnings.includes(ready
          ? 'No default companion is saved. Name a companion in a request and it becomes the default, or run `' + setup + '`.'
          : 'No companion is ready. Run `' + setup + ' --list-companions` to see install/auth next steps.'), warnings.join('\n'));
      }
    });
  });
}

test('doctor sign-in wording follows authentication and finished jobs', () => {
  withRuntimeHome(home => {
    const report = buildDoctorReport({ run: machineRun(), env: doctorEnv(home, '/missing') });
    const at = '2026-12-01T12:00:00.000Z';
    for (const [authenticated, verifiedAt, warnings, expected] of [
      ['unknown', null, [{}, {}], 'installed, sign-in not checked (2 warnings)'],
      ['unknown', at, [{}, {}], 'ready (2 warnings) — verified ' + at],
      [true, null, [], 'ready — not verified'],
    ]) {
      Object.assign(report.companions.grok, { ready: true, authenticated, verifiedAt, warnings });
      const line = renderDoctorReport(report).split('\n').find(line => line.startsWith('  - Grok Build:'));
      assert.equal(line, '  - Grok Build: ' + expected);
    }
  });
});
