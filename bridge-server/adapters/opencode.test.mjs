import '../../test/sandbox-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { SANDBOX_HOME } from '../../test/sandbox-home.mjs';
import { waitForResult, ManualClock, until, deferred } from '../../test/controller/helpers.mjs';
import { ProcessSupervisor } from '../controller/process-supervisor.mjs';
import { Controller } from '../controller/controller.mjs';
import { Records } from '../controller/records.mjs';
import { pidAlive } from '../../bridge-server/controller/process-supervisor.mjs';
import { writeCompanionChecks } from '../../lib/state.mjs';
import { writeUiLauncher } from '../../lib/ui-launcher.mjs';
import { getCompanionById } from '../../lib/companion-registry.mjs';
import { opencodeProvider } from './opencode.mjs';
import { callTool, testLead } from '../../test/tool-call.mjs';

const fake = fileURLToPath(new URL('../../test/adapters/fake-opencode.mjs', import.meta.url));

for (const source of ['both', 'idle', 'assistant', 'empty-final']) test(`OpenCode quota explanation reaches wait and status from ${source}`, async t => {
  const partial = ['assistant', 'empty-final'].includes(source);
  const h = setup(t, { FAKE_OPENCODE_MODE: 'quota', FAKE_OPENCODE_QUOTA_SOURCE: source === 'empty-final' ? 'assistant' : source,
    FAKE_OPENCODE_PARTIAL: partial ? '1' : '0', FAKE_OPENCODE_EMPTY_FINAL: source === 'empty-final' ? '1' : '0' });
  const sent = await h.send();
  await h.finish(sent);
  const call = action => callTool({ action, job_id: sent.jobId }, { controller: h.controller });
  const waited = await call('wait'), status = await call('status');
  const message = 'Add usage credits or subscribe and save up to 66%: https://ollama.com/plans (ref: quota-fixture)';
  assert.equal(waited.status, 'failed'); assert.equal(waited.meta.cause, 'companion_error'); assert.equal(waited.meta.detail, undefined);
  assert.equal(waited.content, (partial ? 'answer: hello\n\n' : '') + message);
  assert.equal(status.partial_text, undefined);
  assert.equal(h.records.readResult(sent.jobId).text, waited.content);
  assert.doesNotMatch(JSON.stringify([waited, status]), /SECRET_|response|authorization/i);
  if (source === 'both') t.diagnostic('PROVIDER_ERROR_ENVELOPE opencode ' + JSON.stringify({ status: waited.status,
    cause: waited.meta.cause, detail: waited.meta.detail, content: waited.content }));
});

function setup(t, extra = {}) {
  const dir = realpathSync(mkdtempSync(join(SANDBOX_HOME, 'opencode-adapter-')));
  const bin = join(dir, 'opencode');
  writeFileSync(bin, `#!${process.execPath}\nawait import(${JSON.stringify(fake)});\n`, { mode: 0o700 });
  const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir,
    OPENCODE_BIN: bin, FAKE_OPENCODE_DIR: dir, AGENT_COMPANION_OPENCODE_MODEL: '', ...extra };
  writeCompanionChecks({ opencode: { ready: true, binary: bin, version: '2.2.5' } });
  const clock = new ManualClock();
  const records = new Records({ dir: join(dir, 'records') });
  const adapters = [], supervisors = [], advancedCleanup = new Set();
  const provider = opencodeProvider({ env });
  const create = provider.create;
  provider.create = () => { const adapter = create(); adapters.push(adapter); return adapter; };
  const controller = new Controller({ providers: { opencode: provider }, env, records, clock, createSupervisor(opts) {
    // Like test/controller/fixture-table.mjs: real processes/signals, fixture
    // identities instead of ps (denied by the macOS sandbox). No OS-census claim.
    const supervisor = new ProcessSupervisor({ ...opts, processTable: async () => {
      const pid = supervisor.record.pid;
      if (!pid) return new Map();
      const path = join(dir, `${pid}.json`);
      await until(() => existsSync(path) || !pidAlive(pid), 'fixture process identity');
      if (!existsSync(path)) return new Map();
      return new Map(JSON.parse(readFileSync(path, 'utf8')).filter(r => pidAlive(r.pid)).map(r => [r.pid, r]));
    } });
    supervisors.push(supervisor); return supervisor;
  } });
  t.after(async () => {
    for (const a of controller.live.values()) await settle(controller.cancel({ thread: a.record.thread, jobId: a.record.jobId }));
    await Promise.all(adapters.map(a => a.close()));
    for (const s of supervisors) {
      const stopping = s.terminate({ graceMs: 0 });
      await until(async () => (await s.verifyGone()).gone, 'fixture reaped');
      await clock.advance(500);
      await stopping;
    }
  });
  const send = (args = {}) => settle(controller.send({ thread: 'child', lead: testLead, companion: 'opencode', cwd: dir, text: 'hello', ...args }));
  const requests = () => existsSync(join(dir, 'requests.jsonl')) ? readFileSync(join(dir, 'requests.jsonl'), 'utf8').split('\n').slice(0, -1).map(JSON.parse) : []; // Whole lines: the fake can be writing one.
  const settle = async (promise) => {
    let result, error, done = false;
    promise.then(r => { result = r; done = true; }, e => { error = e; done = true; });
    await until(async () => {
      if (done) return true;
      // Advance polling delays between responses, leaving in-flight HTTP to real I/O.
      if (adapters.some(a => Object.keys(a.http.freeSockets).length)) {
        if ([...clock.timers.values()].some(timer => timer.at === clock.time + 25)) await clock.advance(25);
      }
      // Give actual child exit/reaping I/O time before advancing virtual cleanup
      // deadlines. Advancing on every yield can exhaust 500 ms before one exit.
      for (const s of supervisors) {
        if (s.terminating && !advancedCleanup.has(s) && [...clock.timers.values()].some(timer => timer.at === clock.time + 2000)) {
          advancedCleanup.add(s);
          await until(async () => (await s.verifyGone()).gone, 'fixture reaped after SIGTERM');
          await clock.advance(2000);
        }
      }
      return done;
    }, 'controller result');
    if (error) throw error;
    return result;
  };
  const finish = (sent) => settle(waitForResult(controller, { thread: records.readJob(sent.jobId).thread, jobId: sent.jobId, timeoutMs: 100_000 }));
  return { dir, env, clock, provider, controller, records, adapters, supervisors, send, settle, finish, requests };
}

test("a job's server never takes the automations role in the owner's OpenCode database", async t => {
  const path = join(realpathSync(mkdtempSync(join(SANDBOX_HOME, 'opencode-automations-'))), 'opencode.db');
  const owner = new DatabaseSync(path);
  t.after(() => owner.close());
  owner.exec('CREATE TABLE kv (key text PRIMARY KEY, value text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL)');
  const h = setup(t, { FAKE_OPENCODE_MODE: 'automations', FAKE_OPENCODE_DATABASE: path });
  assert.equal((await h.finish(await h.send())).outcome, 'completed');
  // Only the role is refused: the job's other rows are saved, and the owner's server can still take it.
  assert.deepEqual(owner.prepare('SELECT key FROM kv').all().map(r => r.key), ['other']);
  owner.exec("INSERT INTO kv VALUES ('automation:leader', '{}', 0, 0)");
  assert.equal(readFileSync(path + '.env', 'utf8'), 'undefined', 'a command the job runs must not inherit the guard');
});

