import '../sandbox-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, readdirSync, symlinkSync, realpathSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { diskSnapshot as disk } from './helpers.mjs';
import { Controller } from '../../bridge-server/controller/controller.mjs';
import { delay } from '../../bridge-server/controller/clock.mjs';
import { ProcessSupervisor } from '../../bridge-server/controller/process-supervisor.mjs';
import { Records } from '../../bridge-server/controller/records.mjs';
import { cleanupJob } from '../../scripts/cleanup-watcher.mjs';
import { setupController as setup, fakeAdapter, deferred, until } from './helpers.mjs';

const calls = (adapter, method) => adapter.calls.filter(([name]) => name === method);

for (const failed of [false, true]) test(`Antigravity end_turn with ${failed ? 'a final upstream error' : 'two retries followed by an answer'}`, async () => {
  const h = setup({ companion: 'antigravity', ack: { acknowledged: true, nativeTurnId: null } });
  const conversations = join(h.dir, 'antigravity-cli/conversations');
  h.controller.env.GEMINI_HOME = h.dir;
  mkdirSync(conversations, { recursive: true });
  const db = new DatabaseSync(join(conversations, 'native-history.db'));
  db.exec(readFileSync(new URL('./antigravity.sql', import.meta.url), 'utf8'));
  if (failed) db.exec('DELETE FROM steps WHERE idx IN (16,17)');
  db.close();
  h.clock.wall = 1800000013123;
  const { jobId } = await h.send();
  // The success case is already followed by a later job's failed prompt.
  h.clock.wall = failed ? 1800000018123 : 1800000016123;
  const text = failed ? 'Agent job terminated due to error.\nINVALID_ARGUMENT (code 400): Unable to process input image.' : 'Recovered.';
  const result = await h.finish(jobId, { outcome: 'completed', text, stopReason: 'end_turn' });
  assert.equal(result.outcome, failed ? 'failed' : 'completed');
  assert.equal(result.cause, failed ? 'companion_error' : 'native_complete');
  assert.equal(result.turns.at(-1).outcome, result.outcome);
  assert.equal(result.text, text);
  assert.deepEqual(result.workSummary.errors.map(e => e.type), failed ? ['UNAVAILABLE', 'UNAVAILABLE', 'INVALID_ARGUMENT'] : ['UNAVAILABLE', 'UNAVAILABLE']);
  assert.deepEqual(result.workSummary.commands, []);
  if (failed) assert.equal(result.detail, 'INVALID_ARGUMENT');
});

for (const [method, detail] of [['start', 'runtime_unavailable'], ['openHistory', 'history_create_failed'], ['deliver', 'delivery_unknown']]) {
  test(`wrapped ${method} failure relays the innermost message only, on one bounded line`, async () => {
    const h = setup(), create = h.controller.providers.fake.create;
    const message = '  provider refused\n\t' + 'x'.repeat(600);
    const inner = Object.assign(new Error(message), { data: { headers: 'SECRET_HEADER' }, response: 'SECRET_BODY' });
    const wrapped = Object.assign(new Error('wrapper', { cause: new Error('middle', { cause: inner }) }), { code: 'HistoryUnavailable' });
    h.controller.providers.fake.create = () => {
      const adapter = create(); adapter[method] = async () => { throw wrapped; }; return adapter;
    };
    const result = await h.send();
    assert.equal(result.detail, detail);
    assert.match(result.text, /^provider refused x+…$/);
    assert.equal(result.text.length, 500);
    assert.doesNotMatch(JSON.stringify(result), /SECRET_|wrapper|middle/);
  });
}

test('a missing-model explanation reaches the result without changing the history failure code', async () => {
  const adapter = fakeAdapter();
  const message = 'OpenCode has no default model. Pass model on the send or save a default with agent-companion defaults opencode model=provider/model.';
  adapter.openHistory = () => { throw Object.assign(new Error('HistoryUnavailable', { cause: new Error(message) }), { code: 'HistoryUnavailable' }); };
  const result = await setup({ adapter }).send();
  assert.deepEqual([result.outcome, result.cause, result.detail, result.text], ['failed', 'companion_error', 'history_create_failed', message]);
});

const startSteps = [
  ['Runtime startup', 'start', 'runtime_unavailable'],
  ['Session creation', 'openHistory', 'history_create_failed'],
  ['Session loading', 'openHistory', 'history_unavailable'],
  ['Message delivery', 'deliver', 'delivery_unknown'],
];
for (const [step, method, detail] of startSteps) test(`${step} that takes 20 seconds does not fail the job`, async () => {
  const adapter = fakeAdapter(), h = setup({ adapter });
  if (detail === 'history_unavailable') await h.finish((await h.send()).jobId);
  const answer = adapter[method].bind(adapter);
  adapter[method] = async args => { await delay(h.clock, 20_000); return answer(args); };
  const pending = h.send();
  await h.clock.advance(20_000);
  const sent = await pending;
  assert.equal(sent.acknowledged, true);
  assert.equal((await h.finish(sent.jobId)).outcome, 'completed');
});

for (const [step, method, detail] of startSteps) test(`${step} timeout names the step and limit before the first turn`, async () => {
  const adapter = fakeAdapter();
  const h = setup({ adapter });
  if (detail === 'history_unavailable') await h.finish((await h.send()).jobId);
  adapter[method] = () => new Promise(() => {});
  const pending = h.send();
  await h.clock.advance(59_999);
  assert.equal(h.records.readJob(h.records.readThread('child').jobId).terminal, undefined);
  await h.clock.advance(1);
  const result = await pending;
  assert.equal(result.detail, detail);
  assert.equal(result.cause, 'companion_error');
  assert.equal(result.outcome, method === 'deliver' ? 'delivery_unknown' : 'failed');
  assert.equal(result.text, step + " timed out after 60 seconds: the companion's CLI did not answer. Start that CLI in a terminal to see what it is waiting for.");
});

test('a session creation refusal reports the underlying explanation or an unknown cause', async () => {
  for (const [cause, expected] of [
    [new Error('Session storage is full. Free disk space and retry.'), 'Session storage is full. Free disk space and retry.'],
    [new Error(), 'Session creation failed for an unknown reason. Check the companion CLI for details.'],
  ]) {
    const adapter = fakeAdapter();
    adapter.openHistory = () => { throw Object.assign(new Error('HistoryUnavailable', { cause }), { code: 'HistoryUnavailable' }); };
    const result = await setup({ adapter }).send();
    assert.equal(result.detail, 'history_create_failed');
    assert.equal(result.text, expected);
  }
});

