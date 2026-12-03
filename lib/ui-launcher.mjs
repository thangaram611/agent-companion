import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { refuseRealHomeUnderTest } from './hosts/runtime.mjs';

const SENTINEL = '# AUTO-INSTALLED by agent-companion (lib/ui-launcher.mjs)';
const OLD_SENTINEL = '# AUTO-INSTALLED by agent-companion (scripts/install-ui-launcher.mjs); setup.sh rewrites it';

export function writeUiLauncher(binDir, pluginRoot, dryRun) {
  const launcher = refuseRealHomeUnderTest(path.resolve(binDir, 'agent-companion'), 'launcher path');
  const quoted = `'${path.resolve(pluginRoot, 'hooks', 'launch-ui.sh').replaceAll("'", `'\\''`)}'`;
  const body = `#!/bin/bash\n${SENTINEL}\nexec /bin/bash ${quoted} "$@"\n`;

  const current = existsSync(launcher) ? readFileSync(launcher, 'utf8') : null;
  if (current === body) return { outcome: 'unchanged', launcher };
  if (current !== null && !current.split('\n').some(line => line === SENTINEL || line === OLD_SENTINEL)) {
    return { outcome: 'preserved', launcher };
  }
  if (dryRun) return { outcome: current === null ? 'would-install' : 'would-update', launcher };

  mkdirSync(binDir, { recursive: true });
  const tmp = `${launcher}.${process.pid}.tmp`;
  writeFileSync(tmp, body, { mode: 0o755 });
  chmodSync(tmp, 0o755);
  renameSync(tmp, launcher);
  return { outcome: current === null ? 'installed' : 'updated', launcher };
}
