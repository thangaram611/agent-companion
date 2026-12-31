import './sandbox-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { symlinkSync, realpathSync, readFileSync, writeFileSync, mkdirSync, existsSync, statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeUiLauncher } from '../lib/ui-launcher.mjs';
import { writeCompanionDefaults, writeCompanionChecks } from '../lib/state.mjs';
import { hookAnswer, toolAnswer, wakeNotice, toolName } from '../bridge-server/delivery.mjs';
import { Records } from '../bridge-server/controller/records.mjs';
import { decodeTool } from './tool-call.mjs';
import { listCompanionIds } from '../lib/companion-registry.mjs';
import { HOSTS } from '../lib/hosts/index.mjs';
import { setupController, fakeAdapter, diskSnapshot, deferred } from './controller/helpers.mjs';
import { tools, dispatch, createBridgeController, recoverController, readDigestResource } from '../bridge-server/tools.mjs';
import { createJobSource } from '../bridge-server/ui/jobs.mjs';
import { ProcessSupervisor } from '../bridge-server/controller/process-supervisor.mjs';

import pkg from '../bridge-server/package.json' with { type: 'json' };
import { mcp } from '../bridge-server/server.mjs';

const main = { session: 'session-a', agent: null };
const task = '  First line.\n\nSecond line: `quoted` — keep whitespace.  \n';

function fixture(options = {}) {
  const h = setupController({ companion: 'claude', capabilities: { interventions: { default: 'steer', steer: true, queue: 'bridge', interrupt: true } }, ...options });
  h.controller.env.AGENT_COMPANION_HOME = h.dir;
  const raw = (action, args = {}, lead = main, extra = {}) =>
    dispatch({ name: 'companion_' + action, arguments: { lead, ...args } },
      { controller: h.controller, host: 'claude', ...extra });
  const call = async (...args) => decodeTool(await raw(...args));
  const send = (args = {}, lead = main) => call('send', { task, companion: 'claude', cwd: h.dir, ...args }, lead);
  return { ...h, call, raw, send };
}