test('duplicate send reattaches once; different text or model on a busy conversation is refused', async () => {
  const h = setup();
  const [one, two] = await Promise.all([h.send({ model: 'a' }), h.send({ model: 'a' })]);
  assert.equal(one.jobId, two.jobId);
  assert.equal((await h.send({ model: 'a' })).jobId, one.jobId);
  assert.equal(h.adapters.length, 1);
  assert.deepEqual(calls(h.adapters[0], 'deliver').map(([, args]) => args.text), ['verbatim text\nwith context']);
  await assert.rejects(h.send({ text: 'different' }), { code: 'thread_busy' });
  await assert.rejects(h.send({ model: 'b' }), { code: 'thread_busy' });
  assert.equal((await h.finish(one.jobId)).outcome, 'completed');
});

test('lost acknowledgement becomes delivery_unknown with no resend', async () => {
  const h = setup({ lostAck: true });
  const first = h.send(), duplicate = h.send();
  await h.clock.flush();
  await h.clock.advance(60_000);
  const [result, again] = await Promise.all([first, duplicate]);
  assert.equal(result.outcome, 'delivery_unknown');
  assert.equal(result.jobId, again.jobId);
  assert.equal(calls(h.adapters[0], 'deliver').length, 1);
  assert.equal(calls(h.adapters[0], 'observe').length, 0);
  assert.equal(h.supervisors[0].terminated, 1);
  assert.equal((await h.done(result.jobId)).outcome, 'delivery_unknown');
});

test('a queued message that a running companion does not acknowledge fails after 10 seconds', async () => {
  const h = setup({ capabilities: { interventions: { default: 'queue', queue: 'bridge' } } });
  const { jobId } = await h.send();
  await h.controller.intervene({ jobId, thread: 'child', from: 'caller', text: 'next' });
  h.adapters[0].deliver = () => new Promise(() => {});
  h.adapters[0].terminal.resolve({ outcome: 'completed', text: 'answer' });
  await h.clock.advance(9_999);
  assert.equal(h.records.readResult(jobId), null);
  await h.clock.advance(1);
  assert.equal((await h.done(jobId)).outcome, 'delivery_unknown');
});

test('a job without pending calls survives six hours and ends on native completion', async () => {
  const h = setup(), { jobId } = await h.send();
  await h.clock.advance(6 * 60 * 60_000);
  assert.equal(h.controller.status({ jobId }).state, 'running');
  assert.equal((await h.finish(jobId)).cause, 'native_complete');
  for (const kind of ['attachments', 'stops']) assert.equal(existsSync(join(h.dir, kind)), false);
});

test('missed terminal event stays open until cancelled and preserves partial text', async () => {
  const h = setup();
  const sent = await h.send();
  h.adapters[0].progress({ lastActivityAt: h.clock.now(), partialText: 'partial answer', retry: { attempt: 2 } });
  await h.clock.advance(3_600_000);
  assert.equal(h.records.readResult(sent.jobId), null);
  const result = await h.controller.cancel({ thread: 'child', jobId: sent.jobId });
  assert.equal(result.outcome, 'stopped');
  assert.equal(result.cause, 'owner_stop');
  assert.equal(result.text, 'partial answer');
  assert.equal(result.stopEvidence.gone, true);
  assert.equal('detectionDelayMs' in result.stopEvidence, false);
});

test('status-only second bridge writes nothing, renews nothing and refuses overlapping job', async () => {
  const h = setup(); const sent = await h.send();
  const observer = new Controller({ records: new Records({ dir: h.dir }), providers: h.controller.providers, clock: h.clock });
  const before = disk(h.dir);
  const allFiles = disk();
  for (let i = 0; i < 5; i++) {
    assert.equal(observer.status({ jobId: sent.jobId }).state, 'job_not_controlled');
    h.controller.status({ thread: 'child' });
  }
  assert.deepEqual(disk(h.dir), before);
  assert.deepEqual(disk(), allFiles);
  assert.equal(observer.live.size, 0);
  assert.equal(h.controller.live.size, 1);
  assert.equal(calls(h.adapters[0], 'deliver').length, 1);
  await assert.rejects(observer.send({ thread: 'child', companion: 'fake', cwd: h.dir, text: 'new' }), { code: 'previous_job_unverified' });
  assert.deepEqual(disk(h.dir), before);
  assert.equal((await h.finish(sent.jobId)).cause, 'native_complete');
});

test('aborting a pending wait returns running status and a later wait receives native completion', async () => {
  const h = setup(), { jobId } = await h.send();
  const args = { thread: 'child', jobId };
  const abort = new AbortController();
  const waiting = h.controller.wait({ ...args, signal: abort.signal });
  abort.abort();
  assert.equal((await waiting).state, 'running');
  const later = h.controller.wait(args);
  h.adapters[0].terminal.resolve({ outcome: 'completed', text: 'answer' });
  assert.equal((await later).text, 'answer');
  assert.equal(h.records.readResult(jobId).cause, 'native_complete');
});

test('aborting a send during startup leaves native delivery running', async () => {
  const h = setup(), abort = new AbortController();
  const sent = h.send({ signal: abort.signal });
  abort.abort();
  const { jobId } = await sent;
  assert.equal(calls(h.adapters[0], 'deliver').length, 1);
  assert.equal((await h.finish(jobId)).cause, 'native_complete');
});

test('startup crash becomes failed runtime_unavailable and cleans up', async () => {
  const h = setup({ startCrash: true });
  const result = await h.send();
  assert.equal(result.outcome, 'failed'); assert.equal(result.detail, 'runtime_unavailable');
  assert.equal(h.supervisors[0].terminated, 1);
  assert.equal(calls(h.adapters[0], 'deliver').length, 0);
});

