import '../sandbox-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SANDBOX_HOME } from '../sandbox-home.mjs';
import { Records } from '../../bridge-server/controller/records.mjs';

const input = (id = 'e1') => ({ thread: 'child', companion: 'fake', cwd: '/workspace', jobId: id, text: 'exact text', now: 1 });
const make = () => new Records({ dir: mkdtempSync(join(SANDBOX_HOME, 'records-')) });

export function snapshot(dir) {
  return readdirSync(dir, { recursive: true }).sort().filter((p) => statSync(join(dir, p)).isFile())
    .map((p) => [p, statSync(join(dir, p)).mtimeMs, readFileSync(join(dir, p), 'utf8')]);
}

// 'closed' is what release 1.3.1 saved when a later check found the processes gone. A tree
// verified before a bridge loss keeps the state of the handoff.
for (const state of ['closed', 'cleanup_pending']) test(`an unverified previous cleanup refuses a new job with its own code until the job is verified (${state})`, () => {
  const records = make();
  const first = records.begin(input(), 0);
  records.writeResult({ ...first, outcome: 'completed', cause: 'native_complete', text: 'answer', stopEvidence: { gone: false, survivors: [{ pid: 1129 }] } });
  records.writeJob({ ...first, state: 'closed', cleanup: { gone: false, survivors: [{ pid: 1129 }] } });
  assert.throws(() => records.begin(input('e2'), 1), { code: 'previous_job_unverified' });
  records.writeJob({ ...first, state, cleanup: { gone: true } });
  assert.equal(records.begin(input('e2'), 1).generation, 2);
});

test('a job whose result is not saved yet refuses a new job even after its tree was verified gone', () => {
  const records = make(), first = records.begin(input(), 0);
  records.writeJob({ ...first, state: 'stopping', cleanup: { gone: true } });
  assert.throws(() => records.begin(input('e2'), 1), { code: 'previous_job_unverified' });
});

test('stale generation refused and logged; terminal results are immutable', () => {
  const records = make();
  const logs = [];
  const rival = new Records({ dir: records.dir, log: (event) => logs.push(event) });
  const first = records.begin(input(), 0);
  assert.equal(first.generation, 1);
  assert.equal(records.writeResult({ ...first, outcome: 'completed', cause: 'native_complete', text: 'answer' }), true);
  assert.equal(rival.writeResult({ ...first, outcome: 'failed' }), false);
  records.writeJob({ ...first, state: 'closed', cleanup: { gone: true } });
  const second = records.begin(input('e2'), 1);
  assert.equal(second.generation, 2);
  assert.equal(rival.writeJob({ ...first, state: 'running' }), false);
  assert.equal(rival.writeThread({ ...records.readThread('child'), generation: 1 }), false);
  assert.equal(rival.writeResult({ ...first, outcome: 'stopped' }), false);
  assert.equal(logs.filter((e) => e.code === 'stale_generation').length, 3);
  assert.equal(records.readResult('e1').outcome, 'completed');
});

test('observer reads create nothing and change no bytes or mtimes', () => {
  const records = make();
  assert.equal(records.readThread('missing'), null);
  assert.deepEqual(readdirSync(records.dir), []);
  const job = records.begin(input(), 0);
  const before = snapshot(records.dir);
  for (let i = 0; i < 5; i++) {
    records.readThread('child'); records.readJob(job.jobId);
    records.readResult(job.jobId); records.listJobs();
  }
  assert.deepEqual(snapshot(records.dir), before);
});

test('handoff fences the old controller writer within the same generation', () => {
  const records = make();
  const job = records.begin(input(), 0);
  assert.equal(records.handoff(job), true);
  assert.equal(records.writeJob({ ...job, state: 'running' }), false);
  assert.equal(records.writeResult({ ...job, outcome: 'failed' }), false);
  assert.equal(records.writeResult({ ...job, outcome: 'stopped', cause: 'bridge_loss', stopEvidence: { gone: true } }, 'watcher'), true);
  assert.equal(new Records({ dir: records.dir }).readResult('e1').cause, 'bridge_loss');
});

test('separate writer processes cannot both acquire a generation or replace a terminal result', async () => {
  const { fork } = await import('node:child_process');
  const { once } = await import('node:events');
  const records = make();
  const compete = async (operation, record) => {
    const children = [0, 1].map(() => fork(new URL('./record-writer.mjs', import.meta.url), [records.dir], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }));
    const exits = children.map((child) => once(child, 'exit'));
    await Promise.all(children.map((child) => once(child, 'message')));
    const replies = children.map((child) => once(child, 'message'));
    children.forEach((child) => child.send({ operation, record }));
    const results = (await Promise.all(replies)).map(([message]) => message);
    await Promise.all(exits);
    assert.equal(results.filter((result) => result.ok).length, 1);
    assert.ok(results.every((result) => result.ok === true || result.ok === false || ['RECORD_BUSY', 'stale_generation'].includes(result.error)));
  };
  await compete('begin', input());
  await compete('result', { ...records.readJob('e1'), outcome: 'completed', cause: 'native_complete', text: 'one answer' });
  assert.equal(records.readResult('e1').text, 'one answer');
});

test('effort is recorded on job and deferred on thread until accepted', () => {
  const records = make();
  const record = records.begin({ ...input(), effortOverride: 'low' }, 0);
  assert.equal(record.effortOverride, 'low');
  const fresh = new Records({ dir: records.dir });
  assert.equal(fresh.readJob('e1').effortOverride, 'low');
  assert.equal(fresh.readThread('child').effortOverride, undefined);
  records.writeThread({ ...fresh.readThread('child'), effortOverride: 'low' });
  assert.equal(fresh.readThread('child').effortOverride, 'low');
  records.writeResult({ ...record, outcome: 'stopped', stopEvidence: { gone: true } });
  records.begin({ ...input('e2'), effortOverride: 'invalid' }, 1);
  assert.equal(fresh.readThread('child').effortOverride, 'low');
  assert.equal(fresh.readJob('e2').effortOverride, 'invalid');
  assert.deepEqual(readdirSync(records.dir).sort(), ['jobs', 'locks', 'results', 'threads']);
});

test('a lock another writer holds is waited out, and one nobody releases still fails closed', () => {
  const dir = mkdtempSync(join(SANDBOX_HOME, 'records-'));
  const lock = join(dir, 'locks', 'child.lock');
  const hold = () => { mkdirSync(join(dir, 'locks'), { recursive: true }); writeFileSync(lock, ''); };
  // A live holder never awaits under the lock, so it is gone by the first retry.
  hold();
  let pauses = 0;
  const patient = new Records({ dir, wait: () => { if (++pauses === 1) rmSync(lock); } });
  assert.equal(patient.begin(input(), 0).generation, 1);
  assert.equal(pauses, 1);
  // A lock left by a crash is waited on for the whole bound, then refused and never stolen.
  hold();
  let waited = 0;
  const stuck = new Records({ dir, wait: (ms) => { waited += ms; } });
  assert.throws(() => stuck.writeThread(stuck.readThread('child')), { code: 'RECORD_BUSY' });
  assert.equal(waited, 200);
  assert.equal(existsSync(lock), true);
});