// Node ignores the guard's variable, so OpenCode's Node build hands it to every command a job runs.
test("a Bun program the job runs keeps its own database when the server left it the guard", async t => {
  const path = join(realpathSync(mkdtempSync(join(SANDBOX_HOME, 'opencode-program-'))), 'program.db');
  const program = new DatabaseSync(path);
  t.after(() => program.close());
  program.exec('CREATE TABLE kv (key text PRIMARY KEY, value text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL)');
  const h = setup(t, { FAKE_OPENCODE_MODE: 'node-build', FAKE_OPENCODE_DATABASE: path });
  assert.equal((await h.finish(await h.send())).outcome, 'completed');
  assert.deepEqual(program.prepare('SELECT key FROM kv ORDER BY key').all().map(r => r.key), ['automation:leader', 'other']);
  assert.equal(readFileSync(path + '.env', 'utf8'), 'undefined', 'the program must not hand the guard on');
});

test('openHistory waits for the final OpenCode default before delivering', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'staged-catalog' });
  const start = h.clock.now();
  const sent = await h.send();
  assert.equal(sent.effectiveModel.id, 'first');
  // The fourth read first saw the final default, 75 ms into the poll.
  assert.equal(h.records.readJob(sent.jobId).deliveredAt - start, 75 + 250);
  const result = await h.finish(sent);
  assert.equal(result.text, 'answer: hello');
  assert.equal(result.effectiveModel.id, 'first');
});

test('an inherited OpenCode model with explicit effort pins the final default', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'staged-catalog' });
  const sent = await h.send({ effort: 'low' });
  const write = h.requests().find(r => r.method === 'POST' && r.path?.endsWith('/model'));
  assert.deepEqual(write?.body.model, { providerID: 'fixture', id: 'first', variant: 'soft' });
  assert.equal((await h.finish(sent)).outcome, 'completed');
});

test('listModels returns the full OpenCode catalog for effort selection', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'staged-catalog' });
  const sent = await h.send({ model: 'fixture/chosen', effort: 'low' });
  assert.deepEqual(h.adapters[0].models.map(m => m.id), ['first', 'second', 'chosen', 'bare', 'transient']);
  assert.equal((await h.finish(sent)).effectiveModel.variant, 'fast');
});

test('a permanently empty OpenCode default fails after the catalog deadline', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'empty-catalog' });
  const start = h.clock.now();
  const result = await h.send();
  assert.equal(result.detail, 'history_create_failed');
  assert.equal(h.records.readJob(result.jobId).terminal.at - start, 10_000);
  assert.match(result.text, /^OpenCode has no default model\./);
  assert.equal(h.requests().some(r => r.path?.endsWith('/prompt')), false);
});

test('an OpenCode default that loads after 5 seconds is used', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'empty-catalog' });
  const sending = h.send();
  await until(() => h.requests().some(r => r.path === '/api/model/default'));
  await h.clock.advance(5_000);
  writeFileSync(join(h.dir, 'catalog-loaded'), '');
  const sent = await h.settle(sending);
  assert.equal(sent.acknowledged, true, sent.text);
  assert.equal((await h.finish(sent)).outcome, 'completed');
});

test('a complete OpenCode catalog costs one quiet period across both reads', async t => {
  const h = setup(t);
  const start = h.clock.now();
  const sent = await h.send({ effort: 'low' });
  assert.equal(h.records.readJob(sent.jobId).deliveredAt - start, 250);
  assert.equal(h.requests().filter(r => r.path === '/api/model').length, 1);
  assert.equal((await h.finish(sent)).outcome, 'completed');
});

test('provider readiness is cached and never spawns; model gate and capabilities match the contract', t => {
  const h = setup(t);
  assert.equal(h.provider.enabled, true);
  assert.equal(h.provider.ready, true);
  assert.equal(h.provider.modelAllowed('fixture/model#fast'), true);
  assert.equal(h.provider.modelAllowed('malformed'), false);
  const { capabilities } = h.provider.create();
  assert.deepEqual(capabilities, { followUp: true, modelSelection: true, loadsHistory: true,
    interventions: getCompanionById('opencode').capabilities.interventions });
  assert.equal(capabilities.interventions, getCompanionById('opencode').capabilities.interventions);
  assert.deepEqual(h.requests(), []);
  writeCompanionChecks({ opencode: { ready: false } });
  assert.equal(opencodeProvider({ env: h.env }).ready, false);
});

test('new session and cold follow-up keep history, change PID, and record changing inherited defaults', async t => {
  const h = setup(t, { AGENT_COMPANION_OPENCODE_MODEL: 'fixture/ignored' });
  const text = 'exact text\nwith quotes " and unicode π';
  const first = await h.send({ text });
  assert.equal(first.acknowledged, true);
  const one = await h.finish(first);
  assert.equal(one.outcome, 'completed');
  assert.equal(one.text, 'answer: ' + text);
  assert.deepEqual(one.effectiveModel, { providerID: 'fixture', id: 'first', variant: 'default', source: 'inherited' });
  h.env.FAKE_OPENCODE_DEFAULT = 'second';
  const second = await h.send({ text: 'recall' });
  const two = await h.finish(second);
  assert.equal(two.text, text);
  assert.equal(two.nativeRefs.sessionId, one.nativeRefs.sessionId);
  assert.notEqual(h.records.readJob(first.jobId).processes.pid, h.records.readJob(second.jobId).processes.pid);
  assert.equal(two.effectiveModel.id, 'second');
  assert.equal(two.effectiveModel.source, 'inherited');
  assert.equal(two.usage.input_tokens, 11);
  assert.equal(two.usage.output_tokens, 3);
  assert.equal(two.usage.cost, 0.01);
  assert.ok(one.nativeRefs.messageId);
  assert.ok(one.nativeRefs.nativeTurnId);
  assert.equal(h.requests().filter(r => r.path === '/api/session' && r.method === 'POST').length, 1);
  assert.deepEqual(h.requests().filter(r => r.path?.endsWith('/prompt')).map(r => r.body), [{ text }, { text: 'recall' }]);
  assert.equal(h.requests().filter(r => r.path?.endsWith('/model') && r.method === 'POST').length, 0);
  for (const launch of h.requests().filter(r => r.argv)) {
    assert.deepEqual(launch.argv, ['serve', '--hostname', '127.0.0.1', '--port', '0']);
    assert.equal(launch.cwd, h.dir); assert.equal(launch.pwd, h.dir);
  }
  assert.equal(one.stopEvidence.gone, true); assert.equal(two.stopEvidence.gone, true);
  assert.equal(existsSync(join(h.dir, 'servers.json')), false);
  assert.doesNotMatch(JSON.stringify(h.records.listJobs()), /password|authorization/i);
});