const scenarios = {
  async 'MCP advertises the package version and public tool schemas'() {
    const request = (method, params) => mcp._requestHandlers.get(method)({ method, params });
    const init = await request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.serverInfo.version, pkg.version);
    for (const word of ['wake is null', 'armed', 'terminal result', 'companion_catalog']) assert.ok(init.instructions.includes(word));
    const listed = (await request('tools/list', {})).tools;
    assert.deepEqual(listed.map(t => t.name), ['catalog', 'send', 'read', 'wait', 'status', 'cancel'].map(action => 'companion_' + action));
    // Copilot hides server instructions, so the tool description is where a lead learns this.
    assert.match(listed.find(t => t.name === 'companion_status').description, /`transcript`.*any time/);
    assert.ok(!listed.some(t => Object.hasOwn(t.inputSchema.properties, 'target')));
    for (const action of ['wait', 'status', 'cancel']) {
      const { type, properties, additionalProperties, ...conditions } =
        listed.find(t => t.name === 'companion_' + action).inputSchema;
      assert.deepEqual(conditions, action === 'status' ? {} : { anyOf: [{ required: ['thread'] }, { required: ['job_id'] }] });
    }
    for (const tool of listed) {
      for (const [key, field] of Object.entries(tool.inputSchema.properties)) assert.ok(field.description?.trim(), tool.name + '.' + key);
      assert.equal(tool.inputSchema.additionalProperties, false);
      assert.ok(!Object.hasOwn(tool.inputSchema.properties, 'lead'));
      assert.ok(!Object.hasOwn(tool, 'outputSchema'));
    }
  },

  async 'Claude main lead starts a thread and delivers its exact task once'() {
    const h = fixture();
    const sent = await h.send();
    assert.match(sent.thread, /^th-[a-f0-9]{10}$/);
    assert.deepEqual(sent, { ok: true, status: 'still_running', thread: sent.thread, job_id: sent.job_id,
      companion: 'claude', default_saved: 'claude', selected_model: null, selected_effort: null, effective_model: 'effective-model',
      effective_effort: null, permission_mode: 'bypassPermissions', delivery: { wake: null, reason: 'missing_socket', fallback: 'mcp__plugin_agent-companion_agent-bridge__companion_wait' } });
    assert.deepEqual(h.adapters[0].calls.filter(([name]) => name === 'deliver').map(([, input]) => input.text), [task]);
  },
  async 'host identity gates every protected call before work'() {
    const h = fixture();
    const before = diskSnapshot(h.dir);
    for (const { action } of tools.filter(t => t.action !== 'catalog')) assert.equal((await h.call(action, {}, null)).code, 'LEAD_REQUIRED');
    assert.equal((await h.call('catalog', {}, null)).ok, true);
    assert.deepEqual(diskSnapshot(h.dir), before);
  },

  async 'companion history in another host refuses new and resumed jobs'() {
    const h = fixture();
    delete h.controller.env.AGENT_COMPANION_HOME;
    h.controller.env.HOME = h.dir;
    const threads = join(HOSTS.codex.stateDir(h.controller.env), 'threads');
    const saveHistory = historyId => writeFileSync(join(threads, 'other.json'), JSON.stringify({ historyId }));
    mkdirSync(threads, { recursive: true }); writeFileSync(join(threads, 'broken.json'), '{'); saveHistory('nested');
    const before = diskSnapshot(h.dir);
    const nested = await h.send({}, { session: 'nested' });
    assert.deepEqual([nested.code, h.adapters.length], ['RECURSION_REFUSED', 0]);
    assert.match(nested.hint, /parent lead/);
    assert.deepEqual(diskSnapshot(h.dir), before);
    const { thread, job_id } = await h.send();
    saveHistory(main.session);
    assert.equal((await h.send({ thread })).job_id, job_id);
    assert.equal((await h.send({ thread, task: 'steer' })).status, 'intervened');
    await h.finish(job_id);
    assert.equal((await h.send({ thread })).code, 'RECURSION_REFUSED');
    assert.equal(h.adapters.length, 1);
  },
  async 'subagents and sessions have independent thread lists and cannot use foreign references'() {
    const h = fixture();
    const sub = { ...main, agent: 'native-child' };
    const first = await h.send({ title: 'Review' });
    const second = await h.send({}, sub);
    assert.notEqual(second.thread, first.thread);
    const before = diskSnapshot(h.dir);
    for (const [lead, other] of [[main, second], [sub, first]]) {
      for (const { action } of tools.filter(t => t.action !== 'catalog')) {
        for (const ref of action === 'send' ? [{ thread: other.thread, task }] : action === 'read' ? [{ thread: other.thread }] : [{ thread: other.thread }, { job_id: other.job_id }]) {
          assert.equal((await h.call(action, ref, lead)).code, 'THREAD_NOT_YOURS');
        }
      }
    }
    for (const { action } of tools.filter(t => t.action !== 'catalog')) {
      const r = await h.call(action, { thread: 'th-deadbeef00', ...(action === 'send' && { task }) });
      assert.equal(r.code, 'thread_unknown');
      assert.equal(r.status, 'unknown_thread');
    }
    const row = (s, title) => ({ thread: s.thread, unread: 0, title, companion: 'claude', cwd: realpathSync(h.dir), state: 'running',
      job_id: s.job_id, started_at: new Date(h.clock.now()).toISOString() });
    const listed = await h.call('status');
    assert.deepEqual([listed.threads, Object.hasOwn(listed, 'companions')], [[row(first, 'Review')], false]);
    assert.ok((await h.call('status', { diagnostics: true })).diagnostics.companions);
    assert.deepEqual((await h.call('status', {}, sub)).threads, [row(second, task.split('\n')[0])]);
    assert.deepEqual((await h.call('status', {}, { session: 'session-b' })).threads, []);
    assert.deepEqual(diskSnapshot(h.dir), before);
  },

  async 'paired references select the named generation and preserve thread ownership'() {
    const h = fixture();
    const first = await h.send();
    await h.finish(first.job_id);
    const latest = await h.send({ thread: first.thread, task: 'follow up' });
    const sibling = await h.send();
    const foreign = await h.send({}, { ...main, agent: 'child' });
    for (const action of ['status', 'wait', 'cancel']) {
      const call = (thread, job_id) => h.call(action, { thread, job_id });
      assert.equal((await call(first.thread, first.job_id)).job_id, first.job_id);
      assert.equal((await call(first.thread, sibling.job_id)).code, 'INVALID_ARGUMENTS');
      assert.equal((await call(first.thread, foreign.job_id)).code, 'INVALID_ARGUMENTS');
      assert.equal((await call(foreign.thread, first.job_id)).code, 'THREAD_NOT_YOURS');
      assert.equal((await call(foreign.thread, foreign.job_id)).code, 'THREAD_NOT_YOURS');
    }
    assert.equal((await h.call('status', { thread: first.thread })).job_id, latest.job_id);
    assert.equal((await h.call('cancel', { thread: first.thread, job_id: latest.job_id })).status, 'cancelled');
  },

  async 'Codex binds the metadata session and ignores a forged lead on every call'() {
    const h = fixture();
    const call = async (action, args, source = 'user', session = 'root') => decodeTool(await dispatch({
      name: 'companion_' + action, arguments: { ...args, lead: main },
      _meta: { 'x-codex-turn-metadata': { session_id: session, thread_source: source, thread_id: source === 'user' ? session : 'child' } },
    }, { controller: h.controller, host: 'codex' }));
    const before = diskSnapshot(h.dir);
    assert.equal((await h.call('status', {}, main, { host: 'codex' })).code, 'LEAD_REQUIRED');
    for (const thread_id of [null, undefined, '']) {
      const malformed = await dispatch({ name: 'companion_status', arguments: { lead: main }, _meta: {
        'x-codex-turn-metadata': { session_id: 'root', thread_source: 'subagent', thread_id },
      } }, { controller: h.controller, host: 'codex' });
      assert.equal(decodeTool(malformed).code, 'LEAD_REQUIRED');
    }
    assert.equal((await call('catalog', {}, 'user', 'other')).ok, true);
    assert.deepEqual(diskSnapshot(h.dir), before);
    for (const [source, agent] of [['user', null], ['subagent', 'child']]) {
      const sent = await call('send', { companion: 'claude', task, cwd: h.dir }, source);
      assert.deepEqual(h.records.readThread(sent.thread).lead, { session: 'root', host: 'codex', agent });
      assert.equal(h.records.readJob(sent.job_id).hostSessionId, 'root');
      assert.equal((await call('status', { job_id: sent.job_id }, agent ? 'user' : 'subagent')).code, 'THREAD_NOT_YOURS');
      assert.deepEqual((await call('status', {}, source)).threads.map(row => row.thread), [sent.thread]);
    }
    const conflict = await call('status', {}, 'user', 'other');
    assert.equal(conflict.code, 'BRIDGE_SID_CONFLICT');
    assert.match(conflict.error, /Reconnect.*owns this bridge/);
  },

  async 'cwd is required only for new threads and bindings use the canonical directory'() {
    const h = fixture();
    for (const cwd of [undefined, 'relative', join(h.dir, 'absent'), new URL(import.meta.url).pathname]) {
      assert.equal((await h.call('send', { task, ...(cwd && { cwd }) })).code, 'INVALID_CWD');
    }
    const link = join(h.dir, 'link');
    symlinkSync(h.dir, link);
    const { thread, job_id } = await h.send({ cwd: link });
    const bound = realpathSync(h.dir);
    assert.equal(h.records.readThread(thread).cwd, bound);
    await h.finish(job_id);
    for (const [change, code] of [[{ companion: 'codex' }, 'companion_mismatch'], [{ cwd: '/' }, 'cwd_mismatch']]) {
      const response = await h.call('send', { task, thread, ...change });
      assert.equal(response.code, code);
      for (const fact of ['claude', bound, 'omit thread']) assert.ok(response.hint.toLowerCase().includes(fact.toLowerCase()));
    }
  },

  async 'new sends use live routing refusals and start no adapter on refusal'() {
    const h = fixture();
    const send = args => h.call('send', { task, cwd: h.dir, ...args });
    assert.equal((await send({})).code, 'COMPANION_UNCONFIGURED');
    assert.equal((await send({ companion: 'absent' })).code, 'COMPANION_UNSUPPORTED');
    const model = await send({ companion: 'opencode', model: 'no-provider' });
    assert.equal(model.code, 'MODEL_NOT_ALLOWED');
    assert.match(model.hint, /provider\/model/i);
    const effort = await send({ companion: 'claude', effort: 'minimal' });
    assert.equal(effort.code, 'EFFORT_NOT_ALLOWED');
    assert.match(effort.hint, /low, medium, high, xhigh, max/);
    writeCompanionDefaults('claude', { effort: 'invalid' }, h.controller.env);
    assert.ok((await h.send()).hint.includes(join(h.dir, 'settings.json')));
    h.controller.providers.claude.ready = false;
    assert.equal((await h.send({ effort: 'low' })).code, 'CAPABILITY_UNAVAILABLE');
    assert.equal(h.adapters.length, 0);
    assert.deepEqual(h.records.listThreads(), []);
  },

  async 'new thread selection respects explicit, environment and saved settings; resume retains accepted choices'() {
    const h = fixture();
    writeCompanionDefaults('claude', { model: 'a', effort: 'low' }, h.controller.env);
    const first = await h.send();
    assert.deepEqual([first.selected_model, first.selected_effort], ['a', 'low']);
    Object.assign(h.controller.env, { AGENT_COMPANION_CLAUDE_MODEL: 'b' });
    const env = await h.send(), explicit = await h.send({ model: 'a', effort: 'max' });
    assert.deepEqual([env.selected_model, env.selected_effort], ['b', 'low']);
    assert.deepEqual([explicit.selected_model, explicit.selected_effort], ['a', 'max']);
    assert.equal(h.controller.live.size, 3);
    await h.finish(first.job_id);
    const next = await h.call('send', { thread: first.thread, task: 'follow-up' });
    assert.deepEqual([next.thread, next.companion, next.selected_model, next.selected_effort], [first.thread, 'claude', 'a', 'low']);
    const adapter = h.adapters.at(-1);
    assert.deepEqual(adapter.calls.find(([op]) => op === 'openHistory')[1], { model: 'a', effort: 'low', historyId: 'native-history' });
    await h.finish(next.job_id, undefined, adapter);
    assert.equal((await h.call('send', { thread: first.thread, task, model: 'b' })).selected_model, 'b');
    assert.equal(h.records.readThread(first.thread).title, task.split('\n')[0]);
    const failure = fixture({ historyError: 'EFFORT_NOT_ALLOWED' });
    const rejected = await failure.send({ effort: 'low' });
    assert.equal(rejected.status, 'failed');
    assert.equal(rejected.meta.detail, 'EFFORT_NOT_ALLOWED');
    assert.equal(failure.records.readThread(rejected.thread).effortOverride, undefined);
  },

  async 'live send reattaches identical work and delivers different text in the requested mode'() {
    const h = fixture();
    const sent = await h.send({ model: 'a', effort: 'low' });
    const follow = args => h.call('send', { thread: sent.thread, task, ...args });
    const { default_saved, ...reattached } = sent;
    assert.deepEqual(await follow({}), reattached);
    for (const change of [{ model: 'b' }, { effort: 'max', task: 'different' }]) assert.equal((await follow(change)).code, 'thread_busy');
    for (const mode of [undefined, 'steer', 'queue', 'interrupt']) {
      const text = 'exact new text\n' + mode;
      const ack = await follow({ task: text, ...(mode && { mode }) });
      assert.equal(ack.status, 'intervened');
      assert.equal(ack.action, 'send');
      assert.equal(ack.mode, mode ?? 'steer');
      assert.equal(ack.job_id, sent.job_id);
      assert.equal(ack.thread, sent.thread);
      assert.equal(ack.accepted, mode === 'queue' ? undefined : true);
      const input = h.records.readJob(ack.job_id).interventions.at(-1);
      assert.equal(input.id, ack.intervention_id);
      assert.equal(input.text, text);
    }
    assert.equal(h.adapters[0].calls.filter(([name]) => name === 'deliver').length, 1);
    assert.equal((await follow({ task: 'x'.repeat(8001) })).code, 'INVALID_ARGUMENTS');
    assert.equal((await follow({ mode: 'queue' })).code, 'INVALID_ARGUMENTS');
    assert.equal((await h.send({ mode: 'queue' })).code, 'INVALID_ARGUMENTS');
    await h.call('cancel', { thread: sent.thread });
    assert.equal((await follow({ task: 'again', mode: 'queue' })).code, 'INVALID_ARGUMENTS');
  },

  async 'unavailable intervention returns its reason without substituting another mode'() {
    const start = deferred();
    const h = fixture({ start: () => start.promise, capabilities: { interventions: { default: 'queue', queue: 'bridge' } } });
    const sending = h.send();
    const [{ thread }] = h.records.listThreads();
    const follow = mode => h.call('send', { thread, task: 'new text', mode });
    const refused = reason => ({ ok: false, action: 'send', status: 'intervention_unavailable', reason,
      current_status: reason === 'state' ? 'starting' : 'running', supported_modes: reason === 'state' ? [] : ['queue'],
      hint: reason === 'state' ? 'Wait for the job to finish, then send a follow-up.' : 'Use one of: queue.' });
    assert.deepEqual(await follow('queue'), refused('state'));
    start.resolve();
    await sending;
    assert.deepEqual(await follow('steer'), refused('capability'));
    assert.deepEqual(h.records.listJobs()[0].interventions, []);
  },

  async 'wait budgets and one-shot user inbox notifications work by either reference'() {
    const h = fixture();
    const { thread, job_id } = await h.send();
    for (const [ref, max, seconds] of [[{ thread }, undefined, 480], [{ job_id }, 5000, 1200]]) {
      let returned = false;
      const wait = h.call('wait', { ...ref, ...(max && { max_wait_sec: max }) }).then(value => { returned = true; return value; });
      await h.clock.advance(seconds * 1000 - 1);
      assert.equal(returned, false);
      await h.clock.advance(1);
      const running = await wait;
      assert.equal(running.current_status, 'running');
      assert.equal(running.thread, thread);
      assert.equal(running.digest_uri, 'job-digest://' + job_id);
      assert.ok(running.age_s >= seconds && running.hint);
      assert.equal(Object.hasOwn(running, 'session_reborn'), false);
    }
    const wait = h.call('wait', { thread });
    const inbox = h.records.inboxPath(job_id);
    mkdirSync(inbox, { recursive: true });
    writeFileSync(join(inbox, 'msg.json'), JSON.stringify({ jobId: job_id, requestId: 'msg', at: 1, text: 'human input', mode: 'queue' }));
    await h.clock.advance(1000);
    const notice = await wait;
    assert.equal(notice.status, 'user_intervened');
    assert.equal(notice.intervention.text, 'human input');
    const again = h.call('wait', { job_id, max_wait_sec: 1 });
    await h.clock.advance(1000);
    assert.equal((await again).status, 'still_running');
  },

  async 'cancel ends one job, preserves its history, and lists running threads ahead of ended ones'() {
    const h = fixture();
    const a = await h.send();
    await h.clock.advance(1);
    const b = await h.send();
    await h.clock.advance(1);
    const c = await h.send();
    for (const ref of [{ thread: c.thread }, { job_id: a.job_id }]) assert.equal((await h.call('cancel', ref)).status, 'cancelled');
    assert.deepEqual((await h.call('status')).threads.map(r => r.thread), [b.thread, c.thread, a.thread]);
    const resumed = await h.call('send', { thread: a.thread, task: 'resume' });
    assert.notEqual(resumed.job_id, a.job_id);
    assert.equal(h.adapters.at(-1).calls.find(([op]) => op === 'openHistory')[1].historyId, 'native-history');
    assert.equal((await h.call('wait', { job_id: a.job_id })).thread, a.thread);
  },

  async 'status projects progress and cached diagnostics, including reads from a second bridge'() {
    const h = fixture({ createController: createBridgeController });
    const { thread, job_id } = await h.send();
    writeCompanionChecks({ claude: { ready: true, checkedAt: 'cached' } });
    for (const [progress, expected] of [[{ partialText: 'recovering' }, 'responding'], [{ activeCommand: 'build' }, 'running build'],
      [{ activity: 'thinking' }, 'thinking'], [{ activity: null }, null]]) {
      h.adapters[0].progress({ ...progress, retry: { willRetry: true } });
      const status = await h.call('status', { job_id });
      assert.equal(status.retry.willRetry, true);
      assert.equal(status.activity, expected);
      assert.equal(status.status, 'running');
    }
    const before = diskSnapshot(h.dir);
    const status = await h.call('status', { thread, diagnostics: true });
    assert.deepEqual(status.diagnostics.companions.claude, { ready: true, checkedAt: 'cached' });
    const second = createBridgeController({ records: h.records, env: h.controller.env });
    assert.equal((await h.call('status', { job_id }, main, { controller: second })).status, 'job_not_controlled');
    assert.deepEqual(diskSnapshot(h.dir), before);
    await h.finish(job_id);
    assert.equal((await h.call('status', { thread })).activity, null);
  },

  async 'racing native completion stays immutable across waits and repeated startup recovery'() {
    const h = fixture({ racingComplete: true, createController: createBridgeController });
    const { job_id } = await h.send();
    const cancel = await h.call('cancel', { job_id });
    assert.equal(cancel.status, 'completed');
    assert.equal(cancel.content, 'native answer');
    const other = createBridgeController({ records: h.records, env: h.controller.env });
    for (let i = 0; i < 2; i++) {
      await recoverController(other);
      assert.equal((await h.call('wait', { job_id }, main, { controller: other })).content, cancel.content);
    }

  },

  async 'invalid arguments are refused before a tool starts work'() {
    const h = fixture();
    for (const [action, args] of [['send', { task, cwd: h.dir, max_wait_sec: 10 }], ['status', { verbose: false }],
      ['send', { cwd: h.dir }], ['cancel', {}], ['wait', {}], ['wait', { thread: '../escape' }],
      ['wait', { job_id: '../escape' }], ['wait', { job_id: 'id', max_wait_sec: '1' }], ['status', { diagnostics: 'yes' }],
      ['send', { task, cwd: h.dir, mode: 'unknown' }], ['send', { task, job_id: 'old' }], ['catalog', { action: 'send' }]]) {
      assert.equal((await h.call(action, args)).code, 'INVALID_ARGUMENTS', action);
    }
    assert.deepEqual(h.records.listJobs(), []);
    // A required field stays required when a model sends it empty.
    assert.equal((await h.call('send', { task: '', cwd: h.dir })).code, 'INVALID_ARGUMENTS');
    assert.deepEqual(h.records.listJobs(), []);
  },
  async 'empty or null optional fields count as omitted, as smaller lead models send them'() {
    const h = fixture();
    const sent = await h.send({ thread: '', mode: '', model: null, effort: '', title: '' });
    assert.equal(sent.status, 'still_running');
    assert.match(sent.thread, /^th-[0-9a-f]{10}$/);
    assert.equal(sent.selected_model, null); assert.equal(sent.selected_effort, null);
    assert.equal(h.records.readThread(sent.thread).title.trim(), 'First line.', 'an empty title falls back to the task');
    // An empty `after` keeps its own meaning: read from the first post.
    assert.match((await h.raw('read', { thread: sent.thread, after: '' })).content[0].text, new RegExp(`## ${sent.job_id} `));
    assert.equal((await h.call('status', { thread: '', job_id: sent.job_id })).job_id, sent.job_id);
  },
  async 'durable outcomes map to the original job and thread after restart'() {
    for (const [outcome, status] of [['completed', 'completed'], ['failed', 'failed'], ['interrupted', 'cancelled'],
      ['stopped', 'cancelled'], ['delivery_unknown', 'failed']]) {
      const h = fixture();
      const e = h.records.begin({ thread: 'th-0123456789', lead: { ...main, host: 'claude' }, companion: 'claude',
        cwd: h.dir, text: task, jobId: 'saved', now: h.clock.now() }, 0);
      h.records.writeResult({ ...e, outcome, text: 'saved output', detail: 'native detail', stopEvidence: { gone: true } });
      const response = await h.call('wait', { job_id: e.jobId });
      assert.deepEqual([response.thread, response.status, response.content], [e.thread, status, 'saved output']);
      assert.equal(response.meta.detail, outcome === 'delivery_unknown' ? outcome : 'native detail');
    }
  },
};
for (const [name, scenario] of Object.entries(scenarios)) test(name, scenario);

