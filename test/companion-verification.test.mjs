import './sandbox-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SANDBOX_HOME } from './sandbox-home.mjs';
import { COMPANIONS } from '../lib/companion-registry.mjs';
import { companionHomeDir } from '../lib/hosts/index.mjs';
import { renderDoctorReport } from '../lib/doctor.mjs';
import { dispatch } from '../bridge-server/tools.mjs';

const earlier = '2026-12-01T10:00:00.000Z';
const later = '2026-12-03T12:00:00.000Z';
for (const [scenario, setup, outcome, finished, expected] of [
  ['checks alone', null, null, null, null],
  ['completed job', null, 'completed', later, later],
  ['setup alone', earlier, null, null, earlier],
  ['failed job', null, 'failed', later, null],
  ['cancelled job', null, 'stopped', later, null],
  ['running job', null, 'running', null, null],
  ['newer job', earlier, 'completed', later, later],
  ['newer setup', later, 'completed', earlier, later],
]) {
  for (const surface of ['doctor', 'catalog']) {
    test(surface + ' reports verification for ' + scenario, async t => {
      const home = mkdtempSync(join(SANDBOX_HOME, 'verification-'));
      const bin = join(home, 'codex-fixture');
      writeFileSync(bin, '#!/bin/sh\ncase "$*" in\n--version) echo fixture;;\n"login status") exit 0;;\n*) exit 1;;\nesac\n', { mode: 0o700 });
      const env = { HOME: home, PATH: '', ...Object.fromEntries(Object.values(COMPANIONS)
        .map(({ id, binaryEnv }) => [binaryEnv, id === 'codex' ? bin : join(home, 'absent')])) };
      const checksDir = join(home, '.config', 'agent-companion');
      mkdirSync(checksDir, { recursive: true });
      const checks = { codex: { ready: true, checkedAt: later, ...(setup && { verifiedAt: setup }) } };
      writeFileSync(join(checksDir, 'companion-checks.json'), JSON.stringify(checks));
      const prior = process.env.AGENT_COMPANION_HOME;
      process.env.AGENT_COMPANION_HOME = checksDir;
      t.after(() => { process.env.AGENT_COMPANION_HOME = prior; });
      if (outcome) {
        const dir = companionHomeDir('copilot', env);
        mkdirSync(join(dir, 'jobs'), { recursive: true });
        writeFileSync(join(dir, 'jobs/job.json'), JSON.stringify({ companion: 'codex', startedAt: 1 }));
        if (finished) {
          mkdirSync(join(dir, 'results'));
          writeFileSync(join(dir, 'results/job.json'), JSON.stringify({ companion: 'codex', outcome, finishedAt: Date.parse(finished) }));
        }
      }
      const label = expected ? 'verified ' + expected : 'not verified';
      if (surface === 'catalog') {
        const response = await dispatch({ name: 'companion_catalog' }, { controller: { env } });
        const { readiness } = JSON.parse(response.content[0].text).companions.find(c => c.id === 'codex');
        assert.deepEqual(readiness, { ready: true, summary: 'ready at last check — ' + label,
          checked_at: later, verified: Boolean(expected), verified_at: expected });
      } else {
        const child = spawnSync(process.execPath, ['scripts/doctor.mjs', '--json'], { env, encoding: 'utf8' });
        const report = JSON.parse(child.stdout);
        const { ready, verified, verifiedAt } = report.companions.codex;
        assert.deepEqual({ ready, verified, verifiedAt }, { ready: true, verified: Boolean(expected), verifiedAt: expected });
        assert.ok(renderDoctorReport(report).split('\n').includes('  - Codex CLI: ready — ' + label));
      }
    });
  }
}