for (const [label, extra, args] of [
  ['explicit selection', {}, { model: 'fixture/chosen#fast' }],
  ['explicit override of environment default', { AGENT_COMPANION_OPENCODE_MODEL: 'fixture/other' }, { model: 'fixture/chosen#fast' }],
]) test(`${label} is acknowledged before prompting and verified against execution metadata`, async t => {
  const h = setup(t, extra);
  const result = await h.finish(await h.send(args));
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(result.effectiveModel, { providerID: 'fixture', id: 'chosen', variant: 'fast', source: 'selected' });
  const calls = h.requests();
  assert.ok(calls.findIndex(r => r.path?.endsWith('/model') && r.method === 'POST') < calls.findIndex(r => r.path?.endsWith('/prompt')));
  assert.deepEqual(calls.find(r => r.path?.endsWith('/model') && r.method === 'POST').body, { model: { providerID: 'fixture', id: 'chosen', variant: 'fast' } });
});

for (const effort of [undefined, 'low']) for (const installed of [false, true]) test(`OpenCode without a model tells the lead how to pass or save one (effort ${effort}, launcher installed=${installed})`, async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'empty-catalog' });
  const root = join(import.meta.dirname, '../..'), bin = join(h.dir, '.local/bin');
  h.controller.env.PATH = bin + ':' + h.controller.env.PATH;
  if (installed) writeUiLauncher(bin, root);
  const cli = installed ? 'agent-companion' : 'bash "' + join(root, 'hooks/launch-ui.sh') + '"';
  const result = await h.settle(callTool({ action: 'send', companion: 'opencode', cwd: h.dir, task: 'hello', effort }, { controller: h.controller }));
  assert.equal(result.meta.detail, 'history_create_failed');
  assert.equal(result.content, 'OpenCode has no default model. Pass model on the send or save a default with ' + cli + ' defaults opencode model=provider/model.');
  assert.equal(h.requests().some(r => r.path?.endsWith('/prompt')), false);
});

for (const mode of ['model-rejected', 'model-ignored', 'bad-model-ack']) test(`${mode} refuses delivery`, async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: mode });
  const result = await h.settle(h.send({ model: 'fixture/chosen' }));
  assert.equal(result.outcome, 'failed');
  assert.equal(result.detail, 'history_create_failed');
  assert.doesNotMatch(result.text, /no default model/);
  assert.equal(h.requests().filter(r => r.path?.endsWith('/prompt')).length, 0);
  assert.equal(result.stopEvidence.gone, true);
});

test('execution model mismatch fails instead of claiming the selected model ran', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'execution-mismatch' });
  const result = await h.finish(await h.send({ model: 'fixture/chosen' }));
  assert.equal(result.outcome, 'failed');
  assert.equal(result.cause, 'companion_error');
  assert.equal(h.records.readJob(result.jobId).terminal.error, 'ModelSelectionMismatch');
  assert.equal(result.effectiveModel.id, 'different');
});

for (const mode of ['no-ack', 'bad-ack', 'hang-ack']) test(`${mode} yields DeliveryUnknown without a resend`, async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: mode });
  const sending = h.send();
  if (mode === 'hang-ack') {
    await until(() => h.requests().some(r => r.path?.endsWith('/prompt')));
    await h.clock.advance(60_000);
  }
  const result = await h.settle(sending);
  assert.equal(result.outcome, 'delivery_unknown');
  assert.equal(h.records.readJob(result.jobId).terminal.error, 'DeliveryUnknown');
  assert.equal(h.requests().filter(r => r.path?.endsWith('/prompt')).length, 1);
  assert.equal(result.stopEvidence.gone, true);
});

test('native interrupt records the tool PID and yields interrupted with the owned tree gone', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'tool' });
  const sent = await h.send();
  await until(() => h.supervisors[0].serialize().processes.length === 2, 'reported shell PID');
  assert.equal(h.records.readJob(sent.jobId).progress.activeCommand, 'fixture tool');
  const result = await h.settle(h.controller.cancel({ thread: 'child', jobId: sent.jobId }));
  assert.equal(result.outcome, 'interrupted');
  assert.equal(result.cause, 'owner_stop');
  assert.equal(result.stopEvidence.gone, true);
  for (const p of h.supervisors[0].serialize().processes) assert.equal(pidAlive(p.pid), false);
  assert.ok(result.stopEvidence.protocol.every(p => p.acknowledged));
});

const cancel = (h, sent) => h.controller.cancel({ thread: 'child', jobId: sent.jobId });
test('a cancelled job counts every step, the one that the cancel cut off too', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'interventions' });
  const sent = await h.send();
  await intervene(h, sent, 'steer', 'second step');
  const { usage, stopEvidence, cause } = await h.settle(cancel(h, sent));
  assert.deepEqual([usage?.input_tokens, usage?.output_tokens, usage?.cost, usage?.partial], [7 + 11, 2 + 3, 0.03, undefined]);
  assert.equal(cause, 'owner_stop');
  assert.ok(stopEvidence.protocol.every(p => p.acknowledged));
});

for (const steered of [false, true]) test(`a cancelled job whose turn has not ended 400 ms later says that its usage is incomplete (a step before it: ${steered})`, async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'interventions', FAKE_OPENCODE_DEFER_INTERRUPT: '1' });
  const sent = await h.send();
  if (steered) await intervene(h, sent, 'steer', 'second step');
  const cancelling = cancel(h, sent), closed = t.mock.method(h.adapters[0], 'close');
  await until(() => h.requests().some(r => r.path?.endsWith('/interrupt')));
  await h.clock.advance(399);
  assert.equal(closed.mock.callCount(), 0);
  await h.clock.advance(1);
  const { usage, text, outcome, stopEvidence } = await h.settle(cancelling);
  assert.deepEqual([outcome, text], ['interrupted', steered ? 'steered: second step' : 'answer: hello']);
  assert.deepEqual([usage?.partial, usage?.input_tokens], [true, steered ? 7 : undefined]);
  assert.ok(stopEvidence.protocol.every(p => p.acknowledged), 'the controller gives the interrupt 500 ms');
});

test('a job whose OpenCode dies while it is cancelled keeps what was reported and says that it is incomplete', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'interventions', FAKE_OPENCODE_DEFER_INTERRUPT: '1' });
  const sent = await h.send();
  await intervene(h, sent, 'steer', 'second step');
  const cancelling = cancel(h, sent);
  await until(() => h.requests().some(r => r.path?.endsWith('/interrupt')));
  process.kill(h.records.readJob(sent.jobId).processes.pid, 'SIGKILL');
  const { usage, outcome } = await h.settle(cancelling);
  assert.deepEqual([outcome, usage?.input_tokens, usage?.partial], ['interrupted', 7, true]);
});

test('a job cancelled in the middle of an answer says that its usage is incomplete, because OpenCode gives no tokens for it', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'interventions', FAKE_OPENCODE_CUT_ANSWER: '1' });
  const { usage, text } = await h.settle(cancel(h, await h.send()));
  assert.deepEqual([usage, text], [{ source: 'opencode-server', partial: true }, 'answer: hello']);
});

