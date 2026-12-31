import '../../test/sandbox-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { SANDBOX_HOME } from '../../test/sandbox-home.mjs';
import { fakeCodexBin } from '../../test/fake-codex-app-server.mjs';
import { note, driftNote, threadItem } from '../../test/codex-wire-frames.mjs';
import { waitForResult, ManualClock, until } from '../../test/controller/helpers.mjs';
import { fixtureSupervisor } from '../../test/controller/fixture-table.mjs';
import { Controller } from '../controller/controller.mjs';
import { pidAlive } from '../controller/process-supervisor.mjs';
import { Records } from '../controller/records.mjs';
import { systemClock } from '../controller/clock.mjs';
import { inspectCodexAppServerInstallation } from '../../lib/codex-install.mjs';
import { codexAppServerContract, CODEX_PINNED_VERSION } from '../../lib/codex-app-server-contract.mjs';
import { writeCompanionChecks } from '../../lib/state.mjs';
import { getCompanionById } from '../../lib/companion-registry.mjs';
import { CodexAdapter, codexProvider } from './codex.mjs';

const treeFile = fileURLToPath(new URL('../../test/controller/process-tree.mjs', import.meta.url));
const terminal = (status = 'completed', text = 'answer', turnId = 'TURN1') => note('turn/completed', {
  threadId: 'T1', turn: { id: turnId, status, items: [threadItem('agentMessage', { id: 'answer', text, phase: 'final_answer' })] },
});

