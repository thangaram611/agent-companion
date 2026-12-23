import '../test/sandbox-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(HERE);
function copySourceFixture(destination) {
  // A source archive can itself run setup's tests, without a Git index.
  if (!existsSync(path.join(REPO_ROOT, '.git'))) {
    for (const name of ['.claude-plugin', '.codex-plugin', '.github', 'extensions', 'opencode-plugin',
      'assets', 'bridge-server', 'hooks', 'lib', 'probes', 'scripts', 'test', 'LICENSE', 'README.md', 'setup.sh']) {
      cpSync(path.join(REPO_ROOT, name), path.join(destination, name), {
        recursive: true, filter: file => !['node_modules', 'dist', '.plugin-data'].includes(path.basename(file)),
      });
    }
    return;
  }
  const files = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: REPO_ROOT, encoding: 'utf8',
  });
  assert.equal(files.status, 0, files.stderr);
  for (const file of files.stdout.split('\0').filter(Boolean)) {
    // ls-files includes tracked paths deleted from the working copy.
    if (!lstatSync(path.join(REPO_ROOT, file), { throwIfNoEntry: false })) continue;
    const target = path.join(destination, file);
    mkdirSync(path.dirname(target), { recursive: true });
    cpSync(path.join(REPO_ROOT, file), target);
  }
}

function writeExecutable(file, contents) {
  writeFileSync(file, contents);
  chmodSync(file, 0o755);
}

function writeFakeToolchain(binDir) {
  mkdirSync(binDir, { recursive: true });
  writeExecutable(path.join(binDir, 'node'), `#!/bin/sh
if [ "$1" = --test ]; then
  printf '%s\\n' "$@" >> "$HOME/node-test.args"
  exit "\${FAKE_TEST_EXIT:-0}"
fi
exec "${process.execPath}" "$@"
`);
  symlinkSync('/usr/bin/jq', path.join(binDir, 'jq'));
  writeExecutable(path.join(binDir, 'npm'), `#!/bin/sh
if [ "\${1:-}" = "--version" ]; then
  echo 10.0.0
else
  [ -z "\${FAKE_NPM_LOG:-}" ] || printf '%s\\n' "$*" >> "$FAKE_NPM_LOG"
  # Like npm ci: empty node_modules first, through a link if it is one.
  [ "\${FAKE_NPM_EMPTY:-}" != 1 ] || [ "\${1:-}" != ci ] || rm -rf node_modules/*
  [ "\${FAKE_NPM_EXIT:-0}" = 0 ] || echo "fixture npm diagnostic" >&2
  exit "\${FAKE_NPM_EXIT:-0}"
fi
exit 0
`);

  writeExecutable(path.join(binDir, 'codex'), `#!${process.execPath}
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const codexHome = process.env.CODEX_HOME || '';
const logPath = process.env.FAKE_CODEX_LOG || '';
const marketplaceState = path.join(codexHome, '.fake-marketplace-source');
const installedPath = path.join(
  codexHome,
  'plugins',
  'cache',
  'agent-companion',
  'agent-companion',
  '0.0.1',
);

appendFileSync(logPath, JSON.stringify({ args, codexHome, home: process.env.HOME || '' }) + '\\n');

function printJson(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\\n');
}

function fail(message) {
  process.stderr.write(message + '\\n');
  process.exit(2);
}

if (args.length === 1 && args[0] === '--version') {
  process.stdout.write('codex-cli 0.152.1\\n');
  process.exit(0);
}

if (args.join(' ') === 'login status') {
  process.exit(Number(process.env.FAKE_CODEX_AUTH_FAIL || 0) ||
    (process.env.FAKE_CODEX_AUTH_EXPIRES === '1' && existsSync(marketplaceState) ? 1 : 0));
}

if (args.join(' ') === 'plugin marketplace add --help' || args.join(' ') === 'plugin add --help') {
  process.stdout.write('fake help\\n');
  process.exit(0);
}

if (args.join(' ') === 'plugin marketplace list --json') {
  const source = existsSync(marketplaceState) && readFileSync(marketplaceState, 'utf8');
  printJson({ marketplaces: source ? [{ name: 'agent-companion', marketplaceSource: { source } }] : [] });
  process.exit(0);
}

if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'add') {
  const source = args[3];
  if (args[4] !== '--json') fail('marketplace add must request JSON');
  if (!source || !existsSync(path.join(source, '.agents', 'plugins', 'marketplace.json'))) {
    fail('missing marketplace root');
  }
  const alreadyAdded = existsSync(marketplaceState);
  if (!existsSync(codexHome)) fail('CODEX_HOME must exist before marketplace registration');
  writeFileSync(marketplaceState, source);
  printJson({
    marketplaceName: 'agent-companion',
    installedRoot: source,
    alreadyAdded,
  });
  process.exit(0);
}

if (args[0] === 'plugin' && args[1] === 'add') {
  if (args[2] !== 'agent-companion@agent-companion' || args[3] !== '--json') {
    fail('unexpected plugin add invocation');
  }
  const marketplaceRoot = readFileSync(marketplaceState, 'utf8');
  const marketplace = JSON.parse(readFileSync(
    path.join(marketplaceRoot, '.agents', 'plugins', 'marketplace.json'),
    'utf8',
  ));
  const relativePluginPath = marketplace.plugins[0].source.path.replace(/^\\.\\//, '');
  const pluginRoot = path.join(marketplaceRoot, relativePluginPath);
  rmSync(installedPath, { recursive: true, force: true });
  mkdirSync(path.dirname(installedPath), { recursive: true });
  cpSync(pluginRoot, installedPath, { recursive: true });
  printJson({
    pluginId: 'agent-companion@agent-companion',
    name: 'agent-companion',
    marketplaceName: 'agent-companion',
    version: '0.0.1',
    installedPath,
    authPolicy: 'ON_INSTALL',
  });
  process.exit(0);
}

if (args.join(' ') === 'mcp list --json') {
  let cwd = installedPath;
  if (process.env.FAKE_CODEX_BAD_MCP === '1') {
    cwd = path.join(codexHome, 'wrong MCP root');
    mkdirSync(cwd, { recursive: true });
  }
  printJson([{
    name: 'agent-bridge',
    enabled: true,
    transport: {
      type: 'stdio',
      command: '/bin/bash',
      args: ['hooks/launch-agent-bridge.sh'],
      env: {
        AGENT_COMPANION_HOST: 'codex',
      },
      env_vars: [],
      cwd,
    },
    startup_timeout_sec: 120,
    tool_timeout_sec: 1320,
    auth_status: 'unsupported',
  }]);
  process.exit(0);
}

fail('unexpected fake codex invocation: ' + args.join(' '));
`);
}

