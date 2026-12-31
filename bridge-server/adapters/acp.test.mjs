import '../../test/sandbox-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { SANDBOX_HOME } from '../../test/sandbox-home.mjs';
import { FAKE_ACP_AGENT, fakeAcpDescriptor } from '../../test/fake-acp-agent.mjs';
import { saveConversation, saveSubagents } from '../../test/antigravity-store.mjs';
import { ManualClock, waitForResult, until } from '../../test/controller/helpers.mjs';
import { Controller } from '../controller/controller.mjs';
import { Records } from '../controller/records.mjs';
import { systemClock } from '../controller/clock.mjs';
import { ProcessSupervisor } from '../controller/process-supervisor.mjs';
import { pidAlive } from '../../bridge-server/controller/process-supervisor.mjs';
import { getCompanionById } from '../../lib/companion-registry.mjs';
import { writeCompanionChecks, isModelAllowedFor } from '../../lib/state.mjs';
import { AcpAdapter, acpProvider } from './acp.mjs';
import { callTool, testLead } from '../../test/tool-call.mjs';
import { appendProviderError } from '../provider-error.mjs';

const lines = (path) => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];

for (const historyId of [null, 'saved-history']) for (const selection of ['session', 'model', 'effort']) {
  test(`ACP AUTH_REQUIRED during ${historyId ? 'loaded' : 'new'} ${selection} carries the native message and descriptor steps`, async t => {
    const descriptor = fakeAcpDescriptor();
    descriptor.auth = { nextSteps: ['Run `fixture-acp login`.', 'Then confirm the fixture account.'] };
    descriptor.acp.setModel = ({ sessionId, model }) => ['session/set_config_option', { sessionId, configId: 'model', value: model }];
    const h = setup(t, { descriptor, env: { ACP_FAKE_AUTH_REQUIRED: selection === 'session' ? '1' : '0',
      ACP_FAKE_THOUGHT_LEVELS: '["low","medium"]' } });
    const adapter = h.controller.providers.fake.create();
    await adapter.start({ cwd: h.dir, env: h.childEnv, supervisor: h.controller.createSupervisor({}) });
    let cause;
    if (selection !== 'session') {
      // New/load succeeds on the wire; the selection request then loses auth.
      cause = Object.assign(new Error('Authentication required'), { code: -32000 });
      const request = adapter.connection._sendRequest.bind(adapter.connection);
      t.mock.method(adapter.connection, '_sendRequest', async (method, params) => {
        if (method === 'session/set_config_option') throw cause;
        return request(method, params);
      });
    }
    await assert.rejects(adapter.openHistory({ historyId,
      ...(selection === 'model' ? { model: 'fake-model-a' } : selection === 'effort' ? { effort: 'low' } : {}) }), err => {
      assert.equal(err.code, 'AUTH_REQUIRED');
      const text = appendProviderError('', err);
      assert.equal(text.split('Authentication required').length - 1, 1);
      for (const step of descriptor.auth.nextSteps) assert.ok(text.includes(step), text);
      return true;
    });
    assert.equal(h.frames(historyId ? 'session/load' : 'session/new').length, 1);
    assert.equal(h.frames('session/prompt').length, 0);
  });
}

for (const companion of ['copilot', 'antigravity', 'grok']) test(`ACP AUTH_REQUIRED controller send relays ${companion} sign-in steps without retry`, async t => {
  const descriptor = getCompanionById(companion);
  const h = setup(t, { descriptor, env: { ACP_FAKE_AUTH_REQUIRED: '1' } });
  h.controller.providers[companion] = h.controller.providers.fake;
  const sent = await callTool({ action: 'send', companion, cwd: h.dir, task: 'hello' }, { controller: h.controller });
  const result = h.records.readResult(sent.job_id);
  const terminal = h.records.readJob(sent.job_id).terminal;
  t.diagnostic('AUTH_REQUIRED_TERMINAL ' + JSON.stringify({ outcome: result.outcome, error: terminal.error, text: result.text }));
  assert.equal(result.outcome, 'failed');
  assert.equal(terminal.error, 'AUTH_REQUIRED');
  assert.equal(result.cause, 'companion_error');
  assert.equal(sent.status, 'failed'); assert.equal(sent.meta.detail, 'AUTH_REQUIRED');
  assert.equal(result.text, ['Authentication required.', ...descriptor.auth.nextSteps].join(' '));
  assert.equal(result.text.split('Authentication required').length - 1, 1);
  const waited = await callTool({ action: 'wait', job_id: sent.job_id }, { controller: h.controller });
  const status = await callTool({ action: 'status', job_id: sent.job_id }, { controller: h.controller });
  assert.equal(sent.content, result.text); assert.equal(waited.content, result.text); assert.equal(status.partial_text, undefined);
  assert.equal(h.frames('session/new').length, 1); assert.equal(h.frames('session/prompt').length, 0);
  assert.ok(result.stopEvidence.gone);
});

for (const fault of ['session-new-error', 'session-new-empty-error', 'session-new-object-error']) {
  test(`ACP session/new relays only a string message: ${fault}`, async t => {
    const h = setup(t, { descriptor: getCompanionById('copilot'), env: { ACP_FIXTURE_FAULT: fault } });
    h.controller.providers.copilot = h.controller.providers.fake;
    const sent = await callTool({ action: 'send', companion: 'copilot', cwd: h.dir, task: 'hello' }, { controller: h.controller });
    assert.equal(sent.status, 'failed'); assert.equal(sent.meta.detail, 'history_create_failed');
    const message = '403 "unauthorized: not authorized to use this Copilot feature\\n"';
    if (fault === 'session-new-error') assert.equal(sent.content, message);
    else assert.doesNotMatch(sent.content, /data|headers|\[object Object\]/);
    const waited = await callTool({ action: 'wait', job_id: sent.job_id }, { controller: h.controller });
    const status = await callTool({ action: 'status', job_id: sent.job_id }, { controller: h.controller });
    assert.equal(waited.content, sent.content); assert.equal(status.partial_text, undefined);
    assert.doesNotMatch(JSON.stringify([sent, waited, status]), /SECRET_|headers|response|permission_denied/);
    assert.equal(h.frames('session/prompt').length, 0);
    if (fault === 'session-new-error') t.diagnostic('PROVIDER_ERROR_ENVELOPE copilot ' + JSON.stringify({ status: sent.status,
      cause: sent.meta.cause, detail: sent.meta.detail, content: sent.content }));
  });
}

for (const receipt of ['silent', 'error']) test(`ACP prompt error keeps the explanation and partial answer, receipt ${receipt}`, async t => {
  const h = setup(t, { env: { ACP_FIXTURE_FAULT: receipt === 'silent' ? 'prompt-error' : 'prompt-error-after-ack', ACP_FAKE_RECEIPT: receipt } });
  h.childEnv.ACP_FIXTURE_GATE = join(h.dir, 'release');
  const sending = h.send();
  await until(() => h.frames('session/prompt').length === 1);
  if (receipt === 'error') await sending;
  releasePrompt(h, 0);
  const result = await h.finish(await sending);
  // A refusal is the prompt's own answer: the CLI read it, whatever became of the receipt.
  assert.equal(result.outcome, 'failed');
  assert.equal(result.detail, 'prompt refused');
  assert.equal(h.frames('session/prompt').length, 1, 'a refused prompt is not sent again');
  assert.equal(Object.hasOwn(result, 'usage'), false, 'a refused request has no prompt counters');
  assert.equal(result.text, receipt === 'silent' ? 'prompt refused' : 'ready\n\nprompt refused');
  assert.doesNotMatch(JSON.stringify(result), /SECRET_/);
});

function setup(t, { descriptor = fakeAcpDescriptor(), env = {}, clock, controllerClock } = {}) {
  const dir = mkdtempSync(join(SANDBOX_HOME, 'owned-acp-'));
  const bin = join(dir, 'agent.mjs');
  writeFileSync(bin, `#!${process.execPath}\nimport ${JSON.stringify(new URL('../../test/adapters/acp-fixture.mjs', import.meta.url).href)};\n${FAKE_ACP_AGENT}`, { mode: 0o700 });
  const trace = join(dir, 'trace.jsonl'), rowsPath = join(dir, 'rows.jsonl');
  const childEnv = { ...process.env, HOME: dir, GEMINI_HOME: join(dir, 'gemini'), [descriptor.binaryEnv]: bin, ACP_FAKE_TRACE: trace,
    ACP_FAKE_LOAD_SESSION: '1', ACP_FIXTURE_ROWS: rowsPath, ...env };
  const records = new Records({ dir: join(dir, 'records'), log: () => {} });
  const adapters = [], supervisors = [], progress = [], logs = [];
  const controller = new Controller({ records, env: childEnv, clock: controllerClock,
    providers: { fake: { enabled: true, ready: true, modelAllowed: () => true, create() {
      const adapter = new AcpAdapter(descriptor, { clock, log: (...args) => logs.push(args) });
      const observe = adapter.observe.bind(adapter);
      adapter.observe = ({ onProgress, ...rest }) => observe({ ...rest, onProgress: (value) => { progress.push(value); onProgress(value); } });
      adapters.push(adapter); return adapter;
    } } },
    createSupervisor(options) {
      // Same fixture-only census seam as test/controller/fixture-table.mjs:
      // real spawned processes and signals, birth/ancestry from the fixture.
      // Production ps qualification belongs to process-supervisor.test.mjs.
      const supervisor = new ProcessSupervisor({ ...options, clock: systemClock, processTable: async () => {
        if (supervisor.child?.pid && !supervisor.exited) await until(() => lines(rowsPath).flat().some((r) => r.pid === supervisor.child.pid), 'fixture census');
        return new Map(lines(rowsPath).flat().filter((r) => pidAlive(r.pid)).map((r) => [r.pid, r]));
      } });
      supervisors.push(supervisor); return supervisor;
    },
  });
  t.after(async () => {
    for (const adapter of adapters) await adapter.close();
    for (const supervisor of supervisors) await supervisor.terminate({ graceMs: 0 });
    for (const active of controller.live.values()) clearTimeout(active.timer);
  });
  const send = (args = {}) => controller.send({ thread: 'child', lead: testLead, companion: 'fake', cwd: dir, text: 'exact text\n  with spacing', ...args });
  const finish = async (sent) => sent.outcome ? sent : waitForResult(controller, { thread: records.readJob(sent.jobId).thread, jobId: sent.jobId });
  const frames = (method) => lines(trace).filter((frame) => frame.method === method);
  return { dir, bin, childEnv, records, controller, adapters, supervisors, progress, logs, send, finish, frames, trace };
}

test('new session then cold follow-up loads the same history in a new process and reapplies the model', async (t) => {
  const h = setup(t, { descriptor: getCompanionById('antigravity') });
  const first = await h.finish(await h.send({ model: 'gemini-3.8-flash' }));
  const second = await h.finish(await h.send({ text: 'CONTINUATION\nexact follow-up', model: 'claude-sonnet-4-6' }));
  assert.equal(first.outcome, 'completed'); assert.equal(second.outcome, 'completed');
  assert.equal(second.nativeRefs.sessionId, first.nativeRefs.sessionId);
  assert.notEqual(h.supervisors[0].serialize().pid, h.supervisors[1].serialize().pid);
  assert.equal(second.text, 'continued'); // Replayed "earlier answer" is excluded.
  assert.equal(first.effectiveModel, 'gemini-3.8-flash'); assert.equal(second.effectiveModel, 'claude-sonnet-4-6');
  const methods = lines(h.trace).filter((f) => f.method).map((f) => f.method);
  assert.deepEqual(methods, ['initialize', 'session/new', 'session/set_config_option', 'session/prompt', '_agent_companion/received',
    'initialize', 'session/load', 'session/set_config_option', 'session/prompt', '_agent_companion/received']);
  assert.deepEqual(h.frames('session/prompt').map((f) => f.params.prompt), [
    [{ type: 'text', text: 'exact text\n  with spacing' }], [{ type: 'text', text: 'CONTINUATION\nexact follow-up' }],
  ]);
  assert.equal(h.frames('initialize')[0].params.protocolVersion, 1);
  assert.equal(h.frames('initialize')[0].params.clientInfo.name, getCompanionById('antigravity').acp.clientName);
  assert.ok(first.stopEvidence.gone && second.stopEvidence.gone);
  assert.deepEqual(second.usage, { source: 'antigravity-acp', input_tokens: 18021, output_tokens: 88,
    cached_input_tokens: 6842, cache_write_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 18109 });
  assert.equal(second.nativeRefs.promptRequestId, h.frames('session/prompt')[1].id);
});

test('Copilot sets the session model before prompting and reapplies it after a cold load', async (t) => {
  const h = setup(t, { descriptor: getCompanionById('copilot'), env: { ACP_FIXTURE_USAGE: 'copilot', ACP_FAKE_MODELS: '["auto","local-model"]' } });
  const first = await h.finish(await h.send({ model: 'local-model' }));
  assert.equal(first.outcome, 'completed'); assert.equal(first.usage.input_tokens, 1234);
  assert.equal(first.effectiveModel, 'local-model');
  assert.equal(lines(h.trace)[0].argv.includes('--model'), false);
  assert.deepEqual(lines(h.trace).filter(f => f.method).map(f => f.method),
    ['initialize', 'session/new', 'session/set_config_option', 'session/prompt', '_agent_companion/received']);
  assert.deepEqual(h.frames('session/set_config_option')[0].params,
    { sessionId: first.nativeRefs.sessionId, configId: 'model', value: 'local-model' });
  const next = await h.finish(await h.send({ text: 'follow-up' }));
  assert.equal(next.outcome, 'completed'); assert.equal(next.effectiveModel, 'local-model');
  assert.equal(h.supervisors.length, 2); assert.equal(h.frames('session/new').length, 1);
  assert.deepEqual(h.frames('session/load').map(f => f.params.sessionId), [first.nativeRefs.sessionId]);
  assert.deepEqual(h.frames('session/set_config_option').map(f => f.params.value), ['local-model', 'local-model']);
});

for (const model of ['bogus-model', 'local-model']) test(`Copilot refuses an unavailable or unconfirmed model before delivery: ${model}`, async t => {
  const models = ['auto', ...Array.from({ length: 50 }, (_, i) => `session-model-${i}`), 'local-model'];
  const h = setup(t, { descriptor: getCompanionById('copilot'), env: {
    ACP_FAKE_MODELS: JSON.stringify(models), ACP_FAKE_IGNORE_MODEL: '1',
  } });
  h.controller.providers.copilot = h.controller.providers.fake;
  const sent = await callTool({ action: 'send', companion: 'copilot', cwd: h.dir, task: 'hello', model },
    { controller: h.controller });
  assert.equal(sent.status, 'failed');
  assert.equal(sent.meta.detail, 'MODEL_NOT_ALLOWED');
  assert.ok(sent.content.includes(`model "${model}"`));
  assert.ok(sent.content.includes(`Use one of: ${models.join(', ')}, or omit it to inherit configuration.`));
  assert.equal(h.frames('session/set_config_option').length, 1);
  assert.equal(h.frames('session/prompt').length, 0);
});