test('first accepted named send saves only its companion once across bridges', async () => {
  const h = fixture();
  const file = join(h.dir, 'settings.json');
  const first = await h.send({ model: 'a', effort: 'low' });
  assert.equal(first.default_saved, 'claude');
  assert.deepEqual(JSON.parse(readFileSync(file)), { companion: 'claude' });
  const before = statSync(file);
  const other = fixture({ dir: h.dir, companion: 'codex' });
  const second = await other.send({ companion: 'codex' });
  assert.equal(second.status, 'still_running');
  assert.ok(!Object.hasOwn(second, 'default_saved'));
  assert.equal(statSync(file).ino, before.ino);
  const unnamed = await h.call('send', { cwd: h.dir, task });
  assert.equal(unnamed.companion, 'claude');
  assert.ok(!Object.hasOwn(unnamed, 'default_saved'));
  assert.equal(statSync(file).ino, before.ino);
});

test('environment default suppresses saving even when a send names another companion', async () => {
  const h = fixture({ env: { AGENT_COMPANION_DEFAULT_COMPANION: 'codex' } });
  const sent = await h.send();
  assert.equal(sent.status, 'still_running');
  assert.ok(!Object.hasOwn(sent, 'default_saved'));
  assert.ok(!existsSync(join(h.dir, 'settings.json')));
});

test('a routing refusal and a failed start leave the default unset', async () => {
  const h = fixture({ startCrash: true });
  for (const [args, status] of [[{ companion: 'absent' }, 'COMPANION_UNSUPPORTED'], [{}, 'failed']]) {
    const sent = await h.send(args);
    assert.equal(sent.status, status);
    assert.ok(!sent.ok && !Object.hasOwn(sent, 'default_saved'));
    assert.ok(!existsSync(join(h.dir, 'settings.json')));
  }
});