test('native completion racing stop keeps completed and publishes one immutable result', async () => {
  const h = setup({ racingComplete: true }); const sent = await h.send();
  const result = await h.controller.cancel({ thread: 'child', jobId: sent.jobId });
  assert.equal(result.outcome, 'completed'); assert.equal(result.cause, 'native_complete');
  assert.equal(result.text, 'native answer'); assert.deepEqual(result.usage, { tokens: 7 });
  const bytes = readFileSync(h.records.path('results', sent.jobId), 'utf8');
  assert.deepEqual(await h.controller.cancel({ thread: 'child', jobId: sent.jobId }), result);
  assert.equal(readFileSync(h.records.path('results', sent.jobId), 'utf8'), bytes);
  assert.equal(readdirSync(join(h.dir, 'results')).length, 1);
});

test('two same-provider jobs: closing one leaves the other untouched', async () => {
  const h = setup(); const one = await h.send(); const two = await h.send({ thread: 'sibling' });
  const siblingBefore = h.records.readJob(two.jobId);
  await h.controller.cancel({ thread: 'child', jobId: one.jobId });
  assert.equal(h.supervisors[1].terminated, 0);
  assert.deepEqual(h.records.readJob(two.jobId), siblingBefore);
  await h.finish(two.jobId, undefined, h.adapters[1]);
});

test('retry progress stays nonterminal and fresh activity is persisted as provider activity', async () => {
  const h = setup(); const sent = await h.send(); await h.clock.advance(5000);
  h.adapters[0].progress({ lastActivityAt: h.clock.now(), retry: { willRetry: true, attempt: 2, cause: 'reconnect' }, activeCommand: 'fake-command', partialText: 'recovering' });
  const status = h.controller.status({ jobId: sent.jobId });
  assert.equal(h.records.readJob(sent.jobId).terminal, undefined);
  assert.equal(status.result, null);
  assert.equal(status.job.progress.lastActivityAt, h.clock.now());
  assert.equal((await h.finish(sent.jobId, { outcome: 'completed', text: 'recovered' })).text, 'recovered');
});

test('a job stopped while its companion asks a refused call again lists that refusal once', async () => {
  // Codex, whose message only counts the attempts, OpenCode and Grok, and Claude, which names only the class.
  const refusals = [[{ willRetry: true, message: 'Reconnecting... 1/5', additionalDetails: 'no capacity' }, 'no capacity'],
    [{ attempt: 2, error: { type: 'api', message: 'no capacity' } }, 'no capacity'], [{ attempt: 2, error: 'server_error' }, 'server_error']];
  const passed = [[null, null], [undefined, null]];
  for (const [retry, message] of [...refusals, ...passed]) for (const by of ['lead', 'user']) for (const outcome of ['stopped', 'interrupted']) {
    // The turn that the stop cuts off reports no retry any more, and its end before the controller's limit or not at all.
    const h = setup({ interrupt() {
      adapter.progress({ retry: null });
      if (outcome === 'interrupted') adapter.terminal.resolve({ outcome, text: '' });
    } });
    const { jobId } = await h.send(), [adapter] = h.adapters;
    if (!message) adapter.progress({ retry: refusals[0][0] });
    adapter.progress({ retry });
    if (by === 'lead') await h.controller.cancel({ thread: 'child', jobId });
    else {
      const inbox = h.records.inboxPath(jobId);
      mkdirSync(inbox, { recursive: true });
      writeFileSync(join(inbox, 'stop.json'), JSON.stringify({ requestId: 'stop', jobId, mode: 'cancel', at: 1 }));
      await h.clock.advance(1000);
    }
    const result = await h.done(jobId);
    assert.deepEqual([result.outcome, result.cause, result.text], [outcome, by === 'lead' ? 'owner_stop' : 'user_cancel', '']);
    assert.deepEqual(result.workSummary.errors, message ? [{ type: 'retrying', message }] : []);
  }
});

test('a job that failed after its retries lists no retry beside the failure', async () => {
  const h = setup(), { jobId } = await h.send();
  h.adapters[0].progress({ retry: { attempt: 2, error: { message: 'no capacity' } } });
  const result = await h.finish(jobId, { outcome: 'failed', error: 'no capacity', unsavedError: { type: 'api', message: 'no capacity' } });
  assert.deepEqual([result.outcome, result.workSummary.errors], ['failed', [{ type: 'api', message: 'no capacity' }]]);
});

test('cold follow-up loads saved history, retains explicit model and omits inherited model keys', async () => {
  const h = setup(); const first = await h.send();
  assert.equal(Object.hasOwn(calls(h.adapters[0], 'start')[0][1], 'model'), false);
  assert.equal(Object.hasOwn(calls(h.adapters[0], 'openHistory')[0][1], 'model'), false);
  await h.finish(first.jobId);
  const second = await h.send({ text: 'second', model: 'a' });
  assert.deepEqual(calls(h.adapters[1], 'openHistory')[0][1], { historyId: 'native-history', model: 'a' });
  await h.finish(second.jobId, undefined, h.adapters[1]);
  const third = await h.send({ text: 'third' });
  assert.equal(calls(h.adapters[2], 'start')[0][1].model, 'a');
  assert.equal(third.generation, 3);
  await h.finish(third.jobId, undefined, h.adapters[2]);
});

test('start receives null for fresh history and the saved id before cold resume', async () => {
  const h = setup();
  const first = await h.send();
  const fresh = calls(h.adapters[0], 'start')[0][1].historyId;
  await h.finish(first.jobId);
  const second = await h.send({ text: 'follow-up' });
  const resumed = calls(h.adapters[1], 'start')[0][1].historyId;
  await h.finish(second.jobId, undefined, h.adapters[1]);
  assert.equal(fresh, null);
  assert.equal(resumed, 'native-history');
});

test('unqualified follow-up and history failure never create replacement conversations', async () => {
  const h = setup({ capabilities: { loadsHistory: false } }); const first = await h.send(); await h.finish(first.jobId);
  await assert.rejects(h.send({ text: 'follow-up' }), { code: 'FOLLOWUP_UNSUPPORTED' });
  assert.equal(h.supervisors.length, 1);
  const broken = setup({ historyCrash: true });
  const result = await broken.send();
  assert.equal(result.detail, 'history_create_failed');
  assert.equal(calls(broken.adapters[0], 'deliver').length, 0);
});

