import '../../test/sandbox-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SANDBOX_HOME } from '../../test/sandbox-home.mjs';
import { FAKE_ACP_AGENT, fakeAcpAgentBin } from '../../test/fake-acp-agent.mjs';
import { isolatedEnv } from '../../probes/free-backends/run.mjs';
import { scriptedProvider } from '../../probes/upgrade-check/provider.mjs';
import { createScrubber } from '../../probes/acp-record/scrub.mjs';
import { COPILOT_SCENARIOS, exerciseScenario, recordAcp, SCENARIOS } from '../../probes/acp-record/record.mjs';
import { ProcessSupervisor, pidAlive } from '../controller/process-supervisor.mjs';
import { getCompanionById } from '../../lib/companion-registry.mjs';
import { AcpAdapter } from './acp.mjs';
import { writeDefaultModel, clearDefaultModel } from '../../lib/state.mjs';

const lines = path => readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse);
const scratch = () => mkdtempSync(join(SANDBOX_HOME, 'replay-'));

// Known test children and real process-group signals, with the same injected
// census boundary as acp.test.mjs. No real ps or live companion is needed.
function supervisorFor(t, extraEnv = {}, stderr = []) {
  const supervisor = new ProcessSupervisor({ processTable: async () => {
    const pid = supervisor.child?.pid;
    return new Map(pid && !supervisor.exited && pidAlive(pid)
      ? [[pid, { pid, ppid: process.pid, pgid: pid, birthTime: 'fixture-birth' }]] : []);
  } });
  const start = supervisor.spawn.bind(supervisor);
  supervisor.spawn = (argv, options) => {
    const pending = start(argv, { ...options, env: { ...options.env, ...extraEnv } });
    supervisor.child.stderr.on('data', chunk => stderr.push(String(chunk)));
    return pending;
  };
  t.after(() => supervisor.terminate({ graceMs: 0 }));
  return supervisor;
}

function grokBatch(scenario) {
  const task_id = 'call_a', subagent_id = 'child';
  const notice = (sessionUpdate, fields, method = '_x.ai/session_notification') =>
    ({ method, params: { update: { sessionUpdate, ...fields } } });
  const task = (name, fields) => notice(name, fields, '_x.ai/' + name);
  const queue = runningPromptId => ({ method: '_x.ai/queue/changed', params: { entries: [], runningPromptId } });
  const message = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  // Grok marks a prompt incomplete when it started a subagent, whose tokens it never reports.
  const usage = { inputTokens: 11, outputTokens: 7 }, own = { ...usage, usageIsIncomplete: scenario === 'subagent' };
  const end = (prompt_id, spent = usage) => notice('turn_completed', { prompt_id, stop_reason: 'end_turn', usage: spent });
  const wake = (id, suffix) => [queue('remote-turn-' + suffix), message('fixture-done'), end(id + '#' + suffix), queue()];
  const interim = [message('interim-answer'), end('own', own),
    { stopReason: 'end_turn', _meta: { usage: own } }, queue()];
  if (scenario === 'subagent') return [notice('subagent_spawned', { subagent_id }), ...interim,
    ...wake('subagent-completed-' + subagent_id, 'x'), notice('subagent_finished', { subagent_id, will_wake: false })];
  const monitor = scenario === 'monitor';
  return [task('task_backgrounded', { task_id, command: monitor ? 'sleep 1; echo fixture-ok; sleep 3; echo fixture-end' : 'sleep 2; echo fixture-ok',
    monitor_description: monitor ? 'fixture watch' : undefined }), ...interim,
    ...(monitor ? [task('monitor_event', { task_id }), ...wake('task-completed-384238', 'x')] : []),
    task('task_completed', { task_snapshot: { task_id } }), ...wake('task-completed-' + task_id, 'y')];
}

function copilotNotices(cwd) {
  const said = (text, messageId, agentId) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId,
    ...(agentId && { _meta: { 'github.com/copilot': { agentId } } }) });
  return [said('Info: Request failed due to a transient API error. Retrying...'), said('Making it.', 'one'), said(`Info: ${cwd}/a.txt`),
    said('child-done', 'two', 'kid'), said('Half an ans', 'three'), said('Info: Response was interrupted due to a server error. Retrying...'),
    said('fixture-done', 'four'), { stopReason: 'end_turn', usage: { inputTokens: 1234, outputTokens: 56 } }];
}