test('a named follow-up with no default leaves it unset', async () => {
  const h = fixture({ env: { AGENT_COMPANION_DEFAULT_COMPANION: 'claude' } });
  const first = await h.send();
  await h.finish(first.job_id);
  delete h.controller.env.AGENT_COMPANION_DEFAULT_COMPANION;
  const follow = await h.send({ thread: first.thread });
  assert.equal(follow.status, 'still_running');
  assert.ok(!Object.hasOwn(follow, 'default_saved'));
  assert.ok(!existsSync(join(h.dir, 'settings.json')));
});

test('a completed-at-return send reports the first default alongside the answer', async () => {
  const h = fixture();
  const send = h.controller.send.bind(h.controller);
  h.controller.send = async args => h.finish((await send(args)).jobId);
  const sent = await h.send();
  assert.equal(sent.status, 'completed');
  assert.equal(sent.content, 'answer');
  assert.equal(sent.default_saved, 'claude');
  assert.deepEqual(JSON.parse(readFileSync(join(h.dir, 'settings.json'))), { companion: 'claude' });
});

test('a settings write failure warns and preserves the accepted send', async t => {
  const h = fixture();
  const file = join(h.dir, 'settings.json');
  writeFileSync(file, '{bad');
  const warn = t.mock.method(console, 'warn', () => {});
  const sent = await h.send({ model: 'a', effort: 'low' });
  assert.equal(sent.status, 'still_running');
  assert.ok(!Object.hasOwn(sent, 'default_saved'));
  assert.ok(warn.mock.calls.some(call => /could not save default companion/i.test(call.arguments.join(' '))));
  assert.equal(readFileSync(file, 'utf8'), '{bad');
});

test('read pages stay anchored as the cursor advances, and never claim delivery', async () => {
  const h = fixture();
  const a = await h.send();
  const read = async args => (await h.raw('read', { thread: a.thread, ...args })).content[0].text;
  const unread = async () => (await h.call('status')).threads[0].unread;
  assert.equal(await read(), `## ${a.job_id} · running · claude · ${new Date(h.clock.now()).toISOString()}\nTask: ${task.split('\n')[0]}\n[end · 0 unread]`);
  const posts = [];
  for (const [i, answer] of ['one', 'tw🧪\n'.repeat(17500)].entries()) {
    const sent = i ? await h.call('send', { thread: a.thread, task }) : a;
    const result = await h.finish(sent.job_id, { outcome: 'completed', text: answer }, h.adapters.at(-1));
    posts.push(`## ${sent.job_id} · completed · claude · ${new Date(result.finishedAt).toISOString()}\nTask: ${task.split('\n')[0]}\n${answer}`);
  }
  const chars = [...posts.join('\n\n')];
  const page = (start, end) => chars.slice(start, end).join('');
  assert.equal(await unread(), 2);
  const footer = (end, from, first, last) => `\n[posts ${first}–${last} of 2 · characters ${from}–${end} of ${chars.length} · next: mcp__plugin_agent-companion_agent-bridge__companion_read({ thread: "${a.thread}", after: "", offset: ${end} })]`;
  assert.equal(await read(), page(0, 8000) + footer(8000, 0, 1, 2));
  assert.equal(await unread(), 1);
  assert.equal(await read({ after: '', offset: 8000, limit: 40000 }), page(8000, 48000) + footer(48000, 8000, 2, 2));
  assert.equal(await read({ after: '', offset: 48000, limit: 40000 }), page(48000) + '\n[end · 0 unread]');
  assert.equal(await unread(), 0);
  for (const args of [{}, { after: a.job_id }]) {
    assert.ok((await read(args)).startsWith([...posts[1]].slice(0, 8000).join('')));
  }
  const cursor = h.records.path('reads', a.thread);
  assert.equal(statSync(cursor).mode & 0o777, 0o600);
  assert.equal(statSync(join(h.dir, 'reads')).mode & 0o777, 0o700);
  assert.equal(existsSync(h.records.path('results', a.job_id) + '.delivery'), false);
  for (const args of [{ limit: 40001 }, { offset: -1 }, { after: 'foreign-job' }, { limit: 1.5 }]) {
    assert.equal((await h.call('read', { thread: a.thread, ...args })).code, 'INVALID_ARGUMENTS');
  }
});

test('tool and hook excerpts preserve raw text, include read references and bound the whole injection', async () => {
  const h = fixture();
  const lead = { host: 'claude', ...main };
  const finish = async length => {
    const { thread, job_id } = await h.send();
    const answer = 'a'.repeat(length - 2) + '🧪b';
    await h.finish(job_id, { outcome: 'completed', text: answer }, h.adapters.at(-1));
    const header = `## ${job_id} · completed · claude · ${new Date(h.clock.now()).toISOString()}\nTask: ${task.split('\n')[0]}\n`;
    return { thread, job_id, answer, prefix: [...header].length };
  };
  for (const n of [8000, 8001]) {
    const { thread, job_id, answer, prefix } = await finish(n);
    const raw = await h.raw('wait', { job_id });
    assert.deepEqual(Object.keys(raw), ['content']);
    assert.deepEqual(raw.content.map(b => b.type), ['text', 'text']);
    assert.equal(raw.content[0].text, n === 8000 ? answer : [...answer].slice(0, 8000).join('') + `\n[… 1 more characters. mcp__plugin_agent-companion_agent-bridge__companion_read({ thread: "${thread}", after: "", offset: ${prefix + 8000} }) reads on.]`);
    const meta = JSON.parse(raw.content[1].text);
    assert.equal(meta.meta.digest_uri, 'job-digest://' + job_id);
    assert.equal('content' in meta, false);
  }
  const batch = [];
  for (const n of [4000, 4001, 70000]) batch.push(await finish(n));
  const injection = hookAnswer(h.records, lead);
  assert.ok(injection.length < 9000);
  for (const { thread, job_id } of batch) {
    assert.ok(injection.includes(`companion_read({ thread: "${thread}"`));
    assert.equal((await h.call('wait', { job_id })).meta.delivered_by, 'hook');
  }
  for (const n of [4000, 4001]) {
    const { thread, answer, prefix } = await finish(n);
    const text = hookAnswer(h.records, lead);
    assert.ok(text.endsWith(n === 4000 ? answer : [...answer].slice(0, 4000).join('') + `\n[… 1 more characters. mcp__plugin_agent-companion_agent-bridge__companion_read({ thread: "${thread}", after: "", offset: ${prefix + 4000} }) reads on.]`));
  }
});

test('status locates the companion transcript for a thread or job, running or finished, and says why when it cannot', async () => {
  const h = fixture(), { thread, job_id } = await h.send();
  h.controller.env.CLAUDE_CONFIG_DIR = join(h.dir, 'claude-config');
  const missing = { available: false, reason: 'transcript_not_found' };
  assert.deepEqual((await h.call('status', { job_id })).transcript, missing);
  const folder = join(h.controller.env.CLAUDE_CONFIG_DIR, 'projects', 'encoded-cwd');
  mkdirSync(folder, { recursive: true });
  const path = join(folder, 'native-history.jsonl');
  writeFileSync(path, '');
  const located = { companion: 'claude', kind: 'jsonl', path, session_id: 'native-history' };
  assert.deepEqual((await h.call('status', { job_id })).transcript, located, 'while the job runs');
  await h.finish(job_id);
  assert.deepEqual((await h.call('status', { thread })).transcript, located, 'after it ends');
  assert.equal('transcript' in (await h.call('status')).threads[0], false, 'the thread list stays compact');
  const other = await h.call('status', { job_id }, { session: 'session-b', agent: null });
  assert.equal(other.code, 'THREAD_NOT_YOURS');
  assert.equal('transcript' in other, false);
  rmSync(path);
  assert.deepEqual((await h.call('status', { job_id })).transcript, missing, 'a recorded path that is gone is not reported');
});

test('status locates an OpenCode transcript as its shared database plus the session id', async () => {
  const h = fixture({ companion: 'opencode' });
  const path = h.controller.env.OPENCODE_DB = join(h.dir, 'opencode.db');
  writeFileSync(path, '');
  const { job_id } = await h.send({ companion: 'opencode' });
  assert.deepEqual((await h.call('status', { job_id })).transcript, { companion: 'opencode', kind: 'sqlite', path, session_id: 'native-history' });
});

test('status reports the available intervention modes before and after close', async () => {
  const h = fixture({ capabilities: { interventions: { default: 'queue', steer: false, queue: 'bridge', interrupt: true } } });
  const { job_id } = await h.send();
  const modes = async () => (await h.call('status', { job_id })).interventions;
  assert.deepEqual(await modes(), { default: 'queue', steer: false, queue: true, interrupt: true });
  await h.finish(job_id);
  assert.deepEqual(await modes(), { default: 'queue', steer: false, queue: false, interrupt: false });
});