test('validate thread, canonical cwd, provider, model before start', async () => {
  const h = setup();
  await assert.rejects(h.send({ thread: '' }), { code: 'NATIVE_OWNER_REQUIRED' });
  await assert.rejects(h.send({ cwd: 'relative' }), { code: 'INVALID_CWD' });
  await assert.rejects(h.send({ companion: 'absent' }), { code: 'COMPANION_UNSUPPORTED' });
  await assert.rejects(h.send({ model: 'not-allowed' }), { code: 'MODEL_NOT_ALLOWED' });
  const link = join(h.dir, 'alias'); symlinkSync(h.dir, link);
  const sent = await h.send({ cwd: link });
  assert.equal(h.records.readThread('child').cwd, realpathSync(h.dir));
  await h.finish(sent.jobId);
});

test('hung interrupt and protocol close are bounded before process termination', async () => {
  const h = setup({ hungInterrupt: true, hungClose: true }); const sent = await h.send();
  const stopping = h.controller.cancel({ thread: 'child', jobId: sent.jobId });
  await h.clock.advance(1000);
  const result = await stopping;
  assert.equal(result.stopEvidence.cleanupMs, 1000);
  assert.equal(result.stopEvidence.gone, true);
  assert.deepEqual(result.stopEvidence.protocol.map((p) => p.acknowledged), [false, false]);
});

test('unverified cleanup never claims stopped or permits overlapping job', async () => {
  const h = setup({ gone: false }); const sent = await h.send();
  const result = await h.controller.cancel({ thread: 'child', jobId: sent.jobId });
  assert.equal(result.outcome, 'failed'); assert.equal(result.detail, 'cleanup_unverified');
  await assert.rejects(h.send({ text: 'new' }), { code: 'previous_job_unverified' });
});

// A job that ended while its processes could not be listed. The next check reads `processTable`.
async function endedUnverified(processTable) {
  const root = { pid: 91001, pgid: 91001, birthTime: 'old' }, signals = [];
  const options = { gone: false, createSupervisor: ({ record, clock }) => record
    && new ProcessSupervisor({ record, clock, processTable: () => processTable(root), signal: (...args) => signals.push(args) }) };
  const h = setup(options), { jobId } = await h.send();
  assert.equal((await h.finish(jobId)).detail, 'cleanup_unverified');
  h.records.writeJob({ ...h.records.readJob(jobId), processes: { ...root, processes: [root] } });
  options.gone = true;
  return { ...h, jobId, signals, bridge: () => new Controller({ ...h.controller, records: new Records({ dir: h.dir, log() {} }) }) };
}

test('a follow-up runs once the processes of an unverified job are gone, and joins a repeated send', async () => {
  const h = await endedUnverified(async () => new Map());
  const ended = readFileSync(h.records.path('results', h.jobId), 'utf8');
  const [sent, repeated] = await Promise.all([h.send({ text: 'next' }), h.send({ text: 'next' })]);
  assert.equal(sent.acknowledged, true);
  assert.equal(repeated.jobId, sent.jobId);
  assert.equal(calls(h.adapters[1], 'openHistory')[0][1].historyId, 'native-history');
  assert.equal((await h.finish(sent.jobId, undefined, h.adapters[1])).outcome, 'completed');
  assert.equal(h.controller.status({ jobId: h.jobId }).state, 'closed');
  assert.equal(readFileSync(h.records.path('results', h.jobId), 'utf8'), ended);
  assert.deepEqual(h.signals, []);
});

for (const [name, table, listings] of [
  ['a survivor', async root => new Map([[root.pid, root]]), 1],
  ['a listing that keeps failing', async () => { throw new Error('ps timed out after 1000 ms'); }, 5],
]) test(`${name} keeps the refusal of a follow-up and signals nothing`, async () => {
  let listed = 0;
  const h = await endedUnverified(root => { listed++; return table(root); });
  const before = disk(h.dir);
  await assert.rejects(h.send({ text: 'next' }), { code: 'previous_job_unverified' });
  assert.equal(listed, listings);
  assert.deepEqual(h.signals, []);
  assert.deepEqual(disk(h.dir), before);
});

test('two bridges that both find the processes gone start one follow-up', async () => {
  const listing = deferred(), h = await endedUnverified(() => listing.promise);
  const sends = [h.controller, h.bridge()].map((controller, n) =>
    controller.send({ thread: 'child', companion: 'fake', cwd: h.dir, text: `next ${n}` }));
  const settled = Promise.allSettled(sends);
  listing.resolve(new Map());
  const [first, second] = await settled;
  assert.equal(first.value?.acknowledged, true);
  assert.equal(second.reason?.code, 'previous_job_unverified');
  assert.equal(h.records.listJobs().length, 2);
  assert.equal(h.adapters.flatMap(adapter => calls(adapter, 'deliver')).length, 2);
  assert.equal((await h.finish(first.value.jobId, undefined, h.adapters[1])).outcome, 'completed');
});

test('bridge loss while a follow-up checks the previous processes starts nothing', async () => {
  const listing = deferred(), h = await endedUnverified(() => listing.promise);
  const refused = assert.rejects(h.send({ text: 'next' }), { code: 'bridge_loss' });
  await h.controller.bridgeLost();
  listing.resolve(new Map());
  await refused;
  assert.equal(h.records.listJobs().length, 1);
});

test('a repeated send to a live job lists no processes and writes nothing', async () => {
  const checked = [];
  const h = setup({ createSupervisor: ({ record }) => { if (record) checked.push(record); } });
  const sent = await h.send(), owner = h.controller.live.get(sent.jobId);
  owner.record.processes = { ...root, processes: [root] }; h.records.writeJob(owner.record);
  const before = disk(h.dir);
  assert.equal((await h.send()).jobId, sent.jobId);
  assert.deepEqual(disk(h.dir), before);
  assert.deepEqual(checked, []);
});

// Another bridge process on the same records. `processTable` is what it sees.
const root = { pid: 91001, pgid: 91001, birthTime: 'old' }, owner = { pid: 90001, pgid: 90001, birthTime: 'owner' };
const secondBridge = (h, processTable) => new Controller({ ...h.controller, records: new Records({ dir: h.dir, log() {} }), snapshot: async () => null,
  createSupervisor: ({ record, clock }) => record ? new ProcessSupervisor({ record, clock, processTable }) : h.controller.createSupervisor({ clock }) });