test('retry is progress and interrupting one private runtime leaves its sibling running', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'retry' });
  const one = await h.send();
  const two = await h.send({ thread: 'sibling', text: 'sibling work' });
  await until(() => h.records.readJob(one.jobId).progress?.retry?.attempt === 2);
  assert.equal(h.records.readResult(one.jobId), null);
  const siblingPid = h.records.readJob(two.jobId).processes.pid;
  assert.equal((await h.settle(h.controller.cancel({ thread: 'child', jobId: one.jobId }))).outcome, 'interrupted');
  assert.equal(pidAlive(siblingPid), true);
  assert.equal(h.records.readResult(two.jobId), null);
  assert.equal((await h.settle(h.controller.cancel({ thread: 'sibling', jobId: two.jobId }))).outcome, 'interrupted');
});

for (const mode of ['crash', 'no-boot']) test(`startup ${mode} becomes failed runtime_unavailable`, async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: mode });
  const sending = h.send();
  if (mode === 'no-boot') {
    await until(() => h.supervisors[0]?.record.birthTime);
    await h.clock.advance(60_000);
  }
  const result = await h.settle(sending);
  assert.equal(result.outcome, 'failed'); assert.equal(result.detail, 'runtime_unavailable');
  assert.equal(result.stopEvidence.gone, true);
});

for (const [step, hold] of [
  ['Runtime startup', 'boot'], ['Runtime startup', '/api/info'], ['Session creation', '/api/session'], ['Session loading', '/api/session/'],
]) for (const answers of [true, false]) {
  test(`${step} (${hold}) ${answers ? 'answered after 20 seconds runs the job' : 'never answered fails after 60 seconds and removes the process'}`, async t => {
    const h = setup(t);
    const saved = step === 'Session loading' && (await h.finish(await h.send())).nativeRefs.sessionId;
    h.env.FAKE_OPENCODE_HOLD = saved ? hold + saved : hold;
    const sending = h.send();
    await until(() => h.requests().some(r => r.held));
    await h.clock.advance(20_000);
    if (answers) {
      writeFileSync(join(h.dir, 'release'), '');
      const sent = await h.settle(sending);
      assert.equal(sent.acknowledged, true, sent.text);
      assert.equal((await h.finish(sent)).outcome, 'completed');
      return;
    }
    await h.clock.advance(39_999);
    assert.equal(h.records.readJob(h.records.readThread('child').jobId).terminal, undefined);
    await h.clock.advance(1);
    const result = await h.settle(sending);
    assert.equal(result.outcome, 'failed');
    assert.match(result.text, new RegExp(`^${step} timed out after 60 seconds: `));
    assert.equal(result.stopEvidence.gone, true);
    assert.equal(pidAlive(h.supervisors.at(-1).child.pid), false);
  });
}

test('a steer that OpenCode does not acknowledge fails after 10 seconds', async t => {
  const h = setup(t), release = join(h.dir, 'release');
  const { sessionId } = (await h.finish(await h.send())).nativeRefs;
  Object.assign(h.env, { FAKE_OPENCODE_MODE: 'interventions', FAKE_OPENCODE_HOLD: `/api/session/${sessionId}/prompt` });
  writeFileSync(release, '');
  const sent = await h.send();
  rmSync(release);
  const steering = assert.rejects(h.adapters[1].steer({ text: 'lost', id: 'lost' }), { code: 'RequestTimeout' });
  await until(() => h.requests().filter(r => r.held).length === 2);
  await h.clock.advance(10_000); await steering;
  assert.equal(h.records.readResult(sent.jobId), null);
});

test('unknown history throws HistoryUnavailable and never creates a replacement', async t => {
  const h = setup(t);
  const one = await h.finish(await h.send());
  writeFileSync(join(h.dir, 'history.json'), '{}');
  const result = await h.settle(h.send({ text: 'follow up' }));
  assert.equal(result.outcome, 'failed'); assert.equal(result.detail, 'history_unavailable');
  assert.equal(h.records.readJob(result.jobId).terminal.error, 'HistoryUnavailable');
  assert.equal(h.records.readThread('child').historyId, one.nativeRefs.sessionId);
  assert.equal(h.requests().filter(r => r.path === '/api/session').length, 1);
  assert.equal(h.requests().filter(r => r.path?.endsWith('/prompt')).length, 1);
});

for (const mode of ['drop-stream', 'die']) test(`${mode} before terminal rejects ProviderLost, never reuses an old idle outcome`, async t => {
  const h = setup(t);
  await h.finish(await h.send());
  h.env.FAKE_OPENCODE_MODE = mode;
  const result = await h.finish(await h.send({ text: 'unfinished' }));
  assert.equal(result.outcome, 'failed');
  assert.equal(h.records.readJob(result.jobId).terminal.error, 'ProviderLost');
  assert.equal(result.stopEvidence.gone, true);
  if (mode === 'die') assert.equal(result.stopEvidence.protocol.find(p => p.method === 'interrupt').acknowledged, false);
});

test('provider failure yields failed and close only closes HTTP channels', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'provider-error' });
  const result = await h.finish(await h.send());
  assert.equal(result.outcome, 'failed');
  assert.equal(result.cause, 'companion_error');
  h.env.FAKE_OPENCODE_MODE = 'tool';
  const sent = await h.send({ text: 'still running' });
  await h.adapters[1].close();
  // close has no process-signalling authority; cleanup belongs to controller.
  assert.equal(pidAlive(h.supervisors[1].record.pid), true);
  await h.finish(sent);
});

test('OpenCode effort uses advertised variants and reports only selected effort through cold follow-up', async t => {
  const h = setup(t);
  const inherited = await h.finish(await h.send());
  assert.equal(inherited.effectiveEffort, null);
  assert.equal(h.requests().some(r => r.path?.endsWith('/model') && r.method === 'POST'), false);
  const selected = await h.send({ effort: 'low' });
  assert.equal(selected.effectiveEffort, 'low');
  assert.equal((await h.finish(selected)).effectiveEffort, 'low');
  assert.deepEqual(h.requests().find(r => r.path?.endsWith('/model') && r.method === 'POST').body,
    { model: { providerID: 'fixture', id: 'first', variant: 'soft' } });
  h.env.FAKE_OPENCODE_DEFAULT = 'bare';
  const next = await h.finish(await h.send({ text: 'follow-up' }));
  assert.equal(next.selectedEffort, 'low'); assert.equal(next.effectiveEffort, 'low');
  assert.equal(next.effectiveModel.id, 'first');
});

