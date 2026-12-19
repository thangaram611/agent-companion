import '../test/sandbox-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { ensureUiLauncher, writeUiLauncher } from './ui-launcher.mjs';

const legacy = '# AUTO-INSTALLED by agent-companion (scripts/install-ui-launcher.mjs); setup.sh rewrites it';

function fixture(t) {
  const root = mkdtempSync(join(homedir(), 'launcher-'));
  const bin = join(root, 'bin');
  const launcher = join(bin, 'agent-companion');
  function check(outcome, pluginRoot = root, dryRun = false) {
    // The bridge will call this with stdout reserved for MCP.
    const stdout = t.mock.method(process.stdout, 'write', () => true);
    const stderr = t.mock.method(process.stderr, 'write', () => true);
    let result;
    try { result = writeUiLauncher(bin, pluginRoot, dryRun); }
    finally { stdout.mock.restore(); stderr.mock.restore(); }
    assert.equal(stdout.mock.callCount(), 0);
    assert.equal(stderr.mock.callCount(), 0);
    assert.deepEqual(result, { outcome, launcher });
  }
  return { root, bin, launcher, check };
}

test('installs a three-line executable for the supplied checkout', t => {
  const { root, launcher, check } = fixture(t);
  check('installed');
  assert.equal(statSync(launcher).mode & 0o777, 0o755);
  const lines = readFileSync(launcher, 'utf8').trimEnd().split('\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[2], `exec /bin/bash '${root}/hooks/launch-ui.sh' "$@"`);
});

test('updates its launcher for another checkout', t => {
  const { root, launcher, check } = fixture(t);
  check('installed');
  check('updated', join(root, 'new'));
  assert.ok(readFileSync(launcher, 'utf8').includes(`'${root}/new/hooks/launch-ui.sh'`));
});

test('leaves an identical launcher in place', t => {
  const { launcher, check } = fixture(t);
  check('installed');
  const before = statSync(launcher);
  check('unchanged');
  assert.equal(statSync(launcher).ino, before.ino);
});

test('preserves foreign bytes even when a line quotes the old sentinel', t => {
  const { bin, launcher, check } = fixture(t);
  mkdirSync(bin);
  const bytes = Buffer.concat([Buffer.from(`echo "${legacy}"\n`), Buffer.from([0xff])]);
  writeFileSync(launcher, bytes);
  check('preserved');
  assert.deepEqual(readFileSync(launcher), bytes);
});

test('dry-run reports a missing launcher without creating the bin directory', t => {
  const { root, bin, check } = fixture(t);
  check('would-install', root, true);
  assert.equal(existsSync(bin), false);
});

test('dry-run reports a moved checkout and keeps the old launcher', t => {
  const { root, launcher, check } = fixture(t);
  check('installed');
  const before = readFileSync(launcher);
  check('would-update', join(root, 'new'), true);
  assert.deepEqual(readFileSync(launcher), before);
});

test('migrates the old sentinel even when the checkout is unchanged', t => {
  const { root, bin, launcher, check } = fixture(t);
  mkdirSync(bin);
  writeFileSync(launcher, `#!/bin/bash\n${legacy}\nexec /bin/bash '${root}/hooks/launch-ui.sh' "$@"\n`);
  check('updated');
  assert.doesNotMatch(readFileSync(launcher, 'utf8'), /setup\.sh rewrites it/);
  check('unchanged');
});

function install(root, version) {
  mkdirSync(join(root, 'hooks'), { recursive: true });
  writeFileSync(join(root, 'hooks', 'launch-ui.sh'), '#!/bin/bash\n');
  mkdirSync(join(root, 'bridge-server'));
  writeFileSync(join(root, 'bridge-server/package.json'), JSON.stringify({ version }));
}

for (const [scenario, previous, outcome] of [
  ['missing launcher', null, 'installed'],
  ['removed target script', 'gone', 'updated'],
  ['older target', '1.9.99', 'updated'],
  ['same version here', 'here', 'unchanged'],
  ['same version elsewhere', '1.10.2', 'unchanged'],
  ['newer patch', '1.10.10', 'unchanged'],
  ['newer major', '2.0.0', 'unchanged'],
  ['unreadable version', 'unreadable', 'unknown-version'],
  ['malformed version', 'invalid', 'unknown-version'],
]) {
  test('bridge launcher: ' + scenario, t => {
    const { root, bin, launcher } = fixture(t);
    const version = '1.10.2';
    const here = join(root, 'current');
    install(here, version);
    let before;
    if (previous) {
      const other = previous === 'here' ? here : join(root, "other's checkout");
      if (other !== here) install(other, previous);
      writeUiLauncher(bin, other, false);
      // Old installations still carry the original ownership line.
      writeFileSync(launcher, readFileSync(launcher, 'utf8').replace(/^# AUTO-INSTALLED.*$/m, legacy));
      if (previous === 'gone') rmSync(join(other, 'hooks/launch-ui.sh'));
      if (previous === 'unreadable') rmSync(join(other, 'bridge-server/package.json'));
      before = statSync(launcher);
    }
    assert.deepEqual(ensureUiLauncher(bin, here, version), { outcome, launcher });
    if (outcome === 'installed' || outcome === 'updated') {
      assert.equal(readFileSync(launcher, 'utf8').split('\n')[2], `exec /bin/bash '${here}/hooks/launch-ui.sh' "$@"`);
    } else {
      assert.equal(statSync(launcher).ino, before.ino);
      assert.ok(readFileSync(launcher, 'utf8').includes(legacy));
    }
  });
}

for (const [scenario, priorData, priorVersion, outcome] of [
  ['old three-line launcher at an older install', null, '1.0.0', 'updated'],
  ['same install missing the folder', null, '1.1.0', 'updated'],
  ['same install with a different folder', 'old', '1.1.0', 'updated'],
  ['newer install without a folder', null, '2.0.0', 'unchanged'],
  ['newer install with a different folder', 'old', '2.0.0', 'unchanged'],
]) {
  test('bridge package folder: ' + scenario, t => {
    const { root, bin, launcher } = fixture(t);
    const here = join(root, 'current');
    const previous = priorVersion === '1.0.0' ? join(root, 'older') : here;
    install(previous, priorVersion);
    if (previous !== here) install(here, '1.1.0');
    mkdirSync(bin);
    const header = `#!/bin/bash\n${legacy}\n`;
    const exportLine = priorData ? `export AGENT_COMPANION_UI_PLUGIN_DATA='${root}/old'\n` : '';
    const before = header + exportLine + `exec /bin/bash '${previous}/hooks/launch-ui.sh' "$@"\n`;
    writeFileSync(launcher, before);
    const data = join(root, "Copilot's data");
    assert.equal(ensureUiLauncher(bin, here, '1.1.0', data).outcome, outcome);
    const after = readFileSync(launcher, 'utf8');
    if (outcome === 'unchanged') return assert.equal(after, before);
    assert.equal(after.split('\n')[2], `export AGENT_COMPANION_UI_PLUGIN_DATA='${root}/Copilot'\\''s data'`);
    assert.equal(after.split('\n')[3], `exec /bin/bash '${here}/hooks/launch-ui.sh' "$@"`);
    assert.equal(ensureUiLauncher(bin, here, '1.1.0', data).outcome, 'unchanged');
    assert.equal(ensureUiLauncher(bin, here, '1.1.0').outcome, 'updated');
    assert.equal(readFileSync(launcher, 'utf8').trimEnd().split('\n').length, 3);
  });
}

test('bridge package folder: an install with its own packages names none', t => {
  const { root, bin, launcher } = fixture(t);
  const here = join(root, 'current');
  install(here, '1.1.0');
  mkdirSync(join(here, 'bridge-server/node_modules/ink'), { recursive: true });
  writeFileSync(join(here, 'bridge-server/node_modules/ink/package.json'), '{}');
  assert.equal(ensureUiLauncher(bin, here, '1.1.0', join(root, 'data')).outcome, 'installed');
  assert.equal(readFileSync(launcher, 'utf8').trimEnd().split('\n').length, 3);
  assert.equal(ensureUiLauncher(bin, here, '1.1.0').outcome, 'unchanged');
});

test('bridge launcher preserves foreign bytes and a dangling symlink', t => {
  const { root, bin, launcher } = fixture(t);
  mkdirSync(bin);
  const bytes = Buffer.from([0, 0xff]);
  writeFileSync(launcher, bytes);
  const ensure = () => ensureUiLauncher(bin, root, '1.0.0');
  assert.equal(ensure().outcome, 'preserved');
  assert.deepEqual(readFileSync(launcher), bytes);
  rmSync(launcher);
  symlinkSync(join(root, 'absent'), launcher);
  assert.equal(ensure().outcome, 'preserved');
  assert.equal(readlinkSync(launcher), join(root, 'absent'));
});

test('bridge launcher refuses a bin directory under the real account home', () => {
  assert.throws(() => ensureUiLauncher(join(userInfo().homedir, '.local/bin'), homedir(), '1.0.0'),
    /refusing to use the operator's real launcher path/);
});

test('a bridge whose own install disappeared cannot publish a broken launcher', t => {
  const { root, bin, launcher } = fixture(t);
  assert.throws(() => ensureUiLauncher(bin, join(root, 'removed'), '1.0.0'), { code: 'ENOENT' });
  assert.equal(existsSync(launcher), false);
});

test('launcherCommand requires an owned launcher, a live target and its folder on PATH', async t => {
  const { launcherCommand } = await import('./ui-launcher.mjs');
  const { root } = fixture(t);
  const bin = join(root, '.local/bin'), env = { HOME: root, PATH: bin };
  const plugin = join(root, "one's plugin"), target = join(plugin, 'hooks/launch-ui.sh');
  const fallback = 'bash "' + join(import.meta.dirname, '../hooks/launch-ui.sh') + '" setup';
  const command = () => launcherCommand('setup', env);
  assert.equal(command(), fallback);
  const { launcher } = writeUiLauncher(bin, plugin);
  assert.equal(command(), fallback);
  mkdirSync(join(plugin, 'hooks'), { recursive: true });
  writeFileSync(target, '');
  assert.equal(command(), 'agent-companion setup');
  env.PATH = root;
  assert.equal(command(), fallback);
  env.PATH = bin;
  writeFileSync(launcher, readFileSync(launcher, 'utf8').replace(/^# AUTO-INSTALLED.*$/m, '# foreign'));
  assert.equal(command(), fallback);
});

for (const writer of [writeUiLauncher, ensureUiLauncher]) {
  test(`Homebrew launcher from ${writer.name} survives an upgrade`, t => {
    const { root, bin, launcher } = fixture(t);
    const old = join(root, 'Cellar/agent-companion/1.0.0');
    const next = join(root, 'Cellar/agent-companion/1.1.0');
    const opt = join(root, 'opt/agent-companion');
    const target = join(opt, 'libexec/hooks/launch-ui.sh');
    install(join(old, 'libexec'), '1.0.0');
    mkdirSync(join(root, 'opt'));
    symlinkSync(old, opt);
    writer(bin, join(old, 'libexec'), writer === ensureUiLauncher ? '1.0.0' : false);
    assert.equal(readFileSync(launcher, 'utf8').trimEnd().split('\n').at(-1), `exec /bin/bash '${target}' "$@"`);

    install(join(next, 'libexec'), '1.1.0');
    rmSync(opt);
    symlinkSync(next, opt);
    rmSync(old, { recursive: true });
    assert.ok(existsSync(target));
    assert.equal(ensureUiLauncher(bin, join(next, 'libexec'), '1.1.0').outcome, 'unchanged');
  });
}
