import '../sandbox-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { systemClock } from '../../bridge-server/controller/clock.mjs';
import { ProcessSupervisor, readProcessTable, pidAlive } from '../../bridge-server/controller/process-supervisor.mjs';
import { ManualClock, until } from './helpers.mjs';
import { fixtureSupervisor } from './fixture-table.mjs';

const fixture = fileURLToPath(new URL('./process-tree.mjs', import.meta.url));

test('supervisor censuses an independent process group and kills SIGTERM survivors by identity', async (t) => {
  const clock = new ManualClock();
  const supervisor = fixtureSupervisor({ clock });
  t.after(async () => { await supervisor.terminate({ graceMs: 0 }); });
  const child = await supervisor.spawn([process.execPath, fixture, 'root', 'ignore'], { stdio: ['pipe', 'ignore', 'ignore', 'ipc'] });
  const pids = supervisor.fixture;
  await supervisor.census();
  const record = supervisor.serialize();
  assert.equal(record.pid, child.pid);
  assert.equal(record.pgid, child.pid);
  assert.ok(record.birthTime);
  assert.deepEqual(record.processes.map((p) => p.pid).sort(), [child.pid, pids.leaf, pids.grandchild].sort());
  assert.equal(record.processes.find((p) => p.pid === pids.grandchild).pgid, pids.grandchild);
  let evidence;
  const stop = supervisor.terminate().then((result) => { evidence = result; });
  await until(() => supervisor.lastSignals.some((s) => s.signal === 'SIGTERM'));
  await until(() => [...clock.timers.values()].some((t) => t.at === clock.time + 2000));
  await clock.advance(2000);
  await until(() => supervisor.lastSignals.some((s) => s.signal === 'SIGKILL'));
  await until(async () => (await supervisor.verifyGone()).gone, 'OS reaping killed fixture tree');
  await until(() => evidence || [...clock.timers.values()].some((t) => t.at === clock.time + 25));
  while (!evidence) { await clock.advance(25); await until(() => evidence || [...clock.timers.values()].some((t) => t.at === clock.time + 25)); }
  await stop;
  assert.equal(evidence.gone, true, JSON.stringify(evidence));
  assert.ok(evidence.signals.some((s) => s.pid === pids.grandchild && s.signal === 'SIGKILL'));
  assert.equal((await fixtureSupervisor({ record }).verifyGone()).gone, true);
});

test('real ps census provides current process birth time and ancestry', async (t) => {
  let table;
  try { table = await readProcessTable(new ManualClock()); }
  catch (err) { if (err.code === 'EPERM') return t.skip('sandbox denies ps; OS census unverified'); throw err; }
  const current = table.get(process.pid);
  assert.equal(current.ppid, process.ppid);
  assert.ok(current.birthTime);
  assert.ok(current.pgid > 0);
});

test('PID reuse never signals a replacement or its process group', async () => {
  const original = { pid: 91234, pgid: 91234, birthTime: 'old', processes: [{ pid: 91234, pgid: 91234, birthTime: 'old' }] };
  const signals = [];
  const supervisor = new ProcessSupervisor({ record: original, clock: new ManualClock(), processTable: async () => new Map([[91234, { pid: 91234, pgid: 91234, ppid: 1, birthTime: 'new' }]]), signal: (...args) => signals.push(args) });
  assert.equal((await supervisor.terminate()).gone, true);
  assert.deepEqual(signals, []);
});

test('a failed census cannot be reported as verified absence', async () => {
  const supervisor = new ProcessSupervisor({ record: { pid: 91234, pgid: 91234, birthTime: 'old', processes: [{ pid: 91234, pgid: 91234, birthTime: 'old' }] }, processTable: async () => { throw new Error('ps unavailable'); } });
  const evidence = await supervisor.verifyGone();
  assert.equal(evidence.gone, false);
  assert.equal(evidence.error, 'ps unavailable');
});