const followUp = (h, controller) => controller.send({ thread: 'child', companion: 'fake', cwd: h.dir, text: 'next' });

for (const moment of ['its companion just exited', 'its answer is not saved yet']) for (const act of ['start', 'send']) {
  test(`a second bridge leaves a job to the living bridge that runs it when ${moment} (${act})`, async () => {
    let snapshots = 0; const ending = deferred(), none = { available: false, reason: 'test_non_git' };
    const h = setup({ snapshot: async () => ++snapshots > 1 ? ending.promise : none });
    const { jobId } = await h.send(), live = h.controller.live.get(jobId);
    live.record.processes = { ...root, owner, processes: [root] }; h.records.writeJob(live.record);
    const finish = () => h.adapters[0].terminal.resolve({ outcome: 'completed', text: 'answer' });
    if (moment === 'its answer is not saved yet') { finish(); await until(() => snapshots === 2, 'the end snapshot'); }
    const before = disk(h.dir), second = secondBridge(h, async () => new Map([[owner.pid, owner]]));
    if (act === 'start') assert.equal((await second.recover({ thread: 'child' })).state, 'job_not_controlled');
    else await assert.rejects(followUp(h, second), { code: 'previous_job_unverified' });
    assert.deepEqual(disk(h.dir), before);
    finish(); ending.resolve(none);
    const result = await h.done(jobId);
    assert.deepEqual([result.outcome, result.cause, result.text], ['completed', 'native_complete', 'answer']);
    assert.ok(result.workSummary);
  });
}

test('recovery takes a job only when no other living process owns it', async () => {
  const self = { pid: process.pid, pgid: process.pid, birthTime: 'self' };
  for (const [name, recorded, rows, state] of [
    ['a living owner', owner, [owner], 'job_not_controlled'],
    ['an owner that is gone', owner, [], 'closed'],
    ['another process under the owner’s pid', owner, [{ ...owner, birthTime: 'later' }], 'closed'],
    ['a listing that keeps failing', owner, null, 'job_not_controlled'],
    ['an owner that has exited as a zombie', owner, [{ ...owner, state: 'Z' }], 'closed'],
    ['this process, which no longer runs the job', self, [self], 'closed'],
    ['a record from a release that named no owner', undefined, [owner], 'closed'],
  ]) for (const writer of ['controller', 'watcher']) {
    const h = setup(), label = `${name}, written by the ${writer}`;
    const job = h.records.begin({ thread: 'child', companion: 'fake', cwd: h.dir, text: 'work', jobId: 'old', now: h.clock.now() }, 0);
    const record = { ...job, state: 'running', processes: { ...root, owner: recorded, processes: [root] }, progress: { partialText: 'saved partial' } };
    if (writer === 'watcher') h.records.handoff(record); else h.records.writeJob(record);
    const before = disk(h.dir);
    const view = await secondBridge(h, async () => { if (!rows) throw new Error('ps timed out after 1000 ms'); return new Map(rows.map(row => [row.pid, row])); })
      .recover({ thread: 'child' });
    assert.equal(view.state, state, label);
    if (state === 'closed') assert.deepEqual([view.result.cause, view.result.text], ['bridge_loss', 'saved partial'], label);
    else assert.deepEqual(disk(h.dir), before, label);
  }
});

test('a living owner does not hold back a follow-up once its unverified result is saved', async () => {
  const h = await endedUnverified(async () => new Map([[owner.pid, owner]])), job = h.records.readJob(h.jobId);
  h.records.writeJob({ ...job, processes: { ...job.processes, owner } });
  assert.equal((await followUp(h, h.bridge())).acknowledged, true);
});

for (const act of ['start', 'send']) test(`an owner that saves its answer and exits during the check keeps its record, and is not published again (${act})`, async () => {
  const h = setup(), published = [];
  const job = h.records.begin({ thread: 'child', companion: 'fake', cwd: realpathSync(h.dir), text: 'work', jobId: 'old', now: h.clock.now() }, 0);
  const running = { ...job, state: 'running', processes: { ...root, owner, processes: [root] } }; h.records.writeJob(running);
  let ended;
  const second = secondBridge(h, async () => {
    const cleanup = { gone: true };
    h.records.writeResult({ ...running, outcome: 'completed', cause: 'native_complete', text: 'answer', stopEvidence: cleanup });
    h.records.writeJob({ ...running, state: 'closed', cleanup, terminal: { outcome: 'completed' } });
    ended = readFileSync(h.records.path('jobs', 'old'), 'utf8');
    return new Map();
  });
  second.onResult = (job) => published.push(job.jobId);
  if (act === 'start') assert.equal((await second.recover({ thread: 'child' })).state, 'closed');
  else assert.equal((await followUp(h, second)).acknowledged, true);
  assert.equal(readFileSync(h.records.path('jobs', 'old'), 'utf8'), ended);
  assert.deepEqual(published, []);
});

test('bridge loss serializes all live jobs and fences late provider writes', async () => {
  const launches = [];
  const h = setup({ launchWatcher: async (args) => { launches.push(args); return { pid: 123 }; } });
  const one = await h.send(); const two = await h.send({ thread: 'sibling' });
  const handoffs = await h.controller.bridgeLost();
  assert.equal(handoffs.length, 2); assert.equal(launches.length, 2);
  for (const sent of [one, two]) assert.equal(h.records.readJob(sent.jobId).writer, 'watcher');
  const before = disk(h.dir);
  h.adapters[0].progress({ partialText: 'late' });
  h.adapters[0].terminal.resolve({ outcome: 'completed', text: 'late answer' });
  await h.clock.flush();
  assert.deepEqual(disk(h.dir), before);
  await assert.rejects(h.send({ thread: 'new' }), { code: 'bridge_loss' });
});