function recording(t, selected = COPILOT_SCENARIOS, extraEnv = {}, options = {}) {
  const dir = scratch(), outputDir = join(dir, 'fixtures'), binary = join(dir, 'fake.mjs');
  // Reuse the existing Copilot usage injector; never invent a second fake.
  writeFileSync(binary, `#!${process.execPath}\nprocess.env.ACP_FIXTURE_ROWS = ${JSON.stringify(join(dir, 'rows.jsonl'))};\n`
    + `await import(${JSON.stringify(new URL('../../test/adapters/acp-fixture.mjs', import.meta.url).href)});\n${FAKE_ACP_AGENT}`, { mode: 0o700 });
  const stderr = [], environments = [];
  let checked = false;
  const grok = options.companion === 'grok';
  const run = () => recordAcp({ selected, outputDir, source: { PATH: process.env.PATH, COPILOT_BIN: binary, GROK_BIN: binary, XAI_API_KEY: 'must-not-inherit',
    NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT, HOME: '/unused-operator-home', GITHUB_TOKEN: 'must-not-inherit' }, report() {}, ...options }, {
    check: async () => { checked = true; },
    createSupervisor: ({ scenario, env }) => {
      assert.equal(checked, !grok, 'only Copilot requires Ollama');
      if (grok) {
        assert.equal(env.XAI_API_KEY, undefined);
        assert.ok(env.GROK_HOME.startsWith(env.HOME + '/'));
        const config = join(env.GROK_HOME, 'config.toml');
        assert.equal(existsSync(config), scenario !== 'signed-out');
        if (scenario !== 'signed-out') assert.match(readFileSync(config, 'utf8'), /base_url = "http:\/\/127\.0\.0\.1:\d+\/v1"/);
      }
      environments.push({ scenario, env: { ...env } });
      return supervisorFor(t, { ACP_FIXTURE_USAGE: grok ? '' : 'copilot', ACP_FAKE_THOUGHT_LEVELS: '["low","medium"]',
        ...(grok ? { ACP_FAKE_MODELS: '["fixture"]' } : {}),
        ...(grok && !SCENARIOS.includes(scenario) ? { ACP_FAKE_BATCHES: JSON.stringify([grokBatch(scenario)]) } : {}),
        ...(scenario === 'turn-command' ? { ACP_FAKE_TEXT: 'fixture-ok\nΩ' } : {}),
        ...(scenario === 'cancel' ? { ACP_FAKE_TURN_MS: '30000' } : {}),
        ...(scenario === 'notices' ? { ACP_FAKE_BATCHES: JSON.stringify([copilotNotices(join(env.HOME, '../../work'))]) } : {}),
        ...(scenario === 'steer' ? { ACP_FAKE_STEERING: '1', ACP_FAKE_TURN_MS: '500', ACP_FAKE_TEXT: 'fixture-ok' } : {}),
        ...(scenario === 'signed-out' ? { ACP_FAKE_AUTH_REQUIRED: '1' } : {}), ...extraEnv }, stderr);
    },
  });
  return { run, outputDir, stderr, environments };
}

function replay(t, fixture, { shiftIds = false, stderr = [] } = {}) {
  const dir = scratch();
  const [header] = lines(fixture);
  const descriptor = getCompanionById(header.companion ?? 'copilot');
  const env = isolatedEnv({ root: dir, companion: descriptor.id, source: { PATH: process.env.PATH } });
  env[descriptor.binaryEnv] = fakeAcpAgentBin(dir);
  env.ACP_FAKE_REPLAY = fixture;
  const supervisor = supervisorFor(t, {}, stderr);
  const adapter = new AcpAdapter(descriptor, { env, log() {} });
  if (shiftIds) {
    const start = adapter.start.bind(adapter);
    adapter.start = async options => { const result = await start(options); adapter.connection.requestId += 100; return result; };
  }
  t.after(() => adapter.close());
  return { adapter, run: () => exerciseScenario(adapter, { scenario: header.scenario, cwd: dir, env, supervisor, model: header.model ?? undefined }), env, supervisor, dir };
}