// A real tree whose first `misses` listings exceed the 1 s cap, as on a loaded machine.
async function slowTree(t, misses) {
  const supervisor = new ProcessSupervisor({ processTable: async () => {
    tree.calls++;
    if (misses-- > 0) throw new Error('ps timed out after 1000 ms');
    const [{ rows }] = await complete;
    return new Map(rows.filter((row) => pidAlive(row.pid)).map((row) => [row.pid, row]));
  } });
  const tree = { supervisor, calls: 0 };
  tree.started = supervisor.spawn([process.execPath, fixture, 'root', 'ignore'], { stdio: ['pipe', 'ignore', 'ignore', 'ipc'] });
  tree.started.catch(() => {});
  const complete = once(supervisor.child, 'message');
  [{ rows: tree.rows }] = await complete;
  tree.alive = () => tree.rows.map((row) => row.pid).filter(pidAlive);
  t.after(() => { for (const pid of tree.alive()) process.kill(pid, 'SIGKILL'); });
  return tree;
}

test('a start whose first four listings time out still records its tree and closes it', async (t) => {
  const tree = await slowTree(t, 4);
  const child = await tree.started;
  const record = tree.supervisor.serialize();
  assert.equal(record.pid, child.pid);
  assert.equal(record.birthTime, tree.rows[0].birthTime);
  assert.deepEqual(record.processes.map((p) => p.pid), tree.rows.map((p) => p.pid));
  assert.equal((await tree.supervisor.terminate({ graceMs: 0 })).gone, true);
  assert.deepEqual(tree.alive(), []);
});

test('listings that never work fail the start after five and its cleanup after five more, and say why', async (t) => {
  const tree = await slowTree(t, Infinity);
  await assert.rejects(tree.started, { message: 'ps timed out after 1000 ms' });
  assert.equal(tree.calls, 5);
  const exited = once(tree.supervisor.child, 'exit');
  const evidence = await tree.supervisor.terminate({ graceMs: 0 });
  assert.equal(tree.calls, 10);
  assert.equal(evidence.gone, false); assert.equal(evidence.error, 'ps timed out after 1000 ms');
  const { birthTime, processes } = tree.supervisor.serialize();
  assert.equal(birthTime, null); assert.deepEqual(processes, []);
  assert.equal((await exited)[1], 'SIGKILL', 'the owned child is still killed through its handle');
});

test('cleanup after a failed start finds the descendants before it kills the root', async (t) => {
  const tree = await slowTree(t, 5);
  await assert.rejects(tree.started, { message: 'ps timed out after 1000 ms' });
  assert.equal((await tree.supervisor.terminate({ graceMs: 0 })).gone, true);
  assert.deepEqual(tree.alive(), []);
});

// The real ps without its 1 s cap, which a loaded machine can miss five times in a row.
const listing = () => readProcessTable(new ManualClock());

test('a helper left by a root that exited before the first listing is signalled and verified gone', async (t) => {
  const supervisor = new ProcessSupervisor({ processTable: async () => { await exited; return listing(); } });
  const started = supervisor.spawn(['/bin/sh', '-c', 'sleep 60 >/dev/null & echo $!'], { stdio: ['ignore', 'pipe', 'ignore'] });
  started.catch(() => {});
  const exited = once(supervisor.child, 'exit');
  const helper = Number((await once(supervisor.child.stdout, 'data'))[0]);
  t.after(() => { if (pidAlive(helper)) process.kill(helper, 'SIGKILL'); });
  await assert.rejects(started, { message: 'runtime_unavailable' });
  const evidence = await supervisor.terminate({ graceMs: 0 });
  assert.equal(evidence.gone, true, evidence.error);
  assert.equal(pidAlive(helper), false, 'the helper is gone when the tree is reported gone');
  assert.ok(evidence.signals.some((s) => s.pid === helper && s.signal === 'SIGTERM'));
});