test('startup recovery verifies absence without adopting live work or mutating status reads', async () => {
  const h = setup();
  const job = h.records.begin({ thread: 'old', companion: 'fake', cwd: h.dir, text: 'old text', effortOverride: 'low', jobId: 'old-job', now: h.clock.now() }, 0);
  h.records.writeJob({ ...job, state: 'running', processes: { pid: 91001, pgid: 91001, birthTime: 'old', processes: [{ pid: 91001, birthTime: 'old' }] }, progress: { partialText: 'saved partial' } });
  let gone = false;
  const fresh = new Controller({ records: h.records, clock: h.clock, providers: h.controller.providers, createSupervisor: () => ({ verifyGone: async () => ({ gone, survivors: gone ? [] : [{ pid: 91001 }] }) }) });
  const before = disk(h.dir);
  assert.equal((await fresh.recover({ thread: 'old' })).state, 'job_not_controlled');
  assert.deepEqual(disk(h.dir), before);
  gone = true;
  const recovered = await fresh.recover({ thread: 'old' });
  assert.equal(recovered.result.cause, 'bridge_loss');
  assert.equal(recovered.result.text, 'saved partial');
  assert.equal(recovered.result.selectedEffort, 'low');
  assert.equal(recovered.state, 'closed');
});

// Nobody took back what a killed bridge had written, so only what it still held itself never reached the companion.
test('startup recovery tells what became of each message of a killed bridge', async () => {
  const h = setup(), root = { pid: 91001, pgid: 91001, birthTime: 'old' };
  const states = { accepted: 'not_delivered', unanswered: 'unanswered', delivered: 'unanswered', joined: 'unanswered', answered: 'answered', not_delivered: 'not_delivered' };
  const job = h.records.begin({ thread: 'old', companion: 'fake', cwd: h.dir, text: 'work', jobId: 'old', interventionModes: { steer: true, queue: 'bridge' }, now: h.clock.now() }, 0);
  h.records.writeJob({ ...job, state: 'running', processes: { ...root, processes: [root] },
    interventions: Object.keys(states).map(state => ({ id: state, from: 'user', mode: 'queue', text: state, state })) });
  const fresh = new Controller({ records: h.records, clock: h.clock, createSupervisor: () => ({ verifyGone: async () => ({ gone: true, survivors: [] }) }) });
  const { job: saved, result } = await fresh.recover({ thread: 'old' });
  for (const { interventions } of [saved, result]) assert.deepEqual(Object.fromEntries(interventions.map(input => [input.text, input.state])), states);
});

test('startup recovery asks again for a missed listing, five times at most, and never for a survivor', async () => {
  const root = { pid: 91001, pgid: 91001, birthTime: 'old' };
  for (const [misses, rows, state, listings] of [[1, [], 'closed', 2], [4, [], 'closed', 5], [Infinity, [], 'job_not_controlled', 5], [0, [root], 'job_not_controlled', 1]]) {
    const h = setup();
    const job = h.records.begin({ thread: 'old', companion: 'fake', cwd: h.dir, text: 'work', jobId: 'old', now: h.clock.now() }, 0);
    h.records.writeJob({ ...job, state: 'running', processes: { ...root, processes: [root] } });
    let calls = 0;
    const fresh = new Controller({ records: h.records, clock: h.clock, createSupervisor: (options) => new ProcessSupervisor({ ...options, processTable: async () => {
      if (++calls <= misses) throw new Error('ps timed out after 1000 ms');
      return new Map(rows.map((row) => [row.pid, row]));
    } }) });
    assert.equal((await fresh.recover({ thread: 'old' })).state, state, `${misses} missed`);
    assert.equal(calls, listings, `${misses} missed`);
  }
});

test('recovery counts what a gone root left in its group, and signals and saves nothing for it', async () => {
  const at = second => `Wed Dec 23 10:00:0${second} 2026`;
  const root = { pid: 91001, pgid: 91001, birthTime: at(5) }, helper = { pid: 91002, pgid: 91001, birthTime: at(6) };
  for (const [name, rows, state] of [
    ['a helper born after the root', [helper], 'job_not_controlled'],
    ['a helper born in the same second', [{ ...helper, birthTime: at(5) }], 'job_not_controlled'],
    ['a process older than the root', [{ ...helper, birthTime: at(4) }], 'closed'],
    ['a helper in another group', [{ ...helper, pgid: 91002 }], 'closed'],
    ['another process under the root’s pid', [{ ...root, birthTime: at(6) }, helper], 'closed'],
    ['the root itself', [root, helper], 'job_not_controlled'],
  ]) {
    const h = setup();
    const job = h.records.begin({ thread: 'old', companion: 'fake', cwd: h.dir, text: 'work', jobId: 'old', now: h.clock.now() }, 0);
    h.records.writeJob({ ...job, state: 'running', processes: { ...root, processes: [root] } });
    const signals = [], before = disk(h.dir); let table = rows;
    const fresh = new Controller({ records: h.records, clock: h.clock, createSupervisor: (options) => new ProcessSupervisor({ ...options,
      processTable: async () => new Map(table.map((row) => [row.pid, row])), signal: (...args) => signals.push(args) }) });
    assert.equal((await fresh.recover({ thread: 'old' })).state, state, name);
    if (state !== 'closed') assert.deepEqual(disk(h.dir), before, name);
    table = [];
    assert.equal((await fresh.recover({ thread: 'old' })).state, 'closed', `${name}, then nothing`);
    assert.deepEqual(signals, [], name);
  }
});

test('a follow-up after a bridge killed while closing waits for the helper it left, then publishes the lost job', async () => {
  const root = { pid: 91001, pgid: 91001, birthTime: 'Wed Dec 23 10:00:05 2026' };
  let table = [{ pid: 91002, pgid: 91001, birthTime: 'Wed Dec 23 10:00:06 2026' }];
  const h = setup({ createSupervisor: ({ record, clock }) => record
    && new ProcessSupervisor({ record, clock, processTable: async () => new Map(table.map((row) => [row.pid, row])) }) });
  const job = h.records.begin({ thread: 'child', companion: 'fake', cwd: realpathSync(h.dir), text: 'work', jobId: 'lost', now: h.clock.now() }, 0);
  h.records.writeJob({ ...job, state: 'stopping', processes: { ...root, owner, processes: [root] }, progress: { partialText: 'saved partial' } });
  const published = [];
  h.controller.onResult = (job, result) => published.push([job.jobId, result.outcome, result.cause, result.text]);
  await assert.rejects(h.send({ text: 'next' }), { code: 'previous_job_unverified' });
  assert.deepEqual(published, []);
  table = [];
  const sent = await h.send({ text: 'next' });
  assert.equal(sent.acknowledged, true);
  assert.deepEqual(published, [['lost', 'stopped', 'bridge_loss', 'saved partial']]);
});