test('Antigravity inherits the native model on new and loaded sessions when routing omits it', async t => {
  writeDefaultModel('saved-for-new-conversations', 'antigravity');
  t.after(() => clearDefaultModel('antigravity'));
  for (const historyId of [null, 'previous']) {
    const dir = scratch(), path = join(dir, 'inherit.jsonl');
    // Synthetic protocol replay. Any extra config write fails the method-order check.
    const frames = [
      { fixture: 'acp-replay', companion: 'antigravity' },
      { dir: 'client', frame: { id: 1, method: 'initialize' } },
      { dir: 'agent', frame: { id: 1, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } } },
      { dir: 'client', frame: { id: 2, method: historyId ? 'session/load' : 'session/new',
        params: historyId ? { sessionId: historyId } : {} } },
      ...(historyId ? [{ dir: 'agent', frame: { method: 'session/update', params: { sessionId: historyId,
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'previous question' } } } } }] : []),
      { dir: 'agent', frame: { id: 2, result: { sessionId: historyId ?? 'new',
        configOptions: [{ id: 'model', currentValue: 'native-model' }] } } },
    ];
    writeFileSync(path, frames.map(frame => JSON.stringify(frame)).join('\n'));
    const env = { ...process.env, ANTIGRAVITY_BIN: fakeAcpAgentBin(dir), ACP_FAKE_REPLAY: path };
    const adapter = new AcpAdapter(getCompanionById('antigravity'), { env, log() {} });
    try {
      await adapter.start({ cwd: dir, supervisor: supervisorFor(t) });
      const history = await adapter.openHistory({ historyId });
      assert.equal(history.effectiveModel, 'native-model');
    } finally { await adapter.close(); }
  }
});

test('capture scrubs paths and opaque ids while preserving semantic ids and text', () => {
  const scrub = createScrubber({ paths: [
    ['/private/scratch/run', '/fixture/root'], ['/private/scratch/run/home', '/fixture/home'],
    ['/private/scratch/run/work', '/fixture/cwd'], ['/private/scratch/run/tmp', '/fixture/tmp'],
    ['/Users/operator/bin/copilot', '/fixture/bin/copilot'],
  ], forbidden: ['operator', '/Users/operator'] });
  const first = scrub({ dir: 'agent', frame: { jsonrpc: '2.0', id: 42, result: {
    sessionId: 'random-session', configOptions: [{ id: 'model', currentValue: 'gpt-oss:20b' }],
    paths: ['/private/scratch/run/home/.copilot', '/private/scratch/run/work/a', '/private/scratch/run/tmp/b',
      '/private/scratch/run/other', '/Users/operator/bin/copilot'],
  } } });
  assert.equal(first.frame.id, 1);
  assert.equal(first.frame.result.sessionId, 'session-1');
  assert.deepEqual(first.frame.result.configOptions, [{ id: 'model', currentValue: 'gpt-oss:20b' }]);
  assert.deepEqual(first.frame.result.paths, ['/fixture/home/.copilot', '/fixture/cwd/a', '/fixture/tmp/b',
    '/fixture/root/other', '/fixture/bin/copilot']);
  const event = id => scrub({ dir: 'agent', frame: { method: 'session/update', params: {
    sessionId: 'random-session', update: { toolCallId: id, text: 'Model text stays verbatim. Ω' },
  } } });
  assert.equal(event('opaque-call').frame.params.update.toolCallId, 'toolcall-1');
  assert.equal(event('opaque-call').frame.params.update.toolCallId, 'toolcall-1');
  assert.equal(event('another-call').frame.params.update.toolCallId, 'toolcall-2');
  assert.equal(event('opaque-call').frame.params.sessionId, 'session-1');
  assert.equal(event('opaque-call').frame.params.update.text, 'Model text stays verbatim. Ω');
  assert.deepEqual(scrub({ '/private/scratch/run/work/file': 'unchanged' }), { '/fixture/cwd/file': 'unchanged' });
  const rpc = (dir, id, method) => scrub({ dir, frame: { id, ...(method ? { method } : { result: {} }) } }).frame.id;
  assert.equal(rpc('client', 42, 'session/new'), 1);
  assert.equal(rpc('client', 99, 'session/prompt'), 2);
  assert.equal(rpc('agent', 99), 2);
  assert.equal(rpc('agent', 99, 'session/request_permission'), 1, 'agent request ids have a separate namespace');
  assert.equal(rpc('client', 99), 1);
  assert.equal(rpc('client', '99', 'session/prompt'), 'rpc-client-3', 'string and numeric ids stay distinct');
  assert.equal(rpc('agent', '99'), 'rpc-client-3');
});

test('capture restores a path that a tool title shortened', () => {
  const scrub = createScrubber({ paths: [['/private/var/folders/ab/xy0000gp/T/run', '/fixture/root'], ['/private/var/folders/ab/xy0000gp/T/run/work', '/fixture/cwd']] });
  assert.equal(scrub('Creating ...00gp/T/run/work/a.txt'), 'Creating /fixture/cwd/a.txt');
  assert.equal(scrub('Creating .../work/a.txt'), 'Creating /fixture/cwd/a.txt');
  assert.equal(scrub('wait...kept, ... kept and ...nothing/else'), 'wait...kept, ... kept and ...nothing/else');
});

