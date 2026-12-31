// One job the way a person gets it: the doctor's sign-in check on the real profile, then the real bridge
// and companion_send. Checks that build an adapter themselves skip that check, which is how 1.4.1 shipped
// refusing every Antigravity job after a new sign-in. So the doctor must call all six ready before the job
// is sent. The defaults cost nothing: agy answers /usage itself.
// Another copy: AGENT_COMPANION_REPO=<path>. Any checkout can run this: a bridge points ~/.local/bin/agent-companion
// at itself when it starts and is the newer version, unless it runs inside a companion job (bridge-server/server.mjs).
// So the bridge here gets a job's marker. The doctor does not, because a person's has none.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { listCompanionIds } from '../../lib/companion-registry.mjs';
import { startBridge } from './bridge-client.mjs';

const [companion = 'antigravity', task = '/usage', expected = 'Weekly Limit Remaining: \\d+%', model] = process.argv.slice(2);
const repo = resolve(process.env.AGENT_COMPANION_REPO || join(import.meta.dirname, '../..'));
const root = mkdtempSync(join(tmpdir(), 'ac-front-door-')), cwd = join(root, 'work');
const env = { ...process.env, AGENT_COMPANION_HOST: 'claude', AGENT_COMPANION_HOME: join(root, 'state'), AGENT_RUNTIME_DIR: join(root, 'runtime') };
const launcher = () => { try { return readFileSync(join(homedir(), '.local/bin/agent-companion'), 'utf8'); } catch { return null; } };
const before = launcher();
let bridge;
try {
  mkdirSync(cwd);
  const doctor = spawnSync(process.execPath, [join(repo, 'scripts/doctor.mjs'), '--json'], { env, encoding: 'utf8', timeout: 60_000 });
  const saved = join(env.AGENT_COMPANION_HOME, 'companion-checks.json');
  const checks = existsSync(saved) ? JSON.parse(readFileSync(saved, 'utf8')) : {};
  const failed = listCompanionIds().filter(id => {
    const { version, ready, blockers } = checks[id] ?? { blockers: [{ message: 'the doctor saved no check' }] };
    console.log(`${id} ${version ?? '(no version)'}: ${ready ? 'ready' : 'not ready, ' + blockers[0]?.message}`);
    return !ready;
  });
  assert.ok(!failed.length, `not ready, so no job was sent: ${failed.join(', ')}. ${doctor.error?.message ?? doctor.stderr}`);
  bridge = await startBridge('front-door-' + Date.now(), { env: { ...env, AGENT_COMPANION_JOB: 'front-door' }, repo });
  const sent = await bridge.tool('companion_send', { companion, cwd, task, model }, 'front-door');
  assert.equal(sent.ok, true, 'refused: ' + JSON.stringify(sent));
  const result = sent.meta ? sent : await bridge.wait(sent.job_id, 'front-door');
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.match(result.content, new RegExp(expected));
  console.log(`${companion} job completed: ${result.content.match(new RegExp(expected))[0]}`);
} finally {
  await bridge?.stop();
  rmSync(root, { recursive: true, force: true });
}
assert.equal(launcher(), before, '~/.local/bin/agent-companion was changed: run setup.sh from the release clone');
