import '../sandbox-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SANDBOX_HOME } from '../sandbox-home.mjs';
import { snapshotWorktree } from '../../lib/worktree-snapshot.mjs';
import { ProcessSupervisor, readProcessTable, pidAlive } from '../../bridge-server/controller/process-supervisor.mjs';
import { Controller } from '../../bridge-server/controller/controller.mjs';
import { systemClock } from '../../bridge-server/controller/clock.mjs';
import { Records } from '../../bridge-server/controller/records.mjs';
import { runCleanup, spawnCleanupWatcher } from '../../bridge-server/controller/watcher.mjs';
import { cleanupJob } from '../../scripts/cleanup-watcher.mjs';
import { fixtureSupervisor } from './fixture-table.mjs';
import { ManualClock, setupController, until } from './helpers.mjs';

const treePath = fileURLToPath(new URL('./process-tree.mjs', import.meta.url));
const watcherPath = fileURLToPath(new URL('./watcher-child.mjs', import.meta.url));
const input = (jobId, thread = 'child') => ({ thread, jobId, companion: 'fake', cwd: SANDBOX_HOME, text: 'work', now: 1 });
const cliPath = fileURLToPath(new URL('../../scripts/cleanup-watcher.mjs', import.meta.url));
const makeRecords = () => new Records({ dir: mkdtempSync(join(SANDBOX_HOME, 'watcher-')), log: () => {} });