for (const secret of ['ghp_example', 'gho_example', 'ghu_example', 'ghs_example', 'ghr_example',
  'github_pat_example', 'sk-example', 'sk-proj-example', 'Bearer example', 'bearer example',
  'ghp_', 'github_pat_', 'sk-', 'operator', '/Users/operator/unmapped']) {
  test(`capture refuses private text pattern ${secret.split('_')[0].split(' ')[0]}`, () => {
    const scrub = createScrubber({ forbidden: ['operator', '/Users/operator'] });
    assert.throws(() => scrub({ result: { text: secret } }), /Refusing ACP capture/);
    assert.throws(() => scrub({ fixture: 'acp-replay', version: secret }), /Refusing ACP capture/);
  });
}

test('normalizing an opaque id cannot hide a credential', () => {
  assert.throws(() => createScrubber()({ dir: 'agent', frame: { result: { sessionId: 'ghp_example' } } }), /Refusing ACP capture/);
});

test('recorder and replay round-trip all six scenarios through the real Copilot adapter', { timeout: 30_000 }, async t => {
  const h = recording(t);
  const recorded = await h.run();
  assert.equal(recorded.length, 6);
  for (const [index, entry] of recorded.entries()) {
    const [header, ...rows] = lines(entry.path);
    assert.equal(header.fixture, 'acp-replay'); assert.equal(header.companion, 'copilot');
    assert.equal(header.version, 'fake-acp-agent 1.0.0');
    assert.ok(Number.isFinite(Date.parse(header.recordedAt)));
    assert.equal(header.scenario, COPILOT_SCENARIOS[index]);
    assert.equal(header.model, header.scenario === 'signed-out' ? null : header.scenario === 'notices' ? 'fixture' : 'gpt-oss:20b');
    assert.ok(rows.every(row => ['client', 'agent'].includes(row.dir) && row.frame.jsonrpc === '2.0'));
    const session = rows.find(row => row.dir === 'client' && row.frame.method === 'session/new');
    assert.equal(session.frame.params.cwd, '/fixture/cwd');
    const played = await replay(t, entry.path, { shiftIds: true }).run();
    if (entry.error) assert.equal(played.error, 'AUTH_REQUIRED');
    else {
      assert.equal(played.result.outcome, entry.result.outcome);
      assert.equal(played.result.text, entry.result.text);
      assert.deepEqual(played.result.usage, entry.result.usage);
      assert.equal(played.history.historyId, 'replay-session-1');
      assert.ok(played.result.nativeRefs.promptRequestId > 100, 'delayed responses use live request ids');
      if (header.scenario !== 'cancel') {
        assert.equal(played.result.usage.input_tokens, 1234);
        assert.equal(played.result.usage.output_tokens, 56);
      }
      if (header.scenario === 'effort') assert.equal(played.history.effectiveEffort, 'low');
    }
  }
  for (const { scenario, env } of h.environments) {
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.notEqual(env.HOME, '/unused-operator-home');
    if (scenario === 'signed-out') {
      for (const key of ['COPILOT_PROVIDER_BASE_URL', 'COPILOT_PROVIDER_TYPE', 'COPILOT_OFFLINE', 'COPILOT_MODEL']) assert.equal(env[key], undefined);
    } else if (scenario === 'notices') assert.doesNotMatch(env.COPILOT_PROVIDER_BASE_URL, /11434/, 'a scripted provider answers');
    else assert.equal(env.COPILOT_PROVIDER_BASE_URL, 'http://127.0.0.1:11434/v1');
    assert.equal(existsSync(env.HOME), false, 'disposable home cleaned up');
  }
  assert.deepEqual(readdirSync(h.outputDir).sort(), COPILOT_SCENARIOS.map(s => `${s}.jsonl`).sort());
  const again = await h.run();
  assert.equal(again.length, 6, 're-recording overwrites each fixture');
});

test('replay handles permission and unsupported agent requests with their own id space', { timeout: 15_000 }, async t => {
  const [entry] = await recording(t, ['effort'], { ACP_FAKE_ASK_PERMISSION: '1', ACP_FAKE_ASK_FS: '1' }).run();
  const rows = lines(entry.path).slice(1);
  const permission = rows.find(row => row.dir === 'agent' && row.frame.method === 'session/request_permission').frame;
  const response = rows.find(row => row.dir === 'client' && !row.frame.method && row.frame.id === permission.id).frame;
  assert.equal(response.result.outcome.optionId, 'proceed_once');
  const played = await replay(t, entry.path, { shiftIds: true }).run();
  assert.equal(played.result.text, entry.result.text);
  assert.deepEqual(played.result.usage, entry.result.usage);
});

