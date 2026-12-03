import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { refuseRealHomeUnderTest } from './hosts/runtime.mjs';

const SENTINEL = '# AUTO-INSTALLED by agent-companion (lib/ui-launcher.mjs)';
const OLD_SENTINEL = '# AUTO-INSTALLED by agent-companion (scripts/install-ui-launcher.mjs); setup.sh rewrites it';

const launcherPath = (binDir) => refuseRealHomeUnderTest(path.resolve(binDir, 'agent-companion'), 'launcher path');
const targetOf = (pluginRoot) => path.resolve(pluginRoot, 'hooks', 'launch-ui.sh');
const bodyFor = (pluginRoot) => `#!/bin/bash\n${SENTINEL}\nexec /bin/bash '${targetOf(pluginRoot).replaceAll("'", `'\\''`)}' "$@"\n`;
const isOurs = (text) => text.split('\n').some(line => line === SENTINEL || line === OLD_SENTINEL);

function publish(binDir, launcher, body) {
  mkdirSync(binDir, { recursive: true });
  const tmp = `${launcher}.${process.pid}.tmp`;
  writeFileSync(tmp, body, { mode: 0o755 });
  chmodSync(tmp, 0o755);
  renameSync(tmp, launcher);
}

// setup.sh's writer: the launcher always points at the checkout setup runs from.
export function writeUiLauncher(binDir, pluginRoot, dryRun) {
  const launcher = launcherPath(binDir), body = bodyFor(pluginRoot);
  const current = existsSync(launcher) ? readFileSync(launcher, 'utf8') : null;
  if (current === body) return { outcome: 'unchanged', launcher };
  if (current !== null && !isOurs(current)) return { outcome: 'preserved', launcher };
  if (dryRun) return { outcome: current === null ? 'would-install' : 'would-update', launcher };
  publish(binDir, launcher, body);
  return { outcome: current === null ? 'installed' : 'updated', launcher };
}

// Whether the install a launcher of ours points at is gone, older than
// `version`, or to be kept. Reads the path our writer quoted; never runs it.
function targetState(current, version) {
  const match = current.match(/\nexec \/bin\/bash '((?:[^']|'\\'')*\/hooks\/launch-ui\.sh)' "\$@"\n?$/);
  const target = match?.[1].replaceAll("'\\''", "'");
  if (!target || !path.isAbsolute(target)) return 'unknown';
  if (!statSync(target, { throwIfNoEntry: false })?.isFile()) return 'gone';
  let installed;
  try { installed = JSON.parse(readFileSync(path.join(path.dirname(path.dirname(target)), 'bridge-server/package.json'), 'utf8')).version; }
  catch { return 'unknown'; }
  if (typeof installed !== 'string' || !/^\d+\.\d+\.\d+$/.test(installed)) return 'unknown';
  return installed.localeCompare(version, 'en', { numeric: true }) < 0 ? 'older' : 'kept';
}

// The bridge's writer, at start: the launcher never moves backwards. It is
// written when missing and replaced when its target is gone or older. A target
// of the same, a newer or an unreadable version stays (it could be newer), and
// so does anything we did not write, a symlink included. Two installs starting
// in the same instant can leave the older one in place; the next start of the
// newer one replaces it.
export function ensureUiLauncher(binDir, pluginRoot, version) {
  const launcher = launcherPath(binDir);
  const entry = lstatSync(launcher, { throwIfNoEntry: false });
  if (entry) {
    if (!entry.isFile()) return { outcome: 'preserved', launcher };
    const current = readFileSync(launcher, 'utf8');
    if (!isOurs(current)) return { outcome: 'preserved', launcher };
    const state = targetState(current, version);
    if (state === 'unknown') return { outcome: 'unknown-version', launcher };
    if (state === 'kept') return { outcome: 'unchanged', launcher };
  }
  // An install removed under a running bridge must not publish a dead launcher.
  accessSync(targetOf(pluginRoot), constants.R_OK);
  publish(binDir, launcher, bodyFor(pluginRoot));
  return { outcome: entry ? 'updated' : 'installed', launcher };
}