test('Copilot preserves the native model refusal as the cause', async t => {
  const h = setup(t, { descriptor: getCompanionById('copilot'), env: { ACP_FAKE_MODELS: '["auto","local-model"]' } });
  const adapter = h.controller.providers.fake.create();
  await adapter.start({ cwd: h.dir, env: h.childEnv, supervisor: h.controller.createSupervisor({}) });
  await assert.rejects(adapter.openHistory({ model: 'bogus-model' }), err => {
    assert.equal(err.code, 'MODEL_NOT_ALLOWED');
    assert.equal(err.cause.code, -32602);
    assert.equal(err.cause.message, "Invalid modelId 'bogus-model': not one of this session's models.");
    return true;
  });
});

test("Copilot validates effort against the selected model's options", async t => {
  const h = setup(t, { descriptor: getCompanionById('copilot'), env: {
    ACP_FAKE_MODELS: '["auto","local-model"]', ACP_FAKE_THOUGHT_LEVELS: '{"auto":["medium"],"local-model":["medium","high"]}',
  } });
  const result = await h.finish(await h.send({ model: 'local-model', effort: 'high' }));
  assert.equal(result.effectiveModel, 'local-model');
  assert.equal(result.effectiveEffort, 'high');
  assert.deepEqual(h.frames('session/set_config_option').map(f => [f.params.configId, f.params.value]),
    [['model', 'local-model'], ['reasoning_effort', 'high']]);
});

test('Copilot OTEL usage is job-private and temporary files are removed on close', async (t) => {
  const h = setup(t, { descriptor: getCompanionById('copilot'), env: { ACP_FAKE_USAGE: 'none', ACP_FIXTURE_USAGE: 'otel' } });
  const result = await h.finish(await h.send());
  assert.equal(result.usage.source, 'copilot-otel'); assert.equal(result.usage.input_tokens, 1234);
  assert.equal(existsSync(h.adapters[0].paths.otelTraces), false);
});

test('a refused model after load keeps the original history and never delivers another prompt', async (t) => {
  const h = setup(t, { descriptor: getCompanionById('antigravity') });
  const first = await h.finish(await h.send());
  const second = await h.send({ text: 'follow-up', model: 'gemini-9-nope' });
  assert.equal(h.records.readJob(second.jobId).terminal.error, 'MODEL_NOT_ALLOWED');
  assert.equal(h.records.readThread('child').historyId, first.nativeRefs.historyId);
  assert.equal(h.frames('session/new').length, 1); assert.equal(h.frames('session/load').length, 1);
  assert.equal(h.frames('session/prompt').length, 1); assert.ok(second.stopEvidence.gone);
});

for (const options of [{ env: { ACP_FAKE_LOAD_SESSION: '0' } }, { env: { ACP_FAKE_LOAD_FAIL: '1' } }]) {
  test(`history refusal never creates a replacement: ${Object.keys(options.env)[0]}`, async (t) => {
    const h = setup(t, options);
    const first = await h.finish(await h.send());
    const second = await h.send({ text: 'follow-up' });
    assert.equal(second.outcome, 'failed'); assert.equal(second.detail, 'history_unavailable');
    assert.equal(h.records.readJob(second.jobId).terminal.error, 'HistoryUnavailable');
    assert.equal(h.frames('session/new').length, 1); assert.equal(h.frames('session/prompt').length, 1);
    assert.equal(h.records.readThread('child').historyId, first.nativeRefs.historyId);
    assert.ok(second.stopEvidence.gone);
  });
}

for (const fault of ['refused', 'wrong-model', 'missing-model']) {
  test(`model selection surfaces MODEL_NOT_ALLOWED on ${fault}`, async (t) => {
    const h = setup(t, { descriptor: getCompanionById('antigravity'), env: { ACP_FIXTURE_FAULT: fault } });
    const result = await h.send({ model: fault === 'refused' ? 'gemini-9-nope' : 'gemini-3.8-flash' });
    assert.equal(result.outcome, 'failed');
    assert.equal(h.records.readJob(result.jobId).terminal.error, 'MODEL_NOT_ALLOWED');
    if (fault === 'wrong-model') assert.match(result.text, /Use one of: gemini-3.8-flash,/);
    assert.equal(h.frames('session/prompt').length, 0); assert.ok(result.stopEvidence.gone);
  });
}

for (const [policy, kind, optionId] of [['all', 'execute', 'proceed_once'], ['edit', 'edit', 'proceed_once'], ['edit', 'execute', 'cancel'], ['none', 'execute', 'cancel']]) {
  test(`permission ${policy}/${kind} is answered from the job env and completes`, async (t) => {
    const h = setup(t, { env: { ACP_FAKE_ASK_PERMISSION: '1', FAKE_ACP_POLICY: policy, ACP_FAKE_PERMISSION_KIND: kind } });
    const result = await h.finish(await h.send());
    assert.equal(result.outcome, 'completed');
    assert.deepEqual(lines(h.trace).find((f) => f.permissionAnswer).permissionAnswer, { outcome: { outcome: 'selected', optionId } });
  });
}

test('delivery is acknowledged by the receipt while the prompt is still running; cancel removes the tree', async (t) => {
  const h = setup(t, { env: { ACP_FAKE_TURN_MS: '60000', ACP_FIXTURE_TREE: '1' } });
  const sent = await h.send();
  assert.equal(sent.acknowledged, true); assert.equal(sent.state, 'running');
  assert.equal(h.records.readResult(sent.jobId), null);
  await until(() => h.progress.some((p) => p.activeCommand), 'command progress');
  assert.ok(h.progress.every((p) => Number.isFinite(p.lastActivityAt)));
  const result = await h.controller.cancel({ thread: 'child', jobId: sent.jobId });
  assert.equal(result.outcome, 'interrupted'); assert.equal(result.cause, 'owner_stop');
  assert.ok(result.stopEvidence.protocol.find((p) => p.method === 'interrupt').acknowledged);
  const processes = h.supervisors[0].serialize().processes;
  assert.equal(processes.length, 3);
  assert.ok(result.stopEvidence.gone); assert.ok(processes.every((p) => !pidAlive(p.pid)));
  assert.equal(h.frames('session/cancel').length, 1);
});

test('a terminal-only prompt response also acknowledges delivery', async (t) => {
  const h = setup(t, { env: { ACP_FIXTURE_FAULT: 'terminal-only', ACP_FAKE_RECEIPT: 'silent' } });
  const sent = await h.send(); assert.equal(sent.acknowledged, true);
  assert.equal((await h.finish(sent)).outcome, 'completed');
});

test('a companion that dies before it acknowledges is DeliveryUnknown with one prompt and no resend', async (t) => {
  const h = setup(t, { env: { ACP_FIXTURE_FAULT: 'die-before-ack', ACP_FAKE_RECEIPT: 'silent' } });
  const result = await h.send();
  assert.equal(result.outcome, 'delivery_unknown');
  assert.equal(h.records.readJob(result.jobId).terminal.error, 'DeliveryUnknown');
  assert.equal(h.frames('session/prompt').length, 1); assert.ok(result.stopEvidence.gone);
});

for (const companion of ['copilot', 'grok', 'antigravity']) test(`the receipt acknowledges a ${companion} prompt that has no update yet`, async t => {
  const h = setup(t, { descriptor: getCompanionById(companion), env: { ACP_FAKE_BATCHES: '[[]]' } });
  assert.equal((await h.send()).acknowledged, true);
  assert.deepEqual(h.progress, []);
});

// Setup updates and a saved title were recorded between a prompt and its receipt's answer
// (2026-12-23). Output of earlier work can land there too.
const RECEIPT = '_agent_companion/received';
const heldReceipts = (h, count) => until(() => lines(h.trace).filter(f => f.held === RECEIPT).length === count, 'a held receipt');
const answerReceipt = async (h, count, adapter = h.adapters[0]) => {
  await heldReceipts(h, count);
  adapter.connection._sendNotification('_fixture/release', {});
};
for (const companion of ['copilot', 'grok', 'antigravity']) test(`no update acknowledges the ${companion} prompt it follows`, async t => {
  const h = await scriptedAcp(t, companion, [[{ sessionUpdate: 'config_option_update', configOptions: [] }, { sessionUpdate: 'available_commands_update', availableCommands: [] },
    { sessionUpdate: 'session_info_update', title: 'Fixture' }, usageUpdate, message('from earlier work'), command('old'), completed('old')]], { ACP_FAKE_HOLD: RECEIPT });
  let ack;
  const delivering = h.adapter.deliver({ text: 'next' }).then(value => { ack = value; });
  await heldReceipts(h, 1);
  await h.next();
  assert.equal(ack, undefined);
  await answerReceipt(h, 1);
  await delivering;
  assert.equal(ack.acknowledged, true);
});

test('no native acknowledgement times out as DeliveryUnknown without resending', async (t) => {
  const clock = new ManualClock(), h = setup(t, { controllerClock: clock, env: { ACP_FIXTURE_FAULT: 'silent', ACP_FAKE_RECEIPT: 'silent' } });
  const sending = h.send();
  await until(() => h.frames('session/prompt').length);
  await clock.advance(60_000);
  // The fake does not answer the cancel either. Cleanup waits 500 ms for it.
  await until(() => [...clock.timers.values()].some(timer => timer.at === clock.time + 500));
  await clock.advance(500);
  const result = await sending;
  assert.equal(result.outcome, 'delivery_unknown'); assert.equal(h.frames('session/prompt').length, 1);
  assert.equal(h.records.readJob(result.jobId).terminal.error, 'DeliveryUnknown');
  assert.ok(result.stopEvidence.gone);
});

for (const [step, method, detail] of [
  ['Runtime startup', 'initialize', 'runtime_unavailable'],
  ['Session creation', 'session/new', 'history_create_failed'],
  ['Session loading', 'session/load', 'history_unavailable'],
]) for (const answers of [true, false]) {
  test(`${step} ${answers ? 'answered after 20 seconds runs the job' : 'never answered fails after 60 seconds and removes the process'}`, async t => {
    const clock = new ManualClock(), h = setup(t, { controllerClock: clock });
    if (method === 'session/load') await h.finish(await h.send());
    h.childEnv.ACP_FAKE_HOLD = method;
    const sending = h.send();
    await until(() => lines(h.trace).some(f => f.held));
    await clock.advance(20_000);
    if (answers) {
      h.supervisors.at(-1).child.stdin.write(JSON.stringify({ method: '_fixture/release' }) + '\n');
      const result = await h.finish(await sending);
      assert.equal(result.outcome, 'completed', result.text);
      return;
    }
    await clock.advance(39_999);
    assert.equal(h.records.readJob(h.records.readThread('child').jobId).terminal, undefined);
    await clock.advance(1);
    const result = await sending;
    assert.equal(result.outcome, 'failed'); assert.equal(result.detail, detail);
    assert.match(result.text, new RegExp(`^${step} timed out after 60 seconds: `));
    assert.equal(result.stopEvidence.gone, true);
    assert.equal(pidAlive(h.supervisors.at(-1).child.pid), false);
  });
}

test('transport death after acceptance rejects ProviderLost and preserves partial progress', async (t) => {
  const h = setup(t, { env: { ACP_FIXTURE_FAULT: 'die-after-ack', ACP_FAKE_TURN_MS: '60000' } });
  const result = await h.finish(await h.send());
  assert.equal(result.outcome, 'failed');
  assert.equal(h.records.readJob(result.jobId).terminal.error, 'ProviderLost');
  assert.equal(result.text, 'partial answer\n\nACP transport closed');
  assert.equal(h.frames('session/prompt').length, 1); assert.ok(result.stopEvidence.gone);
});

test('non-end_turn stop reasons fail and unknown update kinds are logged once', async (t) => {
  const h = setup(t, { env: { ACP_FAKE_UNKNOWN_UPDATE: '1', ACP_FIXTURE_STOP: 'max_tokens' } });
  const result = await h.finish(await h.send());
  assert.equal(result.outcome, 'failed'); assert.equal(result.text, 'ready');
  assert.equal(h.logs.filter((args) => String(args[1]).includes('not declared')).length, 2);
});

test('protocol v2 is refused with ACP_PROTOCOL_MISMATCH before session creation', async (t) => {
  const h = setup(t, { env: { ACP_FAKE_PROTOCOL_VERSION: '2' } });
  const result = await h.send();
  assert.equal(result.outcome, 'failed'); assert.equal(result.detail, 'ACP_PROTOCOL_MISMATCH');
  assert.equal(h.records.readJob(result.jobId).terminal.error, 'ACP_PROTOCOL_MISMATCH');
  assert.equal(h.frames('session/new').length, 0); assert.ok(result.stopEvidence.gone);
});

test('spawn failure becomes failed runtime_unavailable and cleans up', async (t) => {
  const h = setup(t, { env: { FAKE_ACP_BIN: join(SANDBOX_HOME, 'missing-binary') } });
  const result = await h.send();
  assert.equal(result.outcome, 'failed'); assert.equal(result.detail, 'runtime_unavailable');
  assert.equal(h.frames('session/new').length, 0); assert.ok(result.stopEvidence.gone);
});

test('inherited model is reported only when the native session reports one', async (t) => {
  const h = setup(t, { env: { ACP_FIXTURE_MODEL: 'native-default' } });
  const result = await h.finish(await h.send());
  assert.equal(result.effectiveModel, 'native-default');
  assert.equal(result.usage.input_tokens, 1234);
  assert.equal(h.frames('session/set_config_option').length, 0);
  assert.equal(lines(h.trace)[0].argv.includes('--model'), false);
});

test('provider factories use cached readiness without spawning and expose qualified capabilities', () => {
  writeCompanionChecks({ antigravity: { ready: true }, copilot: { ready: false } });
  for (const [id, ready] of [['antigravity', true], ['copilot', false]]) {
    const provider = acpProvider(id, { env: { PATH: '', COPILOT_BIN: '/missing', ANTIGRAVITY_BIN: '/missing' } });
    assert.equal(provider.enabled, true); assert.equal(provider.ready, ready);
    assert.equal(provider.modelAllowed('test-model'), isModelAllowedFor(id, 'test-model'));
    const { capabilities } = provider.create();
    assert.deepEqual(capabilities, { followUp: true, modelSelection: true, loadsHistory: true,
      interventions: getCompanionById(id).capabilities.interventions });
    assert.equal(capabilities.interventions, getCompanionById(id).capabilities.interventions);
  }
  assert.throws(() => acpProvider('codex'), /ACP/);
});