test('a helper that a named root starts just before it exits by itself is signalled and verified gone', async (t) => {
  const supervisor = new ProcessSupervisor({ processTable: listing });
  const started = supervisor.spawn(['/bin/sh', '-c', 'read x; sleep 60 >/dev/null & echo $!'], { stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = once(supervisor.child, 'exit'), output = once(supervisor.child.stdout, 'data');
  await started;
  assert.deepEqual(supervisor.serialize().processes.map((p) => p.pid), [supervisor.child.pid]);
  supervisor.child.stdin.end('go\n');
  const helper = Number((await output)[0]);
  t.after(() => { if (pidAlive(helper)) process.kill(helper, 'SIGKILL'); });
  await exited;
  const evidence = await supervisor.terminate({ graceMs: 0 });
  assert.equal(evidence.gone, true, evidence.error);
  assert.equal(pidAlive(helper), false, 'the helper is gone when the tree is reported gone');
  assert.ok(evidence.signals.some((s) => s.pid === helper && s.signal === 'SIGTERM'));
});

test('cleanup of a root that exited during a failed start closes what it left inside and outside its group', async (t) => {
  const tree = await slowTree(t, 5);
  await assert.rejects(tree.started, { message: 'ps timed out after 1000 ms' });
  const exited = once(tree.supervisor.child, 'exit');
  tree.supervisor.child.send('exit');
  await exited;
  assert.equal(tree.alive().length, 2);
  assert.equal((await tree.supervisor.terminate({ graceMs: 0 })).gone, true);
  assert.deepEqual(tree.alive(), []);
});

// A real root that exits by itself: before any listing, or after one that named it with
// the birth time `named`. The rows are injected and nothing real is signalled.
async function exitedRoot(rowsFor, signal, named) {
  const signals = [], rows = new Map();
  const supervisor = new ProcessSupervisor({
    clock: { ...systemClock, now: () => Date.UTC(2026, 11, 23, 10, 0, 5, 900) },
    onRecord: (record) => { supervisor.saved = record; },
    processTable: async () => { if (!named) await exited; return new Map(rows); },
    signal: (pid, sig) => { signals.push([pid, sig]); signal(rows, pid, sig); } });
  const started = supervisor.spawn(['/bin/sh', '-c', 'read x'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(supervisor.child, 'exit'), { pid } = supervisor.child;
  if (named) { rows.set(pid, { pid, pgid: pid, ppid: 1, birthTime: named }); await started; rows.delete(pid); }
  for (const row of rowsFor(pid)) rows.set(row.pid, { ppid: 1, ...row });
  supervisor.child.stdin.end();
  if (named) await exited; else await assert.rejects(started, { message: 'runtime_unavailable' });
  return { supervisor, signals, rows, pgid: pid };
}
const at = (second) => `Wed Dec 23 10:00:0${second} 2026`;

test('a process older than the spawn is left alone even in the group of a root that was never identified', async () => {
  const { supervisor, signals } = await exitedRoot((pgid) => [
    { pid: 990001, pgid, birthTime: 'Wed Dec 23 09:59:58 2026' },
    { pid: 990002, pgid, birthTime: at(3) },
    { pid: 990003, pgid, birthTime: at(4) },
    { pid: 990004, pgid, birthTime: at(5) },
    { pid: 990005, pgid, birthTime: at(6) },
    { pid: 990006, pgid: 990006, birthTime: at(6) },
  ], (rows, pid) => rows.delete(pid));
  assert.equal((await supervisor.terminate({ graceMs: 0 })).gone, true);
  // Linux ps can print a birth one second early, so the second before the spawn is not proof of an older process.
  assert.deepEqual(signals, [990003, 990004, 990005].map((pid) => [pid, 'SIGTERM']), 'by pid only: a group signal would reach the older process');
});

test('a process older than a named root is left alone in the group that root left', async () => {
  const { supervisor, signals } = await exitedRoot((pgid) => [
    { pid: 990001, pgid, birthTime: at(4) },
    { pid: 990002, pgid, birthTime: at(5) },
    { pid: 990003, pgid, birthTime: at(6) },
    { pid: 990004, pgid: 990004, birthTime: at(6) },
  ], (rows, pid) => rows.delete(pid), at(5));
  assert.equal((await supervisor.terminate({ graceMs: 0 })).gone, true);
  assert.deepEqual(signals, [[990002, 'SIGTERM'], [990003, 'SIGTERM']], 'by pid only: a group signal would reach the older process');
});

test('a helper forked while the group a named root left is killed is saved as a survivor', async () => {
  const { supervisor, signals, rows } = await exitedRoot((pgid) => [{ pid: 990001, pgid, birthTime: at(6) }], (rows, pid, sig) => {
    if (sig !== 'SIGKILL') return;
    rows.set(990002, { ...rows.get(pid), pid: 990002, birthTime: at(7) }); rows.delete(pid);
  }, at(5));
  const evidence = await supervisor.terminate({ graceMs: 0 });
  assert.deepEqual(signals, [[990001, 'SIGTERM'], [990001, 'SIGKILL']]);
  assert.equal(evidence.gone, false);
  assert.deepEqual(evidence.survivors.map((p) => p.pid), [990002]);
  // Recovery at the next bridge start has only the saved record.
  assert.equal((await new ProcessSupervisor({ record: supervisor.saved, processTable: async () => rows }).verifyGone()).gone, false);
});

// What the cleanup watcher starts from: a saved record and no child handle.
function savedRoot(birthTime, rows, signal = () => {}) {
  const signals = [], table = new Map(rows.map((row) => [row.pid, { ppid: 1, ...row }]));
  const root = { pid: 990000, pgid: 990000, birthTime };
  const supervisor = new ProcessSupervisor({ record: { ...root, processes: birthTime ? [root] : [] }, processTable: async () => new Map(table),
    signal: (pid, sig) => { signals.push([pid, sig]); signal(table, pid, sig); } });
  return { supervisor, signals, table };
}

test('a census records the process that takes it as the owner, and a check names only another living one', async () => {
  const owner = { pid: 990100, pgid: 990100, birthTime: at(1) }, self = { pid: process.pid, pgid: process.pid, birthTime: at(2) };
  const root = { pid: 990000, pgid: 990000, birthTime: at(5) }, rows = new Map([owner, self].map((row) => [row.pid, row]));
  const supervisor = new ProcessSupervisor({ record: { ...root, owner, processes: [root] }, processTable: async () => rows });
  const { gone, owner: living } = await supervisor.verifyGone();
  assert.equal(gone, true); assert.deepEqual(living, owner);
  assert.deepEqual(supervisor.serialize().owner, owner, 'a check does not take the job over');
  await supervisor.census();
  assert.deepEqual(supervisor.serialize().owner, self);
  assert.equal(Object.hasOwn(await supervisor.verifyGone(), 'owner'), false);
});

test('terminate from a saved record adopts what a named root left in its group, and nothing older', async () => {
  const left = [
    { pid: 990001, pgid: 990000, birthTime: at(4) },
    { pid: 990002, pgid: 990000, birthTime: at(5) },
    { pid: 990003, pgid: 990000, birthTime: at(6) },
    { pid: 990004, pgid: 990004, birthTime: at(6) },
  ];
  const { supervisor, signals } = savedRoot(at(5), left, (table, pid, sig) => { if (sig === 'SIGKILL') table.delete(pid); });
  const evidence = await supervisor.terminate({ graceMs: 0 });
  assert.deepEqual(signals, [[990002, 'SIGTERM'], [990003, 'SIGTERM'], [990002, 'SIGKILL'], [990003, 'SIGKILL']]);
  assert.equal(evidence.gone, true);
  const stuck = await savedRoot(at(5), left).supervisor.terminate({ graceMs: 0 });
  assert.equal(stuck.gone, false);
  assert.deepEqual(stuck.survivors.map((p) => p.pid), [990002, 990003]);
});

test('terminate from a saved record adopts nothing when the root’s pid was reused or the root was never named', async () => {
  const helper = { pid: 990001, pgid: 990000, birthTime: at(6) };
  const reused = savedRoot(at(5), [{ pid: 990000, pgid: 990000, birthTime: at(6) }, helper]);
  assert.equal((await reused.supervisor.terminate({ graceMs: 0 })).gone, true);
  assert.deepEqual(reused.signals, []);
  const unnamed = savedRoot(null, [helper]);
  assert.equal((await unnamed.supervisor.terminate({ graceMs: 0 })).gone, false);
  assert.deepEqual(unnamed.signals, []);
});

for (const named of [undefined, at(5)]) test(`a row under the exited root’s own pid means the number was reused, so its group is not ours (${named ? 'named' : 'never named'})`, async () => {
  const { supervisor, signals } = await exitedRoot((pgid) => [
    { pid: pgid, pgid, birthTime: at(6) }, { pid: 990001, ppid: pgid, pgid, birthTime: at(6) },
  ], () => {}, named);
  assert.equal((await supervisor.terminate({ graceMs: 0 })).gone, true);
  assert.deepEqual(signals, []);
});

for (const named of [undefined, at(5)]) test(`a reused group number stays someone else’s after the process that reused it has gone (${named ? 'named' : 'never named'})`, async () => {
  const { supervisor, signals, rows, pgid } = await exitedRoot((pgid) => [
    { pid: pgid, pgid, birthTime: at(6) }, { pid: 990001, pgid, birthTime: at(7) },
  ], (rows, pid) => rows.delete(pid), named);
  await supervisor.census();
  rows.delete(pgid);
  // The cleanup watcher and recovery have only the saved record. It proves nothing about a root that was never named.
  if (named) assert.equal((await new ProcessSupervisor({ record: supervisor.saved, processTable: async () => rows }).verifyGone()).gone, true);
  assert.equal((await supervisor.terminate({ graceMs: 0 })).gone, true);
  assert.deepEqual(signals, []);
});

for (const named of [undefined, at(5)]) test(`a listing that still shows the root as it exits does not give up its group (${named ? 'named' : 'never named'})`, async () => {
  const { supervisor, signals, rows, pgid } = await exitedRoot((pgid) => [
    { pid: pgid, pgid, birthTime: at(5) }, { pid: 990001, pgid, birthTime: at(6) },
  ], (rows, pid) => rows.delete(pid), named);
  if (named) await supervisor.census(); // The start's own listing showed the root that was never named.
  rows.delete(pgid);
  assert.equal((await supervisor.terminate({ graceMs: 0 })).gone, true);
  assert.deepEqual(signals, [[990001, 'SIGTERM']]);
});

// Every CLI gives a command a group of its own, led by the command's shell.
const cli = { pid: 990000, pgid: 990000, ppid: 1, birthTime: at(1) }, shell = { pid: 990010, pgid: 990010, ppid: 990000, birthTime: at(3) };
const helper = { pid: 990011, pgid: 990010, ppid: 1, birthTime: at(4) };
const obey = (table, pid) => table.delete(pid);

test('a helper that a command left in its group is stopped and verified after its shell has exited', async () => {
  const { supervisor, signals, table } = savedRoot(at(1), [cli, shell], obey);
  await supervisor.census();
  table.delete(shell.pid); table.set(helper.pid, helper);
  assert.equal((await supervisor.terminate({ graceMs: 0 })).gone, true);
  assert.deepEqual(signals, [[-990000, 'SIGTERM'], [990000, 'SIGTERM'], [990011, 'SIGTERM']], 'by pid only in the group of the command');
  const stuck = savedRoot(at(1), [cli, shell], (table, pid) => { if (pid !== helper.pid) table.delete(pid); });
  await stuck.supervisor.census();
  stuck.table.delete(shell.pid); stuck.table.set(helper.pid, helper);
  const evidence = await stuck.supervisor.terminate({ graceMs: 0 });
  assert.equal(evidence.gone, false); assert.deepEqual(evidence.survivors.map((p) => p.pid), [990011]);
});

test('a shell that has exited when its pid is reported still names its group, and a stranger’s number names none', async () => {
  const stranger = [{ pid: 990020, pgid: 990020, birthTime: at(4) }, { pid: 990021, ppid: 990020, pgid: 990020, birthTime: at(4) }];
  const { supervisor, signals } = savedRoot(at(1), [cli, helper, ...stranger], obey);
  assert.equal(await supervisor.recordDescendant(shell.pid), false);
  assert.equal(await supervisor.recordDescendant(990020), false);
  assert.equal((await supervisor.terminate({ graceMs: 0 })).gone, true);
  assert.deepEqual(signals.map(([pid]) => pid), [-990000, 990000, 990011]);
});

test('a listing that began before a command was reported does not give up its group', async () => {
  for (const order of [[0, 1], [1, 0]]) {
    const listings = [], signals = [];
    const supervisor = new ProcessSupervisor({ clock: new ManualClock(), record: { ...cli, processes: [cli] }, signal: (pid) => signals.push(pid),
      processTable: () => new Promise((resolve) => listings.push((rows) => resolve(new Map(rows.map((row) => [row.pid, row]))))) });
    const found = [supervisor.census(), supervisor.recordDescendant(shell.pid)];
    for (const n of order) { listings[n](n ? [cli, helper] : [cli]); await found[n]; }
    const checked = supervisor.verifyGone();
    listings[2]([helper]);
    assert.deepEqual((await checked).survivors.map((p) => p.pid), [helper.pid]);
  }
});

test('a command’s group number is the job’s until a listing shows it empty or under a process that is not on record', async () => {
  const left = { ...helper, birthTime: at(7) }, other = { ...shell, ppid: 1, birthTime: at(6) };
  for (const between of [[], [other, left]]) {
    const { supervisor, signals, table } = savedRoot(at(1), [cli, shell], obey);
    await supervisor.census();
    assert.deepEqual(supervisor.serialize().groups, [990010]);
    table.delete(shell.pid);
    for (const row of between) table.set(row.pid, row);
    await supervisor.census();
    table.delete(other.pid); table.set(left.pid, left);
    assert.equal((await supervisor.terminate({ graceMs: 0 })).gone, true);
    assert.deepEqual(signals, [[-990000, 'SIGTERM'], [990000, 'SIGTERM']]);
  }
});

test('a zombie counts as gone, and a zombie root still leaves its group to the job', async () => {
  const root = { pid: 990000, pgid: 990000, birthTime: at(5), state: 'Zs' }, helper = { pid: 990001, pgid: 990000, birthTime: at(6), state: 'S' };
  assert.equal((await savedRoot(at(5), [root]).supervisor.verifyGone()).gone, true);
  const { supervisor, signals } = savedRoot(at(5), [root, helper], (table, pid) => table.set(pid, { ...table.get(pid), state: 'Z' }));
  assert.deepEqual((await supervisor.verifyGone()).survivors.map((p) => p.pid), [helper.pid]);
  assert.equal((await supervisor.terminate({ graceMs: 0 })).gone, true);
  assert.deepEqual(signals, [[helper.pid, 'SIGTERM']]);
});

// Linux prints Zl for a process whose first thread has exited while its other threads run.
test('a process that lost only its first thread is no zombie: it is a survivor and is stopped', async () => {
  const root = { pid: 990000, pgid: 990000, birthTime: at(5), state: 'Zl' };
  const { supervisor, signals } = savedRoot(at(5), [root], (table, pid) => table.delete(pid));
  assert.deepEqual((await supervisor.verifyGone()).survivors.map((p) => p.pid), [root.pid]);
  assert.equal((await supervisor.terminate({ graceMs: 0 })).gone, true);
  assert.deepEqual(signals, [[-root.pgid, 'SIGTERM'], [root.pid, 'SIGTERM']]);
});

test('ps shows a child that nobody waited for as a zombie, and it counts as gone', async (t) => {
  // The shell becomes a sleep, which never waits for the child it inherited. The child must outlive the
  // shell: one that has already exited is collected by the shell, by dash after its next builtin.
  const parent = spawn('/bin/sh', ['-c', 'sleep 1 & echo $!; exec sleep 60'], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => parent.kill('SIGKILL'));
  const pid = Number((await once(parent.stdout, 'data'))[0]);
  const processTable = () => readProcessTable(new ManualClock());
  let row;
  await until(async () => { row = (await processTable()).get(pid); return row?.state.startsWith('Z'); }, 'a zombie');
  assert.equal((await new ProcessSupervisor({ record: { processes: [row] }, processTable }).verifyGone()).gone, true);
});

test('a helper of an unidentified root that survives SIGKILL is a survivor, and its saved record never verifies', async () => {
  const { supervisor, signals, rows } = await exitedRoot((pgid) => [{ pid: 990001, pgid, birthTime: at(5) }], () => {});
  const evidence = await supervisor.terminate({ graceMs: 0 });
  assert.equal(evidence.gone, false);
  assert.deepEqual(evidence.survivors.map((p) => p.pid), [990001]);
  assert.deepEqual(signals, [[990001, 'SIGTERM'], [990001, 'SIGKILL']]);
  // The watcher and recovery start from the record alone. They cannot know that the root exited.
  const saved = new ProcessSupervisor({ record: supervisor.serialize(), processTable: async () => new Map(rows), signal: (pid) => rows.delete(pid) });
  assert.equal((await saved.terminate({ graceMs: 0 })).gone, false);
  assert.equal(rows.size, 0, 'the recorded helper is still signalled');
});

test('a close during a slow start does not wait for another listing', async (t) => {
  const { deferred } = await import('./helpers.mjs');
  const first = deferred();
  let calls = 0;
  const supervisor = new ProcessSupervisor({ processTable: () => { calls++; return first.promise; } });
  const started = supervisor.spawn([process.execPath, fixture, 'grandchild'], { stdio: ['pipe', 'ignore', 'ignore', 'ipc'] });
  t.after(() => supervisor.child.kill('SIGKILL'));
  await until(() => calls === 1);
  supervisor.stopCensus();
  first.reject(new Error('ps timed out after 1000 ms'));
  await assert.rejects(started, { message: 'ps timed out after 1000 ms' });
  assert.equal(calls, 1);
});

test('four late listings at any step of a close neither spare the tree nor leave it unverified', async () => {
  const root = { pid: 91001, pgid: 91001, ppid: 1, birthTime: 'root' };
  for (let step = 1; step <= 6; step++) {
    const rows = new Map([[root.pid, root]]);
    let calls = 0;
    const supervisor = new ProcessSupervisor({ record: { ...root, processes: [root] },
      processTable: async () => {
        if (++calls >= step && calls < step + 4) throw new Error('ps timed out after 1000 ms');
        return new Map(rows);
      },
      signal: (pid, sig) => { if (sig === 'SIGKILL') rows.delete(root.pid); } });
    const evidence = await supervisor.terminate({ graceMs: 0 });
    assert.equal(evidence.gone, true, `step ${step}: ${evidence.error}`);
    assert.deepEqual(evidence.signals.map((s) => s.signal), ['SIGTERM', 'SIGTERM', 'SIGKILL', 'SIGKILL']);
  }
});

test('a census that fails while recording a reported pid notes the error and does not reject', async () => {
  const root = { pid: 91001, pgid: 91001, ppid: 1, birthTime: 'root' };
  const reported = { pid: 91002, pgid: 91002, ppid: root.pid, birthTime: 'later' };
  let fail = true;
  const supervisor = new ProcessSupervisor({ clock: new ManualClock(), record: { ...root, processes: [root] },
    processTable: async () => { if (fail) { fail = false; throw new Error('ps timed out after 1000 ms'); } return new Map([[root.pid, root], [reported.pid, reported]]); } });
  assert.equal(await supervisor.recordDescendant(reported.pid), false);
  assert.equal(supervisor.serialize().censusError, 'ps timed out after 1000 ms');
  assert.equal(await supervisor.recordDescendant(reported.pid), true);
  assert.ok(supervisor.serialize().processes.some((p) => p.pid === reported.pid));
});

test('a failed ps says whether it timed out or exited, with its first stderr line', { timeout: 10_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-ps-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = `${dir}:${path}`;
  writeFileSync(join(dir, 'ps'), '#!/bin/sh\necho "ps: sysctl: Operation not permitted" >&2\nexit 1\n', { mode: 0o755 });
  // No deadline for the exit case: a loaded machine can take over a second to run the fake.
  await assert.rejects(readProcessTable(new ManualClock()), { message: 'ps failed (exit 1): ps: sysctl: Operation not permitted' });
  writeFileSync(join(dir, 'ps'), '#!/bin/sh\nexec sleep 5\n', { mode: 0o755 });
  await assert.rejects(readProcessTable(), { message: 'ps timed out after 1000 ms' });
});

test('two-second census and reported escaped descendants retain birth identities after reparenting', async () => {
  const clock = new ManualClock();
  const root = { pid: 91001, pgid: 91001, ppid: 1, birthTime: 'root' };
  const escaped = { pid: 91002, pgid: 91002, ppid: root.pid, birthTime: 'escaped' };
  const leaf = { pid: 91003, pgid: 91002, ppid: 91002, birthTime: 'leaf' };
  const rows = new Map([[root.pid, root], [escaped.pid, escaped]]);
  const supervisor = new ProcessSupervisor({ clock, record: { ...root, processes: [root] }, processTable: async () => rows });
  await supervisor.recordDescendant(escaped.pid);
  rows.set(leaf.pid, leaf);
  supervisor._schedule();
  await clock.advance(1999);
  assert.equal(supervisor.serialize().processes.length, 2);
  await clock.advance(1);
  assert.equal(supervisor.serialize().processes.length, 3);
  rows.delete(root.pid); escaped.ppid = 1;
  await supervisor.census();
  assert.equal(supervisor.serialize().processes.length, 3);
  supervisor.stopCensus();
  assert.equal(clock.timers.size, 0);
});

test('a reported pid is adopted only as a descendant of the job, and any other process under that number is never signalled', async () => {
  // Codex numbers its commands at random, so a reported number can be anyone's pid (measured 2026-12-24).
  const root = { pid: 54618, pgid: 54618, ppid: 1, birthTime: 'Mon Nov 9 09:36:57 2026' };
  const child = { pid: 55615, pgid: 55615, ppid: root.pid, birthTime: 'Mon Nov 9 09:37:46 2026' };
  const stranger = { pid: 55616, pgid: 55616, ppid: 1, birthTime: 'Mon Nov 9 09:37:46 2026' };
  const rows = new Map([root, child, stranger].map((row) => [row.pid, row])), signals = [];
  const supervisor = new ProcessSupervisor({ clock: new ManualClock(), record: { ...root, processes: [root] }, processTable: async () => new Map(rows),
    signal: (pid, sig) => { signals.push(pid); if (pid > 0) rows.delete(pid); } });
  assert.equal(await supervisor.recordDescendant(stranger.pid), false);
  assert.equal(await supervisor.recordDescendant(child.pid), true);
  assert.deepEqual(supervisor.serialize().processes.map((p) => p.pid), [root.pid, child.pid]);
  assert.equal((await supervisor.terminate({ graceMs: 0 })).gone, true);
  assert.deepEqual(signals, [-root.pid, root.pid, child.pid]);
});

test('births compare in UTC when the bridge runs in a daylight-saving zone', async (t) => {
  const zone = process.env.TZ;
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  process.env.TZ = 'America/New_York'; // Node applies this at once. 02:00 to 03:00 on 14 March 2027 does not exist there.
  assert.equal(new Date(2027, 2, 14, 12).getTimezoneOffset(), 240);
  const before = 'Sun Mar 14 02:59:59 2027', after = 'Sun Mar 14 03:00:01 2027';
  for (const [rootBorn, leftBorn, gone] of [[before, after, false], [after, before, true]]) {
    const { supervisor } = savedRoot(rootBorn, [{ pid: 990001, pgid: 990000, birthTime: leftBorn }]);
    assert.equal((await supervisor.verifyGone()).gone, gone, `root ${rootBorn}, left in its group ${leftBorn}`);
  }
});

test('real sibling process tree stays alive when the first owned tree closes', async (t) => {
  const pairs = [0, 1].map(() => {
    const clock = new ManualClock(); return { clock, supervisor: fixtureSupervisor({ clock }) };
  });
  t.after(() => {
    for (const { supervisor } of pairs) for (const row of supervisor.serialize().processes) {
      try { process.kill(row.pid, 'SIGKILL'); } catch {}
    }
  });
  for (const { supervisor } of pairs) await supervisor.spawn([process.execPath, fixture, 'root', 'ignore'], { stdio: ['pipe', 'ignore', 'ignore', 'ipc'] });
  const siblingBefore = pairs[1].supervisor.serialize();
  for (let i = 0; i < pairs.length; i++) {
    const { supervisor, clock } = pairs[i];
    const closing = supervisor.terminate();
    await until(() => [...clock.timers.values()].some((timer) => timer.at === 2000));
    await clock.advance(2000);
    await until(() => supervisor.lastSignals.some((signal) => signal.signal === 'SIGKILL'));
    await until(async () => (await supervisor.verifyGone()).gone, 'sibling fixture exit');
    await clock.advance(500);
    assert.equal((await closing).gone, true);
    if (i === 0) {
      assert.equal((await pairs[1].supervisor.verifyGone()).survivors.length, 3);
      assert.deepEqual(pairs[1].supervisor.serialize(), siblingBefore);
    }
  }
});

test('handoff quiescence includes an already pending adapter descendant lookup', async () => {
  const { deferred } = await import('./helpers.mjs');
  const scan = deferred(), root = { pid: 91001, pgid: 91001, ppid: 1, birthTime: 'root' };
  const supervisor = new ProcessSupervisor({ clock: new ManualClock(), record: { ...root, processes: [root] }, processTable: () => scan.promise });
  const pending = supervisor.recordDescendant(91234);
  let drained = false;
  const quiescent = supervisor.quiesce().then(() => { drained = true; });
  await Promise.resolve(); assert.equal(drained, false);
  scan.resolve(new Map([[root.pid, root], [91234, { pid: 91234, pgid: 91234, ppid: root.pid, birthTime: 'reported' }]]));
  await pending; await quiescent;
  assert.equal(supervisor.serialize().processes[1].pid, 91234);
});

test('pidAlive treats a foreign-owned pid as alive, not as dead', () => {
  assert.equal(pidAlive(process.pid), true);
  // pid 1 exists on every POSIX box and is root-owned, so an unprivileged probe
  // gets EPERM. Reporting that as dead is what would make the hydrate guard
  // declare a live companion child orphaned on a multi-user machine.
  assert.equal(pidAlive(1), true);
  assert.equal(pidAlive(0), false);
  assert.equal(pidAlive(-1), false);
  assert.equal(pidAlive('4242'), false);
});
