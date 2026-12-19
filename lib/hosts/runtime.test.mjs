import '../../test/sandbox-home.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stableRoot } from './runtime.mjs';

test('stableRoot uses opt only for the linked Homebrew keg', () => {
  const prefix = mkdtempSync(join(homedir(), 'brew-'));
  const cellar = join(prefix, 'Cellar/example');
  const keg = join(cellar, '1.0.0');
  const root = join(keg, 'libexec');
  const other = join(cellar, '1.1.0/libexec');
  const opt = join(prefix, 'opt/example');
  mkdirSync(root, { recursive: true });
  mkdirSync(other, { recursive: true });
  mkdirSync(join(prefix, 'opt'));
  assert.equal(stableRoot(root), root);
  symlinkSync(keg, opt);
  assert.equal(stableRoot(other), other);
  assert.equal(stableRoot('./source checkout'), './source checkout');
  assert.equal(stableRoot(root), join(opt, 'libexec'));
});