test('Antigravity inherits thought_level and reapplies the saved override after cold load', async t => {
  const h = setup(t, { descriptor: getCompanionById('antigravity') });
  const inherited = await h.finish(await h.send());
  assert.equal(inherited.effectiveModel, 'gemini-3.8-flash');
  assert.equal(inherited.effectiveEffort, 'high');
  assert.equal(h.frames('session/set_config_option').length, 0);
  const first = await h.finish(await h.send({ model: 'gemini-3.8-flash', effort: 'low' }));
  const next = await h.finish(await h.send({ text: 'again' }));
  for (const result of [first, next]) {
    assert.equal(result.effectiveModel, 'gemini-3.8-flash');
    assert.equal(result.effectiveEffort, 'low');
  }
  assert.equal(h.frames('session/load').length, 2);
  assert.deepEqual(h.frames('session/set_config_option').map(f => [f.params.configId, f.params.value]),
    [['model', 'gemini-3.8-flash'], ['thought_level', 'low'], ['model', 'gemini-3.8-flash'], ['thought_level', 'low']]);
});

for (const effort of ['ultra', 'low']) test(`Antigravity effort refusal for ${effort} stops before delivery`, async t => {
  // ultra is absent from the advertised levels. Also exercise a native -32602 after validation.
  const h = setup(t, { descriptor: getCompanionById('antigravity'), env: { ACP_FAKE_REFUSE_EFFORT: '1' } });
  const result = await h.send({ effort });
  assert.equal(result.detail, 'EFFORT_NOT_ALLOWED');
  assert.match(result.text, effort === 'ultra' ? /low, medium, high/ : /Thinking level "low" is not offered/);
  assert.equal(h.frames('session/set_config_option').length, effort === 'ultra' ? 0 : 1);
  assert.equal(h.frames('session/prompt').length, 0);
  assert.equal(h.records.readThread('child').effortOverride, undefined);
});

// Copilot 1.0.129 replayed these from sessions stopped before the first turn, which never saved the task.
const savedTitle = { sessionUpdate: 'session_info_update', title: 'exact text' };
const savedError = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Error: Execution failed: tool initialization before the turn failed' } };
for (const [companion, selection] of [['antigravity', { model: 'gemini-3.8-flash', effort: 'low' }], ['copilot', { model: 'local-model' }], ['grok', { model: 'local-model' }]]) for (const [name, replay] of [
  ['empty', 'empty'], ['other-session', 'other-session'], ['title-only', JSON.stringify([savedTitle])], ['title-and-error', JSON.stringify([savedTitle, savedError])],
]) test(`${companion} refuses cold load with ${name} replay before config or prompt`, async t => {
  const h = setup(t, { descriptor: getCompanionById(companion), env: { ACP_FAKE_LOAD_REPLAY: replay, ACP_FAKE_MODELS: '["auto","local-model"]' } });
  const first = await h.finish(await h.send());
  const next = await h.finish(await h.send({ ...selection, text: 'follow-up' }));
  assert.equal(h.records.readJob(next.jobId).terminal.error, 'HistoryUnavailable');
  assert.equal(next.outcome, 'failed'); assert.equal(next.detail, 'history_unavailable');
  assert.equal(next.text, "The companion's saved session does not hold this thread's first task, so a follow-up would run without it. Start a new thread and include the context.");
  assert.equal(h.records.readThread('child').historyId, first.nativeRefs.historyId);
  assert.equal(h.frames('session/new').length, 1);
  assert.equal(h.frames('session/load').length, 1);
  assert.equal(h.frames('session/set_config_option').length, 0);
  assert.equal(h.frames('session/prompt').length, 1);
});

test('ACP accepts empty replay for a load-capable descriptor that does not require it', async t => {
  const h = setup(t, { env: { ACP_FAKE_LOAD_REPLAY: 'empty' } });
  await h.finish(await h.send());
  assert.equal((await h.finish(await h.send({ text: 'follow-up' }))).outcome, 'completed');
});

for (const [policy, kind, decision] of [['all', 'execute', undefined], ['edit', 'edit', 'allow'],
  ['edit', 'execute', 'deny'], ['none', 'edit', 'deny']]) {
  test(`Antigravity ${policy} policy handles a parent ${kind}`, async t => {
    const h = setup(t, { descriptor: getCompanionById('antigravity'), env: {
      AGENT_COMPANION_ANTIGRAVITY_PERMISSION: policy, ACP_FAKE_ASK_PERMISSION: '1', ACP_FAKE_PERMISSION_KIND: kind } });
    const result = await h.finish(await h.send());
    const frames = lines(h.trace);
    assert.deepEqual(frames[0].argv, policy === 'all' ? ['acp', '--dangerously-skip-permissions'] : ['acp']);
    assert.equal(frames.find(f => f.permissionAnswer)?.permissionAnswer.outcome.optionId, decision);
    assert.equal(result.outcome, 'completed');
    assert.equal(result.text, decision === 'deny' ? '' : 'ready');
  });
}

test('Antigravity omits turn usage when only context occupancy is reported', async t => {
  const h = setup(t, { descriptor: getCompanionById('antigravity'), env: { ACP_FAKE_USAGE: 'none' } });
  const result = await h.finish(await h.send());
  assert.equal(result.usage, null);
});

for (const effort of [undefined, 'low', 'max']) test(`Copilot session effort ${effort ?? 'inherits'}`, async t => {
  const h = setup(t, { descriptor: getCompanionById('copilot'), env: { ACP_FAKE_MODELS: '["auto","local-model"]', ACP_FAKE_THOUGHT_LEVELS: '["low","medium","high","xhigh","max"]' } });
  const result = await h.finish(await h.send({ effort }));
  const argv = lines(h.trace)[0].argv;
  assert.equal(argv.includes('--reasoning-effort'), false);
  assert.equal(argv.includes('--model'), false);
  assert.equal(result.effectiveModel, 'auto');
  assert.equal(result.effectiveEffort, effort ?? 'medium');
  assert.deepEqual(h.frames('session/set_config_option').map(f => f.params), effort === undefined ? [] :
    [{ sessionId: 'fake-sess-1', configId: 'reasoning_effort', value: effort }]);
});

for (const fault of ['refused', 'ignored', 'missing', 'confirmed']) test(`Copilot thought_level envelope: ${fault}`, async t => {
  const h = setup(t, { descriptor: getCompanionById('copilot'), env: { ACP_FAKE_THOUGHT_LEVELS: '["low","medium","high","xhigh","max"]',
    ACP_FAKE_IGNORE_EFFORT: fault === 'ignored' ? '1' : '', ACP_FAKE_MISSING_EFFORT: fault === 'missing' ? '1' : '' } });
  h.controller.providers.copilot = h.controller.providers.fake;
  const sent = await callTool({ action: 'send', companion: 'copilot', cwd: h.dir, task: 'hello',
    effort: fault === 'refused' ? 'none' : 'low' }, { controller: h.controller });
  if (fault === 'confirmed') {
    assert.equal(sent.status, 'still_running'); assert.equal(sent.effective_effort, 'low');
    const result = await h.finish({ jobId: sent.job_id }); assert.equal(result.effectiveEffort, 'low');
  } else {
    assert.equal(sent.status, 'failed');
    assert.equal(sent.meta.detail, fault === 'refused' ? 'EFFORT_NOT_ALLOWED' : 'CAPABILITY_UNAVAILABLE');
    assert.match(sent.content, fault === 'refused' ? /Use one of: low, medium, high, xhigh, max/ : /did not confirm effort/);
    assert.equal(h.frames('session/prompt').length, 0);
    assert.equal(h.frames('session/set_config_option').length, fault === 'refused' ? 0 : 1);
    assert.equal(h.records.readThread(sent.thread).effortOverride, undefined);
  }
  t.diagnostic('COPILOT_EFFORT_ENVELOPE ' + fault + ' ' + JSON.stringify(sent));
});

test('generic ACP thought_level uses the advertised id on new and load', async t => {
  const h = setup(t, { env: { ACP_FAKE_THOUGHT_LEVELS: '["low","medium"]', ACP_FAKE_THOUGHT_ID: 'thinking' } });
  await h.finish(await h.send({ effort: 'low' }));
  const second = await h.finish(await h.send({ text: 'follow-up' }));
  assert.equal(second.effectiveEffort, 'low');
  assert.equal(h.frames('session/load').length, 1);
  assert.deepEqual(h.frames('session/set_config_option').map(f => f.params.configId), ['thinking', 'thinking']);
});


for (const effort of [undefined, 'low']) test(`Antigravity config connection loss with ${effort ?? 'no'} effort remains HistoryUnavailable`, async t => {
  const h = setup(t, { descriptor: getCompanionById('antigravity') });
  h.childEnv.ACP_FAKE_MODEL_DISCONNECT = '1';
  const failed = await h.send({ model: 'gemini-3.8-flash', effort });
  assert.equal(failed.detail, 'history_create_failed');
  assert.equal(h.records.readJob(failed.jobId).terminal.error, 'HistoryUnavailable');
  assert.equal(h.frames('session/set_config_option').length, 1);
  assert.equal(h.frames('session/prompt').length, 0);
  assert.equal(h.records.readThread('child').effortOverride, undefined);
});

test('ACP acknowledges delivery without inventing a native turn id', async t => {
  const h = setup(t);
  const sent = await h.send();
  assert.equal(sent.acknowledged, true);
  const job = h.records.readJob(sent.jobId);
  assert.equal(job.nativeTurnId, null);
  assert.equal(job.nativeRefs.promptRequestId, h.frames('session/prompt')[0].id);
  const result = await h.finish(sent);
  assert.equal(result.nativeRefs.promptRequestId, h.frames('session/prompt')[0].id);
  assert.equal(Object.hasOwn(result.nativeRefs, 'promptId'), false);
});

const input = (h, sent, mode, text) => h.controller.intervene({ jobId: sent.jobId, from: 'user', mode, text });
const releasePrompt = (h, index) => writeFileSync(`${h.childEnv.ACP_FIXTURE_GATE}.${h.frames('session/prompt')[index].id}`, '');

test('Antigravity queues on the live process and session, keeping both answers without invented turn ids', async t => {
  const h = setup(t, { descriptor: getCompanionById('antigravity') });
  h.childEnv.ACP_FIXTURE_GATE = join(h.dir, 'release');
  const sent = await h.send({ model: 'gemini-3.8-flash' });
  await until(() => h.progress.some(p => p.partialText === 'ready'));
  const queued = await input(h, sent, 'queue', 'CONTINUATION\nonly this text');
  assert.equal(queued.ok, true);
  assert.equal(h.frames('session/prompt').length, 1);
  const progressOffset = h.progress.length;
  releasePrompt(h, 0);
  await until(() => h.frames('session/prompt').length === 2);
  await until(() => h.progress.some(p => p.partialText === 'continued'));
  assert.equal(h.progress[progressOffset].partialText, '');
  assert.equal(h.progress[progressOffset].activeCommand, null);
  assert.equal(h.progress[progressOffset].retry, null);
  releasePrompt(h, 1);
  const result = await h.finish(sent);
  assert.deepEqual(result.turns.map(t => [t.nativeTurnId, t.text]), [[null, 'ready'], [null, 'continued']]);
  assert.deepEqual(result.turns.map(t => t.messages), [[sent.jobId], [queued.id]]);
  assert.deepEqual(result.nativeTurnIds, []); assert.equal(result.usage.total_tokens, 2 * 18109);
  assert.equal(result.interventions[0].state, 'answered');
  assert.deepEqual(h.frames('session/prompt').map(f => f.params), [
    { sessionId: 'fake-sess-1', prompt: [{ type: 'text', text: 'exact text\n  with spacing' }] },
    { sessionId: 'fake-sess-1', prompt: [{ type: 'text', text: 'CONTINUATION\nonly this text' }] },
  ]);
  assert.equal(h.supervisors.length, 1); assert.equal(h.frames('initialize').length, 1);
  assert.equal(h.frames('session/new').length, 1); assert.equal(h.frames('session/load').length, 0);
  assert.equal(h.frames('session/set_config_option').length, 1);
});

test('Antigravity waits for the cancelled prompt response, then sends only new text on the live session', async t => {
  const h = setup(t, { descriptor: getCompanionById('antigravity') });
  h.childEnv.ACP_FIXTURE_GATE = join(h.dir, 'release');
  const sent = await h.send({ text: 'sleep:60000 original task' });
  const replacing = input(h, sent, 'interrupt', 'CONTINUATION\nnew text alone');
  await until(() => h.frames('session/cancel').length === 1);
  assert.equal(h.frames('session/prompt').length, 1);
  releasePrompt(h, 0); await replacing;
  await until(() => h.frames('session/prompt').length === 2);
  releasePrompt(h, 1);
  const result = await h.finish(sent);
  assert.deepEqual(result.turns.map(t => [t.outcome, t.text]), [['interrupted', 'interrupted before answering'], ['completed', 'continued']]);
  assert.deepEqual(result.nativeTurnIds, []); assert.deepEqual(result.turns.map(t => t.usage.total_tokens), [8931, 18109]);
  assert.equal(result.usage.total_tokens, 8931 + 18109);
  assert.equal(result.interventions[0].state, 'answered');
  assert.deepEqual(h.frames('session/prompt')[1].params, { sessionId: 'fake-sess-1', prompt: [{ type: 'text', text: 'CONTINUATION\nnew text alone' }] });
  assert.equal(h.frames('session/load').length, 0); assert.equal(h.frames('session/new').length, 1);
  assert.equal(h.frames('initialize').length, 1); assert.equal(h.supervisors.length, 1);
});

// A second prompt cancels the running one, so a Copilot without the steering request cannot steer.
test('Copilot without the steering request refuses steer without writes; interrupt cancels, then it and the queued message run as later prompts', async t => {
  const h = setup(t, { descriptor: getCompanionById('copilot') });
  const sent = await h.send({ text: 'sleep:60000' });
  assert.deepEqual(h.controller.status({ jobId: sent.jobId }).interventions, { default: 'queue', steer: false, queue: true, interrupt: true });
  assert.deepEqual(await input(h, sent, 'steer', 'not supported'), { ok: false, status: 'intervention_unavailable', reason: 'capability' });
  assert.deepEqual(h.records.readJob(sent.jobId).interventions, []);
  assert.equal((await input(h, sent, 'queue', 'QUEUED')).ok, true);
  assert.equal(h.frames('session/cancel').length, 0); assert.equal(h.frames('session/prompt').length, 1);
  assert.equal((await input(h, sent, 'interrupt', 'NOW')).ok, true);
  const result = await waitForResult(h.controller, { thread: 'child', jobId: sent.jobId });
  assert.equal(h.frames('session/cancel').length, 1);
  assert.deepEqual(h.frames('session/prompt').map(f => f.params.prompt[0].text), ['sleep:60000', 'NOW', 'QUEUED']);
  assert.deepEqual(result.turns.map(turn => turn.outcome), ['interrupted', 'completed', 'completed']);
  assert.deepEqual(result.interventions.map(i => [i.mode, i.state]), [['queue', 'answered'], ['interrupt', 'answered']]);
});

const steerable = (t, env = {}, options = {}) => setup(t, { descriptor: getCompanionById('copilot'), env: { ACP_FAKE_STEERING: '1', ...env }, ...options });
const endWork = h => h.adapters[0].connection._sendNotification('_fixture/next', {});
const steers = h => h.frames('_session/steering').map(f => f.params.prompt[0].text);
const prompts = h => h.frames('session/prompt').map(f => f.params.prompt[0].text);