test('unexpected client method fails with -32603 and the mismatch message, without waiting', { timeout: 10_000 }, async t => {
  const dir = scratch(), path = join(dir, 'mismatch.jsonl');
  writeFileSync(path, [{ fixture: 'acp-replay', companion: 'copilot', scenario: 'effort', model: null },
    { dir: 'client', frame: { jsonrpc: '2.0', id: 77, method: 'session/load', params: {} } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const stderr = [], h = replay(t, path, { stderr });
  await assert.rejects(h.run(), err => {
    assert.equal(err.cause.code, -32603);
    assert.equal(err.cause.message, 'ACP replay mismatch: expected session/load; received initialize');
    return true;
  });
  if (!h.supervisor.child.stderr.readableEnded) await once(h.supervisor.child.stderr, 'end');
  assert.match(stderr.join(''), /expected session\/load; received initialize/);
});

test('notification mismatch rejects the pending prompt instead of hanging after cancel', { timeout: 15_000 }, async t => {
  const [entry] = await recording(t, ['cancel']).run();
  const h = replay(t, entry.path);
  h.adapter.interrupt = async () => {
    h.adapter.connection._sendNotification('session/wrong-cancel', { sessionId: h.adapter.sessionId });
    await h.adapter.turn.terminal;
  };
  await assert.rejects(h.run(), /unexpected adapter outcome failed/);
  const result = await h.adapter.turn.terminal;
  assert.match(result.detail, /expected session\/cancel; received session\/wrong-cancel/);
});

for (const [label, env, scenario] of [
  ['secret', { ACP_FAKE_TEXT: 'github_pat_example' }, 'effort'],
  ['wrong command output', { ACP_FAKE_TEXT: 'did something else' }, 'turn-command'],
  ['steer after the turn', { ACP_FAKE_TURN_MS: '0' }, 'steer'],
  ['unconfirmed effort', { ACP_FAKE_IGNORE_EFFORT: '1' }, 'effort'],
  ['signed-in home', { ACP_FAKE_AUTH_REQUIRED: '0' }, 'signed-out'],
]) test(`failed recording saves nothing and preserves previous fixtures: ${label}`, { timeout: 15_000 }, async t => {
  const h = recording(t, [scenario], env);
  mkdirSync(h.outputDir);
  const path = join(h.outputDir, `${scenario}.jsonl`);
  writeFileSync(path, 'previous fixture\n');
  await assert.rejects(h.run());
  assert.equal(readFileSync(path, 'utf8'), 'previous fixture\n');
  assert.deepEqual(readdirSync(h.outputDir), [`${scenario}.jsonl`]);
});

test('a stalled scenario times out and publishes no fixture', { timeout: 10_000 }, async t => {
  const h = recording(t, ['effort'], { ACP_FAKE_TURN_MS: '30000' }, { timeoutMs: 500 });
  await assert.rejects(h.run(), /ACP recording timed out/);
  assert.equal(existsSync(h.outputDir), false);
});

test('tee forwards original bytes and stderr while scrubbing split UTF-8 JSON lines', { timeout: 10_000 }, async t => {
  const dir = scratch(), capture = join(dir, 'wire.jsonl');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../probes/acp-record/tee.mjs', import.meta.url)),
    '-e', 'process.stdin.pipe(process.stdout); process.stderr.write("tee-diagnostic\\n");'], {
    env: { PATH: process.env.PATH, _ACP_RECORD: JSON.stringify({ binary: process.execPath, capture,
      header: { fixture: 'acp-replay' }, paths: [[dir, '/fixture/cwd']], forbidden: [] }) },
  });
  t.after(() => child.kill());
  const stdout = [], stderr = [];
  child.stdout.on('data', chunk => stdout.push(chunk)); child.stderr.on('data', chunk => stderr.push(chunk));
  const closed = once(child, 'close');
  const input = Buffer.from(`  {"jsonrpc":"2.0", "id":19, "method":"example", "params":{"text":"Ω", "path":${JSON.stringify(dir)}}}  \r\n`);
  const split = input.indexOf(Buffer.from('Ω')) + 1;
  child.stdin.write(input.subarray(0, split)); child.stdin.end(input.subarray(split));
  assert.deepEqual(await closed, [0, null]);
  assert.deepEqual(Buffer.concat(stdout), input);
  assert.equal(Buffer.concat(stderr).toString(), 'tee-diagnostic\n');
  const rows = lines(capture);
  assert.deepEqual(rows.slice(1).map(row => row.dir), ['client', 'agent']);
  for (const row of rows.slice(1)) {
    assert.equal(row.frame.params.text, 'Ω'); assert.equal(row.frame.params.path, '/fixture/cwd');
  }
});

for (const text of ['not JSON', JSON.stringify({ result: { text: 'sk-test' } })]) {
  test(`tee refuses ${text === 'not JSON' ? 'invalid JSON' : 'private text'} and deletes its partial capture`, { timeout: 10_000 }, async t => {
    const dir = scratch(), capture = join(dir, 'wire.jsonl');
    const child = spawn(process.execPath, [fileURLToPath(new URL('../../probes/acp-record/tee.mjs', import.meta.url)),
      '-e', 'process.stdin.pipe(process.stdout);'], {
      env: { _ACP_RECORD: JSON.stringify({ binary: process.execPath, capture,
        header: { fixture: 'acp-replay' }, paths: [], forbidden: [] }) },
    });
    t.after(() => child.kill());
    child.stdout.resume(); child.stderr.resume();
    const closed = once(child, 'close');
    child.stdin.end('{"method":"safe"}\n' + text + '\n');
    assert.equal((await closed)[0], 1);
    assert.equal(existsSync(capture), false);
  });
}

// A human creates these with the recorder after upgrading Copilot. No invented
// Copilot recording is committed to fill the gap; absence is an explicit skip.
for (const scenario of COPILOT_SCENARIOS) {
  const path = fileURLToPath(new URL(`../../test/fixtures/acp/copilot/${scenario}.jsonl`, import.meta.url));
  test(`recorded Copilot wire: ${scenario}`, { timeout: 15_000, skip: existsSync(path) ? false : 'Human Copilot recording not present' }, async t => {
    const [header, ...rows] = lines(path);
    assert.equal(header.companion, 'copilot'); assert.equal(header.scenario, scenario);
    const observed = await replay(t, path, { shiftIds: true }).run();
    if (scenario === 'signed-out') assert.equal(observed.error, 'AUTH_REQUIRED');
    else {
      assert.equal(observed.result.outcome, scenario === 'cancel' ? 'interrupted' : 'completed');
      if (scenario === 'turn-command') assert.match(observed.result.text, /fixture-ok/);
      if (scenario === 'effort') assert.equal(observed.history.effectiveEffort, 'low');
      if (scenario === 'notices') assert.equal(observed.result.text, 'Making it.\n\nfixture-done');
      if (scenario === 'steer') {
        assert.deepEqual(observed.steered, { accepted: true, confirmed: false, nativeTurnId: null });
        assert.match(observed.result.text, /fixture-ok[^]*PINEAPPLE/);
        assert.equal(rows.filter(row => row.dir === 'client' && row.frame.method === 'session/prompt').length, 1);
      }
      const prompt = rows.find(row => row.dir === 'client' && row.frame.method === 'session/prompt').frame;
      const nativeResult = rows.find(row => row.dir === 'agent' && !row.frame.method && row.frame.id === prompt.id)?.frame.result;
      const nativeUsage = nativeResult?.usage;
      // Copilot 1.0.113 answers a cancelled prompt with its stop reason alone,
      // even mid-turn after a usage_update (1.0.112 still counted it): no usage
      // is reported, none invented. A renamed field would show as an extra key.
      if (scenario === 'cancel') {
        assert.deepEqual(Object.keys(nativeResult), ['stopReason']);
        assert.equal(observed.result.usage, null);
        return;
      }
      // Every completed prompt response carries turn counters. Require real counts:
      // deriving the expectation from the fixture alone would let a renamed field
      // read as null on both sides.
      for (const field of ['input_tokens', 'output_tokens']) {
        assert.ok(Number.isInteger(observed.result.usage?.[field]) && observed.result.usage[field] > 0,
          `recorded ACP usage must yield ${field}: ${JSON.stringify(observed.result.usage)}`);
      }
      assert.equal(observed.result.usage.input_tokens, nativeUsage.inputTokens);
      assert.equal(observed.result.usage.output_tokens, nativeUsage.outputTokens);
    }
  });
}

test('Grok capture removes host and agent identities and encoded cwd paths', () => {
  const alias = createScrubber({ paths: [['/private/tmp', '/fixture/tmp'], ['/tmp', '/fixture/tmp']] });
  assert.equal(alias('/private/tmp/file'), '/fixture/tmp/file');
  const cwd = '/private/tmp/disposable/work';
  const scrub = createScrubber({ paths: [[cwd, '/fixture/cwd'], ['/private/tmp/disposable/home', '/fixture/home']] });
  const result = scrub({ dir: 'agent', frame: { id: 1, result: { _meta: { hostname: 'private-host',
    agentId: 'agent-private', agentInstanceId: 'instance-private', currentWorkingDirectory: cwd } } } });
  const row = scrub({ dir: 'agent', frame: { params: { update: { output_file: '/private/tmp/disposable/home/.grok/agent-host/projects/' +
    encodeURIComponent(cwd) + '/saved/output', current_dir: cwd.slice('/private'.length), workflowPath: '/Users/private-operator/workflows/default.md' } } } });
  assert.doesNotMatch(JSON.stringify([result, row]), /private-host|agent-private|instance-private|disposable|private-operator/);
});

test('Grok capture scrubs dash-encoded project paths in output files and tool text', () => {
  const scrub = createScrubber({ paths: [['/private/var/folders/abc/T/acp-record-XyZ/background/work', '/fixture/cwd']] });
  const root = '.grok/agent-host/projects/';
  const file = 'var-folders-abc-T-acp-record-XyZ-background-work/terminals/384238.txt';
  const expected = root + 'fixture-cwd/terminals/384238.txt';
  assert.deepEqual(scrub({ output_file: root + 'private-' + file, text: 'Output: ' + root + file }),
    { output_file: expected, text: 'Output: ' + expected });
});

async function grokProvider(t, observe) {
  const server = scriptedProvider([], observe);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return async (messages, names = ['Shell', 'Task']) => {
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/v1/chat/completions', { method: 'POST',
      body: JSON.stringify({ model: 'fixture', tools: names.map(name => ({ function: { name } })), messages }) });
    const frame = (await res.text()).split('\n').filter(s => s.startsWith('data: '))[1];
    return JSON.parse(frame.slice(6)).choices[0].delta;
  };
}

