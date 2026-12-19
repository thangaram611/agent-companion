import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { refuseRealHomeUnderTest, stableRoot } from './hosts/runtime.mjs';

const SENTINEL = '# AUTO-INSTALLED by agent-companion (lib/ui-launcher.mjs)';
const OLD_SENTINEL = '# AUTO-INSTALLED by agent-companion (scripts/install-ui-launcher.mjs); setup.sh rewrites it';

const launcherPath = (binDir) => refuseRealHomeUnderTest(path.resolve(binDir, 'agent-companion'), 'launcher path');
const targetOf = (pluginRoot) => path.resolve(stableRoot(pluginRoot), 'hooks', 'launch-ui.sh');
const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;
// `ui` needs packages. An install without its own (a host's copy of the plugin)
// names the folder its host keeps them in, which hooks/launch-ui.sh reads. An
// install with its own names none, so hosts that share it write the same file.
function bodyFor(pluginRoot, pluginData) {
  const root = path.resolve(pluginRoot), data = pluginData && path.resolve(pluginData);
  const external = data && data !== root && !existsSync(path.join(root, 'bridge-server/node_modules/ink/package.json'));
  const hint = external ? `export AGENT_COMPANION_UI_PLUGIN_DATA=${quote(data)}\n` : '';
  return `#!/bin/bash\n${SENTINEL}\n${hint}exec /bin/bash ${quote(targetOf(pluginRoot))} "$@"\n`;
}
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

function launcherTarget(current) {
  const match = current.match(/\nexec \/bin\/bash '((?:[^']|'\\'')*\/hooks\/launch-ui\.sh)' "\$@"\n?$/);
  const target = match?.[1].replaceAll("'\\''", "'");
  return target && path.isAbsolute(target) ? target : null;
}

export function launcherCommand(command, env = process.env) {
  const bin = path.resolve(env.HOME || homedir(), '.local/bin');
  if ((env.PATH ?? '').split(path.delimiter).some(dir => dir && path.resolve(dir) === bin)) {
    const launcher = launcherPath(bin);
    try {
      if (lstatSync(launcher).isFile()) {
        accessSync(launcher, constants.X_OK);
        const current = readFileSync(launcher, 'utf8');
        const target = isOurs(current) && launcherTarget(current);
        if (target && statSync(target).isFile()) {
          accessSync(target, constants.R_OK);
          return `agent-companion ${command}`;
        }
      }
    } catch { /* A missing or inaccessible launcher cannot be used. */ }
  }
  const target = targetOf(path.join(import.meta.dirname, '..')).replace(/["\\$`]/g, '\\$&');
  return `bash "${target}" ${command}`;
}

// Whether the install a launcher of ours points at is gone, older than
// `version`, or to be kept. Reads the path our writer quoted; never runs it.
function targetState(current, version, ownTarget) {
  const target = launcherTarget(current);
  if (!target) return 'unknown';
  if (!statSync(target, { throwIfNoEntry: false })?.isFile()) return 'gone';
  let installed;
  try { installed = JSON.parse(readFileSync(path.join(path.dirname(path.dirname(target)), 'bridge-server/package.json'), 'utf8')).version; }
  catch { return 'unknown'; }
  if (typeof installed !== 'string' || !/^\d+\.\d+\.\d+$/.test(installed)) return 'unknown';
  if (installed === version && target === ownTarget) return 'own-version';
  return installed.localeCompare(version, 'en', { numeric: true }) < 0 ? 'older' : 'kept';
}

// The bridge's writer, at start: the launcher never moves backwards. It is
// written when missing or when its target is gone, older, or this install with
// stale package data. Other equal, newer or unreadable targets stay, as does
// anything we did not write, a symlink included. Two installs starting
// in the same instant can leave the older one in place; the next start of the
// newer one replaces it.
export function ensureUiLauncher(binDir, pluginRoot, version, pluginData) {
  const launcher = launcherPath(binDir);
  const body = bodyFor(pluginRoot, pluginData);
  const entry = lstatSync(launcher, { throwIfNoEntry: false });
  if (entry) {
    if (!entry.isFile()) return { outcome: 'preserved', launcher };
    const current = readFileSync(launcher, 'utf8');
    if (!isOurs(current)) return { outcome: 'preserved', launcher };
    const state = targetState(current, version, targetOf(pluginRoot));
    if (state === 'unknown') return { outcome: 'unknown-version', launcher };
    if (state === 'kept') return { outcome: 'unchanged', launcher };
    if (state === 'own-version' && (current === body || current === body.replace(SENTINEL, OLD_SENTINEL))) {
      return { outcome: 'unchanged', launcher };
    }
  }
  // An install removed under a running bridge must not publish a dead launcher.
  accessSync(targetOf(pluginRoot), constants.R_OK);
  publish(binDir, launcher, body);
  return { outcome: entry ? 'updated' : 'installed', launcher };
}