test('Copilot steers the running turn through its own request and gives one answer; an omitted mode still queues', async t => {
  const h = steerable(t);
  h.controller.providers.copilot = h.controller.providers.fake;
  const sent = await h.send({ companion: 'copilot', text: 'sleep:60000' });
  const call = args => callTool(args, { controller: h.controller });
  assert.deepEqual((await call({ action: 'status', job_id: sent.jobId })).interventions, { default: 'queue', steer: true, queue: true, interrupt: true });
  const later = await call({ action: 'send', thread: 'child', task: 'CONTINUATION later' });
  assert.equal(later.mode, 'queue');
  assert.deepEqual(steers(h), []);
  const text = 'also do this\n  exactly';
  const { delivery, intervention_id, ...ack } = await call({ action: 'send', thread: 'child', task: text, mode: 'steer' });
  // Copilot says the message is in the turn. It does not say when the model reads it.
  assert.deepEqual(ack, { ok: true, accepted: true, confirmed: false, nativeTurnId: null, action: 'send', status: 'intervened',
    thread: 'child', job_id: sent.jobId, mode: 'steer' });
  assert.deepEqual(h.frames('_session/steering')[0].params, { sessionId: 'fake-sess-1', prompt: [{ type: 'text', text }] });
  assert.equal(h.records.readJob(sent.jobId).interventions[1].state, 'joined');
  endWork(h);
  const result = await h.finish(sent);
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(result.turns.map(turn => [turn.messages, turn.text]),
    [[[sent.jobId, intervention_id], 'ready\n\n' + text], [[later.intervention_id], 'continued']]);
  assert.deepEqual(prompts(h), ['sleep:60000', 'CONTINUATION later']);
  assert.equal(h.frames('session/cancel').length, 0);
  assert.deepEqual((await call({ action: 'wait', job_id: sent.jobId })).meta.interventions, [
    { from: 'caller', mode: 'queue', state: 'answered', first_line: 'CONTINUATION later' },
    { from: 'caller', mode: 'steer', state: 'answered', first_line: 'also do this' },
  ]);
});

test('a Copilot steer that finds the turn over becomes the next prompt once, ahead of the queue', async t => {
  const h = steerable(t);
  h.childEnv.ACP_FIXTURE_GATE = join(h.dir, 'release');
  const sent = await h.send();
  await until(() => h.progress.some(p => p.partialText === 'ready')); // The work is over; its prompt response is held.
  await input(h, sent, 'queue', 'QUEUED');
  const { id, ...ack } = await input(h, sent, 'steer', 'CONTINUATION steer');
  assert.deepEqual(ack, { ok: true, nextPrompt: true });
  assert.equal(h.records.readJob(sent.jobId).interventions[1].state, 'accepted');
  assert.deepEqual(prompts(h).slice(1), [], 'it waits for the prompt response');
  for (const index of [0, 1, 2]) {
    await until(() => h.frames('session/prompt').length === index + 1);
    releasePrompt(h, index);
  }
  const result = await h.finish(sent);
  assert.deepEqual(prompts(h).slice(1), ['CONTINUATION steer', 'QUEUED']);
  assert.deepEqual(steers(h), ['CONTINUATION steer']);
  assert.deepEqual(result.turns[1], { nativeTurnId: null, messages: [id], outcome: 'completed', text: 'continued', usage: result.turns[1].usage });
  assert.deepEqual(result.interventions.map(i => i.state), ['answered', 'answered']);
});

test('a Copilot steer without an answer is DeliveryUnknown after 10 s and is never resent', async t => {
  const clock = new ManualClock();
  const h = steerable(t, { ACP_FAKE_STEERING: 'silent' }, { clock });
  const sent = await h.send({ text: 'sleep:60000' });
  const steering = input(h, sent, 'steer', 'lost'), refused = assert.rejects(steering, { code: 'DeliveryUnknown' });
  await until(() => steers(h).length === 1);
  await clock.advance(9999);
  let settled = false; steering.catch(() => {}).then(() => { settled = true; });
  await clock.flush();
  assert.equal(settled, false);
  await clock.advance(1);
  await refused;
  assert.equal(h.records.readJob(sent.jobId).interventions[0].state, 'unanswered');
  endWork(h);
  const result = await h.finish(sent);
  assert.equal(result.outcome, 'completed'); assert.equal(result.text, 'ready');
  assert.equal(result.interventions[0].state, 'unanswered');
  assert.deepEqual(steers(h), ['lost']); assert.deepEqual(prompts(h), ['sleep:60000']);
});

// Copilot measured 14.9 s behind a slow MCP server (1.0.129, 2026-12-23).
for (const [late, state] of [['injected', 'answered'], ['promptRequired', 'not_delivered']]) test(`a Copilot steer answered ${late} after the deadline ends as ${state} and is never resent`, async t => {
  const clock = new ManualClock();
  const h = steerable(t, { ACP_FAKE_HOLD: '_session/steering' }, { clock });
  const sent = await h.send({ text: 'sleep:60000' });
  const refused = assert.rejects(input(h, sent, 'steer', 'late'), { code: 'DeliveryUnknown' });
  await until(() => lines(h.trace).some(f => f.held === '_session/steering'), 'the held steer');
  await clock.advance(10_000);
  await refused;
  const state$ = () => h.records.readJob(sent.jobId).interventions[0].state;
  assert.equal(state$(), 'unanswered');
  if (late === 'injected') {
    h.adapters[0].connection._sendNotification('_fixture/release', {});
    await until(() => state$() === 'joined', 'the late answer');
    endWork(h);
  } else {
    // The answer says that no turn took it, and arrives while the job still runs.
    h.adapters[0].connection._onLine(JSON.stringify({ jsonrpc: '2.0', id: h.adapters[0].connection.requestId, result: { outcome: 'promptRequired' } }));
    await until(() => state$() === 'not_delivered', 'the late answer');
    endWork(h);
  }
  const result = await h.finish(sent);
  assert.equal(result.interventions[0].state, state);
  assert.deepEqual(result.turns.map(turn => turn.messages.length), [late === 'injected' ? 2 : 1]);
  assert.deepEqual(prompts(h), ['sleep:60000']);
});

for (const stop of ['cancel', 'interrupt']) test(`a Copilot steer followed by ${stop} is not reported as answered`, async t => {
  const h = steerable(t);
  const sent = await h.send({ text: 'sleep:60000' });
  await input(h, sent, 'steer', 'never read');
  if (stop === 'cancel') await h.controller.cancel({ thread: 'child', jobId: sent.jobId });
  else await input(h, sent, 'interrupt', 'NOW');
  const result = await h.finish(sent);
  assert.equal(result.turns[0].outcome, 'interrupted');
  assert.deepEqual(result.interventions.map(i => i.state), stop === 'cancel' ? ['unanswered'] : ['unanswered', 'answered']);
  assert.deepEqual(prompts(h).slice(1), stop === 'cancel' ? [] : ['NOW']);
  assert.deepEqual(steers(h), ['never read']);
});

test('ACP resets the usage window and collectors for each descriptor-enabled bridge turn', async t => {
  const descriptor = fakeAcpDescriptor(), usage = descriptor.acp.usage, windows = [];
  descriptor.capabilities.interventions = getCompanionById('antigravity').capabilities.interventions;
  descriptor.acp.usage = args => { windows.push(args.sinceMs); return usage(args); };
  const h = setup(t, { descriptor });
  h.childEnv.ACP_FIXTURE_GATE = join(h.dir, 'release');
  const sent = await h.send();
  await input(h, sent, 'queue', 'CONTINUATION');
  const firstSince = h.adapters[0].turn.sinceMs;
  releasePrompt(h, 0);
  await until(() => h.frames('session/prompt').length === 2);
  const nextSince = h.adapters[0].turn.sinceMs;
  releasePrompt(h, 1);
  const result = await h.finish(sent);
  assert.deepEqual(windows, [firstSince, nextSince]); assert.ok(nextSince > firstSince);
  assert.deepEqual(result.turns.map(t => [t.text, t.usage.input_tokens]), [['ready', 1234], ['continued', 1234]]);
  assert.equal(result.usage.input_tokens, 2468); assert.equal(h.supervisors.length, 1);
});

const endTurn = { stopReason: 'end_turn' };
for (const [usage, cancelled] of [['copilot', 0], ['copilot-1.0.113', undefined]]) test(`Copilot's growing counters count each prompt once, a cancelled one as ${cancelled}`, async t => {
  const h = setup(t, { descriptor: getCompanionById('copilot'), env: { ACP_FIXTURE_USAGE: usage } });
  const sent = await h.send({ text: 'sleep:60000' });
  await input(h, sent, 'queue', 'sleep:60000');
  endWork(h);
  await until(() => h.records.readJob(sent.jobId).interventions[0].state === 'delivered');
  await input(h, sent, 'interrupt', 'NOW');
  const result = await h.finish(sent);
  assert.deepEqual(result.turns.map(turn => [turn.outcome, turn.usage?.input_tokens]), [['completed', 1234], ['interrupted', cancelled], ['completed', 1234]]);
  assert.deepEqual(result.usage, { source: 'copilot-acp', input_tokens: 2 * 1234, output_tokens: 2 * 56, cached_input_tokens: 2 * 100,
    cache_write_input_tokens: null, reasoning_output_tokens: null, total_tokens: 2 * 1290 });
  // A follow-up's process loads the session and counts from zero.
  assert.equal((await h.finish(await h.send({ text: 'follow-up' }))).usage.input_tokens, 1234);
});

const usageUpdate = { sessionUpdate: 'usage_update', used: 123, size: 1000 };
const message = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const command = (id, rawInput = {}) => ({ sessionUpdate: 'tool_call', kind: 'execute', title: 'run_command',
  toolCallId: id, status: 'in_progress', rawInput });
