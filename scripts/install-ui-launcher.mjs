#!/usr/bin/env node
// Install ~/.local/bin/agent-companion, a launcher that runs this
// checkout's hooks/launch-ui.sh. setup.sh runs it on every apply; it says what
// it changed (installed, updated or unchanged), never replaces a file it did
// not write, and never edits shell startup files: when the directory is not on
// PATH it prints the line to add.
//
// Usage: node scripts/install-ui-launcher.mjs [--bin-dir <dir>] [--dry-run]
// Exit codes: 0 done, unchanged or preserved; 2 bad arguments.

import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeUiLauncher } from '../lib/ui-launcher.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const at = args.indexOf('--bin-dir');
if (at >= 0 && (!args[at + 1] || args[at + 1].startsWith('--'))) { console.error('[FAIL] --bin-dir requires a value'); process.exit(2); }
const binDir = path.resolve(at >= 0 ? args[at + 1] : path.join(homedir(), '.local', 'bin'));
const dryRun = args.includes('--dry-run');
const { outcome, launcher } = writeUiLauncher(binDir, ROOT, dryRun);
const target = path.join(ROOT, 'hooks', 'launch-ui.sh');
if (outcome === 'preserved') {
  const quoted = `'${target.replaceAll("'", `'\\''`)}'`;
  console.log(`[WARN] ${launcher} exists and was not written by agent-companion; left unchanged. Run the UI with: bash ${quoted} ui`);
} else if (outcome === 'unchanged') {
  console.log(`[OK]   UI launcher unchanged: ${launcher}`);
} else if (outcome === 'would-install' || outcome === 'would-update') {
  console.log(`[OK]   UI launcher would be ${outcome === 'would-install' ? 'installed' : 'updated'}: ${launcher}`);
} else {
  console.log(`[OK]   UI launcher ${outcome}: ${launcher} (runs ${target})`);
}
const onPath = (process.env.PATH ?? '').split(path.delimiter).some(dir => dir && path.resolve(dir) === binDir);
if (!onPath) {
  const home = binDir === path.join(homedir(), '.local', 'bin') ? '$HOME/.local/bin' : binDir;
  console.log(`[WARN] ${binDir} is not on PATH. Add it in your shell profile (for zsh, ~/.zprofile): export PATH="${home}:$PATH"`);
  console.log(`       Until then run: ${launcher} ui`);
}