test('a native outcome is durable before close; final publication waits for exit evidence', async () => {
  const h = setup(); const sent = await h.send();
  const closing = deferred();
  h.adapters[0].close = () => closing.promise;
  h.adapters[0].terminal.resolve({ outcome: 'completed', text: 'durable before cleanup' });
  await h.clock.flush();
  assert.equal(h.records.readJob(sent.jobId).terminal.text, 'durable before cleanup');
  assert.equal(h.records.readResult(sent.jobId), null);
  closing.resolve();
  assert.equal((await h.done(sent.jobId)).stopEvidence.gone, true);
});

test('losing the generation fence stops owned work and resolves pending requests honestly', async () => {
  const h = setup({ lostAck: true }); const sending = h.send(); await h.clock.flush();
  h.records.writeJob = () => false;
  h.adapters[0].ack.resolve({ nativeTurnId: 'ack-after-fence-loss' });
  const response = await sending;
  assert.equal(response.error, 'writer_fenced'); assert.equal(response.state, 'unknown');
  assert.equal(h.supervisors[0].terminated, 1);
  assert.equal(calls(h.adapters[0], 'observe').length, 0);
});

test('one failed bridge-loss handoff does not strand another job', async () => {
  const launches = [];
  const h = setup({ launchWatcher: async (args) => { launches.push(args); return { pid: 123 }; } });
  await h.send(); const sibling = await h.send({ thread: 'sibling' });
  const handoff = h.records.handoff.bind(h.records);
  h.records.handoff = (record) => record.thread === 'child' ? false : handoff(record);
  const results = await h.controller.bridgeLost();
  assert.equal(results[0].error, 'writer_fenced'); assert.equal(h.supervisors[0].terminated, 1);
  assert.equal(launches[0].jobId, sibling.jobId);
  assert.equal(h.records.readJob(sibling.jobId).writer, 'watcher');
});

// The cleanup watcher takes over a lost job while the next bridge lists the processes for it.
for (const [name, helper, changes, state, listings] of [
  ['a helper that the watcher saved keeps the job', { pid: 91002, pgid: 91002, birthTime: 'helper' }, 1, 'job_not_controlled', 2],
  ['the job closes over the record that the watcher left', null, 1, 'closed', 2],
  ['a record that keeps changing is left alone', null, Infinity, 'job_not_controlled', 3],
]) test(`recovery decides on the record as it is after its listing: ${name}`, async () => {
  const h = setup();
  const job = h.records.begin({ thread: 'child', companion: 'fake', cwd: realpathSync(h.dir), text: 'work', jobId: 'old', now: h.clock.now() }, 0);
  h.records.handoff({ ...job, processes: { ...root, owner, processes: [root] } });
  let listed = 0, rows = helper ? [helper] : [], saved;
  const second = secondBridge(h, async () => {
    if (++listed <= changes) {
      saved = { ...root, owner: { ...owner, pid: owner.pid + listed }, processes: helper ? [root, helper] : [root] };
      h.records.writeJob({ ...h.records.readJob('old'), processes: saved }, 'watcher');
    }
    return new Map(rows.map(row => [row.pid, row]));
  });
  const view = await second.recover({ thread: 'child' });
  assert.equal(view.state, state);
  assert.equal(listed, listings);
  assert.equal(view.result?.cause, state === 'closed' ? 'bridge_loss' : undefined);
  assert.deepEqual(h.records.readJob('old').processes, saved);
  if (!helper) return;
  await assert.rejects(followUp(h, second), { code: 'previous_job_unverified' });
  rows = [];
  assert.equal((await followUp(h, second)).acknowledged, true);
});

// The bridge is lost after its tree was verified gone and before it could save the result.
async function lostAfterCleanup(options = {}) {
  let snapshots = 0;
  const none = { available: false, reason: 'test_non_git' }, h = setup({ snapshot: async () => ++snapshots > 1 ? new Promise(() => {}) : none, ...options });
  const sending = h.send(); await h.clock.flush();
  const { jobId } = h.records.listJobs()[0];
  if (!options.startCrash) {
    h.supervisors[0].serialize = () => ({ ...root, owner, processes: [root] });
    h.adapters[0].terminal.resolve({ outcome: 'completed', text: 'answer' });
  }
  await until(() => snapshots === 2, 'the end snapshot');
  await h.controller.bridgeLost(); await sending;
  assert.equal(h.records.readJob(jobId).cleanup.gone, true);
  return { ...h, jobId };
}

test('a job whose tree was verified gone takes a follow-up even when its watcher could list nothing', async () => {
  const h = await lostAfterCleanup();
  const result = await cleanupJob({ job: h.records.readJob(h.jobId), records: h.records, createSupervisor: options => new ProcessSupervisor({ ...options,
    processTable: async () => { throw new Error('ps timed out after 1000 ms'); } }) });
  assert.equal(result.detail, 'cleanup_unverified');
  const second = secondBridge(h, async () => new Map());
  assert.equal(second.status({ thread: 'child' }).state, 'closed');
  assert.equal((await followUp(h, second)).acknowledged, true);
});

test('a verified tree does not let a follow-up overtake the watcher that still has to save the result', async () => {
  const h = await lostAfterCleanup(), published = [];
  let rows = [owner];
  const second = secondBridge(h, async () => new Map(rows.map(row => [row.pid, row])));
  second.onResult = (job, result) => published.push([job.jobId, result.text]);
  assert.equal(second.status({ thread: 'child' }).state, 'job_not_controlled');
  await assert.rejects(followUp(h, second), { code: 'previous_job_unverified' });
  rows = [];
  assert.equal((await followUp(h, second)).acknowledged, true);
  assert.deepEqual(published, [[h.jobId, 'answer']]);
});

test('a job that failed before it had a process takes a follow-up after its watcher was killed', async () => {
  const h = await lostAfterCleanup({ startCrash: true });
  assert.equal(h.records.readJob(h.jobId).processes.pid, undefined);
  const next = await followUp(h, secondBridge(h, async () => new Map()));
  assert.equal(next.detail, 'runtime_unavailable', 'the follow-up was started, and fails as the first job did');
});