const completed = id => ({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' });
const background = [command('one'), message('Waiting.'), usageUpdate, endTurn];

const scriptedAgy = (t, batches, env) => scriptedAcp(t, 'antigravity', batches, env);

async function scriptedAcp(t, companion, batches, env = {}) {
  const clock = new ManualClock();
  const h = setup(t, { descriptor: getCompanionById(companion), clock,
    env: { ACP_FAKE_BATCHES: JSON.stringify([[], ...batches]), ...env } });
  const adapter = h.controller.providers.fake.create();
  await adapter.start({ cwd: h.dir, env: h.childEnv, supervisor: h.controller.createSupervisor({}) });
  const { historyId } = await adapter.openHistory({});
  const next = async () => {
    await adapter.connection._sendRequest('_fixture/next', {});
    await clock.flush();
  };
  // `during` runs once the prompt is written and before the agent's first frame.
  const begin = async during => {
    const accepted = adapter.deliver({ text: 'fixture prompt' });
    during?.();
    await next();
    await accepted;
  };
  return { ...h, adapter, clock, historyId, next, begin };
}

// The frames of Copilot CLI 1.0.129 (2026-12-24, scripted model), one turn each: only the model's text
// has a messageId, a subagent's text and notices name its agent, and Copilot's own lines have neither.
const said = (text, messageId, agentId) => ({ ...message(text), ...(messageId && { messageId }), ...(agentId && { _meta: { 'github.com/copilot': { agentId } } }) });
const retrying = said('Info: Request failed due to a transient API error. Retrying...');
const cut = said('Info: Response was interrupted due to a server error. Retrying...');
const refused = said('Error: 400 fixture');
const answers = [
  ['a created file', [said('Making it.', 'one'), command('c'), said('Info: /work/a.txt'), completed('c'), usageUpdate, said('created it', 'two')], 'Making it.\n\ncreated it'],
  ['a file named between two chunks of one message', [said('part one ', 'one'), said('Info: /work/a.txt'), said('part two', 'one')], 'part one part two'],
  ['a retried model call', [retrying, usageUpdate, retrying, usageUpdate, said('recovered', 'one')], 'recovered'],
  ['a warning', [said('Warning: Static context is using 77% of the context window.'), usageUpdate, said('done', 'one')], 'done'],
  ['a cancelled turn', [said('Info: Operation cancelled by user'), { stopReason: 'cancelled' }], ''],
  ['a cancelled turn with some text', [said('Let me ', 'one'), said('look.', 'one'), said('Info: Operation cancelled by user'), { stopReason: 'cancelled' }], 'Let me look.'],
  ['a refused turn', [refused], 'Error: 400 fixture'],
  ['a turn refused after a retry', [retrying, usageUpdate, refused], 'Error: 400 fixture'],
  ['a refusal after some text', [said('Let me look.', 'one'), command('c'), completed('c'), usageUpdate, refused], 'Let me look.'],
  ["a subagent's text", [command('task'), said('child ', 'one', 'kid'), said('answer', 'one', 'kid'), completed('task'), usageUpdate, said('parent answer', 'two')], 'parent answer'],
  ["a subagent's file", [command('task'), said('Info: /work/kid.txt', null, 'kid'), completed('task'), usageUpdate, said('parent answer', 'two')], 'parent answer'],
  ["a subagent's error and nothing else", [command('task'), said('Error: 400 child', null, 'kid'), completed('task')], ''],
  ['a subagent talking while the parent writes one message', [usageUpdate, said('part one ', 'one'), usageUpdate, said('child one ', 'kid-one', 'kid'), said('part two ', 'one'),
    said('child two', 'kid-one', 'kid'), command('kid-tool'), said('part three', 'one'), usageUpdate, said('Next.', 'two')], 'part one part two part three\n\nNext.'],
  ['a reply cut off and started again', [said('Making it.', 'one'), command('c'), completed('c'), usageUpdate, said('Half ', 'two'), said('an ans', 'two'), cut, usageUpdate, said('Whole ', 'three'), said('answer', 'three')], 'Making it.\n\nWhole answer'],
  ['a reply cut off twice', [said('Half', 'one'), cut, usageUpdate, said('Half again', 'two'), cut, usageUpdate, retrying, usageUpdate, said('Whole', 'three')], 'Whole'],
  ['a reply cut off and never finished', [said('Half an ans', 'one'), cut, usageUpdate, refused], 'Half an ans'],
  ["a reply cut off after a subagent's model call began inside it", [said('Half ', 'one'), usageUpdate, said('an ans', 'one'), cut, usageUpdate, said('Whole', 'two')], 'Whole'],
  ["a reply cut off after a subagent's tool finished inside it", [said('Half an ans', 'one'), { ...completed('kid-tool'), _meta: { 'github.com/copilot': { agentId: 'kid' } } }, cut, usageUpdate, said('Whole', 'two')], 'Whole'],
  ['a reply cut off after the session title arrived inside it', [said('Half an ans', 'one'), { sessionUpdate: 'session_info_update', title: 'Fixture' }, cut, usageUpdate, said('Whole', 'two')], 'Whole'],
  ['a call retried after a finished message', [said('First answer.', 'one'), usageUpdate, retrying, usageUpdate, said('Second answer.', 'two')], 'First answer.\n\nSecond answer.'],
  ["a model's own Info: line", [said('Info: this is the model speaking', 'one')], 'Info: this is the model speaking'],
  ['text without an id that is no notice', [message('plain '), message('text'), command('c'), completed('c'), message('more')], 'plain text\n\nmore'],
];
test("Copilot's answer is the model's own text", async t => {
  // One process answers a prompt per case. Each prompt starts on an empty batch.
  const turns = answers.map(([, updates]) => updates.at(-1).stopReason ? updates : [...updates, endTurn]);
  const h = await scriptedAcp(t, 'copilot', turns.flatMap(turn => [turn, []]));
  for (const [i, [name, , answer]] of answers.entries()) await t.test(name, async () => {
    await h.begin();
    const { outcome, text } = await h.adapter.observe({ onProgress() {} });
    assert.deepEqual([outcome, text], [turns[i].at(-1).stopReason === 'cancelled' ? 'interrupted' : 'completed', answer]);
    assert.equal(h.adapter.progress.partialText, answer, 'a running job shows the same text');
  });
});

test('Antigravity holds a running command through its follow-on reply and quiet period', async t => {
  const h = await scriptedAgy(t, [[message('Starting.'), command('one'), message('\n\nWaiting.'), usageUpdate, endTurn],
    [completed('one'), message('\n\nDO'), message('NE'), usageUpdate],
    [message('!')]]);
  await h.begin();
  const terminal = h.adapter.observe({ onProgress() {} });
  assert.equal(h.adapter.turn.finished, false);
  await h.clock.advance(180_000);
  assert.equal(h.adapter.turn.finished, false, 'no deadline while the command runs');
  await h.next();
  await h.clock.advance(2999);
  assert.equal(h.adapter.turn.finished, false);
  await h.next();
  assert.equal(h.progress.at(-1).partialText, 'Starting.\n\nWaiting.\n\nDONE!');
  await h.clock.advance(2999);
  assert.equal(h.adapter.turn.finished, false, 'later activity resets the quiet period');
  await h.clock.advance(1);
  const result = await terminal;
  assert.equal(result.outcome, 'completed');
  assert.equal(result.text, 'Starting.\n\nWaiting.\n\nDONE!');
  assert.deepEqual(result.usage, { source: 'antigravity-acp', input_tokens: 18021, output_tokens: 88,
    cached_input_tokens: 6842, cache_write_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 18109, partial: true });
  assert.equal(h.clock.timers.size, 0);
});

test('Antigravity sees end_turn in wire order when the same read already contains completion and another tool', async t => {
  const h = await scriptedAgy(t, [[...background, completed('one'), usageUpdate, command('two')],
    [completed('two'), message('\n\nFinal')], [usageUpdate]]);
  await h.begin();
  await h.clock.advance(120_000);
  assert.equal(h.adapter.turn.finished, false);
  await h.next();
  await h.clock.advance(3000);
  assert.equal(h.adapter.turn.finished, false, 'usage before the new tool cannot finish its reply');
  await h.next();
  await h.clock.advance(3000);
  assert.equal((await h.adapter.turn.terminal).text, 'Waiting.\n\nFinal');
});

test('Antigravity keeps a follow-on reply open across an edit and a slow next model call', async t => {
  const edit = { sessionUpdate: 'tool_call', kind: 'edit', title: 'File note.md', toolCallId: 'edit', status: 'in_progress' };
  const h = await scriptedAgy(t, [background, [completed('one'), usageUpdate, edit, completed('edit')],
    [message('\n\nFinal'), usageUpdate]]);
  await h.begin();
  await h.next();
  await h.clock.advance(60_000);
  assert.equal(h.adapter.turn.finished, false, 'a tool call after usage means the model answers again');
  await h.next();
  await h.clock.advance(3000);
  assert.equal((await h.adapter.turn.terminal).text, 'Waiting.\n\nFinal');
});

test('Antigravity ends a follow-on reply that went quiet after text with no usage update', async t => {
  const h = await scriptedAgy(t, [background, [completed('one')], [message('\n\nStill writing')]]);
  await h.begin();
  await h.next();
  await h.clock.advance(100_000);
  await h.next();
  await h.clock.advance(119_999);
  assert.equal(h.adapter.turn.finished, false);
  await h.clock.advance(1);
  assert.equal((await h.adapter.turn.terminal).text, 'Waiting.\n\nStill writing');
});

test('Antigravity silence after the work ended never ends the turn; an interrupt does', async t => {
  const h = await scriptedAgy(t, [[...background, completed('one')]]);
  await h.begin();
  await h.clock.advance(3_600_000);
  assert.equal(h.adapter.turn.finished, false, 'the agent may be retrying upstream before its reply');
  await h.adapter.interrupt();
  const result = await h.adapter.turn.terminal;
  assert.equal(result.outcome, 'interrupted');
  assert.equal(result.text, 'Waiting.');
  assert.equal(result.usage.partial, true);
  assert.equal(h.clock.timers.size, 0);
});

for (const [name, tool] of [
  ['pending ask_question', { sessionUpdate: 'tool_call', kind: 'other', title: 'ask_question', toolCallId: 'q', status: 'pending' }],
  ['daemon command', command('server', { IsDaemon: true })],
]) test(`Antigravity ends immediately with a ${name}`, async t => {
  const h = await scriptedAgy(t, [[tool, endTurn]]);
  await h.begin();
  assert.equal(h.adapter.turn.finished, true);
  const result = await h.adapter.turn.terminal;
  assert.equal(result.outcome, 'completed');
  assert.equal(result.usage.partial, undefined);
  assert.equal(h.clock.timers.size, 0);
});

const agyRoot = h => join(h.childEnv.GEMINI_HOME || join(h.dir, '.gemini'), 'antigravity-cli');
const childFiles = (h, state, children = ['child']) => saveSubagents(agyRoot(h), h.historyId, children, { state });
const launching = [{ sessionUpdate: 'tool_call', kind: 'other', title: 'invoke_subagent', toolCallId: 'launch', status: 'in_progress' },
  completed('launch'), message('Waiting.'), usageUpdate];
const launched = [...launching, endTurn];

test('Antigravity waits for the ALIVE child to report to its parent and for the parent reply', async t => {
  const h = await scriptedAgy(t, [launched, [message('\n\nReported'), usageUpdate]]);
  let dir;
  await h.begin(() => {
    dir = childFiles(h, 'SUBAGENT_STATE_ALIVE');
    writeFileSync(join(dir, 'task.json'), JSON.stringify({ sender: h.historyId + '/task-1' }));
    for (const path of ['read.json', 'undelivered/child.json']) writeFileSync(join(dir, path), '{"sender":"child"}');
  });
  await h.clock.advance(180_000);
  assert.equal(h.adapter.turn.finished, false);
  writeFileSync(join(dir, 'report.json'), '{"sender":"child"}');
  await h.next();
  await h.clock.advance(3000);
  assert.equal(h.adapter.turn.finished, true);
  assert.equal((await h.adapter.turn.terminal).text, 'Waiting.\n\nReported');
});

test('Antigravity polls native reports without a wire update and waits for the parent reply', async t => {
  const h = await scriptedAgy(t, [launched, [message('\n\nReported'), usageUpdate]], { GEMINI_HOME: '' });
  let dir;
  await h.begin(() => {
    dir = childFiles(h, 'SUBAGENT_STATE_ALIVE');
    // The directory already lists this child while its state file is being written.
    writeFileSync(join(dir, '..', 'subagents', 'child.json'), '{');
  });
  await h.clock.advance(30_000);
  writeFileSync(join(dir, 'report.json'), '{"sender":"child"}');
  await h.clock.advance(600_000);
  assert.equal(h.adapter.turn.finished, false, 'a report with no reply yet is not the end');
  await h.next();
  await h.clock.advance(3000);
  assert.equal(h.adapter.turn.finished, true);
  assert.equal((await h.adapter.turn.terminal).text, 'Waiting.\n\nReported');
  assert.equal(h.clock.timers.size, 0);
});

test('Antigravity ends immediately with a KILLED child', async t => {
  const h = await scriptedAgy(t, [launched]);
  await h.begin(() => childFiles(h, 'SUBAGENT_STATE_KILLED'));
  assert.equal(h.adapter.turn.finished, true);
  assert.equal((await h.adapter.turn.terminal).usage.partial, true, 'the prompt counts no tokens of the child');
});

// Measured on agy 1.6.2 (2026-12-23). A child's request names the parent's session, and the child
// at the start of its call id. A denial fails the call and ends the prompt within 4 ms. The child
// stays ALIVE on disk and never reports.
const attended = { AGENT_COMPANION_ANTIGRAVITY_PERMISSION: 'edit' };
const denial = (id, { title = 'echo child-ok', kind = 'execute' } = {}) => {
  const toolCall = { toolCallId: id, title, kind, status: 'pending', rawInput: { CommandLine: title } };
  return [{ sessionUpdate: 'tool_call', ...toolCall },
    { method: 'session/request_permission', id: 'ask', params: { toolCall, options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }] } },
    { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed' }];
};

test('Antigravity stops waiting for a child the bridge denied', async t => {
  const h = await scriptedAgy(t, [[...launching, ...denial('child:call_1'), endTurn]], attended);
  await h.begin(() => childFiles(h, 'SUBAGENT_STATE_ALIVE'));
  assert.equal(h.adapter.turn.finished, true);
  const result = await h.adapter.turn.terminal;
  assert.deepEqual([result.outcome, result.text, result.usage.partial], ['completed', 'Waiting.', true]);
  assert.equal(h.clock.timers.size, 0);
});

for (const last of ['reports', 'is denied too']) test(`Antigravity keeps waiting for the other child until it ${last}`, async t => {
  const h = await scriptedAgy(t, [[...launching, ...denial('one:call_1'), endTurn],
    last === 'reports' ? [message('\n\nTwo reported'), usageUpdate] : denial('two:call_2')], attended);
  let dir;
  await h.begin(() => { dir = childFiles(h, 'SUBAGENT_STATE_ALIVE', ['one', 'two']); });
  await h.clock.advance(180_000);
  assert.equal(h.adapter.turn.finished, false, 'the second child is still working');
  if (last === 'reports') writeFileSync(join(dir, 'report.json'), '{"sender":"two"}');
  await h.next();
  if (last === 'reports') await h.clock.advance(3000);
  assert.equal(h.adapter.turn.finished, true);
  assert.equal((await h.adapter.turn.terminal).text, last === 'reports' ? 'Waiting.\n\nTwo reported' : 'Waiting.');
  assert.equal(h.clock.timers.size, 0);
});

test("Antigravity's own denied call ends the turn, whatever its children do", async t => {
  const h = await scriptedAgy(t, [[...launching, ...denial('call_1'), endTurn]], attended);
  await h.begin(() => childFiles(h, 'SUBAGENT_STATE_ALIVE'));
  assert.equal(h.adapter.turn.finished, true);
});

test('Antigravity ends a follow-on reply at a denied call, because no answer follows one', async t => {
  const h = await scriptedAgy(t, [background, [completed('one'), usageUpdate, ...denial('call_2')]], attended);
  await h.begin();
  await h.next();
  assert.equal(h.adapter.turn.finished, true);
  assert.equal(h.clock.timers.size, 0);
});

test("Antigravity's own denied call ends the reply, and the turn once the running command is done", async t => {
  const h = await scriptedAgy(t, [background, denial('call_2'), [completed('one')]], attended);
  await h.begin();
  await h.next();
  await h.clock.advance(3_600_000);
  assert.equal(h.adapter.turn.finished, false, 'the command is still running');
  await h.next();
  assert.equal(h.adapter.turn.finished, true);
  assert.equal(h.clock.timers.size, 0);
});

test('an Antigravity steer after a denied call gets its own follow-on reply', async t => {
  const h = await scriptedAgy(t, [background, denial('call_2'), [], [message('\n\nSteered.'), usageUpdate, endTurn], [completed('one')], [message('\n\nDone.'), usageUpdate]], attended);
  await h.begin();
  await h.next();
  await h.adapter.steer({ text: 'more' });
  await h.next();
  await h.next();
  assert.equal(h.adapter.turn.finished, false, 'the denial ended the reply before the steer');
  await h.next();
  await h.clock.advance(3000);
  assert.equal((await h.adapter.turn.terminal).text, 'Waiting.\n\nSteered.\n\nDone.');
});

// After a steer, a denied child or the parent of a denied one still never reports. The companion itself goes on.
for (const [who, id, waits] of [['its own call', 'call_9', true], ['a child', 'child:call_9', false], ["a child's child", 'grandchild:call_9', false]]) {
  test(`Antigravity, steered after a denial of ${who}, ${waits ? 'waits' : 'does not wait'} for the child`, async t => {
    const h = await scriptedAgy(t, [[...launching, ...denial(id)], [], [firstAnswer, message('\n\nSteered.'), usageUpdate, endTurn], [message('\n\nReported.'), usageUpdate]], attended);
    await h.begin(() => childFiles(h, 'SUBAGENT_STATE_ALIVE'));
    await h.adapter.steer({ text: 'more' });
    await h.next();
    await h.clock.advance(3_600_000);
    assert.equal(h.adapter.turn.finished, !waits);
    if (!waits) return;
    childFiles(h, 'SUBAGENT_STATE_KILLED');
    await h.next();
    await h.clock.advance(3000);
    assert.equal((await h.adapter.turn.terminal).text, 'Waiting.\n\nSteered.\n\nReported.');
  });
}

// The denied call names a child's child, so nothing names the child that will not report. It was there already.
for (const steered of [false, true]) test(`Antigravity waits for a child started after the denial of a child's child${steered ? ' and a steer' : ''}`, async t => {
  const reply = [firstAnswer, message('\n\nMore.'), usageUpdate, endTurn], reported = [message('\n\nReported.'), usageUpdate];
  const h = await scriptedAgy(t, [[...launching, ...denial('grandchild:call_9')], ...(steered ? [[], reply] : [[endTurn]]), reported], attended);
  await h.begin(() => childFiles(h, 'SUBAGENT_STATE_ALIVE'));
  const dir = childFiles(h, 'SUBAGENT_STATE_ALIVE', ['later']);
  if (steered) await h.adapter.steer({ text: 'more' });
  await h.next();
  await h.clock.advance(3_600_000);
  assert.equal(h.adapter.turn.finished, false, 'the later child is still working');
  writeFileSync(join(dir, 'report.json'), '{"sender":"later"}');
  await h.next();
  await h.clock.advance(3000);
  assert.equal(h.adapter.turn.finished, true);
  assert.equal((await h.adapter.turn.terminal).text, steered ? 'Waiting.\n\nMore.\n\nReported.' : 'Waiting.\n\nReported.');
});

test('Antigravity ends the turn at a denied request that carries no call id', async t => {
  const h = await scriptedAgy(t, [[...launching, ...denial(undefined), endTurn]], attended);
  await h.begin(() => childFiles(h, 'SUBAGENT_STATE_ALIVE'));
  assert.equal(h.adapter.turn.finished, true);
});

// The conversation cancelled on 2026-12-23 still lists its child as ALIVE, with no report from it.
test('Antigravity does not wait for a child an earlier turn left behind', async t => {
  const h = await scriptedAgy(t, [launched, [message('Next.'), endTurn]]);
  await h.begin(() => childFiles(h, 'SUBAGENT_STATE_ALIVE'));
  assert.equal(h.adapter.turn.finished, false);
  await h.adapter.interrupt();
  await h.begin();
  assert.equal(h.adapter.turn.finished, true);
  const result = await h.adapter.turn.terminal;
  assert.deepEqual([result.outcome, result.text, result.usage.partial], ['completed', 'Next.', undefined]);
});

const refusal = 'permission check failed for unsandboxed "echo child-ok": user denied permission to run command:\necho child-ok';
const refusedCommand = { command: 'echo child-ok', exitCode: null, status: 'failed', denied: refusal };
const named = (kind, title) => ({ type: 'permission_denied', message: `The "edit" permission policy denied ${kind}: ${title}` });
for (const [name, id, saved, work] of [
  ["a child's command from the wire when nothing was saved", 'child:call_1', {}, { commands: [], errors: [named('execute', 'echo child-ok')] }],
  ["a child's command once, from its own history", 'child:call_1', { child: true }, { commands: [refusedCommand], errors: [] }],
  ["the companion's own command once", 'call_1', { parent: true }, { commands: [refusedCommand], errors: [] }],
  ['a request the summary has no line for', 'child:call_1', { kind: 'fetch', title: 'Read example.com' }, { commands: [], errors: [named('fetch', 'Read example.com')] }],
]) test(`Antigravity's result names ${name}`, async t => {
  const h = setup(t, { descriptor: getCompanionById('antigravity'), env: { ...attended,
    ACP_FAKE_BATCHES: JSON.stringify([[], [...launching, ...denial(id, saved), endTurn]]) } });
  h.controller.providers.antigravity = h.controller.providers.fake;
  const sent = await h.send({ companion: 'antigravity' });
  const root = agyRoot(h), step = { call: ['call_1', 'run_command', { CommandLine: 'echo child-ok' }], refusal };
  saveSubagents(root, 'fake-sess-1', ['child'], { spawnStepIndex: 0 });
  saveConversation(root, 'fake-sess-1', [{ call: ['launch', 'invoke_subagent', {}], result: 'Created.' }, ...(saved.parent ? [step] : [])]);
  if (saved.child) saveConversation(root, 'child', [step]);
  h.adapters[0].connection._sendNotification('_fixture/next', {});
  const result = await h.finish(sent);
  assert.deepEqual([result.outcome, result.text], ['completed', 'Waiting.']);
  assert.equal(lines(h.trace).find(f => f.id === 'ask').result.outcome.optionId, 'deny');
  assert.deepEqual({ commands: result.workSummary.commands, errors: result.workSummary.errors }, work);
});

test('Antigravity refuses delivery while open, then interrupts without another prompt response', async t => {
  const h = await scriptedAgy(t, [background]);
  await h.begin();
  assert.equal(h.adapter.turn.finished, false);
  await assert.rejects(h.adapter.deliver({ text: 'another prompt' }), { code: 'DeliveryUnknown' });
  await h.adapter.interrupt();
  await h.next(); // The fake has read the cancel and has sent no prompt response.
  assert.equal(h.frames('session/prompt').length, 1);
  assert.deepEqual(h.frames('session/cancel').map(f => f.params), [{ sessionId: h.historyId }]);
  const result = await h.adapter.turn.terminal;
  assert.equal(result.outcome, 'interrupted');
  assert.equal(result.text, 'Waiting.');
  assert.equal(h.clock.timers.size, 0);
});

for (const exit of ['close', 'disconnect']) test(`Antigravity ${exit} releases an open turn and its timer`, async t => {
  const h = await scriptedAgy(t, [background]);
  await h.begin();
  const lost = assert.rejects(h.adapter.turn.terminal, { code: 'ProviderLost' });
  if (exit === 'close') await h.adapter.close();
  else h.adapter.connection.child.stdin.end();
  await lost;
  assert.equal(h.clock.timers.size, 0);
});

for (const stopReason of ['cancelled', 'max_tokens']) test(`Antigravity honors ${stopReason} with unfinished work`, async t => {
  const h = await scriptedAgy(t, [[command('one'), { stopReason }]]);
  await h.begin();
  assert.equal(h.adapter.turn.finished, true);
  assert.equal((await h.adapter.turn.terminal).outcome, stopReason === 'cancelled' ? 'interrupted' : 'failed');
  assert.equal(h.clock.timers.size, 0);
});

for (const receipt of ['error', 'result', 'disconnect']) test(`Antigravity silent prompt receipt: ${receipt}`, async t => {
  const h = await scriptedAgy(t, [], { ACP_FAKE_RECEIPT: receipt });
  let ack, failure;
  h.adapter.deliver({ text: 'silent prompt' }).then(value => { ack = value; }, err => { failure = err; });
  await h.next().catch(err => { if (receipt !== 'disconnect') throw err; });
  assert.deepEqual(lines(h.trace).filter(f => f.method).map(f => f.method).slice(2, 4),
    ['session/prompt', '_agent_companion/received']);
  assert.deepEqual(h.frames('_agent_companion/received')[0].params, { sessionId: h.historyId });
  if (receipt === 'disconnect') assert.equal(failure?.code, 'DeliveryUnknown');
  else {
    assert.deepEqual(ack, { acknowledged: true, nativeTurnId: null, nativeRefs: { promptRequestId: h.frames('session/prompt')[0].id } });
    assert.equal(h.adapter.progress, null);
    assert.equal(h.adapter.turn.finished, false);
  }
});

test('Antigravity receipt write failure leaves delivery unknown', async t => {
  const h = await scriptedAgy(t, []);
  const stdin = h.adapter.connection.child.stdin, write = stdin.write.bind(stdin);
  t.mock.method(stdin, 'write', (frame, callback) => {
    if (JSON.parse(frame).method === '_agent_companion/received') {
      callback(Object.assign(new Error('fixture write failed'), { code: -32 }));
      return false;
    }
    return write(frame, callback);
  });
  let failure;
  h.adapter.deliver({ text: 'silent prompt' }).catch(err => { failure = err; });
  await h.next();
  assert.equal(failure?.code, 'DeliveryUnknown');
  assert.equal(h.frames('_agent_companion/received').length, 0);
});

const firstAnswer = { ...endTurn, promptIndex: 0, usage: { inputTokens: 10, outputTokens: 2 } };

test('Antigravity default steer joins the controller turn and sums both prompt answers', async t => {
  const h = setup(t, { descriptor: getCompanionById('antigravity'), clock: new ManualClock(),
    env: { ACP_FAKE_BATCHES: JSON.stringify([[message('First.')], [command('one'), firstAnswer],
      [completed('one'), message('\nSecond.'), endTurn]]) } });
  h.controller.providers.antigravity = h.controller.providers.fake;
  const sent = await h.send({ companion: 'antigravity' });
  const supervisor = h.supervisors[0];
  t.mock.method(supervisor, 'terminate', supervisor.terminate.bind(supervisor, { graceMs: 0 }));
  const call = args => callTool(args, { controller: h.controller });
  const catalog = await call({ action: 'catalog' });
  assert.deepEqual(catalog.companions.find(t => t.id === 'antigravity').capabilities.interventions,
    { default: 'steer', steer: true, queue: 'bridge', interrupt: true });
  const status = await call({ action: 'status', job_id: sent.jobId });
  assert.deepEqual(status.interventions, { default: 'steer', steer: true, queue: true, interrupt: true });
  const text = 'also do this\n  exactly';
  const ack = await call({ action: 'send', thread: 'child', task: text });
  assert.equal(ack.accepted, true); assert.equal(ack.confirmed, true);
  assert.equal(h.records.readJob(sent.jobId).interventions[0].state, 'joined');
  assert.deepEqual(h.frames('session/prompt')[1].params, { sessionId: 'fake-sess-1', prompt: [{ type: 'text', text }] });
  const adapter = h.adapters[0];
  assert.equal(adapter.turn.finished, false);
  assert.equal(adapter.clock.timers.size, 0, 'the superseded end_turn cannot start a follow-on wait');
  adapter.connection._sendNotification('_fixture/next', {});
  const result = await h.finish(sent);
  assert.equal(result.outcome, 'completed');
  assert.equal(result.text, 'First.\nSecond.');
  assert.deepEqual(result.turns.map(t => [t.nativeTurnId, t.messages]), [[null, [sent.jobId, ack.intervention_id]]]);
  assert.equal(result.interventions[0].state, 'answered');
  assert.deepEqual(result.usage, { source: 'antigravity-acp', input_tokens: 18031, output_tokens: 90,
    cached_input_tokens: 6842, cache_write_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 18121 });
});

test('Antigravity steer replaces an active follow-on wait and preserves partial usage', async t => {
  const h = await scriptedAgy(t, [background, [completed('one'), usageUpdate], [message('\nSteered.'), endTurn]]);
  await h.begin();
  assert.equal(h.clock.timers.size, 1);
  await h.adapter.steer({ text: 'continue' });
  await h.clock.advance(120_000);
  assert.equal(h.adapter.turn.finished, false);
  assert.equal(h.clock.timers.size, 0);
  await h.next();
  const result = await h.adapter.turn.terminal;
  assert.equal(result.outcome, 'completed');
  assert.equal(result.text, 'Waiting.\nSteered.');
  assert.equal(result.usage.partial, true);
  assert.equal(result.usage.total_tokens, 2 * 18109);
});

test('Antigravity counts a late first answer without changing the newest outcome', async t => {
  const h = await scriptedAgy(t, [[message('A')], [message('B'), endTurn], [{ ...firstAnswer, stopReason: 'cancelled' }]]);
  await h.begin();
  await h.adapter.steer({ text: 'more' });
  await h.next();
  const result = await h.adapter.turn.terminal;
  assert.equal(result.outcome, 'completed');
  assert.equal(result.text, 'AB');
  assert.equal(result.usage.total_tokens, 18121);
});

test('Antigravity follows only the last of two steers through background completion', async t => {
  const h = await scriptedAgy(t, [[message('A'), command('one')], [], [message('B'), endTurn],
    [firstAnswer, { ...endTurn, promptIndex: 1 }], [completed('one'), message('C'), usageUpdate]]);
  await h.begin();
  await h.adapter.steer({ text: 'second' });
  await h.adapter.steer({ text: 'third' });
  assert.equal(h.clock.timers.size, 1);
  await h.next();
  assert.equal(h.clock.timers.size, 1, 'late responses cannot replace the follow-on timer');
  await h.clock.advance(120_000);
  assert.equal(h.adapter.turn.finished, false);
  await h.next();
  await h.clock.advance(2999);
  assert.equal(h.adapter.turn.finished, false);
  await h.clock.advance(1);
  const result = await h.adapter.turn.terminal;
  assert.equal(result.outcome, 'completed');
  assert.equal(result.text, 'ABC');
  assert.equal(result.usage.total_tokens, 2 * 18109 + 12);
  assert.equal(result.usage.partial, true);
  assert.equal(h.clock.timers.size, 0);
});

for (const ackBy of ['receipt', 'response']) test(`Antigravity steer is acknowledged by its own ${ackBy}, not by the running prompt`, async t => {
  const h = await scriptedAgy(t, [[message('A')], [], [message('B'), firstAnswer], [endTurn]], { ACP_FAKE_HOLD: RECEIPT });
  const delivered = h.adapter.deliver({ text: 'fixture prompt' });
  await answerReceipt(h, 1);
  await delivered;
  await h.next();
  let ack;
  const steering = h.adapter.steer({ text: 'more' }).then(value => { ack = value; });
  await heldReceipts(h, 2);
  await h.next();
  assert.equal(ack, undefined, 'the first prompt can still write and answer');
  if (ackBy === 'receipt') {
    await answerReceipt(h, 2);
    await steering;
  }
  await h.next();
  await steering;
  assert.equal(ack.accepted, true);
  assert.equal((await h.adapter.turn.terminal).outcome, 'completed');
});

test('an Antigravity steer without an answer is DeliveryUnknown after 10 s, and the interrupt behind it runs', async t => {
  const clock = new ManualClock();
  const h = setup(t, { descriptor: getCompanionById('antigravity'), clock, env: { ACP_FAKE_HOLD: RECEIPT, ACP_FAKE_BATCHES: JSON.stringify([
    [], [], [{ stopReason: 'cancelled', promptIndex: 0 }, { stopReason: 'cancelled' }], [message('done'), endTurn]]) } });
  const sending = h.send();
  await answerReceipt(h, 1);
  const sent = await sending, state = () => h.records.readJob(sent.jobId).interventions[0].state;
  const refused = assert.rejects(input(h, sent, 'steer', 'lost'), { code: 'DeliveryUnknown' });
  const interrupting = input(h, sent, 'interrupt', 'NOW');
  await heldReceipts(h, 2);
  let settled = false; refused.then(() => { settled = true; });
  await clock.advance(9999);
  assert.equal(settled, false);
  await clock.advance(1);
  await refused;
  assert.equal(state(), 'unanswered');
  await until(() => h.frames('session/cancel').length === 1, 'the interrupt');
  h.adapters[0].connection._sendNotification('_fixture/next', {});
  await interrupting;
  const result = await h.finish(sent);
  assert.deepEqual(result.turns.map(turn => [turn.outcome, turn.text]), [['interrupted', 'interrupted before answering'], ['completed', 'done']]);
  assert.deepEqual(result.interventions.map(i => i.state), ['unanswered', 'answered']);
});

// The steer stays the turn's prompt: agy may have read it, and then its answer is the job's.
for (const late of ['receipt', 'answer']) test(`an Antigravity steer acknowledged late by its ${late} ends as answered`, async t => {
  const clock = new ManualClock();
  const h = setup(t, { descriptor: getCompanionById('antigravity'), clock, env: { ACP_FAKE_HOLD: RECEIPT, ACP_FAKE_BATCHES: JSON.stringify([
    [message('A')], [], [firstAnswer], [message('B'), endTurn]]) } });
  const sending = h.send();
  await answerReceipt(h, 1);
  const sent = await sending, state = () => h.records.readJob(sent.jobId).interventions[0].state;
  const refused = assert.rejects(input(h, sent, 'steer', 'late'), { code: 'DeliveryUnknown' });
  await heldReceipts(h, 2);
  await clock.advance(10_000);
  await refused;
  assert.equal(state(), 'unanswered');
  if (late === 'receipt') {
    await answerReceipt(h, 2);
    await until(() => state() === 'joined', 'the late receipt');
  }
  endWork(h);
  await clock.flush();
  assert.equal(h.records.readResult(sent.jobId), null, 'the first answer does not end the job');
  endWork(h);
  const result = await h.finish(sent);
  assert.equal(result.interventions[0].state, 'answered');
  assert.deepEqual(result.turns.map(turn => turn.messages), [[sent.jobId, result.interventions[0].id]]);
  assert.equal(h.frames('session/prompt').length, 2);
});

test('Antigravity interrupt after steer waits for the newest cancelled response', async t => {
  const h = await scriptedAgy(t, [[command('one')], [], [firstAnswer], [{ stopReason: 'cancelled' }]]);
  await h.begin();
  await h.adapter.steer({ text: 'more' });
  const interrupted = h.adapter.interrupt();
  await h.next();
  assert.equal(h.frames('session/cancel').length, 1);
  assert.equal(h.adapter.turn.finished, false);
  await h.next();
  await interrupted;
  const result = await h.adapter.turn.terminal;
  assert.equal(result.outcome, 'interrupted');
  assert.equal(result.usage.total_tokens, 18121);
  assert.equal(h.clock.timers.size, 0);
});

test('Antigravity refuses steer before and after a turn', async t => {
  const h = await scriptedAgy(t, [[endTurn]]);
  await assert.rejects(h.adapter.steer({ text: 'early' }), { code: 'TurnEnded', notTaken: true });
  await h.begin();
  await assert.rejects(h.adapter.steer({ text: 'late' }), { code: 'TurnEnded', notTaken: true });
  assert.equal(h.frames('session/prompt').length, 1);
});

test('Antigravity fails the turn when the newest prompt is refused', async t => {
  const h = await scriptedAgy(t, [[message('A')], [{ error: { code: -32603, message: 'steer refused' } }]]);
  await h.begin();
  // The refusal answers the steer, as its receipt would have a moment earlier.
  assert.equal((await h.adapter.steer({ text: 'more' })).accepted, true);
  const result = await h.adapter.turn.terminal;
  assert.equal(result.outcome, 'failed');
  assert.equal(result.detail, 'steer refused');
  assert.equal(result.text, 'A');
});

test('Antigravity loses the steered turn when the connection dies', async t => {
  const h = await scriptedAgy(t, [background, []]);
  await h.begin();
  await h.adapter.steer({ text: 'more' });
  const lost = assert.rejects(h.adapter.turn.terminal, { code: 'ProviderLost' });
  h.adapter.connection.child.stdin.end();
  await lost;
  assert.equal(h.clock.timers.size, 0);
});

// Grok Build 2.0.25 captures. Only the fields used by the parent are retained.
const grokNotice = (sessionUpdate, fields) => ({ method: '_x.ai/session_notification', params: { update: { sessionUpdate, ...fields } } });
const taskNotice = (sessionUpdate, fields) => ({ method: '_x.ai/' + sessionUpdate, params: { update: { sessionUpdate, ...fields } } });
const started = (task_id = 'call_a', command = 'sleep 2') => taskNotice('task_backgrounded', { task_id, command });
const finished = (task_id = 'call_a') => taskNotice('task_completed', { task_snapshot: { task_id } });
const promised = (task_id = 'call_a', shell = '101') => taskNotice('task_completed', { will_wake: true, task_snapshot: { task_id, output_file: `/x/terminals/${shell}.txt` } });
const reminder = (shell = '101') => ({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: `<system-reminder>\nBackground task "${shell}" completed (exit code: 0).\n</system-reminder>` } });
const awaited = (shell = '101') => ({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed',
  rawOutput: { type: 'TaskOutput', Result: { task_id: 'call_a', status: 'completed', output_file: `/x/terminals/${shell}.txt` } } });
const queue = runningPromptId => ({ method: '_x.ai/queue/changed', params: { entries: [], runningPromptId } });
const wakeEnd = prompt_id => grokNotice('turn_completed', { prompt_id, stop_reason: 'end_turn' });
const grokEnd = { ...endTurn, _meta: { modelId: 'fixture', usage: { inputTokens: 22, outputTokens: 14 } } };
const launch = [started(), message('interim')];
const wake = 'remote-turn-x';
const wakeDone = [wakeEnd('task-completed-call_a#x'), queue()];
async function scriptedGrok(t, batches) {
  const h = await scriptedAcp(t, 'grok', batches);
  return { ...h, async begin() {
    await h.begin();
    h.adapter.observe({ onProgress() {} });
  } };
}

for (const midturn of [false, true]) test('Grok waits through ' + (midturn ? 'a task finished mid-turn' : 'an explicit background command'), async t => {
  const switching = [finished(), queue(wake)];
  const h = await scriptedGrok(t, midturn
    ? [[started(), finished(), message('interim'), queue(wake), grokEnd], [message('woke'), message(' up'), ...wakeDone]]
    : [[...launch, grokEnd], switching, [message('woke'), message(' up'), ...wakeDone]]);
  await h.begin();
  if (!midturn) {
    assert.equal(h.progress.at(-1).activeCommand, 'sleep 2');
    await h.clock.advance(3600000);
    assert.equal(h.adapter.turn.finished, false);
    await h.next();
  }
  await h.clock.advance(3600000);
  assert.equal(h.adapter.turn.finished, false, 'running wake has no silence deadline');
  await h.next();
  await h.clock.advance(3000);
  const result = await h.adapter.turn.terminal;
  assert.equal(result.outcome, 'completed');
  assert.equal(result.text, 'interim\n\nwoke up');
  assert.equal(result.usage.partial, true);
});

test('Grok keeps two background commands and their wake answers distinct', async t => {
  const h = await scriptedGrok(t, [[started(), started('call_b', 'sleep 3'), message('interim'), grokEnd],
    [finished(), queue(wake), message('one'), ...wakeDone],
    [finished('call_b'), queue('remote-turn-y'), message('two'), wakeEnd('task-completed-call_b#y'), queue()]]);
  await h.begin();
  assert.equal(h.progress.at(-1).activeCommand, 'sleep 2');
  await h.next();
  await h.clock.advance(60_000);
  assert.equal(h.adapter.turn.finished, false);
  assert.equal(h.progress.at(-1).activeCommand, 'sleep 3');
  await h.next();
  await h.clock.advance(3000);
  assert.equal((await h.adapter.turn.terminal).text, 'interim\n\none\n\ntwo');
});

test('Grok holds the job through monitor event wakes, including one queued unseen', async t => {
  const event = taskNotice('monitor_event', { task_id: 'call_a' });
  const h = await scriptedGrok(t, [[queue('own'), started(), message('interim'), wakeEnd('own'), grokEnd, queue()],
    [event, queue('remote-turn-y'), message('one'), wakeEnd('task-completed-384238#y'), queue()],
    [finished(), queue(wake), event, message('done'), ...wakeDone, queue('remote-turn-z')],
    [message('two'), wakeEnd('task-completed-384238#z'), queue()]]);
  await h.begin();
  await h.next();
  await h.clock.advance(60_000);
  assert.equal(h.adapter.turn.finished, false, 'the monitor is still running');
  await h.next();
  await h.clock.advance(60_000);
  assert.equal(h.adapter.turn.finished, false, 'an event wake is running');
  await h.next();
  await h.clock.advance(3000);
  assert.equal((await h.adapter.turn.terminal).text, 'interim\n\none\n\ndone\n\ntwo');
});

test('Grok ends an ordinary prompt at once and allows a wake that starts just after the response', async t => {
  const h = await scriptedGrok(t, [[queue('own'), message('plain'), wakeEnd('own'), grokEnd, queue()],
    [queue('next'), started(), finished(), message('interim'), wakeEnd('next'), grokEnd, queue()],
    [queue(wake), message('woke'), ...wakeDone]]);
  await h.begin();
  const plain = await h.adapter.turn.terminal;
  assert.equal(plain.text, 'plain');
  assert.equal(plain.usage.partial, undefined, 'its own running prompt is not background work');
  const accepted = h.adapter.deliver({ text: 'again' });
  await h.next();
  await accepted;
  await h.clock.advance(1000);
  assert.equal(h.adapter.turn.finished, false);
  await h.next();
  await h.clock.advance(3000);
  assert.equal((await h.adapter.turn.terminal).text, 'interim\n\nwoke');
});

// Measured on grok-4.7: the narration before a tool call and the answer after it
// arrive as separate chunks with no whitespace between them.
test('Grok separates the text before a tool call from the answer after it', async t => {
  const h = await scriptedGrok(t, [[message('I will read it.'), command('one'), completed('one'),
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } }, message('DONE'), grokEnd]]);
  await h.begin();
  assert.equal((await h.adapter.turn.terminal).text, 'I will read it.\n\nDONE');
});