for (const [model, effort, message] of [
  [undefined, 'ultra', /fixture\/first.*low, medium, high/],
  ['fixture/bare', 'low', /no effort levels.*[Oo]mit effort/],
]) test(`OpenCode refuses effort before a persistent model write: ${model ?? 'saved model'}`, async t => {
  const h = setup(t);
  await h.finish(await h.send({ model: 'fixture/first#high' }));
  const saved = readFileSync(join(h.dir, 'history.json'), 'utf8');
  const offset = h.requests().length;
  const refused = await h.settle(callTool({ action: 'send', companion: 'opencode', thread: 'child', cwd: h.dir,
    task: 'refuse', effort, ...(model ? { model } : {}) }, { controller: h.controller }));
  assert.equal(refused.status, 'failed'); assert.equal(refused.meta.detail, 'EFFORT_NOT_ALLOWED');
  assert.match(refused.content, message);
  assert.equal(h.requests().slice(offset).some(r => r.method === 'POST' && /\/(model|prompt)$/.test(r.path)), false);
  assert.equal(readFileSync(join(h.dir, 'history.json'), 'utf8'), saved);
  if (!model) {
    t.diagnostic('EFFORT_ENVELOPE opencode ' + JSON.stringify(refused));
    const next = await h.finish(await h.send());
    assert.equal(next.effectiveEffort, null); assert.equal(next.selectedEffort, undefined);
    assert.equal(next.effectiveModel.variant, 'high');
  }
});

test('OpenCode effort overrides an older variant, accepts matching aliases, and detects ignored selection', async t => {
  const h = setup(t);
  await h.finish(await h.send({ model: 'fixture/chosen#fast', effort: 'low' }));
  const changed = await h.finish(await h.send({ effort: 'high' }));
  assert.equal(changed.effectiveEffort, 'high');
  h.env.FAKE_OPENCODE_MODE = 'model-ignored';
  const offset = h.requests().length;
  const refused = await h.send({ effort: 'low' });
  assert.equal(refused.detail, 'CAPABILITY_UNAVAILABLE');
  assert.equal(h.requests().slice(offset).some(r => r.path?.endsWith('/prompt')), false);
  assert.equal(h.records.readThread('child').effortOverride, 'high');
});

test('OpenCode effort selects a variant on its configured model', async t => {
  const h = setup(t, { AGENT_COMPANION_OPENCODE_MODEL: 'fixture/chosen#fast' });
  const sent = await h.settle(callTool({ action: 'send', companion: 'opencode', cwd: h.dir,
    task: 'select high', effort: 'high' }, { controller: h.controller }));
  assert.equal(sent.status, 'still_running');
  assert.equal(sent.effective_effort, 'high');
  await h.finish({ jobId: sent.job_id });
});

for (const [mode, code] of [
  ['bad-model-ack', 'CAPABILITY_UNAVAILABLE'],
  ...['model-rejected', 'model-write-lost', 'model-read-lost', 'session-lost-after-model'].map(mode => [mode, 'history_create_failed']),
]) test(`OpenCode ${mode} effort selection is ${code} before prompting`, async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: mode });
  const refused = await h.send({ effort: 'low' });
  assert.equal(refused.detail, code);
  assert.equal(h.requests().some(r => r.path?.endsWith('/prompt')), false);
  assert.equal(h.records.readThread('child').effortOverride, undefined);
});


test('OpenCode effort overrides the variant named on the same send', async t => {
  const h = setup(t);
  const sent = await h.settle(callTool({ action: 'send', companion: 'opencode', cwd: h.dir,
    task: 'select low', model: 'fixture/first#high', effort: 'low' }, { controller: h.controller }));
  assert.equal(sent.status, 'still_running');
  assert.equal(sent.selected_model, 'fixture/first#high');
  assert.equal(sent.effective_model.variant, 'soft');
  assert.equal(sent.effective_effort, 'low');
  const result = await h.finish({ jobId: sent.job_id });
  assert.equal(result.selectedModel, 'fixture/first#high');
  assert.equal(result.effectiveModel.variant, 'soft');
  assert.equal(result.effectiveEffort, 'low');
});

for (const effort of [undefined, 'low']) test(`routing keeps OpenCode's starting model on resume with ${effort ?? 'inherited'} effort`, async t => {
  const h = setup(t, { AGENT_COMPANION_OPENCODE_MODEL: 'fixture/first#high' });
  let thread;
  const send = async args => {
    const sent = await h.settle(callTool({ action: 'send', companion: 'opencode', ...(thread && { thread }),
      cwd: h.dir, task: 'hello', ...args }, { controller: h.controller }));
    thread = sent.thread;
    assert.equal(sent.selected_model, 'fixture/first#high');
    return h.finish({ jobId: sent.job_id });
  };
  await send({ effort });
  h.env.AGENT_COMPANION_OPENCODE_MODEL = 'fixture/second#high';
  const resumed = await send({});
  assert.equal(resumed.effectiveModel.id, 'first');
  assert.equal(resumed.effectiveModel.variant, effort ? 'soft' : 'high');
  assert.equal(resumed.effectiveEffort, effort ?? null);
});

for (const model of [undefined, 'fixture/chosen#fast']) test(`OpenCode without effort avoids unavailable model enumeration: ${model ?? 'inherited model'}`, async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'models-unavailable' });
  for (const text of ['fresh', 'resume']) {
    const sent = await h.send({ model, text });
    const result = await h.finish(sent);
    assert.equal(result.outcome, 'completed');
    assert.equal(sent.effectiveEffort, null);
    assert.equal(result.effectiveEffort, null);
  }
  assert.equal(h.requests().some(r => r.path === '/api/model'), false);
  if (model) assert.equal(h.requests().some(r => r.path === '/api/model/default'), false);
});

const intervene = (h, sent, mode, text) => h.controller.intervene({ jobId: sent.jobId, from: 'user', mode, text });
const endTurn = (h, outcome = 'succeeded') => h.adapters[0]._request('/fixture/finish', { method: 'POST', body: { outcome } });
const prompts = h => h.requests().filter(r => r.path?.endsWith('/prompt'));

for (const earlyResult of [false, true]) test(`OpenCode steer acknowledges and joins its stored user id, including result before receipt: ${earlyResult}`, async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'interventions', FAKE_OPENCODE_FINISH_BEFORE_STEER_ACK: earlyResult ? '1' : '' });
  const sent = await h.send();
  const joined = [], adapter = h.adapters[0], onInput = adapter.onInput;
  adapter.onInput = input => { joined.push(input); onInput?.(input); };
  const ack = await intervene(h, sent, 'steer', 'new direction\nonly once');
  assert.equal(ack.ok, true); assert.equal(ack.accepted, true); assert.equal(ack.confirmed, true);
  const session = Object.values(JSON.parse(readFileSync(join(h.dir, 'history.json'))))[0];
  const user = session.messages.findLast(m => m.type === 'user');
  assert.deepEqual(joined, [{ id: ack.id, state: 'joined', nativeTurnId: user.id }]);
  if (!earlyResult) await endTurn(h);
  const result = await h.finish(sent);
  assert.equal(result.outcome, 'completed'); assert.equal(result.text, 'steered: new direction\nonly once');
  assert.deepEqual(result.nativeTurnIds, session.messages.filter(m => m.type === 'user').map(m => m.id));
  assert.equal(result.turns.length, 1);
  assert.deepEqual(result.turns[0].messages, [sent.jobId, ack.id]);
  assert.equal(result.interventions[0].state, 'answered');
  assert.equal(result.usage.input_tokens, 18); assert.equal(result.usage.output_tokens, 5); assert.equal(result.usage.cost, 0.03);
  assert.equal(h.supervisors.length, 1);
});