test('status shows what a running job is doing and nothing of it once the job has ended', async () => {
  const h = fixture();
  for (const end of [job_id => h.call('cancel', { job_id }), job_id => h.finish(job_id, { outcome: 'failed', text: 'gave up' }, h.adapters.at(-1))]) {
    const { job_id } = await h.send();
    const shown = async () => { const { active_command, activity, retry } = await h.call('status', { job_id }); return { active_command, activity, retry }; };
    h.adapters.at(-1).progress({ activeCommand: 'sleep 15', retry: { attempt: 7 } });
    assert.deepEqual(await shown(), { active_command: 'sleep 15', activity: 'running sleep 15', retry: { attempt: 7 } });
    await end(job_id);
    assert.deepEqual(await shown(), { active_command: null, activity: null, retry: null });
  }
});

test('terminal metadata gives each undelivered message its mode, sender and short first line', async () => {
  const h = fixture();
  const { thread, job_id } = await h.send();
  await h.call('send', { thread, task: 'one\nsecond line', mode: 'steer' });
  await h.controller.intervene({ jobId: job_id, from: 'user', mode: 'queue', text: 'x'.repeat(81) });
  const result = await h.call('cancel', { job_id });
  assert.deepEqual(result.meta.interventions, [
    { from: 'caller', mode: 'steer', state: 'not_delivered', first_line: 'one' },
    { from: 'user', mode: 'queue', state: 'not_delivered', first_line: 'x'.repeat(79) + '…' },
  ]);
});

test('a refused follow-up says to send again, and the old job keeps its outcome once one runs', async () => {
  let gone = false;
  const h = fixture({ gone: false, createSupervisor: ({ record }) => record && { verifyGone: async () => ({ gone, survivors: [] }) } });
  const { thread, job_id } = await h.send();
  await h.finish(job_id);
  h.records.writeJob({ ...h.records.readJob(job_id), processes: { pid: 91001, processes: [] } });
  const refused = await h.send({ thread, task: 'next' });
  assert.equal(refused.code, 'previous_job_unverified');
  assert.equal(refused.job_id, job_id);
  assert.match(refused.error, /Send again later.*start a new thread/);
  const before = await h.call('status', { job_id });
  gone = true;
  const sent = await h.send({ thread, task: 'next' });
  assert.equal(sent.status, 'still_running');
  const after = await h.call('status', { job_id });
  assert.deepEqual(after, before);
  assert.equal(after.status, 'completed'); assert.equal(after.detail, 'cleanup_unverified');
  await h.finish(sent.job_id, undefined, h.adapters.at(-1));
});

test('startup republishes a saved result only while it is unclaimed', async () => {
  const h = fixture();
  const lead = { session: 'recovery', agent: null };
  const { job_id } = await h.send({}, lead);
  await h.finish(job_id);
  const news = join(process.env.AGENT_RUNTIME_DIR, 'news', lead.session);
  assert.equal(existsSync(news), false);
  const fresh = createBridgeController({ records: h.records, env: h.controller.env });
  await recoverController(fresh);
  assert.equal(existsSync(news), true);
  assert.equal((await h.call('wait', { job_id }, lead, { controller: fresh })).content, 'answer');
  await recoverController(fresh);
  assert.equal(existsSync(news), false);
});

// A job that this bridge does not run, left by its bridge to the cleanup watcher unless `writer` says otherwise.
// `rows` is what this bridge lists, and `listed` runs first. `told` holds the wakes that name the job, and
// `news()` is the marker that lets a hook deliver it. `here` is false for an OpenCode bridge of another directory.
let leads = 0;
function leftJob(t, { writer = 'watcher', host = 'claude', here = true } = {}) {
  const root = { pid: 91001, pgid: 91001, birthTime: 'root' }, owner = { pid: 90001, pgid: 90001, birthTime: 'owner' };
  const lead = { session: 'left-' + ++leads, agent: null }, marker = join(process.env.AGENT_RUNTIME_DIR, 'news', lead.session);
  const left = { rows: [owner], listed() {}, told: [], news: () => existsSync(marker), readNews: () => rmSync(marker) };
  const h = fixture({ createController: createBridgeController, createSupervisor: ({ record, clock }) => record && new ProcessSupervisor({ record, clock,
    processTable: async () => { await left.listed(); return new Map(left.rows.map(row => [row.pid, row])); } }) });
  t.mock.method(HOSTS[host], 'wakeStatus', (lead, env, startup) => !startup || here ? { wake: 'fixture', reason: null } : { wake: null, reason: 'other_directory' });
  t.mock.method(HOSTS[host], 'wake', async (lead, notice) => { if (notice.includes('job left.')) left.told.push(notice); });
  const job = h.records.begin({ thread: 'child', lead: { host, ...lead }, companion: 'claude', cwd: realpathSync(h.dir), text: 'work', jobId: 'left', now: h.clock.now() }, 0);
  h.records.writeJob({ ...job, state: 'running', processes: { ...root, owner, processes: [root] } });
  const handoff = () => h.records.handoff(h.records.readJob('left'));
  if (writer === 'watcher') handoff();
  const save = (cause = 'bridge_loss') => {
    left.rows = [];
    h.records.writeResult({ ...h.records.readJob('left'), outcome: 'completed', cause, text: 'answer', stopEvidence: { gone: true }, finishedAt: h.clock.now() }, h.records.readJob('left').writer);
  };
  return Object.assign(left, h, { handoff, save, next: () => h.send({ thread: 'child', task: 'next' }, lead) });
}

// The lines the bridge logs from this call on, without their times.
function newLines() {
  const file = join(process.env.AGENT_RUNTIME_DIR, 'agent-bridge.log'), read = () => existsSync(file) ? readFileSync(file, 'utf8') : '';
  const from = read().length;
  return () => read().slice(from).trim().split('\n').map(line => JSON.parse(line.slice(line.indexOf('{'))));
}

for (const [name, wakes, line, options] of [
  ['a Claude lead gets news and no wake', 0, ['wake.skipped', 'no_startup_wake'], {}],
  ['a job handed off while the bridge starts is followed too', 0, ['wake.skipped', 'no_startup_wake'], { writer: 'controller' }],
  ['an OpenCode lead in the bridge’s directory gets one wake', 1, ['wake.attempted', 'startup'], { host: 'opencode' }],
  ['an OpenCode lead in another directory gets none', 0, ['wake.ineligible', 'other_directory'], { host: 'opencode', here: false }],
]) test(`a starting bridge announces what the cleanup watcher saves later as it does at startup: ${name}`, async t => {
  const left = leftJob(t, options), lines = newLines();
  if (options.writer) left.listed = left.handoff;
  await recoverController(left.controller);
  await left.clock.advance(2000);
  assert.equal(left.news(), false);
  left.save();
  await left.clock.advance(1000);
  assert.equal(left.news(), true);
  assert.equal(left.told.length, wakes);
  await left.clock.advance(60_000);
  assert.equal(left.told.length, wakes);
  assert.equal(left.clock.timers.size, 0);
  assert.deepEqual(lines().filter(row => row.job === 'left').map(row => [row.event, row.reason]), [['job.end', 'completed'], line]);
});

test('a thread whose lock a killed bridge left does not keep the next bridge from starting', async t => {
  const left = leftJob(t, { writer: 'controller' }), lock = join(left.records.dir, 'locks', 'child.lock');
  const other = left.records.begin({ thread: 'other', lead: { host: 'claude', session: 'other', agent: null }, companion: 'claude', cwd: left.dir, text: 'work', jobId: 'saved', now: left.clock.now() }, 0);
  left.records.writeResult({ ...other, outcome: 'completed', cause: 'native_complete', text: 'answer', stopEvidence: { gone: true }, finishedAt: left.clock.now() });
  left.rows = [];
  writeFileSync(lock, '');
  const lines = newLines();
  await recoverController(left.controller);
  assert.deepEqual(lines().filter(row => row.event === 'startup.results'), [{ event: 'startup.results', found: 1, skipped: { claude: { no_startup_wake: 1 } }, locked: ['child'] }]);
  assert.equal(left.records.readResult('left'), null);
  assert.equal((await left.next()).code, 'RECORD_BUSY');
  rmSync(lock);
  await recoverController(left.controller);
  assert.equal(left.records.readResult('left').cause, 'bridge_loss');
});