test('Grok isolates child sessions and holds the parent for a subagent wake', async t => {
  const child = (method, params) => ({ method, params: { ...params, sessionId: 'child' } });
  const h = await scriptedGrok(t, [[message('interim'), grokNotice('subagent_spawned', { subagent_id: 'sub', child_session_id: 'child' }), grokEnd],
    [child('_x.ai/queue/changed', { entries: [], runningPromptId: 'child-prompt' }),
      child('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: 'child-tool', title: 'run_terminal_command',
        rawInput: { command: 'sleep 2', description: 'fixture' } } }), child('session/update', { update: message('private child') }),
      child('_x.ai/session_notification', wakeEnd('child-prompt').params)],
    [grokNotice('subagent_finished', { subagent_id: 'sub', status: 'completed', will_wake: true })],
    [queue(wake), message('parent'), wakeEnd('subagent-completed-sub#x'), queue()]]);
  await h.begin();
  await h.next();
  await h.clock.advance(60_000);
  assert.equal(h.adapter.turn.finished, false);
  assert.deepEqual(h.adapter.turn.events.toolCalls, []);
  await h.next(); await h.clock.advance(1000);
  assert.equal(h.adapter.turn.finished, false, 'allow an invisible queued wake to start');
  await h.next(); await h.clock.advance(3000);
  assert.equal((await h.adapter.turn.terminal).text, 'interim\n\nparent');
});

