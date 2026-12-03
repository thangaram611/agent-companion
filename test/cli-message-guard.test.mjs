import test from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

test('installed messages never name a checkout-only setup or doctor script', () => {
  const root = join(import.meta.dirname, '..');
  const offenders = [];
  for (const file of globSync('{bridge-server,lib,scripts,hooks}/**/*.{mjs,js,cjs,ts,mts,cts,sh,json}', {
    cwd: root, exclude: ['**/node_modules/**', '**/*.test.*', '**/fixtures/**'],
  })) {
    const lines = readFileSync(join(root, file), 'utf8').split('\n');
    for (const [i, line] of lines.entries()) {
      if (/^\s*(?:\/\/|\/\*|\*|#)/.test(line)) continue;
      if (file === 'hooks/launch-ui.sh' && /^\s*(?:setup|doctor)\) shift; exec "\$NODE_BIN" "\$ROOT\/scripts\/(?:onboard|doctor)\.mjs" (?:--set-default )?"\$@" ;;$/.test(line)) continue;
      if (/scripts\/(?:onboard|doctor)\.mjs/.test(line)) offenders.push(file + ':' + (i + 1));
    }
  }
  assert.deepEqual(offenders, []);
});