test('OpenCode does not claim a steer when native admission confirms another delivery mode', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'interventions', FAKE_OPENCODE_STEER_DELIVERY: 'queue' });
  const sent = await h.send();
  await assert.rejects(intervene(h, sent, 'steer', 'must be steer'), { code: 'DeliveryUnknown' });
  assert.equal(h.records.readJob(sent.jobId).interventions[0].state, 'unanswered', 'OpenCode has it in its queue');
  assert.equal(prompts(h).length, 2, 'no fallback or resend');
});

test('OpenCode bridge queue uses the live session after idle, with fresh progress and per-turn usage', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'interventions' });
  const sent = await h.send();
  const queued = await intervene(h, sent, 'queue', 'second text');
  assert.equal(queued.ok, true); assert.equal(prompts(h).length, 1);
  const nextProgress = [], observe = h.adapters[0].observe.bind(h.adapters[0]);
  h.adapters[0].observe = options => observe({ ...options, onProgress: progress => { nextProgress.push(progress); options.onProgress(progress); } });
  await endTurn(h);
  await until(() => h.records.readJob(sent.jobId).progress?.partialText === 'answer: second text', 'next turn progress');
  assert.equal(h.records.readResult(sent.jobId), null);
  await endTurn(h);
  const result = await h.finish(sent);
  assert.deepEqual(prompts(h).map(r => r.body), [{ text: 'hello' }, { text: 'second text' }]);
  assert.equal(new Set(prompts(h).map(r => r.path)).size, 1);
  assert.equal(new Set(h.requests().map(r => r.pid)).size, 1);
  assert.equal(h.requests().filter(r => r.path === '/api/session' && r.method === 'POST').length, 1);
  assert.deepEqual(result.turns.map(t => [t.text, t.usage.input_tokens, t.usage.output_tokens, t.usage.cost]),
    [['answer: hello', 11, 3, 0.01], ['answer: second text', 11, 3, 0.01]]);
  assert.equal(result.usage.input_tokens, 22); assert.equal(result.usage.cost, 0.02);
  assert.equal(nextProgress[0].partialText, ''); assert.equal(nextProgress[0].activeCommand, null); assert.equal(nextProgress[0].retry, null);
  assert.deepEqual(result.turns.map(t => t.messages), [[sent.jobId], [queued.id]]);
  assert.equal(result.interventions[0].state, 'answered');
});

test('OpenCode refuses a late steer while the completed turn is still reading its store', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'interventions' }), sent = await h.send();
  const reading = deferred(), release = deferred(), terminal = h.adapters[0]._terminal.bind(h.adapters[0]);
  h.adapters[0]._terminal = async () => { reading.resolve(); await release.promise; return terminal(); };
  await endTurn(h); await reading.promise;
  try {
    await assert.rejects(intervene(h, sent, 'steer', 'too late'), { code: 'TurnEnded' });
    assert.equal(h.records.readJob(sent.jobId).interventions[0].state, 'not_delivered');
    assert.equal(prompts(h).length, 1);
  } finally { release.resolve(); }
  assert.equal((await h.finish(sent)).text, 'answer: hello');
});

test('OpenCode interrupt waits for native idle before sending only the replacement, then can interrupt again', async t => {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'interventions', FAKE_OPENCODE_DEFER_INTERRUPT: '1' });
  const sent = await h.send();
  const interrupt = intervene(h, sent, 'interrupt', 'replacement');
  await until(() => h.requests().some(r => r.path?.endsWith('/interrupt')), 'abort requested');
  await h.clock.flush();
  assert.equal(prompts(h).length, 1, 'abort admission is not an idle boundary');
  await endTurn(h, 'interrupted'); await interrupt;
  await until(() => prompts(h).length === 2);
  await until(() => h.records.readJob(sent.jobId).progress?.partialText === 'answer: replacement');
  const again = intervene(h, sent, 'interrupt', 'final text');
  await until(() => h.requests().filter(r => r.path?.endsWith('/interrupt')).length === 2);
  await endTurn(h, 'interrupted'); await again;
  await until(() => h.records.readJob(sent.jobId).progress?.partialText === 'answer: final text');
  await endTurn(h);
  const result = await h.finish(sent);
  assert.deepEqual(result.turns.map(t => t.outcome), ['interrupted', 'interrupted', 'completed']);
  assert.deepEqual(result.turns.map(t => t.usage.input_tokens), [11, 11, 11]);
  assert.equal(result.usage.input_tokens, 33);
  assert.doesNotMatch(result.text, /answer: hello|answer: replacement/);
  assert.deepEqual(prompts(h).map(r => r.body), [{ text: 'hello' }, { text: 'replacement' }, { text: 'final text' }]);
  assert.equal(new Set(prompts(h).map(r => r.pid)).size, 1);
  assert.equal(new Set(prompts(h).map(r => r.path)).size, 1);
});

const background = JSON.parse(readFileSync(new URL('../../test/fixtures/opencode-background-2.4.0.json', import.meta.url)));
async function backgroundJob(t, mode = 'timeout', { early = false, secondShell = false, omitted = false, inTurn = false } = {}) {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'background', FAKE_OPENCODE_CAPTURE: mode });
  const sent = await h.send(), adapter = h.adapters[0];
  const { events, messages } = background[mode];
  const firstEnd = events.findIndex(e => e.type === 'session.execution.succeeded');
  const synthetic = events[firstEnd + 1];
  const first = events.slice(0, firstEnd + 1);
  const tool = first.findIndex(e => e.type === 'session.tool.success');
  if (omitted) {
    // The argument is optional (2.5.1), and OpenCode passes on what the model wrote. The captured call was told to name it.
    const called = first.findIndex(e => e.type === 'session.tool.called'), { background, ...input } = first[called].data.input;
    first[called] = { ...first[called], data: { ...first[called].data, input } };
  }
  if (secondShell) {
    const calls = structuredClone(first.slice(tool - 2, tool + 1));
    for (const e of calls) e.data.id += '-second';
    calls.at(-1).data.metadata.shellID += '-second';
    first.splice(tool + 1, 0, ...calls);
  }
  if (early) first.splice(tool, 0, synthetic);
  // The turn still ran as the command ended (seen on 2.5.1, 2026-12-31).
  if (inTurn) first.splice(tool + 2, 0, synthetic, { type: 'session.inbox.delivered', data: { inboxID: synthetic.data.inboxID } });
  const replay = (events, messages) => adapter._request('/fixture/replay', { method: 'POST', body: { events, messages } });
  // The explicit shell may already have continued by the time the store GET arrives.
  await replay(first, mode === 'explicit' ? messages : messages.slice(messages.findIndex(m => m.type === 'synthetic') + 1));
  await until(() => adapter.acc.terminal, 'first execution end');
  return { ...h, sent, adapter, replay, messages, synthetic, continuation: events.slice(firstEnd + (early ? 2 : 1)),
    shellID: synthetic.data.item.payload.metadata.shellID, command: events.find(e => e.type === 'session.tool.called').data.input.command };
}