test('Grok ignores a background_tasks snapshot alone', async t => {
  const snapshot = grokNotice('background_tasks', { tasks: [{ task_id: 'old', command: 'sleep 2', status: 'running' }] });
  const h = await scriptedGrok(t, [[snapshot, message('plain'), grokEnd]]);
  await h.begin();
  assert.equal(h.adapter.turn.finished, true);
});

// Grok Build 2.0.31, recorded 2026-12-31 with a scripted model. After `exhausted` another command can keep the job running.
const grokRetry = attempt => grokNotice('retry_state', { type: 'retrying', attempt, max_retries: 15, reason: 'API error (status 503 Service Unavailable): fixture refusal', error_type: 'api' });
test('Grok shows a refused call that it retries until the model speaks, calls a tool or is given up', async t => {
  const retry = attempt => ({ attempt, max_retries: 15, error: { type: 'api', message: 'API error (status 503 Service Unavailable): fixture refusal' } });
  const steps = [
    [[started(), grokRetry(1)], retry(1)],
    [[grokNotice('session_summary_generated', { session_summary: 'Run the fixture.' }), { sessionUpdate: 'session_info_update', title: 'Run the fixture.' }], retry(1)],
    [[grokRetry(2)], retry(2)],
    [[message('recovered')], null],
    [[grokRetry(1), { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } }], null],
    [[grokRetry(1), command('one')], null],
    [[grokRetry(1), grokNotice('retry_state', { type: 'exhausted', attempts: 0, reason: 'API error (status 429 Too Many Requests): fixture', is_rate_limited: true })], null],
  ];
  const h = await scriptedGrok(t, steps.map(([frames]) => frames));
  await h.begin();
  for (const [index, [, expected]] of steps.entries()) {
    if (index) await h.next();
    assert.deepEqual(h.progress.at(-1).retry, expected, 'after step ' + index);
  }
});

test('Grok settles a finished task without a wake and finishes ordinary prompts immediately', async t => {
  const h = await scriptedGrok(t, [[...launch, grokEnd], [finished()], [message('ordinary'), grokEnd]]);
  await h.begin();
  await h.clock.advance(60_000);
  assert.equal(h.adapter.turn.finished, false);
  await h.next();
  await h.clock.advance(3000);
  assert.equal(h.adapter.turn.finished, true);
  await h.adapter.deliver({ text: 'again' });
  await h.clock.flush();
  assert.equal(h.adapter.turn.finished, true, 'ordinary prompt needs no clock advance');
  const result = await h.adapter.turn.terminal;
  assert.equal(result.text, 'ordinary');
  assert.equal(result.usage.partial, undefined);
  assert.equal(h.clock.timers.size, 0);
});

// Recorded on 2.0.25 (2026-12-24) and 2.0.31 (2026-12-30). A promise made during a prompt or a wake
// counts too: its wake starts when that turn ends, unless Grok's model was told of the end before.
for (const [when, frames] of [
  ['while no prompt runs', [[...launch, grokEnd], [promised()]]],
  ['during a prompt', [[queue('own'), ...launch, promised(), wakeEnd('own'), queue(), grokEnd], []]],
  ['during another wake', [[...launch, grokEnd], [queue(wake), message('first'), promised(), wakeEnd('subagent-completed-sub#x'), queue()]]],
]) test(`Grok holds the job for a wake promised ${when}, however late it starts`, async t => {
  const h = await scriptedGrok(t, [...frames, [queue(wake), reminder(), message('woke'), ...wakeDone]]);
  await h.begin();
  await h.next();
  await h.clock.advance(3_600_000);
  assert.equal(h.adapter.turn.finished, false, 'Grok said this command wakes it');
  await h.next();
  await h.clock.advance(1999);
  assert.equal(h.adapter.turn.finished, false);
  await h.clock.advance(1);
  assert.match((await h.adapter.turn.terminal).text, /^interim(\n\nfirst)?\n\nwoke$/);
});

test('Grok holds the job for each of two promised wakes', async t => {
  const h = await scriptedGrok(t, [[...launch, started('call_b'), grokEnd], [promised(), promised('call_b', '102')],
    [queue(wake), reminder(), message('one'), ...wakeDone], [queue('remote-turn-y'), reminder('102'), message('two'), wakeEnd('task-completed-call_b#y'), queue()]]);
  await h.begin();
  await h.next();
  await h.next();
  await h.clock.advance(3_600_000);
  assert.equal(h.adapter.turn.finished, false, 'the first wake keeps only its own promise');
  await h.next();
  await h.clock.advance(3000);
  assert.equal((await h.adapter.turn.terminal).text, 'interim\n\none\n\ntwo');
});

// Grok drops a wake when its model already knows that the command ended.
for (const [known, frames] of [
  ['its model awaited the command', [queue('own'), ...launch, promised(), awaited(), wakeEnd('own'), queue(), grokEnd]],
  ['another wake names it', [queue('own'), ...launch, started('call_b'), promised(), promised('call_b', '102'), wakeEnd('own'), queue(), grokEnd,
    queue(wake), reminder(), reminder('102'), ...wakeDone]],
  // 2.0.31 named the wake of a monitored command after another command. Only the text was right.
  ['its own wake carries the id of another command', [...launch, grokEnd, promised(), queue(wake), reminder(), wakeEnd('task-completed-call_b#x'), queue()]],
]) test(`Grok stops waiting for a wake once ${known}`, async t => {
  const h = await scriptedGrok(t, [frames]);
  await h.begin();
  await h.clock.advance(1999);
  assert.equal(h.adapter.turn.finished, false);
  await h.clock.advance(1);
  assert.equal(h.adapter.turn.finished, true);
  assert.equal((await h.adapter.turn.terminal).outcome, 'completed');
});