test('a start counts the saved results it leaves alone in one line, and a result it announces keeps its own', async t => {
  const h = fixture({ createController: createBridgeController });
  t.mock.method(HOSTS.opencode, 'wakeStatus', async lead =>
    lead.session === 'here' ? { wake: 'fixture', reason: null } : { wake: null, reason: 'other_directory' });
  t.mock.method(HOSTS.opencode, 'wake', async () => ({ wake: 'fixture', reason: 'fixture_sent' }));
  const save = (jobId, lead, read) => {
    const job = h.records.begin({ thread: 'of-' + jobId, lead, companion: 'claude', cwd: h.dir, text: 'work', jobId, now: h.clock.now() }, 0);
    h.records.writeResult({ ...job, outcome: 'completed', cause: 'native_complete', text: 'answer', stopEvidence: { gone: true }, finishedAt: h.clock.now() });
    if (read) h.records._write('reads', job.thread, { job_id: jobId, generation: job.generation });
  };
  for (let n = 0; n < 30; n++) save('claude-' + n, { host: 'claude', session: 'old', agent: null });
  for (let n = 0; n < 20; n++) save('read-' + n, { host: 'opencode', session: 'here', agent: null }, true);
  for (let n = 0; n < 10; n++) save('elsewhere-' + n, { host: 'opencode', session: 'elsewhere', agent: null });
  save('without-lead');
  save('unread', { host: 'opencode', session: 'here', agent: null });
  const lines = newLines();
  await recoverController(h.controller);
  await h.clock.flush();
  const unread = { job: 'unread', thread: 'of-unread', host: 'opencode', transport: 'fixture' };
  assert.deepEqual(lines().sort((a, b) => a.event < b.event ? -1 : 1), [
    { event: 'startup.results', found: 62, skipped: { claude: { no_startup_wake: 30 }, opencode: { already_read_or_claimed: 20 }, unknown: { no_startup_wake: 1 } } },
    { event: 'wake.attempted', ...unread, reason: 'startup' },
    { event: 'wake.ineligible', jobs: 10, host: 'opencode', transport: 'none', reason: 'other_directory' },
    { event: 'wake.transport', ...unread, reason: 'fixture_sent' },
  ]);
});

// Measured 2026-12-31 on a real state: 1,117 of 1,417 jobs were delivered, and each start parsed 63 MB of job records.
test('a start reads the job record of a delivered result only when its processes were not proven gone', async t => {
  const h = fixture({ createController: createBridgeController, createSupervisor: () => ({ verifyGone: async () => ({ gone: true, survivors: [] }) }) });
  for (const [jobId, gone, delivered] of [['delivered', true, true], ['unproven', false, true], ['waiting', true, false]]) {
    const job = h.records.begin({ thread: 'of-' + jobId, lead: { ...main, host: 'claude' }, companion: 'claude', cwd: h.dir, text: 'work', jobId, now: h.clock.now() }, 0);
    h.records.writeResult({ ...job, outcome: 'completed', cause: 'native_complete', text: 'answer', stopEvidence: { gone }, finishedAt: h.clock.now() });
    h.records.writeJob({ ...job, state: gone ? 'closed' : 'unknown', cleanup: { gone }, processes: { pid: 91001, processes: [] } });
    if (delivered) await h.call('wait', { job_id: jobId });
  }
  const lines = newLines(), read = t.mock.method(h.records, 'read');
  await recoverController(h.controller);
  const parsed = read.mock.calls.filter(call => call.arguments[0] === 'jobs').map(call => call.arguments[1]);
  assert.deepEqual([...new Set(parsed)].sort(), ['unproven', 'waiting']);
  assert.equal(h.records.readJob('unproven').state, 'closed', 'the start still checks its processes again');
  assert.deepEqual(lines(), [{ event: 'startup.results', found: 2, skipped: { claude: { no_startup_wake: 2 } } }]);
});

test('a delivered result that a start passed over still answers every reader and takes a follow-up', async () => {
  const before = fixture({ createController: createBridgeController });
  const { thread, job_id } = await before.send();
  await before.finish(job_id);
  await before.call('wait', { job_id });
  const h = fixture({ createController: createBridgeController, dir: before.dir });
  await recoverController(h.controller);
  assert.deepEqual((await h.call('status')).threads.map(row => [row.thread, row.job_id, row.state]), [[thread, job_id, 'completed']]);
  for (const ref of [{ job_id }, { thread }]) assert.equal((await h.call('status', ref)).status, 'completed');
  assert.match((await h.raw('read', { thread, after: '' })).content[0].text, /answer/);
  assert.equal((await h.call('wait', { job_id })).content, 'answer');
  assert.match(readDigestResource('job-digest://' + job_id, h.controller).contents[0].text, new RegExp(job_id));
  assert.deepEqual(createJobSource({ dirs: [{ host: 'claude', dir: h.dir }] }).list().map(job => [job.record.jobId, job.status]), [[job_id, 'completed']]);
  assert.equal((await h.call('send', { thread, task: 'next' })).status, 'still_running');
});

for (const host of ['claude', 'opencode']) test(`a ${host} result that another bridge delivers while this one starts is neither announced nor woken for`, async t => {
  const h = fixture({ createController: createBridgeController });
  t.mock.method(HOSTS[host], 'wakeStatus', async () => ({ wake: 'fixture', reason: null }));
  const wake = t.mock.method(HOSTS[host], 'wake', async () => {});
  const lead = { host, session: 'raced-' + host, agent: null }, news = join(process.env.AGENT_RUNTIME_DIR, 'news', lead.session);
  const job = h.records.begin({ thread: 'raced', lead, companion: 'claude', cwd: h.dir, text: 'work', jobId: 'raced', now: h.clock.now() }, 0);
  h.records.writeResult({ ...job, outcome: 'completed', cause: 'native_complete', text: 'answer', stopEvidence: { gone: true }, finishedAt: h.clock.now() });
  const other = new Records({ dir: h.dir });
  // This bridge has found no receipt when it reads the job.
  t.mock.method(h.records, 'read', (kind, id) => {
    if (kind === 'jobs' && !existsSync(other.path('results', id) + '.delivery')) toolAnswer(other, other.readResult(id));
    return other.read(kind, id);
  });
  await recoverController(h.controller);
  await h.clock.flush();
  assert.equal(existsSync(other.path('results', 'raced') + '.delivery'), true);
  assert.equal(existsSync(news), false);
  assert.equal(wake.mock.callCount(), 0);
});

for (const [name, writer, act, cause] of [
  ['a job whose own bridge lives', 'controller', () => {}, 'native_complete'],
  ['a job that takes the watcher longer than 60 seconds', 'watcher', left => left.clock.advance(60_000)],
  ['any job once the bridge is lost', 'watcher', left => left.controller.bridgeLost()],
]) test(`a starting bridge does not announce the result of ${name}`, async t => {
  const left = leftJob(t, { writer });
  await recoverController(left.controller);
  await act(left);
  left.save(cause);
  await left.clock.advance(1000);
  assert.equal(left.news(), false);
  assert.equal(left.clock.timers.size, 0);
});

for (const [gone, state] of [[true, 'closed'], [false, 'unknown']]) test(`status of a job that the watcher ended, whose record still says cleanup_pending, reads ${state}`, async t => {
  const left = leftJob(t), { lead } = left.records.readThread('child');
  left.records.writeResult({ ...left.records.readJob('left'), outcome: gone ? 'stopped' : 'failed', cause: 'bridge_loss', stopEvidence: { gone } }, 'watcher');
  assert.equal(left.records.readJob('left').state, 'cleanup_pending');
  assert.equal((await left.call('status', { job_id: 'left' }, lead)).native_turn_state, state);
});

test('a send that finds the watcher’s result first announces it, and the starting bridge adds nothing', async t => {
  const left = leftJob(t);
  await recoverController(left.controller);
  left.listed = left.save;
  assert.equal((await left.next()).status, 'still_running');
  await left.clock.flush();
  assert.equal(left.told.length, 1);
  left.readNews();
  await left.clock.advance(60_000);
  assert.equal(left.told.length, 1);
  assert.equal(left.news(), false);
});

test('a starting bridge that announces the watcher’s result during a send’s check leaves the send nothing to announce', async t => {
  const left = leftJob(t), listing = deferred();
  await recoverController(left.controller);
  left.listed = () => listing.promise;
  const sending = left.next();
  left.save();
  await left.clock.advance(1000);
  assert.equal(left.news(), true);
  listing.resolve();
  assert.equal((await sending).status, 'still_running');
  await left.clock.flush();
  assert.equal(left.told.length, 0);
});

test('two sends that arrive together announce the lost job once', async t => {
  const left = leftJob(t, { writer: 'controller' });
  left.rows = [];
  const [sent, repeated] = await Promise.all([left.next(), left.next()]);
  assert.equal(repeated.job_id, sent.job_id);
  await left.clock.flush();
  assert.equal(left.told.length, 1);
});