const start = { role: 'user', content: 'start' };
test('Grok scripted provider recognizes JSON-encoded shell output', async t => {
  const seen = [];
  const send = await grokProvider(t, request => { seen.push(request); });
  const call = (await send([start])).tool_calls[0];
  assert.equal(call.function.name, 'Shell');
  await send([{ role: 'tool', tool_call_id: call.id, content: JSON.stringify('exit: 0\nfixture-ok\n') }]);
  assert.equal(seen.at(-1).output, true);
});

test('Grok scripted provider calls one background shell and answers its wake without another command', async t => {
  const send = await grokProvider(t, () => 'background');
  const call = (await send([start])).tool_calls[0];
  assert.equal(call.function.name, 'Shell');
  assert.deepEqual(JSON.parse(call.function.arguments), { command: 'sleep 2; echo fixture-ok', description: 'fixture', block_until_ms: 0 });
  assert.equal((await send([{ role: 'tool', tool_call_id: call.id, content: 'started' }])).content, 'interim-answer');
  assert.deepEqual(await send([{ role: 'user', content: '<system-reminder>background task finished</system-reminder>' }]), { content: 'fixture-done' });
});

test('Grok scripted provider answers both monitor wakes without another call', async t => {
  const send = await grokProvider(t, () => 'monitor');
  const call = (await send([start])).tool_calls[0];
  assert.equal(call.function.name, 'Shell');
  assert.deepEqual(JSON.parse(call.function.arguments), { command: 'sleep 1; echo fixture-ok; sleep 3; echo fixture-end',
    description: 'fixture', block_until_ms: 0, notify_on_output: { pattern: 'fixture-ok', reason: 'fixture watch' } });
  assert.equal((await send([{ role: 'tool', tool_call_id: call.id, content: 'started' }])).content, 'interim-answer');
  for (const content of ['match', 'completed']) assert.deepEqual(await send([{ role: 'user', content }]), { content: 'fixture-done' });
});