test('Grok interrupt ends the wait for a promised wake, also for the next prompt', async t => {
  const h = await scriptedGrok(t, [[...launch, grokEnd], [promised()], [queue('next'), message('next'), wakeEnd('next'), grokEnd, queue()]]);
  await h.begin();
  await h.next();
  await h.adapter.interrupt();
  assert.equal((await h.adapter.turn.terminal).outcome, 'interrupted');
  await h.adapter.deliver({ text: 'again' });
  await h.clock.advance(3000);
  assert.equal(h.adapter.turn.finished, true);
  assert.equal((await h.adapter.turn.terminal).text, 'next');
});

test('Grok interrupt resolves the wait and the connection keeps its background state', async t => {
  const h = await scriptedGrok(t, [[...launch, grokEnd], [message('next'), grokEnd], [finished()]]);
  await h.begin();
  await h.adapter.interrupt();
  assert.equal((await h.adapter.turn.terminal).outcome, 'interrupted');
  await h.adapter.deliver({ text: 'again' });
  await h.clock.advance(60_000);
  assert.equal(h.adapter.turn.finished, false);
  await h.next(); await h.clock.advance(3000);
  assert.equal((await h.adapter.turn.terminal).text, 'next');
});

test('Grok ask-user gets method-not-found and the parent completes', async t => {
  const h = setup(t, { descriptor: getCompanionById('grok'), env: { ACP_FAKE_ASK_USER: '1' } });
  const result = await h.finish(await h.send());
  assert.equal(result.outcome, 'completed');
  assert.equal(lines(h.trace).find(r => r.askUserAnswer)?.askUserAnswer.code, -32601);
});

// Measured on 2.0.25 (2026-12-23): Grok retries an HTTP 429 once, then refuses the
// prompt. error.data is the reason, or holds it beside the counters of the calls that worked.
// The refusal took 295 ms or more, so the receipt's answer comes first.
const refusedPrompt = async (t, error) => {
  const h = setup(t, { descriptor: getCompanionById('grok'), env: { ACP_FAKE_BATCHES: JSON.stringify([[], [message('partial'), { error }]]) } });
  const sent = await h.send();
  h.adapters[0].connection._sendNotification('_fixture/next', {});
  return h.finish(sent);
};
const usedUp = "API error (status 429 Too Many Requests): subscription:free-usage-exhausted: You've used all the included free usage for model fixture for now. Usage resets over a rolling 24-hour window — tokens (actual/limit): 641435/600000. Upgrade to a Grok subscription for higher limits: https://grok.com/supergrok";
for (const [call, data, usage] of [
  ['first', usedUp, null],
  ['second', { message: usedUp, promptUsage: { inputTokens: 11, outputTokens: 7, totalTokens: 18, cachedReadTokens: 0,
    cacheCreationTokens: 0, reasoningTokens: 0, modelCalls: 1, numTurns: 1, usageIsIncomplete: true } },
  { source: 'grok-acp', input_tokens: 11, output_tokens: 7, cached_input_tokens: 0, cache_write_input_tokens: 0,
    reasoning_output_tokens: 0, total_tokens: 18, partial: true }],
]) test(`Grok used up its allowance on the ${call} model call: the job reports the reason and the usage`, async t => {
  const result = await refusedPrompt(t, { code: -32003, message: 'Rate limited', data });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.detail, usedUp);
  assert.equal(result.text, 'partial\n\n' + usedUp);
  assert.deepEqual(result.usage, usage);
});

test('Grok refuses a prompt before it answers the receipt: the job still reports the reason, the text and the usage', async t => {
  const data = { message: usedUp, promptUsage: { inputTokens: 11, outputTokens: 7, totalTokens: 18, usageIsIncomplete: true } };
  const h = setup(t, { descriptor: getCompanionById('grok'), env: { ACP_FAKE_HOLD: RECEIPT,
    ACP_FAKE_BATCHES: JSON.stringify([[], [message('partial'), { error: { code: -32003, message: 'Rate limited', data } }]]) } });
  const sending = h.send();
  await heldReceipts(h, 1);
  h.adapters[0].connection._sendNotification('_fixture/next', {});
  const result = await h.finish(await sending);
  assert.deepEqual([result.outcome, result.detail, result.text, result.usage?.total_tokens], ['failed', usedUp, 'partial\n\n' + usedUp, 18]);
});

// Measured on 2.0.25 (2026-12-23): a refused sign-in is "Internal error" with a reason that spans lines.
test('Grok refuses the sign-in: the job detail is the reason on one line', async t => {
  const result = await refusedPrompt(t, { code: -32603, message: 'Internal error',
    data: { message: 'Unauthorized (401) from http://127.0.0.1:1/v1/chat/completions: fixture bad credentials\n\n  Model:     fixture\n  Auth:      ApiKey', http_status: 401 } });
  assert.equal(result.outcome, 'failed');
  assert.equal(result.detail, 'Unauthorized (401) from http://127.0.0.1:1/v1/chat/completions: fixture bad credentials Model: fixture Auth: ApiKey');
  assert.equal(result.text, 'partial\n\n' + result.detail);
});

// Measured on 2.0.25 (2026-12-23): a refused wake has no prompt answer. Its end carries the error.
const refusedWake = (id, stop_reason, error) => [grokNotice('turn_completed', { prompt_id: `task-completed-${id}#x`, stop_reason, error }), queue()];
const rateLimited = { code: -32003, message: 'Rate limited', data: usedUp };
for (const [status, stopReason, error, reason] of [
  [429, 'rate_limit', rateLimited, usedUp],
  [500, 'error', { code: -32603, message: 'Internal error', data: { message: 'API error (status 500 Internal Server Error): fixture failure', http_status: 500 } },
    'API error (status 500 Internal Server Error): fixture failure'],
]) test(`Grok fails the job when a background wake is refused with ${status}`, async t => {
  const h = setup(t, { descriptor: getCompanionById('grok'), env: { ACP_FAKE_BATCHES: JSON.stringify([
    [...launch, grokEnd, finished(), queue(wake), ...refusedWake('call_a', stopReason, error)]]) } });
  const result = await h.finish(await h.send());
  assert.deepEqual([result.outcome, result.cause, result.detail], ['failed', 'companion_error', reason]);
  assert.equal(result.text, 'interim\n\n' + reason);
  assert.deepEqual([result.usage.input_tokens, result.usage.output_tokens, result.usage.partial], [22, 14, true]);
});

// Grok drops a refused wake from its history, so the next wake answers without that command's end.
// The last wake to end decides the job.
const twoWakes = async (t, first, second) => {
  const h = await scriptedGrok(t, [[started(), started('call_b', 'sleep 14'), message('interim'), grokEnd],
    [finished(), queue(wake), ...first], [finished('call_b'), queue('remote-turn-y'), ...second], [message('next'), grokEnd]]);
  await h.begin();
  await h.next();
  await h.clock.advance(60_000);
  assert.equal(h.adapter.turn.finished, false, 'the other command still holds the job');
  await h.next();
  await h.clock.advance(3000);
  return { h, result: await h.adapter.turn.terminal };
};
const answered = id => [message('second'), wakeEnd(`task-completed-${id}#y`), queue()];
test('Grok completes the job when a wake is answered after a refused one', async t => {
  const { result } = await twoWakes(t, refusedWake('call_a', 'rate_limit', rateLimited), answered('call_b'));
  assert.deepEqual([result.outcome, result.detail, result.text], ['completed', undefined, 'interim\n\nsecond']);
});
test('Grok fails the job when the last wake is refused, and not into the next prompt', async t => {
  const { h, result } = await twoWakes(t, answered('call_a'), refusedWake('call_b', 'rate_limit', rateLimited));
  assert.deepEqual([result.outcome, result.detail, result.text], ['failed', usedUp, 'interim\n\nsecond']);
  await h.adapter.deliver({ text: 'again' });
  assert.equal((await h.adapter.turn.terminal).outcome, 'completed');
});

// Measured on 2.0.25 (2026-12-23): a wake's end carries that wake's own counters, in the prompt's
// shape. They repeat neither the prompt's nor another wake's. Call n here spends 100*2^(n-1) in
// and 2^(n-1) out, so a sum names the calls it holds.
const counters = (n, extra) => ({ inputTokens: 100 * n, outputTokens: n, totalTokens: 101 * n, cachedReadTokens: 0, cacheCreationTokens: 0,
  reasoningTokens: 0, ...(n ? { modelUsage: { fixture: { inputTokens: 100 * n, outputTokens: n } } } : {}), ...extra });
const spentEnd = (prompt_id, n, extra) => grokNotice('turn_completed', { prompt_id, stop_reason: 'end_turn', usage: counters(n), ...extra });
const spentWake = (id, n, extra) => [queue('remote-turn-' + n), message('woke'), spentEnd(`task-completed-${id}#${n}`, n, extra), queue()];
const spentAnswer = n => ({ ...endTurn, _meta: { modelId: 'fixture', usage: counters(n) } });
const incomplete = { usageIsIncomplete: true };
for (const [name, wakes, total, partial] of [
  ['an answered background wake', [finished(), ...spentWake('call_a', 4)], 7],
  ['both answered monitor wakes', [taskNotice('monitor_event', { task_id: 'call_a' }), ...spentWake('384238', 4), finished(), ...spentWake('call_a', 8)], 15],
  ['the answered call of a refused wake', [finished(), ...spentWake('call_a', 4, { stop_reason: 'rate_limit', error: rateLimited, usage: counters(4, incomplete) })], 7, true],
  ['nothing for a wake refused on its first call', [finished(), ...spentWake('call_a', 0, { stop_reason: 'rate_limit', error: rateLimited, usage: counters(0, incomplete) })], 3, true],
]) test('Grok job usage counts ' + name, async t => {
  // The prompt's own end repeats the counters its answer carries.
  const h = await scriptedGrok(t, [[queue('own'), ...launch, spentEnd('own', 3), spentAnswer(3), queue()], wakes]);
  await h.begin();
  await h.next();
  await h.clock.advance(3000);
  const { usage } = await h.adapter.turn.terminal;
  assert.deepEqual([usage.input_tokens, usage.output_tokens, usage.total_tokens, usage.model, usage.partial], [100 * total, total, 101 * total, 'fixture', partial]);
});

// Recorded on 2.0.25 (2026-12-24). The prompt counts a subagent its model waited for. It leaves out one in the
// background, and says so only when that one is still running at the prompt's end. The start notices are the same.
const spawn = (output, more) => [command('spawn'), grokNotice('subagent_spawned', { subagent_id: 'sub', ...more }), ...output];
const subagentEnd = grokNotice('subagent_finished', { subagent_id: 'sub', tokens_used: 0, will_wake: false });
for (const [kind, frames, total, partial] of [
  ['in the background', [...spawn([{ ...completed('spawn'), rawOutput: { type: 'Text', text: 'Subagent started in background.' } }]), command('fg'), subagentEnd, completed('fg'),
    message('interim'), spentEnd('own', 7), queue(), spentAnswer(7), queue(wake), message('woke'), spentEnd('subagent-completed-sub#x', 8), queue()], 15, true],
  ['the model waited for', [...spawn([subagentEnd, { ...completed('spawn'), rawOutput: { type: 'SubagentCompleted', subagent_id: 'sub' } }]),
    message('answer'), spentEnd('own', 103), queue(), spentAnswer(103)], 103, undefined],
  // Recorded on 2.0.31 (2026-12-31): the prompt leaves these two out although their calls return the results.
  ['that a waited-for subagent started', [...spawn([grokNotice('subagent_spawned', { subagent_id: 'nested', spawner_session_id: 'sub' }), grokNotice('subagent_finished', { subagent_id: 'nested', tokens_used: 0, will_wake: false }),
    { ...completed('nested'), rawOutput: { type: 'SubagentCompleted', subagent_id: 'nested' } }, subagentEnd, { ...completed('spawn'), rawOutput: { type: 'SubagentCompleted', subagent_id: 'sub' } }]),
    message('answer'), spentEnd('own', 72), queue(), spentAnswer(72)], 72, true],
  ['that was continued', [...spawn([subagentEnd, { ...completed('spawn'), rawOutput: { type: 'SubagentCompleted', subagent_id: 'sub' } }], { attempt_id: 'spawn', effective_context_source: 'resumed', resumed_from: 'sub' }),
    message('answer'), spentEnd('own', 36), queue(), spentAnswer(36)], 36, true],
]) test(`Grok usage ${partial ? 'is partial' : 'is complete'} with a finished subagent ${kind}, and complete in the next turn`, async t => {
  const h = await scriptedGrok(t, [[queue('own'), ...frames], [], [queue('next'), message('next'), spentEnd('next', 16), queue(), spentAnswer(16)]]);
  const seen = ({ usage }) => [usage.output_tokens, usage.partial];
  await h.begin();
  await h.clock.advance(3000);
  assert.deepEqual(seen(await h.adapter.turn.terminal), [total, partial]);
  await h.begin();
  assert.deepEqual(seen(await h.adapter.turn.terminal), [16, undefined]);
});

// Measured on 2.0.25 (2026-12-23): the end of an interrupted wake came 29 ms after the cancel, when the next prompt was already sent.
test('Grok leaves an interrupted wake uncounted and says so, and keeps it out of the next turn', async t => {
  const h = await scriptedGrok(t, [[queue('own'), ...launch, spentEnd('own', 3), spentAnswer(3), queue()],
    [finished(), queue(wake), message('before the tool')],
    [spentEnd('task-completed-call_a#x', 4, { stop_reason: 'cancelled', usage: counters(4, incomplete) }), queue('next'), message('next'), spentEnd('next', 16), spentAnswer(16), queue()]]);
  await h.begin();
  await h.next();
  await h.adapter.interrupt();
  const seen = ({ outcome, usage }) => [outcome, usage.output_tokens, usage.partial];
  assert.deepEqual(seen(await h.adapter.turn.terminal), ['interrupted', 3, true]);
  await h.adapter.deliver({ text: 'again' });
  assert.deepEqual(seen(await h.adapter.turn.terminal), ['completed', 16, undefined]);
});

// Grok's saved session has no trace of a refused wake; only the wire tells why the job failed.
test('Grok lists the refused wake that failed the job in the work summary', async t => {
  const h = setup(t, { descriptor: getCompanionById('grok'), env: { ACP_FAKE_BATCHES: JSON.stringify([
    [...launch, grokEnd, finished(), queue(wake), ...refusedWake('call_a', 'rate_limit', rateLimited)]]) } });
  const result = await h.finish(await h.send());
  assert.deepEqual([result.outcome, result.detail], ['failed', usedUp]);
  assert.deepEqual(result.workSummary.errors, [{ type: 'Rate limited', message: usedUp }]);
});