for (const channel of ['wait', 'hook']) test(channel + ' excerpt continues the same job after an earlier unread post', async () => {
  const h = fixture();
  const first = await h.send();
  await h.finish(first.job_id, { outcome: 'completed', text: 'A'.repeat(9000) });
  await h.call('wait', { job_id: first.job_id });
  const next = await h.send({ thread: first.thread, task: '🧪 follow-up' });
  const limit = channel === 'wait' ? 8000 : 4000;
  await h.finish(next.job_id, { outcome: 'completed', text: '🧪'.repeat(limit) + 'tail-B' }, h.adapters.at(-1));
  const text = channel === 'wait' ? (await h.call(channel, { job_id: next.job_id })).content : hookAnswer(h.records, { host: 'claude', ...main });
  const link = /companion_read\(\{ thread: "([^"]+)"(?:, after: "([^"]*)")?, offset: (\d+) \}\)/.exec(text);
  assert.ok(link);
  const page = await h.raw('read', { thread: link[1], ...(link[2] !== undefined && { after: link[2] }), offset: Number(link[3]) });
  assert.equal(page.content[0].text.split('\n')[0], 'tail-B');
});

test('a refused native model leaves the last accepted model on a follow-up', async () => {
  const h = fixture();
  const first = await h.send({ model: 'a' });
  await h.finish(first.job_id);
  const provider = h.controller.providers.claude, create = provider.create;
  provider.create = () => {
    const adapter = create(), open = adapter.openHistory.bind(adapter);
    adapter.openHistory = args => {
      if (args.model === 'b') throw Object.assign(new Error('Model b unavailable. Choose a.'), { code: 'MODEL_NOT_ALLOWED' });
      return open(args);
    };
    return adapter;
  };
  const rejected = await h.send({ thread: first.thread, model: 'b' });
  assert.equal(rejected.ok, false);
  assert.ok(rejected.job_id);
  assert.match(rejected.error, /Model b unavailable/);
  assert.equal(rejected.status, 'failed');
  assert.equal((await h.send({ thread: first.thread })).selected_model, 'a');
});

test('a second bridge distinguishes a recorded job from an absent job', async () => {
  const h = fixture(), { thread, job_id } = await h.send();
  const controller = createBridgeController({ records: h.records, env: h.controller.env });
  for (const action of ['status', 'wait', 'cancel']) {
    const foreign = await h.call(action, { job_id }, main, { controller });
    assert.equal(foreign.code, 'job_not_controlled');
    // The end shows in status once it is saved. If the job's bridge is gone, only a send checks the job again.
    for (const call of [`${toolName('claude', 'status')}({ job_id: "${job_id}"`, `${toolName('claude', 'send')}({ thread: "${thread}"`]) {
      assert.ok(foreign.hint.includes(call), `${action}: no ${call} in ${foreign.hint}`);
    }
    assert.equal((await h.call(action, { job_id: 'absent' }, main, { controller })).code, 'job_unknown');
  }
});

test('public status and terminal metadata stay bounded; native evidence is opt-in', async () => {
  const h = fixture(), { job_id } = await h.send();
  const answer = '🧪'.repeat(2048);
  h.adapters[0].progress({ partialText: answer });
  const status = () => h.call('status', { job_id });
  assert.equal((await status()).partial_text, '🧪'.repeat(512));
  await h.finish(job_id, { outcome: 'completed', text: answer });
  const finished = await status();
  for (const key of ['partial_text', 'native_refs', 'stop_evidence', 'contractStatus']) assert.ok(!(key in finished));
  assert.ok(Buffer.byteLength(JSON.stringify(finished)) < 1000);
  const diagnostic = await h.call('status', { job_id, diagnostics: true });
  assert.equal(diagnostic.native_refs.historyId, 'native-history');
  assert.equal(diagnostic.stop_evidence.gone, true);
  assert.equal('contractStatus' in diagnostic, false);
  for (const action of ['wait', 'cancel']) {
    const raw = await h.raw(action, { job_id });
    const block = raw.content[1].text;
    assert.ok(Buffer.byteLength(block) < 800, block);
    assert.doesNotMatch(block, /:null|:\[\]|:\{\}/);
    for (const key of ['status', 'job_id', 'thread', 'companion']) assert.ok(!(key in JSON.parse(block).meta));
  }
});

test('validation gives usable bounds and each host spells its own action hints', async () => {
  const h = fixture(), { thread, job_id } = await h.send();
  for (const [action, args, correction] of [
    ['wait', { job_id, max_wait_sec: 0 }, /use status to poll/i],
    ['read', { thread, limit: 0 }, /1 to 40000/], ['read', { thread, offset: -1 }, /at least 0/],
    ['read', { thread, after: null }, /footer/], ['wait', { job_id: '../' }, /returned by send or status/],
    ['send', { thread, task, mode: 'default' }, /steer, queue or interrupt/],
  ]) assert.match((await h.call(action, args)).error, correction);
  for (const [host, name] of Object.entries({ claude: 'mcp__plugin_agent-companion_agent-bridge__companion_read',
    codex: 'mcp__agent_bridge.companion_read', copilot: 'agent-bridge-companion_read', opencode: 'agent-bridge_companion_read' })) {
    assert.equal(toolName(host, 'read'), name);
  }
  const wait = h.call('wait', { job_id, max_wait_sec: 1 });
  await h.clock.advance(1000);
  assert.ok((await wait).hint.includes(`${toolName('claude', 'wait')}({ job_id: "${job_id}" })`));
});

test('user cancellation and unread recovery identify the right thread in all three views', async () => {
  const h = fixture(), { thread, job_id } = await h.send({ title: 'Review widgets' });
  const inbox = h.records.inboxPath(job_id);
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, 'cancel.json'), JSON.stringify({ jobId: job_id, requestId: 'cancel', mode: 'cancel', at: 1 }));
  await h.clock.advance(1000);
  await h.done(job_id);
  const read = async args => (await h.raw('read', { thread, ...args })).content[0].text;
  assert.ok((await read({ after: job_id })).includes(`${toolName('claude', 'read')}({ thread: "${thread}" })`));
  for (const text of [wakeNotice(h.records, h.records.readJob(job_id), h.records.readResult(job_id)),
    hookAnswer(h.records, { host: 'claude', ...main }), await read({})]) {
    assert.match(text, /You cancelled this job/);
    assert.match(text, /Review widgets/);
  }
});

test('lifecycle log records wake decisions and transport evidence without message bodies', async t => {
  const h = fixture({ createController: createBridgeController });
  const logFile = join(h.dir, 'bridge.log');
  t.mock.method(HOSTS.claude, 'wakeStatus', () => ({ wake: 'inbox_socket', reason: null }));
  t.mock.method(HOSTS.claude, 'wake', async () => { throw new Error('PRIVATE transport detail'); });
  const original = process.env.AGENT_BRIDGE_LOG_FILE;
  process.env.AGENT_BRIDGE_LOG_FILE = logFile;
  t.after(() => {
    if (original === undefined) delete process.env.AGENT_BRIDGE_LOG_FILE;
    else process.env.AGENT_BRIDGE_LOG_FILE = original;
  });
  const sent = await h.send({ task: 'PRIVATE task' });
  await h.finish(sent.job_id, { outcome: 'completed', text: 'PRIVATE result' });
  const waited = await h.send({ task: 'PRIVATE task' });
  const wait = h.call('wait', { thread: waited.thread });
  await h.finish(waited.job_id, undefined, h.adapters.at(-1));
  await wait;
  HOSTS.claude.wakeStatus.mock.mockImplementation(() => ({ wake: null, reason: 'missing_socket' }));
  const noSocket = await h.send();
  await h.finish(noSocket.job_id, undefined, h.adapters.at(-1));
  const raw = readFileSync(logFile, 'utf8');
  assert.doesNotMatch(raw, /PRIVATE|First line|completion hook/);
  const rows = raw.trim().split('\n').map(line => JSON.parse(line.slice(line.indexOf('{'))));
  const events = job => rows.filter(row => row.job === job.job_id).map(row => row.event);
  assert.deepEqual(events(sent), ['job.start', 'wake.armed', 'job.end', 'wake.attempted', 'wake.failed']);
  assert.deepEqual(events(waited), ['job.start', 'wake.armed', 'job.end', 'wake.skipped']);
  assert.deepEqual(events(noSocket), ['job.start', 'wake.ineligible', 'job.end', 'wake.ineligible']);
  for (const row of rows) {
    assert.equal(row.host, 'claude');
    assert.ok(row.thread && row.transport && row.reason);
  }
  assert.equal(rows.find(row => row.event === 'wake.failed').reason, 'socket_write_unconfirmed');
  assert.equal(rows.find(row => row.event === 'wake.skipped').reason, 'covered_by_wait');
});