test('Grok scripted provider distinguishes a subagent from the parent wake quoting its prompt', async t => {
  const send = await grokProvider(t, () => 'subagent');
  for (const tools of [[], ['summary']]) assert.deepEqual(await send([start], tools), { content: 'fixture-done' });
  const call = (await send([start])).tool_calls[0];
  assert.equal(call.function.name, 'Task');
  const args = JSON.parse(call.function.arguments);
  assert.ok(args.prompt);
  assert.deepEqual(args, { description: 'fixture child', prompt: args.prompt, subagent_type: 'generalPurpose', run_in_background: true });
  const parent = [start, { role: 'assistant', tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: 'Subagent is running in the background.' }];
  assert.deepEqual(await send(parent), { content: 'interim-answer' });
  const before = performance.now();
  assert.deepEqual(await send([{ role: 'user', content: '<user_query>\n' + args.prompt + '\n</user_query>' }]), { content: 'child-done' });
  assert.ok(performance.now() - before >= 1450, 'give the parent time to end its first turn');
  assert.deepEqual(await send([...parent, { role: 'assistant', content: 'interim-answer' },
    { role: 'user', content: 'title: ' + args.prompt + '\ndetail: child-done' }]), { content: 'fixture-done' });
});

const grokScenarios = [...SCENARIOS, 'background', 'subagent', 'monitor'];
function checkGrokAnswer(scenario, result) {
  if (SCENARIOS.includes(scenario)) {
    if (result?.usage) assert.equal(result.usage.partial, undefined, 'an ordinary turn is not held open');
    return;
  }
  assert.equal(result.usage.partial, scenario === 'subagent' ? true : undefined, 'only a subagent goes uncounted');
  assert.equal(result.text, 'interim-answer' + '\n\nfixture-done'.repeat(scenario === 'monitor' ? 2 : 1));
}

