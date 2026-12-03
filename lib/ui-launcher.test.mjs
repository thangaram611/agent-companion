import '../test/sandbox-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { writeUiLauncher } from './ui-launcher.mjs';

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