for (const variant of [{}, { early: true }, { omitted: true }]) test(`OpenCode timeout holds through the synthetic result, answers from the continuation and counts usage from both executions (${Object.keys(variant)[0] ?? 'as captured'})`, async t => {
  const h = await backgroundJob(t, 'timeout', variant);
  const status = await callTool({ action: 'status', job_id: h.sent.jobId }, { controller: h.controller });
  assert.equal(status.activity, 'running ' + h.command);
  assert.equal(h.records.readResult(h.sent.jobId), null);
  assert.equal(h.supervisors[0].serialize().processes.length, 2);
  await assert.rejects(intervene(h, h.sent, 'steer', 'late steer'), { code: 'TurnEnded' });
  assert.equal(prompts(h).length, 1);
  await h.replay(h.continuation, h.messages);
  const result = await h.finish(h.sent);
  assert.equal(result.text, h.messages[1].content[0].text);
  const spent = h.messages.filter(m => m.type === 'assistant');
  assert.ok(spent.length > 1);
  assert.equal(result.usage.input_tokens, spent.reduce((n, m) => n + m.tokens.input, 0));
  assert.equal(result.usage.output_tokens, spent.reduce((n, m) => n + m.tokens.output, 0));
  assert.equal(result.nativeRefs.messageId, h.messages[1].id);
});

test('OpenCode explicit background completes at the first end and its owned shell exits', async t => {
  const h = await backgroundJob(t, 'explicit');
  const result = await h.finish(h.sent);
  assert.equal(result.text, '**WAITING**');
  assert.equal(result.usage.input_tokens, 10875 + 293);
  const owned = h.supervisors[0].serialize().processes;
  assert.equal(owned.length, 2);
  assert.ok(owned.every(p => !pidAlive(p.pid)));
});

test('OpenCode ends the turn in which the result of a held command arrives', async t => {
  const h = await backgroundJob(t, 'timeout', { inTurn: true });
  assert.equal((await h.finish(h.sent)).text, 'WAITING');
});

// A subagent whose command outlasts its timeout: the companion answers `interim` while the subagent works, `second` when it
// first reports, with the command still running, and `final` when it reports again.
const { subagent } = JSON.parse(readFileSync(new URL('../../test/fixtures/opencode-subagent-2.5.1.json', import.meta.url)));
async function subagentJob(t, ends) {
  const h = setup(t, { FAKE_OPENCODE_MODE: 'background', FAKE_OPENCODE_CAPTURE: 'subagent' });
  const sent = await h.send(), adapter = h.adapters[0], { child, messages } = subagent;
  const own = e => e.data.sessionID !== child, parentEnds = subagent.events.flatMap((e, i) => own(e) && e.type === 'session.execution.succeeded' ? [i + 1] : []);
  const replay = (events, messages) => adapter._request('/fixture/replay', { method: 'POST', body: { events, messages } });
  // The events up to the parent's given end, and the messages saved by then.
  const play = async (to, from = 0) => {
    await replay(subagent.events.slice(parentEnds[from - 1] ?? 0, parentEnds[to - 1]), messages.slice(messages.length - [4, 7, 10][to - 1]));
    await until(() => adapter.acc.terminal && adapter.acc.snapshot().message === ['interim', 'second', 'final'][to - 1], 'the end of turn ' + to);
  };
  await play(ends);
  const paths = end => h.requests().map(r => r.path).filter(path => path?.endsWith(end));
  return { ...h, sent, adapter, child, own, play, replay, parentEnds, messages, paths };
}

test('a job holds while its subagent works, also after a report that leaves a command of it running, and counts its tokens', async t => {
  const h = await subagentJob(t, 1);
  assert.equal(h.records.readResult(h.sent.jobId), null);
  await assert.rejects(intervene(h, h.sent, 'steer', 'late steer'), { code: 'TurnEnded' });
  await h.play(2, 1);
  assert.equal(h.records.readResult(h.sent.jobId), null);
  assert.equal(h.adapter.progress.activeCommand, 'sleep 2; echo late-ok');
  assert.equal(h.supervisors[0].serialize().processes.length, 2, "the subagent's command is the job's");
  await h.replay(subagent.events.slice(h.parentEnds[1]), h.messages);
  const { text, usage } = await h.finish(h.sent);
  assert.deepEqual([text, usage.total_tokens, usage.partial], ['final', 7 * 18, undefined]);
});

for (const [how, spent] of [['cancel', 2], ['failure', 1]]) test(`a job that ends by ${how} while its subagent works says that its usage is incomplete`, async t => {
  const h = await subagentJob(t, 1), work = subagent.events.slice(h.parentEnds[0]);
  if (how === 'cancel') {
    await h.replay(work.slice(0, work.findIndex(e => e.type === 'session.tool.called') + 1));
    await until(() => [...h.adapter.sessions.values()].at(-1).uncounted);
    await h.settle(cancel(h, h.sent));
  } else await h.replay([{ type: 'session.execution.started', data: {} }, { type: 'session.execution.failed', data: { error: { type: 'provider.error', message: 'no more' } } }],
    [{ id: 'failed', type: 'idle', outcome: 'failed', error: { type: 'provider.error', message: 'no more' } }, ...h.messages.slice(-4)]);
  const { usage } = await h.finish(h.sent);
  assert.deepEqual([usage.total_tokens, usage.partial], [2 * 18, true]);
});

test('Interrupt & Send stops a subagent through its session, also one that its own cancelled command has woken', async t => {
  const h = await subagentJob(t, 2), { child } = h;
  await intervene(h, h.sent, 'interrupt', 'replacement');
  assert.equal(h.paths('/cancel').length, 1, 'only the command has a job');
  const rest = subagent.events.slice(h.parentEnds[1]), wake = rest.findIndex(e => e.type === 'session.execution.started');
  await h.replay(rest.slice(0, wake + 2));
  await until(() => h.paths('/interrupt').length === 1);
  assert.deepEqual(h.paths('/interrupt'), [`/api/session/${child}/interrupt`]);
  const report = rest.findIndex(e => h.own(e));
  await h.replay([{ type: 'session.execution.interrupted', data: { sessionID: child } }, ...rest.slice(report, report + 3)]);
  await until(() => h.paths('/interrupt').length === 2);
  assert.equal(prompts(h).length, 1);
  await h.replay([{ type: 'session.execution.interrupted', data: {} }], [{ id: 'stopped', type: 'idle', outcome: 'interrupted' }, ...h.messages.slice(-7)]);
  assert.equal((await h.finish(h.sent)).turns.at(-1).text, 'answer: replacement');
});

test('OpenCode queue during a shell hold delivers after the continuation', async t => {
  const h = await backgroundJob(t);
  assert.equal(h.adapter.progress.activeCommand, h.command);
  await intervene(h, h.sent, 'queue', 'queued');
  assert.equal(prompts(h).length, 1);
  await h.replay(h.continuation, h.messages);
  const result = await h.finish(h.sent);
  assert.deepEqual(result.turns.map(r => r.text), [h.messages[1].content[0].text, 'answer: queued']);
});