function setup(t, { fault = '', tree = false, env: extraEnv = {}, manual = false } = {}) {
  const dir = mkdtempSync(join(SANDBOX_HOME, 'codex-adapter-'));
  const bin = fakeCodexBin(dir);
  writeFileSync(join(dir, 'codex-code-mode-host'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  // Extend the shared, contract-validating fake only with fault injection and
  // durable history. Its normal request handlers and framing remain in use.
  appendFileSync(bin, `
import { existsSync, writeFileSync } from 'node:fs';
import { fork } from 'node:child_process';
let current, held, waiting;
const originalWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (line) => {
  const frame = JSON.parse(String(line));
  if (current && frame.id === current.id && frame.result) {
    if (current.method.startsWith('thread/')) {
      if (current.method === 'thread/start') writeFileSync(process.env.CODEX_TEST_HISTORY, frame.result.thread.id);
    }
    if (current.method === 'turn/start') {
      if (process.env.CODEX_TEST_TURN_EFFORT) frame.result.reasoningEffort = process.env.CODEX_TEST_TURN_EFFORT;
      if (process.env.CODEX_TEST_FAULT === 'early') out(${JSON.stringify(terminal())});
      if (['lost', 'late'].includes(process.env.CODEX_TEST_FAULT)) { held = frame; return true; }
      if (process.env.CODEX_TEST_FAULT === 'missing-id') frame.result = { turn: {} };
    }
  }
  return originalWrite(JSON.stringify(frame) + '\\n');
};
const originalHandle = handle;
handle = (msg) => {
  const fail = (message) => { trace(msg); out({ id: msg.id, error: { code: -32600, message } }); };
  if (msg.method === 'fake/release') msg = waiting;
  else if (msg.method && msg.method === process.env.CODEX_TEST_HOLD) { waiting = msg; trace({ method: 'fake/held' }); return; }
  if (msg.method === 'initialize' && process.env.CODEX_TEST_FAULT === 'startup') return fail('startup refused');
  if (msg.method === 'thread/resume' && !existsSync(process.env.CODEX_TEST_HISTORY)) return fail('no rollout found for thread id ' + msg.params.threadId);
  if (msg.method === 'turn/interrupt' && process.env.CODEX_TEST_FAULT === 'no-active') return fail('no active turn to interrupt');
  if (msg.method === 'turn/interrupt' && process.env.CODEX_TEST_FAULT === 'wrong-turn') return fail('expected active turn id TURN1 but found TURN2');
  if (msg.method === 'turn/interrupt' && process.env.CODEX_TEST_FAULT === 'late' && held) {
    trace({ method: 'fake/lateAck' }); out(held); held = null;
  }
  current = msg;
  originalHandle(msg);
  current = null;
  if (msg.method === 'turn/interrupt' && process.env.CODEX_TEST_FAULT === 'interrupt') out(${JSON.stringify(terminal('interrupted', 'partial'))});
};
if (process.argv[2] === 'app-server') {
  const row = { pid: process.pid, ppid: process.ppid, pgid: process.pid, birthTime: process.pid + ':' + performance.timeOrigin };
  if (process.env.CODEX_TEST_TREE === 'yes') {
    const worker = fork(${JSON.stringify(treeFile)}, ['root', 'ignore'], { detached: true, stdio: ['pipe', 'ignore', 'ignore', 'ipc'] });
    worker.on('message', (message) => process.send({ rows: [row, ...message.rows] }));
  } else process.send({ rows: [row] });
  process.stdin.on('end', () => { if (process.connected) process.disconnect(); });
}
`);
  const env = { ...process.env, HOME: dir, CODEX_HOME: join(dir, 'home'), CODEX_BIN: bin,
    AGENT_COMPANION_CODEX_SANDBOX_MODE: 'workspace-write', AGENT_COMPANION_CODEX_NETWORK: 'on',
    AGENT_COMPANION_CODEX_STEER_CONFIRM_MS: '5000', CODEX_FAKE_INIT_DELAY_MS: '0',
    CODEX_FAKE_HISTORY: join(dir, 'threads.json'),
    CODEX_FAKE_TRACE: join(dir, 'trace.jsonl'), CODEX_TEST_HISTORY: join(dir, 'history'),
    CODEX_TEST_FAULT: fault, CODEX_TEST_TREE: tree ? 'yes' : 'no', ...extraEnv };
  const records = new Records({ dir: join(dir, 'records'), log: () => {} });
  const clock = new ManualClock();
  const adapters = [], supervisors = [], controls = [];
  const createSupervisor = (opts) => {
    // The real supervisor and real processes; only ps is replaced by the
    // existing IPC identity fixture because the execution sandbox denies ps.
    const supervisor = fixtureSupervisor({ ...opts, clock: systemClock });
    const spawn = supervisor.spawn.bind(supervisor);
    supervisor.spawn = async (argv, options) => {
      const child = await spawn(argv, { ...options, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
      let serial = 0;
      const pending = new Map();
      createInterface({ input: child.stdout }).on('line', (line) => {
        const msg = JSON.parse(line), waiter = pending.get(msg.id);
        if (waiter) { pending.delete(msg.id); msg.error ? waiter.reject(new Error(msg.error.message)) : waiter.resolve(msg.result); }
      });
      // A job that failed, such as a start slower than the controller's deadline
      // on a loaded machine, has already stopped the fake. Nothing answers then.
      const gone = once(child, 'exit').then(() => { throw new Error('fake codex app-server exited'); });
      gone.catch(() => {});
      controls.push((method, params = {}) => Promise.race([gone, new Promise((resolve, reject) => {
        const id = 'test-' + (++serial);
        pending.set(id, { resolve, reject });
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      })]));
      return child;
    };
    supervisors.push(supervisor);
    return supervisor;
  };
  const create = () => {
    const adapter = new CodexAdapter({ env, clock, inspectInstallation: ({ env }) => inspectCodexAppServerInstallation({
      env, platform: 'linux', run: () => ({ ok: true, output: 'codex-cli ' + CODEX_PINNED_VERSION }),
    }) });
    adapters.push(adapter);
    return adapter;
  };
  const controller = new Controller({ env, records, clock: manual ? clock : systemClock, createSupervisor,
    providers: { codex: { enabled: true, ready: true, modelAllowed: () => true, create } } });
  t.after(async () => {
    const closing = [];
    for (const a of controller.live.values()) {
      controller.clock.clearTimeout(a.timer);
      closing.push(a.adapter.close());
    }
    await Promise.all(supervisors.map((s) => s.terminate({ graceMs: 0 })));
    await Promise.all(closing);
  });
  const send = (args = {}) => controller.send({ thread: 'child', companion: 'codex', cwd: dir, text: 'exact text\n  with spaces ', ...args });
  const rpc = (method, params, index = controls.length - 1) => controls[index](method, params);
  const emit = (...frames) => rpc('fake/emit', { frames });
  const wait = (id) => waitForResult(controller, { thread: records.readJob(id).thread, jobId: id, timeoutMs: 10_000 });
  const trace = () => { try { return readFileSync(env.CODEX_FAKE_TRACE, 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } };
  return { dir, env, clock, records, controller, adapters, supervisors, send, emit, rpc, wait, trace };
}

test('new conversation and cold follow-up use new processes and exactly the saved thread', async (t) => {
  const h = setup(t, { env: { AGENT_COMPANION_CODEX_MODEL: 'must-not-pin' } });
  const one = await h.send();
  assert.equal(one.acknowledged, true);
  assert.equal(one.effectiveModel, 'configured-model');
  assert.equal(one.effectiveEffort, 'high');
  assert.equal(one.selectedEffort, null);
  assert.equal(one.permissionMode, 'workspace-write');
  await h.emit(terminal());
  const first = await h.wait(one.jobId);
  assert.equal(first.outcome, 'completed');
  assert.equal(first.effectiveModel, 'configured-model');
  assert.equal(first.stopEvidence.gone, true);
  const two = await h.send({ text: 'follow up' });
  assert.notEqual(h.supervisors[0].child.pid, h.supervisors[1].child.pid);
  await h.emit(terminal());
  const second = await h.wait(two.jobId);
  assert.equal(second.nativeRefs.threadId, first.nativeRefs.threadId);
  assert.equal(second.nativeRefs.threadId, 'T1');
  assert.deepEqual(h.trace().filter((m) => ['thread/start', 'thread/resume'].includes(m.method)).map((m) => [m.method, m.params.threadId]),
    [['thread/start', undefined], ['thread/resume', 'T1']]);
  for (const m of h.trace().filter((m) => ['thread/start', 'thread/resume', 'turn/start'].includes(m.method))) {
    assert.equal(Object.hasOwn(m.params, 'model'), false);
    assert.equal(Object.hasOwn(m.params, 'config'), false);
    for (const key of ['effort', 'reasoningEffort', 'reasoning_effort']) assert.equal(Object.hasOwn(m.params, key), false);
    assert.equal(m.params.approvalPolicy, 'never');
  }
  assert.equal(h.trace().some((m) => m.method === 'model/list'), false);
  const sent = h.trace().filter((m) => m.method === 'turn/start');
  assert.equal(sent[0].params.input[0].text, 'exact text\n  with spaces ');
  assert.deepEqual(sent[0].params.sandboxPolicy, { type: 'workspaceWrite', networkAccess: true });
  assert.equal(h.records.readJob(one.jobId).terminal.effectiveEffort, 'high');
});

test('handshake opts out of exactly the pinned connection-scoped notifications', async (t) => {
  const h = setup(t); const sent = await h.send();
  const messages = h.trace();
  assert.deepEqual(messages[0].params.capabilities.optOutNotificationMethods,
    codexAppServerContract().serverNotifications.filter((n) => n.routing === 'connection').map((n) => n.method));
  assert.deepEqual(messages.slice(0, 4).map((m) => m.method), ['initialize', 'initialized', 'thread/start', 'turn/start']);
  await h.emit(terminal()); await h.wait(sent.jobId);
});

test('explicit model persists across cold resume and network-off reaches turn/start', async (t) => {
  const h = setup(t, { env: { AGENT_COMPANION_CODEX_NETWORK: 'off', AGENT_COMPANION_CODEX_APPROVAL_POLICY: 'on-request' } });
  const first = await h.send({ model: 'chosen-model' });
  await h.emit(terminal()); await h.wait(first.jobId);
  const second = await h.send({ text: 'again' });
  await h.emit(terminal());
  assert.equal((await h.wait(second.jobId)).effectiveModel, 'chosen-model');
  for (const m of h.trace().filter((m) => ['thread/start', 'thread/resume', 'turn/start'].includes(m.method))) {
    assert.equal(m.params.model, 'chosen-model');
    assert.equal(m.params.approvalPolicy, 'never');
    if (m.method === 'turn/start') assert.deepEqual(m.params.sandboxPolicy, { type: 'workspaceWrite', networkAccess: false });
  }
});

for (const fault of ['missing-id', 'lost', 'late']) test(`delivery ${fault} rejects DeliveryUnknown and never resends`, async (t) => {
  const h = setup(t, { fault, manual: true }); const sending = h.send();
  await until(() => h.trace().some((m) => m.method === 'turn/start'));
  if (fault !== 'missing-id') {
    await h.emit(note('turn/started', { threadId: 'T1', turn: { id: 'TURN1' } }), terminal());
    assert.equal(h.records.readResult(h.records.readThread('child').jobId), null);
    await h.clock.advance(60_000);
  }
  const result = await sending;
  assert.equal(result.outcome, 'delivery_unknown');
  assert.equal(h.records.readJob(result.jobId).terminal.error, 'DeliveryUnknown');
  assert.equal(h.trace().filter((m) => m.method === 'turn/start').length, 1);
  if (fault === 'late') assert.ok(h.trace().some((m) => m.method === 'fake/lateAck'));
  assert.equal(result.nativeRefs.nativeTurnId, undefined);
  assert.equal(result.stopEvidence.gone, true);
});

for (const [step, method, detail] of [
  ['Runtime startup', 'initialize', 'runtime_unavailable'],
  ['Session creation', 'thread/start', 'history_create_failed'],
  ['Session loading', 'thread/resume', 'history_unavailable'],
]) for (const answers of [true, false]) {
  test(`${step} ${answers ? 'answered after 20 seconds runs the job' : 'never answered fails after 60 seconds and removes the process'}`, async (t) => {
    const h = setup(t, { manual: true });
    if (method === 'thread/resume') { const first = await h.send(); await h.emit(terminal()); await h.wait(first.jobId); }
    h.env.CODEX_TEST_HOLD = method;
    const sending = h.send();
    await until(() => h.trace().some((m) => m.method === 'fake/held'));
    await h.clock.advance(20_000);
    if (answers) {
      h.supervisors.at(-1).child.stdin.write(JSON.stringify({ method: 'fake/release' }) + '\n');
      const sent = await sending;
      assert.equal(sent.acknowledged, true, sent.text);
      await h.emit(terminal());
      assert.equal((await h.wait(sent.jobId)).outcome, 'completed');
      return;
    }
    await h.clock.advance(39_999);
    assert.equal(h.records.readJob(h.records.readThread('child').jobId).terminal, undefined);
    await h.clock.advance(1);
    const result = await sending;
    assert.equal(result.outcome, 'failed'); assert.equal(result.detail, detail);
    assert.match(result.text, new RegExp(`^${step} timed out after 60 seconds: `));
    assert.equal(result.stopEvidence.gone, true);
    assert.equal(pidAlive(h.supervisors.at(-1).child.pid), false);
  });
}

test('a steer that Codex does not acknowledge fails after 10 seconds and leaves the turn running', async (t) => {
  const h = setup(t); const sent = await h.send();
  h.adapters[0]._write = () => {};
  const steering = assert.rejects(h.adapters[0].steer({ text: 'lost' }), { code: 'ProtocolTimeout' });
  await h.clock.advance(10_000); await steering;
  await h.emit(terminal());
  assert.equal((await h.wait(sent.jobId)).outcome, 'completed');
});

test('completion before the turn/start response is retained until observe', async (t) => {
  const h = setup(t, { fault: 'early' }); const sent = await h.send();
  const result = await h.wait(sent.jobId);
  assert.equal(result.outcome, 'completed'); assert.equal(result.text, 'answer');
  assert.equal(result.nativeRefs.turnId, 'TURN1');
});

test('turn progress reports effective model and effort without trusting the requested model', async (t) => {
  const h = setup(t); const sent = await h.send({ model: 'requested-model' });
  await h.emit(note('thread/settings/updated', { threadId: 'T1', threadSettings: { model: 'server-model', effort: 'medium' } }),
    note('model/rerouted', { threadId: 'T1', turnId: 'TURN1', fromModel: 'server-model', toModel: 'effective-model' }), terminal());
  await h.wait(sent.jobId);
  const job = h.records.readJob(sent.jobId);
  assert.equal(job.terminal.effectiveModel, 'effective-model');
  assert.equal(job.terminal.effectiveEffort, 'medium');
  assert.equal(job.progress.effectiveModel, 'effective-model');
});

test('willRetry stays progress; deltas, completed items and per-turn usage survive completion', async (t) => {
  const h = setup(t); const sent = await h.send();
  const retry = { threadId: 'T1', turnId: 'TURN1', error: { message: 'reconnecting' }, willRetry: true };
  await h.emit(note('item/agentMessage/delta', { threadId: 'T1', turnId: 'TURN1', itemId: 'answer', delta: 'part' }),
    driftNote('turn/failed', retry), note('error', retry));
  await until(() => h.records.readJob(sent.jobId).progress?.retry);
  const progress = h.records.readJob(sent.jobId).progress;
  assert.equal(progress.partialText, 'part');
  assert.equal(progress.retry.willRetry, true);
  assert.equal(progress.lastActivityAt, h.clock.now());
  assert.equal(h.records.readResult(sent.jobId), null);
  const usage = (input, output) => ({ inputTokens: input, outputTokens: output, totalTokens: input + output });
  await h.emit(note('thread/tokenUsage/updated', { threadId: 'T1', turnId: 'TURN1', tokenUsage: { total: usage(110, 25), last: usage(10, 5) } }),
    note('thread/tokenUsage/updated', { threadId: 'T1', turnId: 'TURN1', tokenUsage: { total: usage(130, 32), last: usage(20, 7) } }),
    note('item/completed', { threadId: 'T1', turnId: 'TURN1', item: threadItem('agentMessage', { id: 'answer', text: 'answer', phase: 'final_answer' }) }), terminal());
  const result = await h.wait(sent.jobId);
  assert.equal(result.outcome, 'completed'); assert.equal(result.text, 'answer');
  assert.equal(result.usage.source, 'codex-app-server');
  assert.equal(result.usage.input_tokens, 30); assert.equal(result.usage.output_tokens, 12);
  assert.equal(result.usage.total_tokens, 42);
});

// A subagent's thread as Codex 0.180.0 sends it (2026-12-31): `spent` is the total after each of its calls, 18 tokens each.
const tokens = total => ({ inputTokens: total / 18 * 11, outputTokens: total / 18 * 7, totalTokens: total });
const spent = (threadId, turnId, ...totals) => totals.map(total => note('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: tokens(total), last: tokens(18) } }));
const kid = (method, turnId, rootTurnId, threadId = 'KID') => note(method, { threadId, turn: { id: turnId, rootTurnId, status: method === 'turn/started' ? 'inProgress' : 'completed', items: [] } });
for (const [kind, frames, total, partial] of [
  ['the parent waited for, with a subagent of its own', [...spent('T1', 'TURN1', 18), kid('turn/started', 'K1', 'TURN1'), ...spent('KID', 'K1', 18, 36), kid('turn/started', 'G1', 'TURN1', 'GRANDKID'), ...spent('GRANDKID', 'G1', 18),
    kid('turn/completed', 'G1', 'TURN1', 'GRANDKID'), ...spent('KID', 'K1', 54), kid('turn/completed', 'K1', 'TURN1'), ...spent('T1', 'TURN1', 36, 54)], 126],
  ['an earlier job started', [...spent('T1', 'TURN1', 198), kid('turn/started', 'K2', 'TURN1'), ...spent('T1', 'TURN1', 216), ...spent('KID', 'K2', 108, 126), kid('turn/completed', 'K2', 'TURN1'), ...spent('T1', 'TURN1', 234)], 90],
  ['still at work when the parent ends', [...spent('T1', 'TURN1', 18), kid('turn/started', 'K1', 'TURN1'), ...spent('T1', 'TURN1', 36)], 36, true],
  ["that is none: a thread that Codex started for itself", [...spent('T1', 'TURN1', 18), kid('turn/started', 'OWN', 'OWN'), ...spent('KID', 'OWN', 18)], 18],
]) test(`Codex usage counts a subagent ${kind}`, async t => {
  const h = setup(t), { jobId } = await h.send();
  await h.emit(...frames, terminal());
  const { usage } = await h.wait(jobId);
  assert.deepEqual([usage.total_tokens, usage.input_tokens, usage.partial], [total, total / 18 * 11, partial]);
});

test('a Codex job without a model answer has no usage, not an empty one', async t => {
  const h = setup(t), { jobId } = await h.send();
  await h.emit(terminal('failed', ''));
  await h.wait(jobId);
  assert.equal('usage' in h.records.readJob(jobId).terminal, false);
});

test('Codex usage counts the calls a subagent makes across two turns of a job once', async t => {
  const h = setup(t), { jobId } = await h.send();
  await h.controller.intervene({ thread: 'child', jobId, text: 'next', from: 'caller', mode: 'queue' });
  await h.emit(...spent('T1', 'TURN1', 18), kid('turn/started', 'K1', 'TURN1'), ...spent('KID', 'K1', 18), terminal(), ...spent('KID', 'K1', 36));
  await until(() => h.trace().filter(f => f.method === 'turn/start').length === 2);
  await h.emit(...spent('T1', 'TURN2', 36), ...spent('KID', 'K1', 54), kid('turn/completed', 'K1', 'TURN1'), terminal('completed', 'answer', 'TURN2'));
  const { usage, turns } = await h.wait(jobId);
  assert.deepEqual([turns.map(turn => turn.usage.total_tokens), usage.total_tokens], [[36, 54], 90]);
});

for (const method of ['error', 'turn/failed', 'turn/completed']) test(`${method} without retry is terminal failure`, async (t) => {
  const h = setup(t); const sent = await h.send();
  const params = { threadId: 'T1', turnId: 'TURN1', error: { message: 'fatal' }, willRetry: false };
  const completed = terminal('failed', 'partial');
  completed.params.turn.error = { message: 'fatal', codexErrorInfo: null, additionalDetails: 'SECRET_RESPONSE_BODY' };
  await h.emit(method === 'turn/completed' ? completed : method === 'error' ? note(method, params) : driftNote(method, params));
  // An error waits a second for the turn's end, which Codex 0.180.0 sends 1 to 2 ms later.
  if (method === 'error') await h.clock.advance(1000);
  const result = await h.wait(sent.jobId);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.text, method === 'turn/completed' ? 'partial\n\nfatal' : 'fatal');
  assert.doesNotMatch(JSON.stringify(result), /SECRET_/);
});

test("Codex's last error ends the job at the turn's end that follows it, or when Codex is gone", async (t) => {
  const params = { threadId: 'T1', turnId: 'TURN1', error: { message: 'fatal' }, willRetry: false };
  const h = setup(t), sent = await h.send(), [adapter] = h.adapters;
  await h.emit(note('error', params));
  await h.clock.advance(999);
  // Closed now, Codex can leave the error out of its saved history.
  assert.equal(adapter.terminal, undefined);
  const completed = terminal('failed', 'partial');
  completed.params.turn.error = { message: 'fatal', codexErrorInfo: null, additionalDetails: null };
  await h.emit(completed);
  assert.equal((await h.wait(sent.jobId)).text, 'partial\n\nfatal');
  assert.equal(h.clock.timers.size, 0);

  const lost = setup(t), { jobId } = await lost.send();
  await lost.emit(note('error', params));
  lost.supervisors[0].child.kill('SIGKILL');
  const result = await lost.wait(jobId);
  assert.deepEqual([result.outcome, result.text], ['failed', 'fatal']);
});

test('interrupt uses the active turn, reports interrupted and removes the real process tree', async (t) => {
  const h = setup(t, { fault: 'interrupt', tree: true }); const sent = await h.send();
  const supervisor = h.supervisors[0];
  // Codex numbers its commands itself. The number is not a pid: the census finds the tree.
  supervisor.recordDescendant = () => assert.fail('a Codex command number was taken for a pid');
  await h.emit(note('item/started', { threadId: 'T1', turnId: 'TURN1', item: threadItem('commandExecution', { id: 'cmd', command: 'fixture command', processId: '55015' }) }));
  await until(() => h.records.readJob(sent.jobId).progress?.activeCommand);
  assert.equal(h.records.readJob(sent.jobId).progress.activeCommand, 'fixture command');
  await h.emit(note('item/commandExecution/terminalInteraction', { threadId: 'T1', turnId: 'TURN1', itemId: 'cmd', processId: '55015', stdin: '' }));
  const result = await h.controller.cancel({ thread: 'child', jobId: sent.jobId });
  assert.equal(result.outcome, 'interrupted'); assert.equal(result.cause, 'owner_stop');
  assert.equal(result.stopEvidence.gone, true);
  assert.equal(supervisor.serialize().processes.length, 4);
  assert.ok(result.stopEvidence.signals.some((s) => s.signal === 'SIGKILL'));
  assert.deepEqual(h.trace().find((m) => m.method === 'turn/interrupt').params, { threadId: 'T1', turnId: 'TURN1' });
});

test('a control request to an exited fake rejects, so a job that failed to start cannot stall a test', async (t) => {
  const h = setup(t); const sent = await h.send();
  await h.emit(terminal());
  await h.wait(sent.jobId);
  await assert.rejects(h.emit(terminal()), { message: 'fake codex app-server exited' });
});

test('interrupt accepts no-active-turn but propagates an active-turn mismatch', async (t) => {
  for (const fault of ['no-active', 'wrong-turn']) {
    const h = setup(t, { fault }); const sent = await h.send();
    if (fault === 'no-active') await h.adapters[0].interrupt();
    else await assert.rejects(h.adapters[0].interrupt(), /expected active turn id/);
    await h.emit(terminal()); await h.wait(sent.jobId);
  }
});

test('start failure becomes failed runtime_unavailable with cleanup', async (t) => {
  const h = setup(t, { fault: 'startup' }); const result = await h.send();
  assert.equal(result.outcome, 'failed'); assert.equal(result.detail, 'runtime_unavailable');
  assert.equal(result.stopEvidence.gone, true);
  assert.equal(h.trace().some((m) => m.method === 'thread/start'), false);
});

test('unknown history fails HistoryUnavailable without starting a replacement', async (t) => {
  const h = setup(t);
  const first = await h.send();
  await h.emit(terminal());
  await h.wait(first.jobId);
  rmSync(h.env.CODEX_TEST_HISTORY);
  const offset = h.trace().length;
  const result = await h.send();
  assert.equal(result.outcome, 'failed'); assert.equal(result.detail, 'history_unavailable');
  assert.equal(h.records.readJob(result.jobId).terminal.error, 'HistoryUnavailable');
  assert.deepEqual(h.trace().slice(offset).filter((m) => m.method.startsWith('thread/')).map((m) => [m.method, m.params.threadId]), [['thread/resume', 'T1']]);
});

test('transport death before terminal rejects ProviderLost and preserves partial text', async (t) => {
  const h = setup(t); const sent = await h.send();
  await h.emit(note('item/agentMessage/delta', { threadId: 'T1', turnId: 'TURN1', itemId: 'answer', delta: 'partial' }));
  h.supervisors[0].child.stdin.write(JSON.stringify({ method: 'fake/die' }) + '\n');
  const result = await h.wait(sent.jobId);
  assert.equal(result.outcome, 'failed'); assert.match(result.text, /^partial\n\napp-server (stdout ended|exited:)/);
  assert.equal(h.records.readJob(sent.jobId).terminal.error, 'ProviderLost');
  assert.equal(result.stopEvidence.gone, true);
});

test('steer distinguishes acknowledgement from a matching userMessage in the confirmation window', async (t) => {
  const h = setup(t); const sent = await h.send();
  const steering = h.adapters[0].steer({ text: 'change direction' });
  await until(() => h.trace().some((m) => m.method === 'turn/steer'));
  await h.emit(note('item/completed', { threadId: 'T1', turnId: 'TURN1', item: threadItem('userMessage', { id: 'steer', content: [{ type: 'text', text: 'change direction' }] }) }));
  assert.equal((await steering).confirmed, true);
  assert.deepEqual(h.trace().find((m) => m.method === 'turn/steer').params, {
    threadId: 'T1', expectedTurnId: 'TURN1', input: [{ type: 'text', text: 'change direction' }],
  });
  const unconfirmed = h.adapters[0].steer({ text: 'another instruction' });
  await until(() => [...h.clock.timers.values()].some((timer) => timer.at === h.clock.time + 5000));
  await h.emit(note('item/completed', { threadId: 'T1', turnId: 'TURN1', item: threadItem('userMessage', { id: 'opening', content: [{ type: 'text', text: 'opening message' }] }) }));
  await h.clock.advance(5000);
  assert.equal((await unconfirmed).confirmed, false);
  await h.emit(terminal()); await h.wait(sent.jobId);
});

test('provider entry uses cached readiness, validates models and creates independent adapters without spawning', () => {
  writeCompanionChecks({ codex: { ready: false } });
  const provider = codexProvider({ env: { CODEX_BIN: '/nonexistent/codex' } });
  assert.equal(provider.enabled, true); assert.equal(provider.ready, false);
  writeCompanionChecks({ codex: { ready: true } });
  assert.equal(provider.ready, true);
  assert.equal(provider.modelAllowed('chosen-model'), true); assert.equal(provider.modelAllowed('two models'), false);
  assert.notEqual(provider.create(), provider.create());
  const { capabilities } = provider.create();
  assert.deepEqual(capabilities, { followUp: true, modelSelection: true, loadsHistory: true,
    interventions: getCompanionById('codex').capabilities.interventions });
  assert.equal(capabilities.interventions, getCompanionById('codex').capabilities.interventions);
});


test('delivery metadata refreshes reported effort without inventing a selected override', async (t) => {
  const h = setup(t, { env: { CODEX_TEST_TURN_EFFORT: 'medium' } });
  const sent = await h.send();
  assert.equal(sent.effectiveEffort, 'medium');
  assert.equal(sent.selectedEffort, null);
  await h.emit(terminal());
  assert.equal((await h.wait(sent.jobId)).effectiveEffort, 'medium');
});

test('effort config is applied on start and cold resume, with paginated validation of the response model', async (t) => {
  const h = setup(t);
  const first = await h.send({ effort: 'low' });
  assert.equal(first.acknowledged, true);
  assert.equal(first.effectiveEffort, 'low');
  await h.emit(terminal());
  assert.equal((await h.wait(first.jobId)).effectiveEffort, 'low');
  const next = await h.send({ text: 'follow-up', effort: 'medium' });
  assert.equal(next.effectiveEffort, 'medium');
  await h.emit(terminal());
  assert.equal((await h.wait(next.jobId)).effectiveEffort, 'medium');
  const frames = h.trace();
  assert.deepEqual(frames.filter((m) => ['thread/start', 'thread/resume'].includes(m.method)).map((m) => [m.method, m.params.config]), [
    ['thread/start', { model_reasoning_effort: 'low' }], ['thread/resume', { model_reasoning_effort: 'medium' }],
  ]);
  assert.deepEqual(frames.filter((m) => m.method === 'model/list').map((m) => m.params), [
    { includeHidden: true }, { includeHidden: true, cursor: '1' },
    { includeHidden: true }, { includeHidden: true, cursor: '1' },
  ]);
  assert.deepEqual(frames.slice(0, 6).map((m) => m.method), ['initialize', 'initialized', 'model/list', 'model/list', 'thread/start', 'turn/start']);
  for (const frame of frames.filter((m) => m.method === 'turn/start')) {
    assert.equal(Object.hasOwn(frame.params, 'effort'), false);
    assert.equal(Object.hasOwn(frame.params, 'config'), false);
  }
});

for (const [label, env, effort, code, message] of [
  ['unknown level', {}, 'bogus', 'EFFORT_NOT_ALLOWED', /configured-model.*Use one of: low, medium, high, xhigh, max/],
  ['model-specific level', {}, 'ultra', 'EFFORT_NOT_ALLOWED', /configured-model.*Use one of: low, medium, high, xhigh, max/],
  ['ignored config', { CODEX_FAKE_IGNORE_EFFORT: '1' }, 'low', 'CAPABILITY_UNAVAILABLE', /did not apply effort "low".*"high"/],
]) test(`effort refusal before delivery: ${label}`, async (t) => {
  const h = setup(t, { env });
  const refused = await h.send({ effort });
  assert.equal(refused.outcome, 'failed');
  assert.equal(refused.detail, code);
  assert.match(refused.text, message);
  assert.equal(h.trace().some((m) => m.method === 'turn/start'), false);
  assert.equal(h.records.readThread('child').historyId, null);
  assert.equal(h.records.readThread('child').effortOverride, undefined);
  assert.equal(refused.stopEvidence.gone, true);
});

test('effort validation follows an explicitly selected response model, not the catalog default', async (t) => {
  const h = setup(t);
  const sent = await h.send({ model: 'catalog-model', effort: 'ultra' });
  assert.equal(sent.acknowledged, true);
  assert.equal(sent.effectiveModel, 'catalog-model');
  assert.equal(sent.effectiveEffort, 'ultra');
  await h.emit(terminal());
  await h.wait(sent.jobId);
});

test('fake saves resume effort without a turn and thread/read observes it without loading', async (t) => {
  const h = setup(t);
  const start = async () => {
    const adapter = h.controller.providers.codex.create();
    await adapter.start({ cwd: h.dir, supervisor: h.controller.createSupervisor({ onRecord: () => {} }) });
    return adapter;
  };
  const first = await start();
  await h.rpc('thread/start', {});
  await first.close();
  const second = await start();
  await h.rpc('thread/resume', { threadId: 'T1', config: { model_reasoning_effort: 'low' } });
  await second.close();
  const third = await start();
  const saved = readFileSync(h.env.CODEX_FAKE_HISTORY, 'utf8');
  await assert.rejects(h.rpc('thread/read', {}), /threadId/);
  const read = await h.rpc('thread/read', { threadId: 'T1' });
  assert.equal(read.thread.model, 'configured-model');
  assert.equal(read.thread.reasoningEffort, 'low');
  assert.equal(read.thread.status.type, 'notLoaded');
  assert.deepEqual((await h.rpc('thread/loaded/list')).data, []);
  assert.equal(readFileSync(h.env.CODEX_FAKE_HISTORY, 'utf8'), saved);
  assert.equal((await h.rpc('thread/resume', { threadId: 'T1' })).reasoningEffort, 'low');
  assert.equal(h.trace().some((frame) => frame.method === 'turn/start'), false);
  await third.close();
});

for (const model of [undefined, 'configured-model']) {
  test(`refused resume preserves provider effort: ${model ?? 'saved thread model'}`, async (t) => {
    const h = setup(t, { env: { CODEX_FAKE_MODEL: model ? 'catalog-model' : 'configured-model' } });
    const first = await h.send();
    assert.equal(first.effectiveEffort, 'high');
    await h.emit(terminal()); await h.wait(first.jobId);
    const saved = readFileSync(h.env.CODEX_FAKE_HISTORY, 'utf8');
    // Config now differs from the saved thread; the read must use the latter.
    h.env.CODEX_FAKE_MODEL = 'catalog-model';
    const offset = h.trace().length;
    const refused = await h.send({ effort: 'ultra', ...(model === undefined ? {} : { model }) });
    assert.equal(refused.detail, 'EFFORT_NOT_ALLOWED');
    assert.match(refused.text, new RegExp(model ?? 'configured-model'));
    const frames = h.trace().slice(offset);
    const nextOffset = h.trace().length;
    const next = await h.send({ text: 'plain follow-up' });
    assert.equal(next.effectiveEffort, 'high', 'refused level must not persist in the provider');
    assert.equal(next.selectedEffort, null);
    await h.emit(terminal()); await h.wait(next.jobId);
    assert.deepEqual(frames.map((frame) => frame.method), [
      'initialize', 'initialized', 'model/list', 'model/list', ...(model === undefined ? ['thread/read'] : []),
    ]);
    if (model === undefined) {
      assert.deepEqual(frames.at(-1).params, { threadId: 'T1' });
      assert.equal(readFileSync(h.env.CODEX_FAKE_HISTORY, 'utf8'), saved);
    }
    const plain = h.trace().slice(nextOffset).find((frame) => frame.method === 'thread/resume');
    assert.equal(Object.hasOwn(plain.params, 'config'), false);
    t.diagnostic('Refused resume frames (' + (model ?? 'saved thread model') + '): ' + frames.map((frame) => frame.method).join(' -> '));
  });
}

test('resume validates an explicit model before config and still rejects ignored effort', async (t) => {
  const h = setup(t);
  const first = await h.send();
  await h.emit(terminal()); await h.wait(first.jobId);
  const offset = h.trace().length;
  const accepted = await h.send({ model: 'catalog-model', effort: 'ultra' });
  assert.equal(accepted.acknowledged, true);
  assert.equal(accepted.effectiveModel, 'catalog-model');
  assert.equal(accepted.effectiveEffort, 'ultra');
  assert.equal(h.trace().slice(offset).some((frame) => frame.method === 'thread/read'), false);
  await h.emit(terminal()); await h.wait(accepted.jobId);
  const saved = readFileSync(h.env.CODEX_FAKE_HISTORY, 'utf8');
  h.env.CODEX_FAKE_IGNORE_EFFORT = '1';
  const refusalOffset = h.trace().length;
  const ignored = await h.send({ effort: 'low' });
  assert.equal(ignored.detail, 'CAPABILITY_UNAVAILABLE');
  assert.match(ignored.text, /did not apply effort "low".*"ultra"/);
  assert.equal(h.trace().slice(refusalOffset).some((frame) => frame.method === 'turn/start'), false);
  assert.equal(readFileSync(h.env.CODEX_FAKE_HISTORY, 'utf8'), saved);
});

test('unlisted Codex model confirms effort on start and reads saved model before resume', async t => {
  const h = setup(t, { env: { CODEX_FAKE_MODELS: '[]', CODEX_FAKE_MODEL: 'gpt-oss:20b' } });
  const first = await h.send({ effort: 'low' });
  assert.equal(first.acknowledged, true); assert.equal(first.effectiveEffort, 'low');
  await h.emit(terminal()); await h.wait(first.jobId);
  const offset = h.trace().length;
  const second = await h.send({ text: 'follow-up', effort: 'high' });
  assert.equal(second.acknowledged, true); assert.equal(second.effectiveEffort, 'high');
  const methods = h.trace().slice(offset).map(f => f.method);
  assert.ok(methods.indexOf('thread/read') < methods.indexOf('thread/resume'));
  await h.emit(terminal()); await h.wait(second.jobId);
  h.env.CODEX_FAKE_IGNORE_EFFORT = '1';
  const refused = await h.send({ effort: 'low' });
  assert.equal(refused.detail, 'CAPABILITY_UNAVAILABLE');
});

test('unlisted Codex model lets backend reject vocabulary and relays its message', async t => {
  const h = setup(t, { env: { CODEX_FAKE_MODELS: '[]', CODEX_FAKE_MODEL: 'gpt-oss:20b' } });
  const sent = await h.send({ effort: 'bogus' });
  assert.equal(sent.acknowledged, true);
  await h.emit(note('error', { threadId: 'T1', turnId: 'TURN1', willRetry: false, error: { message: 'invalid reasoning value: bogus' } }));
  await h.clock.advance(1000);
  const result = await h.wait(sent.jobId);
  assert.equal(result.outcome, 'failed'); assert.equal(result.text, 'invalid reasoning value: bogus');
});

test('thread start and resume expose the native rollout path', async () => {
  for (const historyId of [null, 'thread']) {
    const adapter = new CodexAdapter();
    adapter.sandbox = { mode: 'workspace-write' };
    adapter._call = async method => {
      assert.equal(method, historyId ? 'thread/resume' : 'thread/start');
      return { thread: { id: 'thread', path: '/tmp/native-rollout.jsonl' } };
    };
    const history = await adapter.openHistory({ historyId });
    assert.equal(history.nativeRefs.transcriptPath, '/tmp/native-rollout.jsonl');
  }
});

for (const mode of ['queue', 'interrupt']) test(`${mode} continues with a distinct turn on the same live thread`, async t => {
  const h = setup(t, { fault: mode === 'interrupt' ? 'interrupt' : '' });
  const { jobId } = await h.send();
  await h.emit(note('item/agentMessage/delta', { threadId: 'T1', turnId: 'TURN1', itemId: 'answer', delta: 'old partial' }));
  await h.controller.intervene({ jobId, from: 'user', mode, text: 'ONLY-NEW-C' });
  if (mode === 'queue') {
    assert.equal(h.trace().filter(f => f.method === 'turn/start').length, 1);
    await h.emit(terminal('completed', 'first answer'));
  }
  await until(() => h.trace().filter(f => f.method === 'turn/start').length === 2);
  await h.emit(terminal('completed', 'new answer', 'TURN2'));
  const result = await h.wait(jobId);
  assert.deepEqual(result.nativeTurnIds, ['TURN1', 'TURN2']);
  assert.equal(result.turns[0].outcome, mode === 'interrupt' ? 'interrupted' : 'completed');
  assert.equal(result.turns[1].text, 'new answer');
  assert.equal(result.interventions[0].state, 'answered');
  assert.doesNotMatch(result.text, /old partial|\n\npartial/);
  const starts = h.trace().filter(f => f.method === 'turn/start');
  assert.equal(starts[0].params.threadId, starts[1].params.threadId);
  assert.deepEqual(starts[1].params.input, [{ type: 'text', text: 'ONLY-NEW-C' }]);
  assert.equal(h.supervisors.length, 1);
});

test('controller steer belongs to the active native turn and cannot create a second answer', async t => {
  const h = setup(t), { jobId } = await h.send();
  const reply = h.controller.intervene({ thread: 'child', jobId, text: 'STEER-B', from: 'caller', mode: 'steer' });
  await until(() => h.trace().some(f => f.method === 'turn/steer'));
  // Completion may arrive before the steer confirmation promise is settled.
  await h.emit(note('item/completed', { threadId: 'T1', turnId: 'TURN1',
    item: threadItem('userMessage', { id: 'input-b', content: [{ type: 'text', text: 'STEER-B' }] }) }), terminal());
  assert.equal((await reply).ok, true);
  const result = await h.wait(jobId);
  assert.equal(result.turns.length, 1);
  assert.deepEqual(result.turns[0].messages, [jobId, result.interventions[0].id]);
  assert.equal(result.interventions[0].state, 'answered');
});