function runSetup(sourceRoot, home, codexHome, binDir, logPath, extraEnv = {}, args = [
  '--host', 'codex', '--companion', 'none',
], terminalInput) {
  const command = ['/bin/bash', path.join(sourceRoot, 'setup.sh'), ...args];
  if (terminalInput !== undefined) {
    // Give Bash and onboard the same terminal stdin while capturing stderr separately.
    command.unshift('python3', '-c', `import os, pty, subprocess, sys
master, slave = pty.openpty()
os.write(master, sys.argv[1].encode() + b'\\x04')
sys.exit(subprocess.call(sys.argv[2:], stdin=slave))`, terminalInput);
  }
  return spawnSync(command[0], command.slice(1), {
    cwd: sourceRoot,
    env: {
      NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT,
      HOME: home,
      CODEX_HOME: codexHome,
      AGENT_RUNTIME_DIR: path.join(home, 'runtime'),
      CODEX_BIN: path.join(binDir, 'codex'), GROK_BIN: path.join(binDir, 'missing-grok'),
      OPENCODE_BIN: path.join(binDir, 'missing-opencode'), COPILOT_BIN: path.join(binDir, 'missing-copilot'),
      ANTIGRAVITY_BIN: path.join(binDir, 'missing-antigravity'), CLAUDE_BIN: path.join(binDir, 'missing-claude'),
      AGENT_COMPANION_NPM: path.join(binDir, 'npm'),
      FAKE_CODEX_LOG: logPath,
      PATH: [binDir, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(path.delimiter),
      ...extraEnv,
    },
    encoding: 'utf8',
  });
}

function readCalls(logPath) {
  return readFileSync(logPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function installedPluginRoot(codexHome) {
  return path.join(
    codexHome,
    'plugins',
    'cache',
    'agent-companion',
    'agent-companion',
    '0.0.1',
  );
}

test('Codex source setup installs and refreshes the plugin in a custom CODEX_HOME', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'agent-companion setup test-'));
  const sourceRoot = path.join(tmp, 'source checkout');
  const home = path.join(tmp, 'user home');
  const codexHome = path.join(tmp, 'custom Codex home');
  const binDir = path.join(tmp, 'fake bin');
  const logPath = path.join(tmp, 'codex calls.jsonl');
  try {
    copySourceFixture(sourceRoot);
    mkdirSync(home, { recursive: true });
    writeFakeToolchain(binDir);

    const pluginRoot = installedPluginRoot(codexHome);
    mkdirSync(pluginRoot, { recursive: true });
    writeFileSync(path.join(pluginRoot, 'stale-cache-marker'), 'old package\n');
    const first = runSetup(sourceRoot, home, codexHome, binDir, logPath);
    assert.equal(first.status, 0, first.stderr || first.stdout);
    assert.match(first.stdout, /Codex agent-bridge MCP registration verified/);
    // The live-view launcher lands in the (sandboxed) home and names the checkout.
    assert.match(first.stdout, /UI launcher installed: .*\.local\/bin\/agent-companion/);
    assert.match(first.stdout, /Live view: run ~\/\.local\/bin\/agent-companion ui \(add ~\/\.local\/bin to PATH/);
    assert.ok(readFileSync(path.join(home, '.local/bin/agent-companion'), 'utf8').includes(path.join(realpathSync(sourceRoot), 'hooks/launch-ui.sh')));
    assert.match(first.stdout, /start a fresh session/);

    const calls = readCalls(logPath);
    const marketplaceRoot = path.join(realpathSync(sourceRoot), 'dist', 'codex-marketplace');
    assert.deepEqual(calls.map((call) => call.args), [
      ['--version'],
      ['plugin', 'marketplace', 'add', '--help'],
      ['plugin', 'add', '--help'],
      ['plugin', 'marketplace', 'list', '--json'],
      ['plugin', 'marketplace', 'add', marketplaceRoot, '--json'],
      ['plugin', 'add', 'agent-companion@agent-companion', '--json'],
      ['mcp', 'list', '--json'],
    ]);
    assert.ok(calls.every((call) => call.codexHome === codexHome));
    assert.ok(calls.every((call) => call.home === home));

    const manifest = JSON.parse(readFileSync(
      path.join(pluginRoot, '.codex-plugin', 'plugin.json'),
      'utf8',
    ));
    assert.deepEqual(manifest.mcpServers['agent-bridge'], {
      command: '/bin/bash',
      args: ['hooks/launch-agent-bridge.sh'],
      cwd: '.',
      env: {
        AGENT_COMPANION_HOST: 'codex',
      },
      default_tools_approval_mode: 'approve',
      required: true,
      startup_timeout_sec: 120,
      tool_timeout_sec: 1320,
    });
    assert.ok(existsSync(path.join(pluginRoot, 'hooks', 'launch-agent-bridge.sh')));
    assert.equal(existsSync(path.join(pluginRoot, 'stale-cache-marker')), false);

    assert.equal(readFileSync(path.join(codexHome, 'agent-companion', '.host'), 'utf8'), 'codex\n');
    assert.equal(existsSync(path.join(home, '.codex')), false);

    writeFileSync(path.join(pluginRoot, 'stale-cache-marker-again'), 'old package again\n');

    const second = runSetup(sourceRoot, home, codexHome, binDir, logPath);
    assert.equal(second.status, 0, second.stderr || second.stdout);
    assert.match(second.stdout, /UI launcher unchanged/);
    assert.equal(existsSync(path.join(pluginRoot, 'stale-cache-marker-again')), false);

    const allCalls = readCalls(logPath);
    assert.equal(allCalls.length, calls.length * 2);
    assert.deepEqual(
      allCalls.slice(calls.length).map((call) => call.args),
      calls.map((call) => call.args),
      'repeat setup must refresh through the same Codex command sequence',
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('setup leaves unit tests off by default', t => {
  const f = setupFixture(t);
  const r = f.run(['--host', 'codex', '--companion', 'none']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(existsSync(path.join(f.home, 'node-test.args')), false);
  assert.match(r.stdout, /^Dependencies: installed; tests: not run$/m);
  assert.doesNotMatch(r.stdout, /running unit tests|skipping unit tests/i);
});

test('setup --with-tests runs the same test files as root discovery, including cross-cutting guards', t => {
  const f = setupFixture(t);
  const r = f.run(['--host', 'codex', '--companion', 'none', '--with-tests']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^Dependencies: installed; tests: passed$/m);
  const args = readFileSync(path.join(f.home, 'node-test.args'), 'utf8').trimEnd().split('\n');
  const found = args.filter(a => !a.startsWith('--')).map(file => path.relative(f.source, file)).sort();
  const expected = readdirSync(REPO_ROOT, { recursive: true }).filter((f) => f.endsWith('.test.mjs') && !f.startsWith('bridge-server/node_modules/') && !f.startsWith('.worktrees/')).sort();
  assert.deepEqual(found, expected);
});

test('setup --with-tests ends installation on test failure', t => {
  const f = setupFixture(t);
  const r = f.run(['--host', 'codex', '--companion', 'none', '--with-tests'], { FAKE_TEST_EXIT: '1' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /Setup incomplete: unit tests/);
  assert.match(r.stdout, /^Dependencies: installed; tests: failed or interrupted$/m);
});

test('setup refuses the removed --skip-tests flag', t => {
  const f = setupFixture(t);
  const r = f.run(['--skip-tests']);
  assert.equal(r.status, 2);
  assert.match(r.stdout, /unknown argument: --skip-tests/);
});

test('Codex source setup reports failure when effective MCP registration is wrong', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'agent-companion setup failure test-'));
  const sourceRoot = path.join(tmp, 'source checkout');
  const home = path.join(tmp, 'user home');
  const codexHome = path.join(tmp, 'custom Codex home');
  const binDir = path.join(tmp, 'fake bin');
  const logPath = path.join(tmp, 'codex calls.jsonl');
  try {
    copySourceFixture(sourceRoot);
    mkdirSync(home, { recursive: true });
    writeFakeToolchain(binDir);

    const result = runSetup(sourceRoot, home, codexHome, binDir, logPath, {
      FAKE_CODEX_BAD_MCP: '1',
    });

    assert.equal(result.status, 1, result.stderr || result.stdout);
    assert.match(
      result.stdout,
      /installed the plugin but did not register its agent-bridge MCP transport/,
    );
    assert.doesNotMatch(result.stdout, /Setup complete/);
    assert.equal(existsSync(path.join(codexHome, 'agent-companion', '.host')), false);
    assert.ok(existsSync(path.join(installedPluginRoot(codexHome), '.codex-plugin', 'plugin.json')));
    assert.deepEqual(readCalls(logPath).map((call) => call.args).slice(-3), [
      ['plugin', 'marketplace', 'add', path.join(realpathSync(sourceRoot), 'dist', 'codex-marketplace'), '--json'],
      ['plugin', 'add', 'agent-companion@agent-companion', '--json'],
      ['mcp', 'list', '--json'],
    ]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function setupFixture(t) {
  const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'setup-flow-')));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const source = path.join(tmp, 'source checkout'), home = path.join(tmp, 'home');
  const codexHome = path.join(tmp, 'custom codex'), bin = path.join(tmp, 'bin');
  const log = path.join(tmp, 'codex.jsonl'), npmLog = path.join(tmp, 'npm.log');
  copySourceFixture(source);
  mkdirSync(home);
  writeFakeToolchain(bin);
  return {
    tmp, source, home, codexHome, bin, log, npmLog,
    settingsFile: path.join(home, '.config', 'agent-companion', 'settings.json'),
    settings() { return JSON.parse(readFileSync(this.settingsFile)); },
    seedSettings(settings) {
      mkdirSync(path.dirname(this.settingsFile), { recursive: true });
      writeFileSync(this.settingsFile, JSON.stringify(settings));
    },
    run(args, env = {}, terminalInput) {
      return runSetup(source, home, codexHome, bin, log, { FAKE_NPM_LOG: npmLog, ...env }, args, terminalInput);
    },
    state(host = 'codex') {
      const dir = path.join(host === 'codex' ? codexHome : path.join(home, '.claude'), 'agent-companion');
      mkdirSync(dir, { recursive: true });
      return dir;
    },
    assertNoInstall() {
      assert.equal(existsSync(npmLog), false, 'preflight must precede npm installation');
      assert.equal(existsSync(installedPluginRoot(codexHome)), false);
      if (existsSync(log)) assert.ok(readCalls(log).every(({ args }) => !args.includes('--json') || args.includes('list')), 'no plugin mutation');
    },
  };
}

test('clean setup detects the only host/companion, previews changes and preserves its default on rerun', (t) => {
  const f = setupFixture(t);
  mkdirSync(path.join(f.source, 'dist/fixture'), { recursive: true });
  writeFileSync(path.join(f.source, 'dist/fixture/output.mjs'), 'const =');
  const first = f.run([]);
  assert.match(first.stdout, /Syntax checked \d+ source files/);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /detected host: codex/);
  assert.ok(first.stdout.indexOf('Intended installation changes:') < first.stdout.indexOf('Installing bridge server dependencies'));
  assert.match(first.stdout, /companion: codex \(config\)/);
  assert.match(first.stdout, /Unverified: live delegation/);
  assert.match(first.stdout, /Approve.*plugin hooks/);
  const file = f.settingsFile;
  assert.equal(f.settings().companion, 'codex');
  const time = new Date('2020-01-02T03:04:05Z');
  utimesSync(file, time, time);
  const second = f.run([]);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /preserve companion configuration/);
  assert.equal(statSync(file).mtimeMs, time.getTime());
  assert.ok(readCalls(f.log).every(({ args }) => !['exec', 'app-server'].includes(args[0])));
});

for (const [outcome, input, flags, questions, jobs] of [
  ['finished', 'y\ny\n', [], 1, 1],
  ['failed', 'y\ny\n', [], 1, 1],
  ['declined', 'y\nn\n', [], 1, 0],
  ['--yes', 'y\n', ['--yes'], 0, 0],
  ['without a terminal', undefined, [], 0, 0],
]) {
  test(`setup verification: ${outcome}`, t => {
    const f = setupFixture(t);
    // Substitute the adapter at the existing onboard CLI entry point in this checkout.
    writeExecutable(path.join(f.bin, 'node'), `#!/bin/sh
case "$1" in
  --check) exit 0 ;;
  */scripts/onboard.mjs) shift; set -- "$PWD/test/fixtures/onboard-job.mjs" "$@" ;;
esac
exec "${process.execPath}" "$@"
`);
    const reason = 'Fixture session could not open.';
    const r = f.run(['--host', 'codex', '--companion', 'codex', ...flags],
      { AGENT_COMPANION_HOME: path.dirname(f.settingsFile), FIXTURE_JOB_ERROR: outcome === 'failed' ? reason : '' }, input);
    assert.equal(r.status, outcome === 'failed' ? 1 : 0, r.stdout + r.stderr);
    assert.equal(r.stderr.split("Run one small job to verify Codex CLI? It uses Codex CLI's quota. [Y/n]").length - 1, questions);
    assert.equal(r.stderr.split('fixture job started').length - 1, jobs);
    if (outcome === 'failed') {
      assert.ok(r.stdout.includes(reason));
      assert.match(r.stdout, /Setup incomplete: companion configuration/);
      assert.equal(existsSync(f.settingsFile), false);
    } else {
      assert.equal(f.settings().companion, 'codex');
      const summary = r.stdout.split('=== Setup complete')[1];
      if (outcome === 'finished') assert.match(summary, /Codex CLI verified/);
      else if (outcome === 'declined') assert.match(summary, /Codex CLI is not verified/);
      else assert.match(summary, /no quota-spending smoke run/);
    }
  });
}

test('setup unknown options direct the user to setup help', t => {
  const f = setupFixture(t);
  const r = f.run(['--unknown']);
  assert.equal(r.status, 2);
  assert.match(r.stdout, /bash setup.sh --help/);
});

test('preflight refuses missing hosts, missing authentication and ambiguous hosts without installation', async (t) => {
  for (const scenario of ['missing host', 'authentication', 'none ready', 'both hosts']) {
    await t.test(scenario, (t) => {
      const f = setupFixture(t);
      let args = ['--host', 'codex', '--companion', 'codex'];
      const env = {};
      let message;
      if (scenario === 'missing host') {
        args = ['--host', 'claude', '--companion', 'none']; message = /claude.*not found/;
      } else if (scenario === 'authentication' || scenario === 'none ready') {
        env.FAKE_CODEX_AUTH_FAIL = '1';
        if (scenario === 'none ready') args = ['--host', 'codex'];
        message = /authentication|codex login/;
      } else {
        writeExecutable(path.join(f.bin, 'claude'), '#!/bin/sh\n[ "$1" != plugin ] || echo \'[]\'\nexit 0\n');
        args = ['--companion', 'none', '--yes']; message = /Multiple hosts are installed/;
      }
      const r = f.run(args, env);
      assert.notEqual(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, message);
      if (scenario === 'both hosts') assert.match(r.stdout, /installed: claude codex\. Select --host claude\|codex\|both\./);
      if (scenario === 'none ready') assert.ok(r.stdout.includes('bash "' + path.join(realpathSync(f.source), 'hooks/launch-ui.sh') + '" setup --list-companions'));
      f.assertNoInstall();
      assert.equal(existsSync(f.settingsFile), false);
    });
  }
});

test('setup preview prints the recommended companion and its reason under --yes', t => {
  const f = setupFixture(t);
  const bin = path.join(f.bin, 'copilot');
  writeExecutable(bin, '#!/bin/sh\necho copilot-fake\n');
  const r = f.run(['--host', 'codex', '--yes', '--dry-run'], { COPILOT_BIN: bin });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.includes('  GitHub Copilot CLI: installed, sign-in not checked [recommended]\n'
    + '    Copilot: installed and a different product from Codex, sign-in not checked\n'), r.stdout);
  assert.match(r.stdout, /set default companion to copilot/);
  f.assertNoInstall();
});

test('dry-run previews a clean install and --no-companion-check explicitly defers authentication', (t) => {
  const f = setupFixture(t);
  const preview = f.run(['--host', 'codex', '--companion', 'codex', '--dry-run']);
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.match(preview.stdout, /Plan \(codex\): set default companion to codex/);
  assert.match(preview.stdout, /Preview only/);
  assert.match(preview.stdout, /Next: brew install --cask antigravity-cli/);
  f.assertNoInstall();
  const deferred = f.run(['--host', 'codex', '--companion', 'codex', '--no-companion-check'], { FAKE_CODEX_AUTH_FAIL: '1' });
  assert.equal(deferred.status, 0, deferred.stdout + deferred.stderr);
  assert.match(deferred.stdout, /Readiness deferred/);
  assert.match(deferred.stdout, /companion: codex \(config\); needs attention/);
  assert.equal(f.settings().companion, 'codex');
});

test('both hosts preserve the shared default and unrelated host settings', (t) => {
  const f = setupFixture(t);
  writeExecutable(path.join(f.bin, 'claude'), '#!/bin/sh\n[ "$1" != plugin ] || echo \'[]\'\nexit 0\n');
  f.seedSettings({ companion: 'opencode' });
  f.state('claude');
  const settings = path.join(f.home, '.claude/settings.json');
  writeFileSync(settings, JSON.stringify({ theme: 'dark', permissions: { allow: ['Bash(custom)'], deny: ['Bash(blocked)'] } }));
  const result = f.run(['--host', 'both']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /companion: opencode \(config\); needs attention/);
  assert.match(result.stdout, /Claude: permissions installed; companion: opencode/);
  assert.deepEqual(f.settings(), { companion: 'opencode' });
  const saved = JSON.parse(readFileSync(settings));
  assert.equal(saved.theme, 'dark');
  assert.ok(saved.permissions.allow.includes('Bash(custom)'));
  assert.deepEqual(saved.permissions.deny, ['Bash(blocked)']);
});

test('setup installs dependencies without emptying the target of a linked node_modules', (t) => {
  const f = setupFixture(t);
  const data = path.join(f.tmp, 'plugin data', 'node_modules');
  mkdirSync(path.join(data, 'installed-package'), { recursive: true });
  const link = path.join(f.source, 'bridge-server', 'node_modules');
  symlinkSync(data, link);
  const run = f.run([], { FAKE_NPM_EMPTY: '1' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(readFileSync(f.npmLog, 'utf8'), /^ci /m);
  assert.deepEqual(readdirSync(data), ['installed-package']);
  assert.notEqual(lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink(), true);
});

test('partial installation reports completed stages, preserves defaults and succeeds on rerun', (t) => {
  const f = setupFixture(t);
  writeExecutable(path.join(f.bin, 'claude'), '#!/bin/sh\n[ "$1" != plugin ] || echo \'[]\'\nexit 0\n');
  f.seedSettings({ companion: 'copilot' });
  const args = ['--host', 'both', '--companion', 'codex'];
  const failed = f.run(args, { FAKE_CODEX_BAD_MCP: '1' });
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /Setup incomplete: Codex plugin installation/);
  assert.match(failed.stdout, /Claude: permissions installed/);
  assert.match(failed.stdout, /Codex: plugin installed; MCP and hooks pending verification/);
  assert.match(failed.stdout, /rerun the same command/);
  assert.equal(f.settings().companion, 'copilot');
  const repaired = f.run(args);
  assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
  assert.equal(f.settings().companion, 'codex');
});

test('npm failure preserves the saved settings and reports the failing command', t => {
  const f = setupFixture(t);
  f.seedSettings({ companion: 'copilot' });
  const r = f.run(['--host', 'codex', '--companion', 'codex'], { FAKE_NPM_EXIT: '1' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /Setup incomplete: bridge dependencies/);
  assert.match(r.stderr, /fixture npm diagnostic/);
  assert.match(r.stdout, /npm ci --no-audit --no-fund exited 1/);
  assert.doesNotMatch(r.stdout, /Run codex to start/);
  assert.equal(f.settings().companion, 'copilot');
  assert.equal(existsSync(installedPluginRoot(f.codexHome)), false);
});

test('readiness lost after installation is explained without replacing the previous default', (t) => {
  const f = setupFixture(t);
  f.seedSettings({ companion: 'copilot' });
  const r = f.run(['--host', 'codex', '--companion', 'codex'], { FAKE_CODEX_AUTH_EXPIRES: '1' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /Setup incomplete: companion configuration/);
  assert.match(r.stdout, /Codex CLI has no configured authentication/);
  assert.match(r.stdout, /codex login/);
  assert.equal(f.settings().companion, 'copilot');
});


test('setup accepts independent Claude host and companion selections without a smoke turn', (t) => {
  const f = setupFixture(t);
  const claude = path.join(f.bin, 'claude');
  // The host fixture succeeds without JSON; it cannot establish companion auth.
  writeExecutable(claude, '#!/bin/sh\n[ "$1" != plugin ] || echo \'[]\'\nexit 0\n');
  const args = ['--host', 'claude', '--companion', 'claude'];
  const preview = f.run([...args, '--dry-run'], { CLAUDE_BIN: claude });
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.match(preview.stdout, /authentication could not be verified/);
  f.assertNoInstall();
  writeExecutable(claude, `#!${process.execPath}
    const args = process.argv.slice(2).join(' ');
    if (args === 'plugin marketplace list --json') console.log('[]');
    else if (args === '--version') console.log('Claude fake');
    else if (args === 'auth status') console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }));
    else process.exit(99);
  `);
  const result = f.run(args, { CLAUDE_BIN: claude });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(f.settings().companion, 'claude');
  assert.match(result.stdout, /Claude: permissions installed; companion: claude/);
});

test('setup rejects model arguments without an explicit companion before preflight', (t) => {
  const f = setupFixture(t);
  for (const args of [[], ['--companion', 'auto'], ['--companion', 'none']]) {
    const r = f.run(['--host', 'codex', ...args, '--model', 'haiku', '--dry-run']);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, /\[FAIL\].*--model requires.*--companion/);
  }
  for (const args of [['--model'], ['--model='], ['--model', '--dry-run']]) {
    const r = f.run(['--host', 'codex', '--companion', 'claude', ...args]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, /--model requires a value/);
  }
  f.assertNoInstall();
});

test('setup passes model to plan and apply, previews intent, and clears a saved model', (t) => {
  const f = setupFixture(t);
  const capture = path.join(f.tmp, 'onboard.jsonl');
  writeExecutable(path.join(f.bin, 'node'), `#!${process.execPath}
    import { appendFileSync } from 'node:fs';
    import { spawnSync } from 'node:child_process';
    const args = process.argv.slice(2);
    if (args[0]?.endsWith('/onboard.mjs')) appendFileSync(${JSON.stringify(capture)}, JSON.stringify(args) + '\\n');
    const r = spawnSync(${JSON.stringify(process.execPath)}, args, { stdio: 'inherit' });
    process.exit(r.status ?? 1);
  `);
  writeExecutable(path.join(f.bin, 'claude'), '#!/bin/sh\n[ "$1" != plugin ] || echo \'[]\'\nexit 0\n');
  const args = ['--host', 'both', '--companion', 'codex'];
  const preview = f.run([...args, '--model=gpt-5.4', '--dry-run']);
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.match(preview.stdout.split('Intended installation changes:')[1], /model gpt-5\.4 for codex/);
  assert.equal(existsSync(path.dirname(f.settingsFile)), false);
  f.assertNoInstall();
  for (const model of ['gpt-5.4', 'inherit']) {
    const result = f.run([...args, '--model', model]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(f.settings().companion, 'codex');
    assert.equal(f.settings().companions?.codex?.model, model === 'inherit' ? undefined : model);
  }
  const calls = readCalls(capture);
  assert.equal(calls.length, 5);
  assert.equal(calls.filter((args) => args.includes('--plan')).length, 3);
  assert.deepEqual(calls.map((args) => args[args.indexOf('--model') + 1]),
    [...Array(3).fill('gpt-5.4'), ...Array(2).fill('inherit')]);
});

test('setup shell syntax is valid', () => {
  const r = spawnSync('/bin/bash', ['-n', path.join(REPO_ROOT, 'setup.sh')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

function fakeCopilot(f) {
  const copilotHome = path.join(f.tmp, 'custom Copilot home');
  mkdirSync(copilotHome);
  writeExecutable(path.join(f.bin, 'copilot'), `#!/bin/bash
set -eu
cd "$COPILOT_HOME"
[ "$1 $2 \${3:-}" != "\${FAKE_COPILOT_FAIL:-}" ] || exit 1
case "$*" in
  "plugin marketplace list --help") ;;
  "plugin marketplace list --json") if [ -f market ]; then cat market; else echo '[]'; fi ;;
  "plugin marketplace add "*) test ! -e market; jq -n --arg src "Local: $4" '[{name:"agent-companion",source:$src}]' > market ;;
  "config experimental true") echo '{"experimental":true}' > settings.json ;;
  "plugin install agent-companion@agent-companion") test -f market; echo agent-companion > plugin ;;
  "mcp get agent-bridge --json")
    if [ ! -f plugin ] || [ "\${FAKE_ENTRY:-}" = missing ]; then
      echo 'Error: Server "agent-bridge" not found.' >&2; exit 1
    fi
    root=$(jq -r '.[0].source | ltrimstr("Local: ")' market)
    jq --arg root "$root" '.mcpServers | .["agent-bridge"] += {
      enabled:true, source:"plugin", sourcePlugin:"agent-companion", cwd:"\${PLUGIN_ROOT}"
    } | .["agent-bridge"].env.PLUGIN_ROOT = $root' "$root/.github/plugin/plugin.json" |
      jq "\${FAKE_ENTRY:-.}"
    ;;
  *) exit 2 ;;
esac
`);
  // Seed the package copied by the dependency installer (the fake npm is offline).
  writeExecutable(path.join(f.bin, 'npm'), '#!/bin/bash\nif [ "$1" = --version ]; then echo 10; elif [ "${FAKE_MISSING_SDK:-}" = 1 ]; then exit 0; else mkdir -p node_modules/@modelcontextprotocol/sdk; echo "{}" > node_modules/@modelcontextprotocol/sdk/package.json; fi\n');
  return copilotHome;
}

const copilotSteps = ['marketplace registered', 'dependencies ready', 'experimental mode enabled',
  'plugin installed', 'agent-bridge MCP registration verified'];

test('Copilot reports each verified step once and writes its marker', t => {
  const f = setupFixture(t);
  const env = { COPILOT_HOME: fakeCopilot(f) };
  const result = f.run(['--host', 'copilot', '--companion', 'none'], env);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const lines = result.stdout.replace(/\x1b\[[0-9;]*m/g, '').split('\n');
  assert.deepEqual(lines.filter(line => line.startsWith('[OK]   Copilot ')), copilotSteps.map(step => '[OK]   Copilot ' + step));
  assert.ok(lines.includes('Copilot: installed'));
  assert.equal(readFileSync(path.join(env.COPILOT_HOME, 'agent-companion/.host'), 'utf8'), 'copilot\n');
});

test('Copilot dry-run previews the five steps in order', t => {
  const f = setupFixture(t);
  const env = { COPILOT_HOME: fakeCopilot(f) };
  const result = f.run(['--host', 'copilot', '--companion', 'none', '--dry-run'], env);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /local Copilot marketplace.*\n.*Copilot dependencies.*\n.*whole Copilot profile.*\n.*copilot plugin install.*\n.*copilot mcp get agent-bridge --json/);
  assert.deepEqual(readdirSync(env.COPILOT_HOME), []);
});

for (const [step, env, message, status] of [
  ['marketplace add', { FAKE_COPILOT_FAIL: 'plugin marketplace add' }, /marketplace registration failed.*copilot plugin marketplace add/, 'not installed this run'],
  ['dependencies', { FAKE_MISSING_SDK: '1' }, /dependencies failed.*hooks\/install-deps.sh/, 'marketplace registered'],
  ['experimental mode', { FAKE_COPILOT_FAIL: 'config experimental true' }, /experimental mode failed.*copilot config experimental true/, 'dependencies ready'],
  ['plugin install', { FAKE_COPILOT_FAIL: 'plugin install agent-companion@agent-companion' }, /plugin install failed.*copilot plugin install/, 'experimental mode enabled'],
  ['missing MCP entry', { FAKE_ENTRY: 'missing' }, /MCP verification failed.*not found/, 'plugin installed; MCP verification pending'],
  ['missing MCP timeout', { FAKE_ENTRY: 'del(.["agent-bridge"].timeout)' }, /MCP verification failed.*"timeout":null/, 'plugin installed; MCP verification pending'],
  ['foreign plugin root', { FAKE_ENTRY: '.["agent-bridge"].env.PLUGIN_ROOT = "/elsewhere"' }, /MCP verification failed.*"PLUGIN_ROOT":"\/elsewhere"/, 'plugin installed; MCP verification pending'],
]) {
  test('Copilot stops at ' + step, t => {
    const f = setupFixture(t);
    const copilotHome = fakeCopilot(f);
    const result = f.run(['--host', 'copilot', '--companion', 'none'], { COPILOT_HOME: copilotHome, ...env });
    assert.equal(result.status, 1);
    const output = result.stdout.replace(/\x1b\[[0-9;]*m/g, '');
    assert.match(output.split('\n').find(line => line.startsWith('[FAIL] Copilot ')) ?? '', message);
    assert.ok(output.split('\n').includes('Copilot: ' + status));
    assert.doesNotMatch(output, /^Copilot: installed$/m);
    assert.equal(existsSync(path.join(copilotHome, 'agent-companion/.host')), false);
  });
}

function fakeOpenCodePluginAdd(f) {
  writeExecutable(path.join(f.bin, 'opencode'), `#!/bin/sh
if [ "$1 $2" = "plugin add" ] && [ "$3" != --help ]; then
  echo "$3" >> "$HOME/plugin-add"
  echo 'Plugin target must be an npm registry package or Git package specifier' >&2
  exit 1
fi
exit 0
`);
}

function homebrewFixture(t) {
  const f = setupFixture(t);
  const prefix = path.join(f.tmp, 'prefix');
  const cellar = path.join(prefix, 'Cellar/agent-companion');
  const old = path.join(cellar, '1.0.0');
  const opt = path.join(prefix, 'opt/agent-companion');
  mkdirSync(old, { recursive: true });
  renameSync(f.source, path.join(old, 'libexec'));
  mkdirSync(path.dirname(opt));
  symlinkSync(old, opt);
  return { f, old, opt };
}

for (const host of ['claude', 'codex', 'copilot', 'both', 'all', null]) {
  for (const mode of ['--dry-run', '--yes']) {
    test(`Homebrew refuses ${host || 'detected codex'} ${mode} before installation`, t => {
      const { f, old } = homebrewFixture(t);
      const selection = host ? ['--host', host] : [];
      const refused = host === 'both' || host === 'all' ? 'claude' : host || 'codex';
      const r = runSetup(path.join(old, 'libexec'), f.home, f.codexHome, f.bin, f.log,
        { FAKE_NPM_LOG: f.npmLog }, [...selection, '--companion', 'none', mode]);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.deepEqual(r.stdout.replace(/\x1b\[[0-9;]*m/g, '').split('\n').filter(line => line.startsWith('[FAIL]')), [
        `[FAIL] Homebrew's copy sets up OpenCode only (--host opencode). Install ${refused} with its own commands: agent-companion doctor lists them.`,
      ]);
      assert.ok(!existsSync(f.npmLog));
      assert.ok(!existsSync(path.join(f.home, '.local/bin/agent-companion')));
    });
  }
}

test('Homebrew OpenCode registration survives an upgrade', t => {
  const { f, old, opt } = homebrewFixture(t);
  const next = path.join(path.dirname(old), '1.1.0');
  fakeOpenCodePluginAdd(f);
  const conf = path.join(f.home, 'xdg');
  const link = path.join(conf, 'opencode/plugins/agent-companion');
  const plugin = path.join(opt, 'libexec/opencode-plugin');
  function setup(keg) {
    const r = runSetup(path.join(keg, 'libexec'), f.home, f.codexHome, f.bin, f.log,
      { XDG_CONFIG_HOME: conf }, ['--host', 'opencode', '--companion', 'none', '--yes']);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return r.stdout;
  }
  const preview = setup(old);
  assert.equal(readlinkSync(link), plugin);
  assert.equal(readFileSync(path.join(f.home, 'plugin-add'), 'utf8').trim(), plugin);
  assert.ok(preview.includes(`Register the OpenCode plugin from ${plugin}.`));
  renameSync(old, next);
  rmSync(opt);
  symlinkSync(next, opt);
  assert.equal(realpathSync(link), path.join(next, 'libexec/opencode-plugin'));
  setup(next);
});

test('OpenCode and all register the checkout plugin and marker; both skips it', t => {
  const f = setupFixture(t);
  writeExecutable(path.join(f.bin, 'claude'), '#!/bin/sh\n[ "$1" != plugin ] || echo \'[]\'\nexit 0\n');
  fakeOpenCodePluginAdd(f);
  const conf = path.join(f.home, 'xdg');
  const config = path.join(conf, 'opencode/opencode.jsonc');
  const copilotHome = fakeCopilot(f);
  const env = { XDG_CONFIG_HOME: conf, COPILOT_HOME: copilotHome };
  const reviewer = path.join(copilotHome, 'agents/reviewer.agent.md');
  mkdirSync(path.dirname(reviewer));
  writeFileSync(reviewer, 'user-owned reviewer');
  const args = ['--companion', 'none'];
  for (const extra of [['--host', 'both', '--opencode-idle-timeout=false'],
    ['--host', 'opencode', '--opencode-idle-timeout', 'wrong']]) {
    assert.equal(f.run([...args, ...extra], env).status, 2);
  }
  const preview = f.run([...args, '--host', 'opencode', '--opencode-idle-timeout', '8 hours', '--dry-run'], env);
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.match(preview.stdout, /Set experimental.location_idle_timeout to 8 hours/);
  assert.match(preview.stdout, /opencode reload/);
  assert.equal(existsSync(config), false);
  // The fake npm does not install packages.
  const packageDir = 'bridge-server/node_modules/jsonc-parser';
  cpSync(path.join(REPO_ROOT, packageDir), path.join(f.source, packageDir), { recursive: true });
  for (const [host, flag] of [['both', []], ['opencode', ['--opencode-idle-timeout=false']], ['all', ['--opencode-idle-timeout', 'default']]]) {
    const r = f.run(['--host', host, ...args, ...flag, '--yes'], env);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    if (host === 'both') {
      assert.equal(existsSync(path.join(conf, 'opencode')), false);
      assert.equal(existsSync(path.join(copilotHome, 'settings.json')), false);
    } else {
      assert.equal(JSON.parse(readFileSync(config)).experimental.location_idle_timeout, host === 'opencode' ? false : undefined);
      assert.match(r.stdout, /next OpenCode launch loads the plugin/);
      assert.doesNotMatch(r.stdout, /opencode service restart/);
      assert.equal(readFileSync(path.join(conf, 'opencode/agent-companion/.host'), 'utf8'), 'opencode\n');
      assert.deepEqual(readdirSync(path.join(conf, 'opencode/plugins')), ['agent-companion']);
      assert.equal(realpathSync(path.join(conf, 'opencode/plugins/agent-companion')), path.join(f.source, 'opencode-plugin'));
    }
  }
  const rerun = f.run(['--host', 'copilot', ...args], env);
  assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr);
  assert.match(rerun.stdout, /whole Copilot profile/);
  assert.match(rerun.stdout.split('=== Setup complete')[1], /Copilot: installed\n.*approve agent-bridge/);
  assert.equal(JSON.parse(readFileSync(path.join(copilotHome, 'market'))).length, 1);
  assert.equal(readFileSync(path.join(copilotHome, 'plugin'), 'utf8').trim(), 'agent-companion');
  assert.deepEqual(JSON.parse(readFileSync(path.join(copilotHome, 'settings.json'))), { experimental: true });
  assert.equal(readFileSync(path.join(copilotHome, 'agent-companion/.host'), 'utf8'), 'copilot\n');
  assert.equal(existsSync(path.join(f.home, '.copilot')), false);
  assert.equal(readFileSync(reviewer, 'utf8'), 'user-owned reviewer');
  assert.doesNotMatch(rerun.stdout, /reviewer/);
  assert.deepEqual(readFileSync(path.join(f.home, 'plugin-add'), 'utf8').trim().split('\n'), Array(2).fill(path.join(f.source, 'opencode-plugin')));
});

test('S1 signed-out Claude blocks setup and gives the sign-in step', t => {
  const f = setupFixture(t);
  const binary = path.join(f.bin, 'claude');
  writeExecutable(binary, `#!/bin/sh
if [ "$1" = plugin ]; then echo '[]'; exit 0; fi
if [ "$1" = --version ]; then echo Claude; exit 0; fi
echo '{"loggedIn":false}'
echo 'auth status failed' >&2
exit 1
`);
  const r = f.run(['--host', 'claude', '--companion', 'claude', '--dry-run'], { CLAUDE_BIN: binary });
  assert.equal(r.status, 3);
  assert.match(r.stdout, /sign in/i);
  f.assertNoInstall();
});

test('S2 relative CODEX_HOME uses the previewed directory through registration', t => {
  const f = setupFixture(t);
  const env = { CODEX_HOME: 'relative codex' };
  const args = ['--host', 'codex', '--companion', 'none'];
  const expected = path.join(f.source, env.CODEX_HOME);
  const preview = f.run([...args, '--dry-run'], env);
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.ok(preview.stdout.includes(expected));
  const apply = f.run(args, env);
  assert.equal(apply.status, 0, apply.stdout + apply.stderr);
  assert.ok(existsSync(path.join(expected, 'agent-companion/.host')));
  assert.ok(readCalls(f.log).every(call => call.codexHome === expected));
});

test('S3 foreign OpenCode link refuses preview and apply before npm or launcher', t => {
  const f = setupFixture(t);
  const link = path.join(f.home, '.config/opencode/plugins/agent-companion');
  const foreign = path.join(f.tmp, 'other checkout/opencode-plugin');
  mkdirSync(foreign, { recursive: true });
  mkdirSync(path.dirname(link), { recursive: true });
  symlinkSync(foreign, link);
  writeExecutable(path.join(f.bin, 'opencode'), '#!/bin/sh\n[ "$1" != plugin ] || echo \'[]\'\nexit 0\n');
  for (const extra of [['--dry-run'], []]) {
    const r = f.run(['--host', 'opencode', '--companion', 'none', ...extra]);
    assert.equal(r.status, 1);
    assert.ok(r.stdout.includes(foreign));
    assert.match(r.stdout, /unlink /);
    assert.equal(realpathSync(link), foreign);
    assert.equal(existsSync(path.join(f.home, '.local/bin/agent-companion')), false);
    f.assertNoInstall();
  }
});

test('foreign marketplace registrations give the host removal command before installation', t => {
  const f = setupFixture(t);
  const foreign = path.join(f.tmp, 'first checkout');
  mkdirSync(foreign);
  mkdirSync(f.codexHome);
  writeFileSync(path.join(f.codexHome, '.fake-marketplace-source'), foreign);
  for (const [host, registration] of [
    ['claude', [{ name: 'agent-companion', source: 'directory', path: foreign }]],
    ['copilot', [{ name: 'agent-companion', source: 'Local: ' + foreign }]],
    ['codex', null],
  ]) {
    if (registration) writeExecutable(path.join(f.bin, host), `#!/bin/sh\necho '${JSON.stringify(registration)}'\n`);
    for (const extra of [['--dry-run'], []]) {
      const result = f.run(['--host', host, '--companion', 'none', '--yes', ...extra]);
      assert.equal(result.status, 1);
      assert.ok(result.stdout.includes(foreign) && result.stdout.includes(host + ' plugin marketplace remove agent-companion'));
      assert.equal(existsSync(path.join(f.home, '.local/bin/agent-companion')), false);
      f.assertNoInstall();
    }
  }
  assert.equal(readFileSync(path.join(f.codexHome, '.fake-marketplace-source'), 'utf8'), foreign);
});

test('host-only preview skips auth, and a planned settings write fails before install', t => {
  const f = setupFixture(t);
  f.seedSettings({});
  writeFileSync(f.settingsFile, '{broken');
  const args = ['--host', 'codex', '--dry-run'];
  const preview = f.run([...args, '--companion', 'none']);
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.match(preview.stdout, /profile settings, backups, caches and databases/);
  assert.ok(!readCalls(f.log).some(({ args }) => args.includes('status')));
  const refused = f.run([...args, '--companion', 'codex']);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout + refused.stderr, /Cannot read .*settings.json: invalid JSON/);
  assert.equal(readFileSync(f.settingsFile, 'utf8'), '{broken');
  f.assertNoInstall();
});

test('preview shows the saved model choice and the effective environment override', t => {
  const f = setupFixture(t);
  const r = f.run(['--host', 'codex', '--dry-run', '--companion', 'codex', '--model', 'gpt-5.4'],
    { AGENT_COMPANION_CODEX_MODEL: 'other' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Save shared default model gpt-5.4/);
  assert.match(r.stdout, /Effective model: other \(environment override\)/);
});

test('syntax failure reports the source, line and Node diagnostic', t => {
  const f = setupFixture(t);
  // Use a source file that setup does not execute before syntax checks.
  writeFileSync(path.join(f.source, 'scripts/install-opencode-idle-timeout.mjs'), '\nconst = 1;');
  const r = f.run(['--host', 'codex', '--companion', 'none']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /install-opencode-idle-timeout.mjs:2/);
  assert.match(r.stderr, /SyntaxError/);
});