function cancelledShell(shellID) {
  const event = structuredClone(background.interrupt.events.find(e => e.data.item?.type === 'synthetic'));
  const payload = event.data.item.payload;
  event.data.inboxID += shellID;
  payload.text = payload.text.replace(payload.metadata.shellID, shellID);
  Object.assign(payload.metadata, { shellID, jobID: shellID });
  return event;
}

for (const fast of [false, true]) test(`OpenCode held interrupt cancels each shell and drains the continuation before replacement (fast: ${fast})`, async t => {
  const h = await backgroundJob(t, 'timeout', { secondShell: true });
  assert.equal(h.adapter.progress.activeCommand, h.command);
  const accepted = intervene(h, h.sent, 'interrupt', 'replacement');
  await until(() => h.requests().filter(r => r.path?.endsWith('/cancel')).length === 2);
  const [, start, ...rest] = h.continuation;
  const terminal = fast ? 'succeeded' : 'interrupted';
  const end = { type: 'session.execution.' + terminal, data: start.data };
  const messages = [{ ...h.messages[0], outcome: terminal }, ...h.messages.slice(1)];
  const results = [cancelledShell(h.shellID), cancelledShell(h.shellID + '-second')];
  const delivered = results.map(({ data }) => ({ type: 'session.inbox.delivered', data: { inboxID: data.inboxID } }));
  const batch = [...results, start, ...delivered];
  if (fast) batch.push(...rest);
  await h.replay(batch, messages);
  if (!fast) {
    await until(() => h.requests().some(r => r.path?.endsWith('/interrupt')));
    assert.equal(prompts(h).length, 1);
    await h.replay([end]);
  }
  assert.equal((await accepted).ok, true);
  const result = await h.finish(h.sent);
  assert.equal(result.turns.at(-1).text, 'answer: replacement');
  assert.deepEqual(h.requests().filter(r => r.path?.endsWith('/cancel')).map(r => r.path).sort(),
    [h.shellID, h.shellID + '-second'].map(id => '/api/experimental/job/' + id + '/cancel').sort());
  assert.equal(h.requests().filter(r => r.path?.endsWith('/interrupt')).length, 1);
  assert.equal(result.turns[0].outcome, fast ? 'completed' : 'interrupted');
  assert.deepEqual(prompts(h).map(p => p.body.text), ['hello', 'replacement']);
  assert.equal(h.supervisors.length, 1);
});

for (const stop of ['cancel', 'bridge loss']) test(`OpenCode ${stop} during a shell hold reaps the owned tree`, async t => {
  const h = await backgroundJob(t);
  assert.equal(h.adapter.progress.activeCommand, h.command);
  const owned = h.supervisors[0].serialize().processes;
  assert.equal(owned.length, 2);
  if (stop === 'cancel') await h.settle(h.controller.cancel({ thread: 'child', jobId: h.sent.jobId }));
  else {
    // Use the controller's inline watcher fallback with this suite's fixture process table.
    h.controller.launchWatcher = async () => { throw new Error('use inline cleanup'); };
    await h.settle(h.controller.bridgeLost());
  }
  const result = h.records.readResult(h.sent.jobId);
  assert.equal(result.cause, stop === 'cancel' ? 'owner_stop' : 'bridge_loss');
  assert.equal(result.stopEvidence.gone, true);
  assert.ok(owned.every(p => !pidAlive(p.pid)));
  // Every step of the ended turn has reported, and the lost bridge asks nobody.
  if (stop === 'cancel') assert.deepEqual([result.usage?.input_tokens, result.usage?.partial], [518 + 316, undefined]);
});

test('a job cancelled in the continuation of a held command counts the turn before it', async t => {
  const h = await backgroundJob(t);
  const end = h.continuation.findIndex(e => e.type === 'session.step.ended');
  await h.replay(h.continuation.slice(0, end));
  await until(() => !h.adapter.acc.terminal);
  const cancelling = cancel(h, h.sent);
  await until(() => h.requests().some(r => r.path?.endsWith('/interrupt')));
  const { data } = h.continuation[end];
  await h.replay([{ type: 'session.step.failed', data }, { type: 'session.execution.interrupted', data: {} }]);
  const { usage, outcome } = await h.settle(cancelling);
  assert.deepEqual([outcome, usage?.input_tokens, usage?.partial], ['interrupted', 518 + 316 + 393, undefined]);
});

test('OpenCode waits for the last of two timeout shells and reports its continuation failure', async t => {
  const h = await backgroundJob(t, 'timeout', { secondShell: true });
  const firstContinuation = h.messages[1];
  await h.replay(h.continuation, h.messages);
  await until(() => h.adapter.messageId === firstContinuation.id && h.adapter.acc.terminal, 'first continuation end');
  assert.equal(h.records.readResult(h.sent.jobId), null);
  assert.equal(h.adapter.progress.activeCommand, h.command);

  const second = structuredClone(h.synthetic);
  second.data.item.payload.metadata.shellID += '-second';
  const [, start] = h.continuation;
  const error = { type: 'provider.error', message: 'continuation failed' };
  await h.replay([second, start, { type: 'session.execution.failed', data: { ...start.data, error } }], [
    { id: 'failed-idle', type: 'idle', outcome: 'failed', error }, ...h.messages,
  ]);
  const result = await h.finish(h.sent);
  assert.equal(result.outcome, 'failed');
  assert.equal(result.text, error.message);
  // The failed continuation spent nothing; the earlier executions still count.
  assert.equal(result.usage.input_tokens, h.messages.filter(m => m.type === 'assistant').reduce((n, m) => n + m.tokens.input, 0));
});

test('OpenCode interrupt resumes a second cancelled result parked behind the first continuation', async t => {
  const h = await backgroundJob(t, 'timeout', { secondShell: true });
  await intervene(h, h.sent, 'interrupt', 'replacement');
  const [, start] = h.continuation, results = [cancelledShell(h.shellID), cancelledShell(h.shellID + '-second')];
  // OpenCode names each result it gives the model, right after the start of the execution that takes it (2.4.0 and 2.5.1).
  const delivered = results.map(({ data }) => ({ type: 'session.inbox.delivered', data: { inboxID: data.inboxID } }));
  await h.replay([results[0], start, delivered[0], results[1]]);
  const interrupts = () => h.requests().filter(r => r.path?.endsWith('/interrupt'));
  await until(() => interrupts().length > 0);
  assert.equal(interrupts()[0].query, '?resume=true');
  const end = { type: 'session.execution.interrupted', data: start.data };
  const idle = { id: 'first-interrupt', type: 'idle', outcome: 'interrupted' };
  await h.replay([end, start, delivered[1]], [idle, ...h.messages.slice(3)]);
  await until(() => interrupts().length === 2);
  assert.equal(prompts(h).length, 1);
  assert.equal(interrupts()[1].query, '');
  await h.replay([end], [{ ...idle, id: 'last-interrupt' }, idle, ...h.messages.slice(3)]);
  const result = await h.finish(h.sent);
  assert.deepEqual(result.turns.map(r => r.outcome), ['interrupted', 'completed']);
  assert.equal(result.turns.at(-1).text, 'answer: replacement');
});