test('Grok recorder and replay drive all seven scenarios in disposable homes without Ollama', { timeout: 30000 }, async t => {
  const h = recording(t, grokScenarios, {}, { companion: 'grok' });
  const entries = await h.run();
  for (const entry of entries) {
    const [header] = lines(entry.path);
    assert.equal(header.companion, 'grok');
    const played = await replay(t, entry.path).run();
    assert.equal(played.result?.text, entry.result?.text);
    assert.equal(played.error, entry.error);
    if (['turn-command', 'effort'].includes(header.scenario)) assert.equal(played.result.usage?.model, 'fixture');
    checkGrokAnswer(header.scenario, played.result);
  }
  assert.equal(entries.length, 7);
  assert.ok(h.environments.every(({ env }) => !existsSync(env.HOME)));
});

test('Grok recorder requires the monitor event on the parent for the same task', async t => {
  const batch = grokBatch('monitor');
  const event = batch.find(frame => frame.method === '_x.ai/monitor_event');
  batch.push({ ...event, params: { ...event.params, sessionId: 'child' } });
  event.params.update = { ...event.params.update, task_id: 'call_other' };
  const h = recording(t, ['monitor'], { ACP_FAKE_BATCHES: JSON.stringify([batch]) }, { companion: 'grok' });
  await assert.rejects(h.run(), /monitor: missing/);
  assert.equal(existsSync(h.outputDir), false);
});

for (const scenario of grokScenarios) {
  const path = fileURLToPath(new URL(`../../test/fixtures/acp/grok/${scenario}.jsonl`, import.meta.url));
  test('recorded Grok wire: ' + scenario, { timeout: 15000, skip: !existsSync(path) && 'Human Grok recording not present' }, async t => {
    const [header, ...rows] = lines(path);
    assert.equal(header.companion, 'grok');
    assert.equal(header.scenario, scenario);
    const observed = await replay(t, path, { shiftIds: true }).run();
    if (scenario === 'signed-out') return assert.equal(observed.error, 'AUTH_REQUIRED');
    const request = rows.find(r => r.frame.method === 'session/prompt').frame;
    const meta = rows.find(r => r.dir === 'agent' && r.frame.id === request.id && r.frame.result).frame.result._meta;
    if (scenario === 'cancel' && !meta?.usage) assert.equal(observed.result.usage, null);
    else {
      assert.ok(meta.usage.inputTokens > 0);
      // The prompt's own counters, plus those each recorded wake ended with.
      const total = { background: [33, 21], subagent: [33, 21], monitor: [44, 28] }[scenario] ?? [meta.usage.inputTokens, meta.usage.outputTokens];
      assert.deepEqual([observed.result.usage.input_tokens, observed.result.usage.output_tokens], total);
      assert.equal(observed.result.usage.model, meta.modelId);
    }
    assert.equal(observed.result.outcome, scenario === 'cancel' ? 'interrupted' : 'completed');
    if (scenario === 'effort') assert.equal(observed.history.effectiveEffort, 'low');
    if (scenario === 'turn-command') assert.match(observed.result.text, /fixture-ok/);
    checkGrokAnswer(scenario, observed.result);
  });
}

test('Grok capture removes subagent IDs embedded in early tool output and wake references', () => {
  const scrub = createScrubber({ companion: 'grok' });
  const id = '019ab123-0000-7000-a000-000000000001';
  const apply = params => scrub({ dir: 'agent', frame: { params } }).frame.params;
  const early = apply({ update: { rawOutput: { type: 'Text', text: 'Started ' + id } } });
  const spawn = apply({ update: { sessionUpdate: 'subagent_spawned', subagent_id: id, child_session_id: id } });
  const child = apply({ sessionId: id });
  const wake = apply({ runningPromptId: 'subagent-completed-' + id });
  assert.doesNotMatch(JSON.stringify([early, spawn, child, wake]), new RegExp(id));
  assert.equal(spawn.update.child_session_id, child.sessionId);
  assert.equal(wake.runningPromptId, 'subagent-completed-' + child.sessionId);
});