// A bridge whose lead can be woken. `told` holds its wakes, and `skipped` gives the reasons logged for the ones left out.
function wakeable(t, options) {
  const h = fixture({ createController: createBridgeController, ...options }), told = [];
  t.mock.method(HOSTS.claude, 'wakeStatus', () => ({ wake: 'fixture', reason: null }));
  t.mock.method(HOSTS.claude, 'wake', async (lead, notice) => { told.push(notice); });
  const skipped = id => readFileSync(join(process.env.AGENT_RUNTIME_DIR, 'agent-bridge.log'), 'utf8').split('\n')
    .filter(line => line.includes('"wake.skipped"') && line.includes(id)).map(line => JSON.parse(line.slice(line.indexOf('{'))).reason);
  return { ...h, told, skipped };
}

test('a cancel that returns the result leaves nothing to wake the lead for', async t => {
  const h = wakeable(t), { job_id } = await h.send();
  const answer = await h.call('cancel', { job_id });
  assert.deepEqual([answer.status, answer.meta.cause], ['cancelled', 'owner_stop']);
  await h.clock.flush();
  assert.deepEqual([h.told, h.skipped(job_id)], [[], ['covered_by_cancel']]);
});

test('a send that comes back finished leaves nothing to wake the lead for', async t => {
  const h = wakeable(t, { startCrash: true }), answer = await h.send();
  assert.deepEqual([answer.action, answer.status], ['send', 'failed']);
  await h.clock.flush();
  assert.deepEqual([h.told, h.skipped(answer.job_id)], [[], ['covered_by_send']]);
});

test('a send that acknowledges a running job leaves its wake, even when the job ends before the answer is out', async t => {
  const h = wakeable(t), send = h.controller.send.bind(h.controller);
  t.mock.method(h.controller, 'send', async args => {
    const acknowledged = await send(args);
    await h.finish(acknowledged.jobId);
    return acknowledged;
  });
  const { status, job_id } = await h.send();
  assert.equal(status, 'still_running');
  await h.clock.flush();
  assert.deepEqual([h.told.length, h.skipped(job_id)], [1, []]);
});

// The controller's cancel lasts until the job's end, unless another process takes the job over.
test('a cancel that answers without the result leaves the wake for the end', async t => {
  const h = wakeable(t), { job_id } = await h.send();
  t.mock.method(h.controller, 'cancel', async () => {});
  assert.equal((await h.call('cancel', { job_id })).status, 'still_running');
  await h.finish(job_id);
  assert.deepEqual([h.told.length, h.skipped(job_id)], [1, []]);
});

test('a cancel or a send that the host abandoned does not hold the wake back', async t => {
  const started = deferred(), h = wakeable(t, { start: () => started.promise });
  const sent = new AbortController(), cancelled = new AbortController();
  const sending = h.raw('send', { task, companion: 'claude', cwd: h.dir }, main, { signal: sent.signal });
  sent.abort();
  started.reject(new Error('startup crash'));
  await sending;
  await h.clock.flush();
  assert.equal(h.told.length, 1);
  h.controller.providers.claude.create = () => fakeAdapter();
  const { job_id } = await h.send();
  const cancelling = h.raw('cancel', { job_id }, main, { signal: cancelled.signal });
  cancelled.abort();
  await cancelling;
  await h.clock.flush();
  assert.deepEqual([h.told.length, h.skipped(job_id)], [2, []]);
});

test('identity, routing and history refusals tell the lead how to recover', async () => {
  const h = fixture();
  assert.match((await h.call('status', {}, null)).error, /registered bridge.*identity hook/);
  const first = await h.send();
  const statusHint = toolName('claude', 'status');
  for (const response of [await h.call('wait', { job_id: 'absent' }),
    await h.call('read', { thread: 'absent' }), await h.call('cancel', { thread: first.thread }, { ...main, agent: 'child' })]) {
    assert.ok(response.hint.includes(statusHint));
  }
  const busy = await h.send({ thread: first.thread, model: 'a' });
  assert.ok(busy.hint.includes(first.job_id));
  assert.ok(busy.hint.includes(toolName('claude', 'wait')));
  const observer = fixture({ dir: h.dir });
  assert.match((await observer.send({ thread: first.thread })).error, /previous job may still be running.*Send again later/);
  await h.finish(first.job_id);
  const provider = h.controller.providers.claude, create = provider.create;
  provider.create = () => {
    const adapter = create();
    adapter.capabilities.followUp = false;
    return adapter;
  };
  assert.match((await h.send({ thread: first.thread })).error, /new thread.*context/);
  writeCompanionChecks({ claude: { ready: false, blockers: [{ code: 'auth', message: 'Sign-in required', extra: 'unprojected' }],
    nextSteps: ['Sign in again'], binary: 'unprojected' } });
  try {
    provider.ready = false;
    const refusal = await h.send();
    assert.match(refusal.error, /Sign-in required.*Sign in again/);
    const diagnostics = await h.call('status', { diagnostics: true });
    assert.deepEqual(diagnostics.diagnostics.companions.claude, { ready: false, blockers: [{ code: 'auth', message: 'Sign-in required' }], nextSteps: ['Sign in again'] });
    assert.ok(!JSON.stringify(diagnostics).includes('unprojected'));
  } finally { writeCompanionChecks({}); }
});

test('bridge catalog, diagnostics and recovery ignore a missing CLI check once the executable resolves', async t => {
  const h = fixture();
  const bin = join(h.dir, 'claude');
  h.controller.env.PATH = h.dir;
  h.controller.providers.claude.ready = false;
  const checks = Object.fromEntries(listCompanionIds().map(id => [id, { ready: true }]));
  checks.claude = { ready: false, installed: false, checkedAt: 'cached', blockers: [{ message: 'Missing CLI' }] };
  writeCompanionChecks(checks);
  t.after(() => writeCompanionChecks({}));

  const before = await h.call('catalog');
  assert.equal(before.readiness_check, undefined);
  assert.equal(before.companions.find(c => c.id === 'claude').readiness.summary, 'Missing CLI');
  writeFileSync(bin, '', { mode: 0o700 });
  const after = await h.call('catalog');
  assert.deepEqual(after.companions.find(c => c.id === 'claude').readiness,
    { ready: null, summary: 'not checked', checked_at: null, verified: false, verified_at: null });
  assert.match(after.readiness_check, /doctor to refresh readiness checks/);
  assert.equal((await h.call('status', { diagnostics: true })).diagnostics.companions.claude, undefined);
  const refusal = await h.send();
  assert.equal(refusal.code, 'CAPABILITY_UNAVAILABLE');
  assert.doesNotMatch(refusal.error, /Missing CLI/);
  rmSync(bin);
  assert.deepEqual((await h.call('catalog')).companions, before.companions);
});

for (const installed of [false, true]) {
  test('send readiness messages and refresh hints, launcher installed=' + installed, async t => {
    const h = fixture();
    const root = join(import.meta.dirname, '..'), bin = join(h.dir, '.local/bin');
    Object.assign(h.controller.env, { HOME: h.dir, PATH: bin });
    if (installed) writeUiLauncher(bin, root);
    const cli = installed ? 'agent-companion' : 'bash "' + join(root, 'hooks/launch-ui.sh') + '"';
    const refresh = 'Run ' + cli + ' doctor to refresh readiness checks.';
    t.after(() => writeCompanionChecks({}));
    for (const [checks, ready, summary] of [
      [{}, [], 'No saved readiness checks. ' + refresh],
      [{ claude: { ready: false } }, [], 'None were ready at the last check.'],
      [{ codex: { ready: true }, claude: { ready: false }, copilot: { ready: true } }, ['codex', 'copilot'], 'Ready at the last check: codex, copilot.'],
    ]) {
      writeCompanionChecks(checks);
      assert.deepEqual(await h.call('send', { task, cwd: h.dir }), {
        ok: false, action: 'send', status: 'COMPANION_UNCONFIGURED', code: 'COMPANION_UNCONFIGURED',
        ready_companions: ready, error: 'No default companion is configured. ' + summary
          + ' Naming a companion in the send saves it as the default. Or run ' + cli + ' setup.',
      });
    }
    assert.equal((await h.call('catalog')).readiness_check, refresh);
    assert.equal((await h.call('status', { diagnostics: true })).diagnostics.readiness_check, refresh);
    h.controller.providers.claude.ready = false;
    assert.ok((await h.send()).error.endsWith(refresh));
  });
}

test('catalog sign-in wording follows authentication and finished jobs', async t => {
  const h = fixture();
  t.after(() => writeCompanionChecks({}));
  const at = '2026-12-01T12:00:00.000Z';
  for (const [authenticated, verifiedAt, expected] of [
    ['unknown', null, 'installed at last check, sign-in not checked'],
    ['unknown', at, 'ready at last check — verified ' + at],
    [true, null, 'ready at last check — not verified'],
  ]) {
    writeCompanionChecks({ grok: { ready: true, authenticated, verifiedAt } });
    const entry = (await h.call('catalog')).companions.find(c => c.id === 'grok');
    assert.equal(entry.readiness.summary, expected);
  }
});