test('ambiguous delivery still attempts native interrupt before killing the runtime', async () => {
  const h = setup({ lostAck: true }); const sending = h.send(); await h.clock.flush();
  await h.clock.advance(60_000); await sending;
  assert.equal(calls(h.adapters[0], 'interrupt').length, 1);
});

test('recovery can confirm late absence after failed watcher cleanup without rewriting its result', async () => {
  const h = setup();
  const job = h.records.begin({ thread: 'old', companion: 'fake', cwd: h.dir, text: 'work', jobId: 'old', now: h.clock.now() }, 0);
  job.processes = { pid: 91234, birthTime: 'old', processes: [{ pid: 91234, birthTime: 'old' }] };
  h.records.handoff(job);
  h.records.writeResult({ ...job, outcome: 'failed', cause: 'bridge_loss', stopEvidence: { gone: false } }, 'watcher');
  const resultBytes = readFileSync(h.records.path('results', 'old'), 'utf8');
  const fresh = new Controller({ records: h.records, clock: h.clock, createSupervisor: () => ({ verifyGone: async () => ({ gone: true }) }) });
  assert.equal((await fresh.recover({ thread: 'old' })).state, 'closed');
  assert.equal(readFileSync(h.records.path('results', 'old'), 'utf8'), resultBytes);
  assert.equal(h.records.begin({ thread: 'old', companion: 'fake', cwd: h.dir, text: 'next', jobId: 'next', now: h.clock.now() }, 1).generation, 2);
});


test('terminal model and effort supersede history-opening metadata in immutable results', async () => {
  const h = setup(); const sent = await h.send({ model: 'a' });
  const result = await h.finish(sent.jobId, { outcome: 'completed', text: 'answer', effectiveModel: 'rerouted', effectiveEffort: 'high' });
  assert.equal(result.selectedModel, 'a');
  assert.equal(result.effectiveModel, 'rerouted');
  assert.equal(result.effectiveEffort, 'high');
  assert.deepEqual(await h.done(sent.jobId), result);
});

test('explicit adapter refusal codes survive history and observe failures', async () => {
  for (const code of ['MODEL_NOT_ALLOWED', 'ACP_PROTOCOL_MISMATCH']) {
    const h = setup({ historyError: code });
    assert.equal((await h.send()).detail, code);
    const observing = setup(); const sent = await observing.send();
    observing.adapters[0].terminal.reject(Object.assign(new Error(code), { code }));
    assert.equal((await observing.done(sent.jobId)).detail, code);
  }
});

test('status reads the watcher result without rewriting the record', async () => {
  const h = setup(); const sent = await h.send();
  await h.controller.bridgeLost();
  const job = h.records.readJob(sent.jobId);
  h.records.writeResult({ thread: 'child', jobId: sent.jobId, generation: job.generation,
    outcome: 'stopped', cause: 'bridge_loss', stopEvidence: { gone: true } }, 'watcher');
  const before = disk(h.dir);
  const view = h.controller.status({ jobId: sent.jobId });
  assert.equal(view.result.cause, 'bridge_loss');
  assert.deepEqual(disk(h.dir), before);
});

test('effort inherits on follow-up, participates in busy equality and reaches adapters and results', async () => {
  const h = setup();
  const first = await h.send({ effort: 'low' });
  assert.equal(first.selectedEffort, 'low');
  assert.equal(first.effectiveEffort, null);
  assert.equal((await h.send()).jobId, first.jobId);
  await assert.rejects(h.send({ effort: 'high' }), { code: 'thread_busy' });
  for (const method of ['start', 'openHistory']) assert.equal(calls(h.adapters[0], method)[0][1].effort, 'low');
  assert.equal((await h.finish(first.jobId)).selectedEffort, 'low');
  const second = await h.send({ text: 'follow-up' });
  assert.equal(second.selectedEffort, 'low');
  assert.equal(h.records.readThread('child').effortOverride, 'low');
  assert.equal(calls(h.adapters[1], 'openHistory')[0][1].effort, 'low');
  await h.finish(second.jobId, undefined, h.adapters[1]);
  const third = await h.send({ text: 'change effort', effort: 'high' });
  assert.equal(third.selectedEffort, 'high');
  assert.equal((await h.finish(third.jobId, undefined, h.adapters[2])).selectedEffort, 'high');
  const inherited = await h.send({ thread: 'other' });
  assert.equal(inherited.selectedEffort, null);
  for (const method of ['start', 'openHistory']) assert.equal(Object.hasOwn(calls(h.adapters[3], method)[0][1], 'effort'), false);
  await h.finish(inherited.jobId, undefined, h.adapters[3]);
});

for (const prior of [undefined, 'low']) {
  for (const code of ['EFFORT_NOT_ALLOWED', 'CAPABILITY_UNAVAILABLE']) {
    test(`refused effort ${code} preserves ${prior ?? 'inherit'} for an omitted follow-up`, async () => {
      const options = {};
      const h = setup(options);
      if (prior) await h.finish((await h.send({ effort: prior })).jobId);
      options.historyError = code;
      const refused = await h.send({ effort: 'invalid' });
      assert.equal(refused.detail, code);
      assert.equal(h.records.readThread('child').effortOverride, prior);
      assert.equal(h.records.readThread('child').historyId, prior ? 'native-history' : null);
      assert.equal(h.records.readJob(refused.jobId).effortOverride, 'invalid');
      assert.equal(calls(h.adapters.at(-1), 'deliver').length, 0);
      delete options.historyError;
      const next = await h.send({ text: 'follow-up' });
      assert.equal(next.selectedEffort, prior ?? null);
      assert.equal(calls(h.adapters.at(-1), 'openHistory')[0][1].effort, prior);
      await h.finish(next.jobId, undefined, h.adapters.at(-1));
    });
  }
}

test('an omitted busy send reattaches while effort is still awaiting history validation', async () => {
  const h = setup();
  const first = h.send({ effort: 'low' });
  const again = h.send();
  const [one, two] = await Promise.all([first, again]);
  assert.equal(one.jobId, two.jobId);
  assert.equal(h.adapters.length, 1);
  await h.finish(one.jobId);
});