test('bridge loss: detached watcher kills grouped grandchild and SIGTERM-ignoring child; fresh records read verified result', async (t) => {
  let watcher, watcherMessage;
  const { controller, records, supervisors, send } = setupController({
    capabilities: { modelSelection: false }, history: { historyId: 'saved-history' }, ack: { nativeTurnId: 'native-turn' },
    start: async ({ supervisor }) => ({ runtime: await supervisor.spawn([process.execPath, treePath, 'root', 'ignore'], { stdio: ['pipe', 'ignore', 'ignore', 'ipc'] }) }),
    interrupt() { throw new Error('watcher must not use protocol'); },
    createSupervisor: fixtureSupervisor, snapshot: snapshotWorktree,
    launchWatcher: async ({ stateDir, jobId }) => {
      watcher = fork(watcherPath, [stateDir, jobId], { detached: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
      watcherMessage = once(watcher, 'message');
      await once(watcher, 'spawn');
      return { pid: watcher.pid };
    } });
  t.after(async () => {
    for (const supervisor of supervisors) for (const row of supervisor.serialize().processes) {
      if (pidAlive(row.pid)) { try { process.kill(row.pid, 'SIGKILL'); } catch {} }
    }
    watcher?.kill();
  });
  const sent = await send({ text: 'original text' });
  const record = supervisors[0].serialize();
  const grandchild = supervisors[0].fixture.grandchild;
  const handoffs = await controller.bridgeLost();
  assert.equal(handoffs.length, 1);
  const bytes = readFileSync(records.path('jobs', sent.jobId), 'utf8');
  const exited = once(watcher, 'exit');
  const [message] = await watcherMessage;
  assert.equal(message.gone, true);
  assert.equal((await exited)[0], 0);
  const fresh = new Records({ dir: records.dir });
  const result = fresh.readResult(sent.jobId);
  assert.equal(result.outcome, 'stopped'); assert.equal(result.cause, 'bridge_loss');
  assert.equal(result.stopEvidence.gone, true);
  assert.ok(result.stopEvidence.signals.some((signal) => signal.pid === -record.pgid && signal.signal === 'SIGTERM'));
  assert.ok(result.stopEvidence.signals.some((signal) => signal.pid === grandchild && signal.signal === 'SIGKILL'));
  assert.ok(record.processes.every((row) => !pidAlive(row.pid)));
  assert.equal(readFileSync(records.path('jobs', sent.jobId), 'utf8'), bytes, 'watcher only writes its terminal result');
  assert.equal(fresh.readThread('child').historyId, 'saved-history');
});

test('watcher stale generation is refused before any destructive action', async () => {
  const records = makeRecords(); const first = records.begin(input('first'), 0);
  records.handoff(first);
  records.writeResult({ ...first, outcome: 'stopped', cause: 'bridge_loss', stopEvidence: { gone: true } }, 'watcher');
  records.begin(input('second'), 1);
  let created = false;
  const result = await cleanupJob({ records, job: first, createSupervisor: () => { created = true; } });
  assert.equal(result, null); assert.equal(created, false);
  assert.equal(records.readResult('second'), null);
});

test('watcher records failed cleanup honestly without claiming stopped', async () => {
  const records = makeRecords(); const job = records.begin({ ...input('unverified'), effortOverride: 'low' }, 0); records.handoff(job);
  const result = await cleanupJob({ records, job, clock: new ManualClock(), createSupervisor: () => ({ terminate: async () => ({ gone: false, survivors: [{ pid: 123, birthTime: 'birth' }] }) }) });
  assert.equal(result.selectedEffort, 'low');
  assert.equal(result.outcome, 'failed'); assert.equal(result.detail, 'cleanup_unverified'); assert.equal(result.cause, 'bridge_loss');
});

test('watcher preserves turn attribution and intervention delivery states after bridge loss', async () => {
  const records = makeRecords(), job = records.begin(input('intervened'), 0);
  const inbox = join(records.dir, 'inbox', job.jobId);
  mkdirSync(inbox, { recursive: true }); writeFileSync(join(inbox, 'pending.json'), '{}');
  job.nativeTurnIds = ['one'];
  job.interventions = [{ id: 'queued', from: 'user', mode: 'queue', text: 'later', at: 2, state: 'accepted' },
    { id: 'steered', from: 'user', mode: 'steer', text: 'now', at: 1, state: 'joined' }];
  job.turns = [{ nativeTurnId: 'one', messages: ['intervened'], outcome: 'completed', text: 'first answer' }];
  records.handoff(job);
  const result = await cleanupJob({ records, job, createSupervisor: () => ({ terminate: async () => ({ gone: true }) }) });
  assert.equal(result.text, 'first answer');
  assert.deepEqual(result.interventions.map(i => i.state), ['not_delivered', 'unanswered']);
  assert.deepEqual(result.nativeTurnIds, ['one']); assert.deepEqual(result.turns, job.turns);
  assert.equal(existsSync(inbox), false, 'watcher terminal result removes the abandoned inbox');
});

test('production watcher CLI writes a durable result and exits without provider protocol', async () => {
  const records = makeRecords(); const job = records.begin(input('empty-tree'), 0); records.handoff(job);
  const watcher = await spawnCleanupWatcher({ stateDir: records.dir, jobId: job.jobId });
  await until(() => records.readResult(job.jobId), 'standalone watcher result');
  await until(() => !pidAlive(watcher.pid), 'standalone watcher exit');
  assert.equal(records.readResult(job.jobId).stopEvidence.gone, true);
});

test('watcher CLI ends a helper that a named root left behind after the handoff', async (t) => {
  // No deadline for this listing: a loaded machine can take over a second.
  const supervisor = new ProcessSupervisor({ processTable: () => readProcessTable(new ManualClock()) });
  const started = supervisor.spawn(['/bin/sh', '-c', 'read x; sleep 60 >/dev/null & echo $!'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = once(supervisor.child, 'exit'), output = once(supervisor.child.stdout, 'data');
  await started; supervisor.stopCensus();
  const records = makeRecords(), job = records.begin(input('left-helper'), 0);
  records.handoff({ ...job, processes: supervisor.serialize() });
  supervisor.child.stdin.end('go\n');
  const helper = Number((await output)[0]);
  t.after(() => { if (pidAlive(helper)) process.kill(helper, 'SIGKILL'); });
  await exited;
  const watcher = spawn(process.execPath, [cliPath, records.dir, job.jobId], { stdio: 'ignore' });
  assert.equal((await once(watcher, 'exit'))[0], 0);
  const { outcome, stopEvidence } = records.readResult(job.jobId);
  assert.equal(outcome, 'stopped'); assert.equal(stopEvidence.gone, true);
  assert.equal(pidAlive(helper), false, 'the helper is gone when the tree is reported gone');
  assert.ok(stopEvidence.signals.length && stopEvidence.signals.every((s) => s.pid === helper), 'signalled by pid only');
  assert.equal(supervisor.serialize().owner.pid, process.pid);
  assert.equal(records.readJob(job.jobId).processes.owner.pid, watcher.pid, 'the watcher replaced the bridge as the owner');
});

test('a helper that outlives the watcher is saved, so the next bridge start does not call the tree gone', async () => {
  const root = { pid: 990000, pgid: 990000, birthTime: 'Wed Dec 23 10:00:05 2026' };
  const rows = new Map([[990001, { pid: 990001, ppid: 1, pgid: 990000, birthTime: 'Wed Dec 23 10:00:06 2026' }]]);
  const createSupervisor = (options) => new ProcessSupervisor({ ...options, processTable: async () => rows, signal: () => {} });
  const records = makeRecords(), job = records.begin(input('stuck-helper'), 0);
  records.handoff({ ...job, processes: { ...root, processes: [root] } });
  const clock = { ...systemClock, setTimeout: (fn) => setTimeout(fn, 0) };
  const result = await runCleanup({ records, job: records.readJob(job.jobId), clock, createSupervisor });
  assert.equal(result.detail, 'cleanup_unverified');
  assert.deepEqual(result.stopEvidence.survivors.map((p) => p.pid), [990001]);
  const nextBridge = new Controller({ records, clock, createSupervisor });
  assert.equal((await nextBridge.recover({ thread: 'child' })).state, 'unknown');
  rows.clear();
  assert.equal((await nextBridge.recover({ thread: 'child' })).state, 'closed');
});

test('a group number that the watcher saw reused is saved as no longer the job’s', async () => {
  const root = { pid: 990000, pgid: 990000, birthTime: 'Wed Dec 23 10:00:05 2026' }, later = 'Wed Dec 23 10:00:06 2026';
  const member = { pid: 990001, ppid: 1, pgid: 990000, birthTime: later }, signals = [];
  let listings = 0;
  const createSupervisor = (options) => new ProcessSupervisor({ ...options, signal: (pid) => signals.push(pid),
    processTable: async () => new Map([...(listings++ ? [] : [{ ...root, birthTime: later }]), member].map((row) => [row.pid, row])) });
  const records = makeRecords(), job = records.begin(input('reused-group'), 0);
  records.handoff({ ...job, processes: { ...root, processes: [root] } });
  const result = await runCleanup({ records, job: records.readJob(job.jobId), createSupervisor });
  assert.deepEqual(signals, []); assert.equal(result.stopEvidence.gone, true);
  assert.equal(records.readJob(job.jobId).processes.pgid, null);
});

// A bridge's record of a job whose command had a shell in a group of its own, and that shell has exited since.
const later = (second) => `Wed Dec 23 10:00:0${second} 2026`;
const cli = { pid: 990000, ppid: 1, pgid: 990000, birthTime: later(1) }, shell = { pid: 990010, ppid: 990000, pgid: 990010, birthTime: later(3) };
const helper = { pid: 990011, ppid: 1, pgid: 990010, birthTime: later(4) };
async function commandJob(jobId) {
  const bridge = new ProcessSupervisor({ record: { ...cli, processes: [cli] }, processTable: async () => new Map([cli, shell].map((row) => [row.pid, row])) });
  await bridge.census();
  const records = makeRecords(), job = { ...records.begin(input(jobId), 0), processes: bridge.serialize() };
  return { records, job };
}

test('the watcher stops a helper that a command left in its group, from the saved record alone', async () => {
  const { records, job } = await commandJob('left-in-group'), rows = new Map([[helper.pid, helper]]), signals = [];
  records.handoff(job);
  const result = await runCleanup({ records, job: records.readJob(job.jobId), createSupervisor: (options) => new ProcessSupervisor({ ...options,
    processTable: async () => new Map(rows), signal: (pid, sig) => { signals.push([pid, sig]); rows.delete(pid); } }) });
  assert.deepEqual(signals, [[990011, 'SIGTERM']]);
  assert.equal(result.stopEvidence.gone, true);
});

test('recovery after a killed bridge signals nothing and does not call the tree gone while a command’s helper lives', async () => {
  const { records, job } = await commandJob('killed-bridge'), rows = new Map([[helper.pid, helper]]), signals = [];
  records.writeJob(job);
  const nextBridge = new Controller({ records, createSupervisor: (options) => new ProcessSupervisor({ ...options,
    processTable: async () => new Map(rows), signal: (pid) => signals.push(pid) }) });
  assert.notEqual((await nextBridge.recover({ thread: 'child' })).state, 'closed');
  assert.equal(records.readResult(job.jobId), null);
  rows.clear();
  assert.equal((await nextBridge.recover({ thread: 'child' })).state, 'closed');
  assert.deepEqual(signals, []);
});

test('a command’s group number that the watcher saw reused is saved as no longer the job’s', async () => {
  const { records, job } = await commandJob('reused-command-group'), member = { ...helper, birthTime: later(7) }, signals = [];
  let listings = 0;
  const createSupervisor = (options) => new ProcessSupervisor({ ...options, signal: (pid) => signals.push(pid),
    processTable: async () => new Map([...(listings++ ? [] : [{ ...shell, ppid: 1, birthTime: later(6) }]), member].map((row) => [row.pid, row])) });
  records.handoff(job);
  const result = await runCleanup({ records, job: records.readJob(job.jobId), createSupervisor });
  assert.deepEqual(signals, []); assert.equal(result.stopEvidence.gone, true);
  assert.deepEqual(records.readJob(job.jobId).processes.groups, []);
});

test('watcher failure persists only a bounded reason', async () => {
  const records = makeRecords(), job = records.begin(input('failing-watcher'), 0);
  records.handoff(job);
  const createSupervisor = () => ({ terminate: async () => { throw new Error('sensitive native detail'); } });
  await assert.rejects(runCleanup({ records, job, createSupervisor }), /sensitive native detail/);
  assert.equal(records.readJob(job.jobId).watcherFailure, 'watcher_cleanup_failed');
  assert.equal(JSON.stringify(records.readJob(job.jobId)).includes('sensitive native detail'), false);
});

test('a detached watcher records a bounded failure even when its job record cannot be read', () => {
  const records = makeRecords(), log = join(records.dir, 'bridge.log');
  mkdirSync(join(records.dir, 'jobs'));
  writeFileSync(records.path('jobs', 'broken-job'), 'private malformed input');
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('../../bridge-server/controller/watcher.mjs', import.meta.url)), records.dir, 'broken-job'],
    { env: { ...process.env, AGENT_BRIDGE_LOG_FILE: log }, encoding: 'utf8', timeout: 5000 });
  assert.equal(child.status, 1);
  const saved = readFileSync(log, 'utf8');
  assert.match(saved, /watcher_input_unavailable/);
  assert.doesNotMatch(saved, /private malformed input/);
});
