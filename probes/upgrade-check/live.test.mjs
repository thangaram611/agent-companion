import '../../test/sandbox-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HOSTS } from '../../lib/hosts/index.mjs';
import { startBridge } from '../smoke/bridge-client.mjs';
import { scriptedProvider, firstPrompt, followUp, finalText } from './provider.mjs';
import { mask, processes, runLive, startBystander } from './live.mjs';

async function fixture(t, observe) {
  const paths = [];
  const server = scriptedProvider(paths, observe);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  return async (path, body, signal = AbortSignal.timeout(2000)) => fetch('http://127.0.0.1:' + server.address().port + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'fixture', ...body }), signal,
  });
}

async function events(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  return (await response.text()).split('\n').filter(line => line.startsWith('data: ')).map(line =>
    line === 'data: [DONE]' ? '[DONE]' : JSON.parse(line.slice(6)));
}

const user = content => ({ role: 'user', content });
const prior = [user(firstPrompt), { role: 'assistant', content: finalText }, user(followUp)];

test('Messages streams an advertised Bash call, correlates its output, and recognizes ordered history', async t => {
  const seen = [];
  const post = await fixture(t, req => { seen.push(req); });
  const send = messages => post('/v1/messages', { tools: [{ name: 'Bash' }], messages }).then(events);
  const call = await send(prior);
  const block = call.find(event => event.type === 'content_block_start').content_block;
  assert.equal(block.name, 'Bash');
  assert.equal(JSON.parse(call[2].delta.partial_json).command, 'echo fixture-ok');
  assert.equal(seen[0].replayed, true);
  const result = (id, content, is_error = false) => user([{ type: 'tool_result', tool_use_id: id, content, is_error }]);
  const answer = await send([...prior, result(block.id, [{ type: 'text', text: 'fixture-ok\n' }])]);
  assert.equal(answer[2].delta.text, finalText);
  assert.equal(answer.at(-2).delta.stop_reason, 'end_turn');
  assert.ok(answer.at(-2).usage.output_tokens > 0);
  assert.ok(seen.at(-1).output);
  for (const last of [result(block.id, 'echo fixture-ok'), result('foreign', 'fixture-ok'), result(block.id, 'fixture-ok', true)]) {
    await send([last]); assert.equal(seen.at(-1).output, false);
  }
  await send(prior.toReversed());
  assert.equal(seen.at(-1).replayed, false);
});

test('Responses streams a function call and a completed output_text message with usage', async t => {
  const seen = [];
  const post = await fixture(t, req => { seen.push(req); });
  const send = input => post('/v1/responses', { tools: [{ type: 'function', name: 'exec_command' }], input }).then(events);
  const frames = await send([user(firstPrompt)]);
  assert.equal(frames[0].type, 'response.created');
  const [call] = frames.at(-1).response.output;
  assert.equal(call.name, 'exec_command');
  assert.deepEqual(JSON.parse(call.arguments), { cmd: 'echo fixture-ok' });
  assert.equal(frames.find(f => f.type === 'response.function_call_arguments.delta').delta, call.arguments);
  const finish = await send([{ type: 'function_call_output', call_id: call.call_id, output: 'Output:\nfixture-ok\n' }]);
  assert.ok(seen.at(-1).output);
  assert.equal(finish.find(f => f.type === 'response.output_text.delta').delta, finalText);
  const { response } = finish.at(-1);
  assert.equal(response.status, 'completed');
  assert.equal(response.output[0].content[0].text, finalText);
  assert.ok(response.usage.total_tokens > 0);
});

test('Chat Completions uses each advertised shell and terminates the tool and text streams', async t => {
  const seen = [];
  const post = await fixture(t, req => { seen.push(req); });
  for (const name of ['bash', 'shell']) {
    const send = messages => post('/v1/chat/completions', { tools: [{ type: 'function', function: { name } }], messages }).then(events);
    const frames = await send([user(firstPrompt)]);
    const [call] = frames[1].choices[0].delta.tool_calls;
    assert.equal(call.function.name, name);
    assert.equal(JSON.parse(call.function.arguments).command, 'echo fixture-ok');
    assert.equal(frames[2].choices[0].finish_reason, 'tool_calls');
    assert.equal(frames.at(-1), '[DONE]');
    const answer = await send([{ role: 'tool', tool_call_id: call.id, content: 'fixture-ok' }]);
    assert.ok(seen.at(-1).output);
    assert.equal(answer[1].choices[0].delta.content, finalText);
    assert.equal(answer[2].choices[0].finish_reason, 'stop');
    assert.ok(answer.at(-2).usage.total_tokens > 0);
    assert.equal(answer.at(-1), '[DONE]');
  }
});

test('hold streams its first frame until aborted and error returns HTTP 500 on the main request', async t => {
  let mode = 'hold';
  const post = await fixture(t, () => mode);
  const body = { tools: [{ function: { name: 'shell' } }], messages: [user(firstPrompt)] };
  const abort = new AbortController();
  const held = await post('/v1/chat/completions', body, AbortSignal.any([AbortSignal.timeout(2000), abort.signal]));
  const reader = held.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /chat\.completion\.chunk/);
  const next = reader.read();
  abort.abort();
  await assert.rejects(next, { name: 'AbortError' });
  mode = 'error';
  assert.equal((await post('/v1/chat/completions', body)).status, 500);
  assert.equal((await post('/v1/chat/completions', { messages: [] })).status, 200);
});

test('Grok provider issues a background call even after an earlier foreground scenario', async t => {
  let mode;
  const seen = [];
  const post = await fixture(t, req => { seen.push(req); return mode; });
  const send = messages => post('/v1/chat/completions', { tools: [{ function: { name: 'Shell' } }], messages }).then(events);
  await send([user(firstPrompt)]);
  mode = 'background';
  const call = (await send([user(firstPrompt)]))[1].choices[0].delta.tool_calls?.[0];
  assert.equal(call?.function.name, 'Shell');
  assert.equal(JSON.parse(call.function.arguments).block_until_ms, 0);
  const interim = await send([{ role: 'tool', tool_call_id: call.id, content: 'started' }]);
  assert.equal(seen.at(-1).backgroundResult, true);
  assert.equal(interim[1].choices[0].delta.content, 'interim-answer');
  assert.equal((await send([user('wake')]))[1].choices[0].delta.content, finalText);
});

// The same things as each wire spells them. `read` takes an answer apart, `result` is a tool's result on its way back.
const wires = {
  '/v1/messages': { key: 'messages', advertise: name => ({ name, input_schema: {} }), assistant: content => ({ role: 'assistant', content: [{ type: 'text', text: content }] }),
    result: (id, text, is_error) => user([{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }], is_error }]),
    error: (type, message) => ({ type: 'error', error: { type, message } }),
    read(frames) {
      const said = kind => frames.filter(frame => frame.delta?.type === kind), use = frames.find(frame => frame.content_block?.type === 'tool_use');
      return { text: said('text_delta').map(frame => frame.delta.text).join(''), end: frames.at(-2).delta.stop_reason, order: frames.filter(frame => frame.content_block).map(frame => [frame.index, frame.content_block.type]),
        call: use && { id: use.content_block.id, name: use.content_block.name, args: said('input_json_delta')[0].delta.partial_json } };
    } },
  '/v1/responses': { key: 'input', advertise: name => ({ type: 'function', name }), assistant: text => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }),
    result: (id, output) => ({ type: 'function_call_output', call_id: id, output }),
    error: (type, message) => ({ error: { message, type, param: null, code: null } }),
    read(frames) {
      const { status, output } = frames.at(-1).response, said = output.find(item => item.type === 'message'), use = output.find(item => item.call_id);
      assert.deepEqual(frames.map(frame => frame.sequence_number), frames.map((_, i) => i));
      assert.deepEqual(frames.filter(frame => frame.type === 'response.output_item.done').map(frame => frame.item), output);
      const args = use?.arguments ?? use?.input, text = said?.content[0].text ?? '';
      assert.equal(frames.filter(frame => frame.type.endsWith('.delta')).map(frame => frame.delta).join(''), text + (args ?? ''));
      return { text, end: status, order: output.map((item, i) => [i, item.type]), call: use && { id: use.call_id, name: use.name, args } };
    } },
  '/v1/chat/completions': { key: 'messages', advertise: name => ({ type: 'function', function: { name } }), assistant: content => ({ role: 'assistant', content }),
    result: (id, content) => ({ role: 'tool', tool_call_id: id, content }),
    error: (type, message) => ({ error: { message, type, param: null, code: null } }),
    read(frames) {
      const choices = frames.flatMap(frame => frame.choices ?? []), [use] = choices.flatMap(choice => choice.delta.tool_calls ?? []);
      return { text: choices.map(choice => choice.delta.content ?? '').join(''), end: choices.at(-1).finish_reason,
        order: choices.flatMap(({ delta }) => delta.content ? 'text' : delta.tool_calls ? delta.tool_calls[0].type : []).map((type, i) => [i, type]),
        call: use && { id: use.id, name: (use.function ?? use.custom).name, args: use.function?.arguments ?? use.custom.input } };
    } },
};
const [ends, calls, kinds] = [{ '/v1/messages': 'end_turn', '/v1/responses': 'completed', '/v1/chat/completions': 'stop' }, { '/v1/messages': 'tool_use', '/v1/responses': 'completed', '/v1/chat/completions': 'tool_calls' },
  { '/v1/messages': ['text', 'tool_use'], '/v1/responses': ['message', 'function_call'], '/v1/chat/completions': ['text', 'function'] }];

for (const [path, wire] of Object.entries(wires)) {
  // `ask` sends a history and gives back the raw response, `say` the answer taken apart.
  const talk = async t => {
    const seen = [], script = {}, post = await fixture(t, request => { seen.push(request); return script.next; });
    const ask = (items = [user(firstPrompt)], tools = ['Edit', 'Bash'].map(wire.advertise), signal) => post(path, { tools, [wire.key]: items }, signal);
    return { seen, ask, async say(next, ...rest) { script.next = next; return wire.read(await events(await ask(...rest))); }, set(next) { script.next = next; } };
  };

  test(path + ': a reply object refuses a call with the error of its wire', async t => {
    const { ask, set } = await talk(t);
    for (const [status, type, anthropic = type] of [[400, 'invalid_request_error'], [429, 'rate_limit_error'], [500, 'server_error', 'api_error'], [529, 'server_error', 'overloaded_error']]) {
      set({ status, message: 'no ' + status });
      const refused = await ask(), { request_id, ...body } = await refused.json();
      assert.equal(refused.status, status);
      assert.equal(refused.headers.get('x-should-retry'), null);
      assert.deepEqual(body, wire.error(path === '/v1/messages' ? anthropic : type, 'no ' + status));
      assert.equal(typeof request_id, path === '/v1/messages' ? 'string' : 'undefined');
    }
    set({ status: 503, headers: { 'x-should-retry': 'false', 'retry-after': '2' } });
    const { headers } = await ask();
    assert.deepEqual([headers.get('x-should-retry'), headers.get('retry-after')], ['false', '2']);
  });

  test(path + ': a refusal with a `body` sends that body and nothing of its own', async t => {
    const { ask, set } = await talk(t);
    for (const [body, sent] of [[{ code: 'used-up', error: 'No allowance.' }, '{"code":"used-up","error":"No allowance."}'], ['upstream timeout', 'upstream timeout']]) {
      set({ status: 403, body, message: 'not this' });
      const refused = await ask();
      assert.deepEqual([refused.status, await refused.text()], [403, sent]);
    }
  });

  test(path + ': a reply object says a text, calls a tool, or both in that order', async t => {
    const { say } = await talk(t), args = { file_path: 'a', old_string: 'b' };
    assert.deepEqual(await say({ text: 'said' }), { text: 'said', end: ends[path], order: [[0, kinds[path][0]]], call: undefined });
    const { call: { id, ...call }, ...alone } = await say({ call: { name: 'Edit', args } });
    assert.deepEqual([alone, call.name, JSON.parse(call.args)], [{ text: '', end: calls[path], order: [[0, kinds[path][1]]] }, 'Edit', args]);
    assert.match(id, /^(toolu|call)_/);
    const both = await say({ text: 'said', call: { name: 'Edit', args } });
    assert.deepEqual([both.text, both.end, both.order, JSON.parse(both.call.args)], ['said', calls[path], [[0, kinds[path][0]], [1, kinds[path][1]]], args]);
    assert.equal((await say({ call: { name: 'Edit', args: '{"file_path":' } })).call.args, '{"file_path":', 'arguments that are not JSON go out as they are');
  });

  test(path + ': `run` calls the shell tool the request advertises', async t => {
    const { say, ask, set, seen } = await talk(t);
    for (const name of ['exec_command', 'Bash', 'bash', 'shell', 'Shell']) {
      const { call } = await say({ run: 'echo hi' }, undefined, ['Edit', name].map(wire.advertise));
      assert.equal(call.name, name);
      assert.deepEqual(JSON.parse(call.args), name === 'exec_command' ? { cmd: 'echo hi' } : { command: 'echo hi', description: 'fixture' });
      assert.equal(seen.at(-1).shell, name);
      // The command is answered like the provider's own.
      const answer = await say(undefined, [user(firstPrompt), wire.result(call.id, 'fixture-ok')], ['Edit', name].map(wire.advertise));
      assert.deepEqual([answer.text, seen.at(-1).output], [finalText, true]);
    }
    set({ run: 'echo hi' });
    const refused = await ask(undefined, [wire.advertise('Edit')]);
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).error.message, /advertises no shell tool/);
  });

  test(path + ': `hold` opens the answer and sends nothing, and `after` answers when its promise resolves', async t => {
    const { ask, say, set } = await talk(t), abort = new AbortController();
    set({ hold: true });
    const held = await ask(undefined, undefined, abort.signal);
    assert.deepEqual([held.status, held.headers.get('content-type')], [200, 'text/event-stream']);
    const event = held.body.getReader().read();
    assert.equal(await Promise.race([event, delay(150, 'nothing')]), 'nothing');
    abort.abort();
    await assert.rejects(event, { name: 'AbortError' });
    for (const [reply, text] of [[{ text: 'late' }, 'late'], [{}, finalText]]) {
      const gate = Promise.withResolvers(), late = say({ ...reply, after: gate.promise }, undefined, []);
      assert.equal(await Promise.race([late, delay(150, 'nothing')]), 'nothing');
      gate.resolve();
      assert.equal((await late).text, text);
    }
  });

  test(path + ': the summary tells a turn from a title, a message from a result, and keeps no more than its bounds', async t => {
    const { say, seen } = await talk(t), system = { role: path === '/v1/responses' ? 'developer' : 'system', content: 'x'.repeat(3000) };
    // Claude puts a system message behind the prompt.
    const start = [user('context'), user(firstPrompt), system];
    const { call } = await say({ run: 'false' }, start);
    const { turn, shell, role, text, began, result } = seen.at(-1);
    assert.deepEqual({ turn, shell, role, text, began, result }, { turn: true, shell: 'Bash', role: 'user', text: 'context\n' + firstPrompt, began: 'context\n' + firstPrompt, result: null });
    for (const tools of [[], ['session_title']]) {
      await say(undefined, start, tools.map(wire.advertise));
      assert.deepEqual([seen.at(-1).turn, seen.at(-1).shell], [false, undefined]);
    }
    // A steer that arrives behind a command's result hides neither.
    const history = [...start, wire.assistant('Let me see.'), wire.result(call.id, 'exit 1', true)];
    await say({ text: 'ok' }, history);
    assert.deepEqual([seen.at(-1).role, seen.at(-1).text, seen.at(-1).result], [path === '/v1/messages' ? 'user' : 'tool', '', { error: path === '/v1/messages' ? true : null, text: 'exit 1' }]);
    await say({ text: 'ok' }, [...history, user('Also this.')]);
    assert.deepEqual([seen.at(-1).role, seen.at(-1).text, seen.at(-1).result.text, seen.at(-1).began], ['user', 'Also this.', 'exit 1', 'context\n' + firstPrompt]);
    await say({ text: 'ok' }, [user('a'.repeat(5000) + 'end'), wire.assistant('on'), wire.result('id', 'why' + 'b'.repeat(5000)), user('c'.repeat(5000) + 'steer')]);
    const long = seen.at(-1);
    assert.deepEqual([long.began.length, long.text.length, long.result.text.length], [2000, 2000, 2000]);
    assert.ok(long.began.endsWith('end') && long.text.endsWith('steer') && long.result.text.startsWith('why'));
  });
}

test('a custom tool gets its plain text on the two wires that have them', async t => {
  let reply = { text: 'Patching.', call: { name: 'apply_patch', args: '*** Begin Patch\n' } };
  const seen = [], post = await fixture(t, request => { seen.push(request); return reply; }), items = [user(firstPrompt)];
  const codex = await events(await post('/v1/responses', { tools: [{ type: 'function', name: 'exec_command' }, { type: 'custom', name: 'apply_patch' }], input: items }));
  const [said, called] = codex.at(-1).response.output;
  assert.deepEqual([said.type, called.type, called.name, called.input], ['message', 'custom_tool_call', 'apply_patch', '*** Begin Patch\n']);
  assert.deepEqual(codex.filter(frame => frame.type.startsWith('response.custom_tool_call_input')).map(frame => frame.delta ?? frame.input), [called.input, called.input]);
  assert.deepEqual(wires['/v1/responses'].read(codex).order, [[0, 'message'], [1, 'custom_tool_call']]);
  reply = { text: 'ok' };
  await events(await post('/v1/responses', { input: [...items, called, { type: 'custom_tool_call_output', call_id: called.call_id, output: 'No match' }] }));
  assert.deepEqual(seen.at(-1).result, { error: null, text: 'No match' });
  // Copilot, for a GPT model.
  reply = { call: { name: 'apply_patch', args: '*** Begin Patch\n' } };
  const copilot = await events(await post('/v1/chat/completions', { tools: [{ type: 'function', function: { name: 'bash' } }, { type: 'custom', custom: { name: 'apply_patch' } }], messages: items }));
  const { id, ...call } = copilot[1].choices[0].delta.tool_calls[0];
  assert.deepEqual(call, { index: 0, type: 'custom', custom: { name: 'apply_patch', input: '*** Begin Patch\n' } });
  // Codex's newest models have their tools in the input, by namespace.
  reply = { call: { name: 'exec', args: 'text(1);' } };
  const script = await events(await post('/v1/responses', { input: [{ type: 'additional_tools', tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }, { type: 'function', name: 'wait' }] }] }, ...items] }));
  assert.deepEqual([script.at(-1).response.output[0].type, seen.at(-1).tools, seen.at(-1).turn], ['custom_tool_call', ['exec', 'wait'], true]);
});

test("a call carries the namespace that Codex's subagent tools need, and no other call has the field", async t => {
  let reply = { call: { name: 'spawn_agent', namespace: 'multi_agent_v1', args: { message: 'Go.' } } };
  const post = await fixture(t, () => reply), body = { tools: [{ type: 'function', name: 'exec_command' }], input: [user(firstPrompt)] };
  const sent = async () => (await events(await post('/v1/responses', body))).flatMap(({ item, response }) => item ?? response?.output ?? []).filter(item => item.type === 'function_call');
  const spawned = await sent();
  assert.deepEqual(new Set(spawned.map(item => item.namespace)), new Set(['multi_agent_v1']));
  assert.deepEqual([spawned.at(-1).name, JSON.parse(spawned.at(-1).arguments)], ['spawn_agent', { message: 'Go.' }]);
  reply = { run: 'true' };
  assert.ok((await sent()).every(item => !('namespace' in item)));
});

const row = (pid, ppid, pgid, command, born = 'then') => ({ pid, ppid, pgid, born, stat: 'S', command });
const people = [row(10, 1, 10, 'bridge'), row(99, 1, 99, 'bystander'), row(11, 1, 10, 'second bridge')];
const command = { tools: ['claude'], async play({ send, end }) { await end(await send({ task: firstPrompt }), { status: 'completed', text: finalText }); } };

// The runner with a bridge that saves the records and sends the notices a real one does. `change` edits a
// job's end, `rows` is what ps lists on its nth call, `told` how often the lead hears of a job.
// A task that starts with `open ` ends inside the call that returns its result, so no notice follows.
// One that starts with `hold ` loses its bridge: its end is saved at the third look at its status (`saves`), and no notice
// follows. All bridges of one home answer for the same jobs.
async function simulate(t, { scenarios = { command }, tools = ['claude'], change = () => {}, rows = () => people, told = 1, saves = 3, atStart, atStop, dir, ...options } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'live-test-')), lines = [], calls = [], stopped = [], lost = [], homes = new Map();
  t.after(() => rmSync(base, { recursive: true, force: true }));
  let looks = 0, bridges = 0, bystanders = 0;
  async function inHome(tool, url, exercise) {
    const root = mkdtempSync(join(base, 'r-')), cwd = join(root, 'work');
    mkdirSync(cwd);
    try { return await exercise({ tool, bin: '/bin/' + tool, env: { PATH: process.env.PATH, HOME: root, CODEX_HOME: join(root, 'codex') }, cwd, root }); }
    finally { rmSync(root, { recursive: true }); }
  }
  async function start(session, { env }) {
    const n = ++bridges, home = homes.get(env.HOME) ?? { jobs: new Map(), pid: 10 }, { jobs } = home, pid = home.pid++;
    homes.set(env.HOME, home);
    let last = '', gone = false;
    atStart?.(env);
    const tell = (id, after) => HOSTS.claude.wake({ session, agent: null }, `finished, job ${id}. read({ after: "${after}" })`, env);
    const save = (kind, id, record) => {
      mkdirSync(join(env.AGENT_COMPANION_HOME, kind), { recursive: true });
      writeFileSync(join(env.AGENT_COMPANION_HOME, kind, id + '.json'), JSON.stringify({ jobId: id, ...record }));
    };
    return { pid, async stop() { stopped.push('bridge'); await atStop?.({ env, tell: () => tell(last, '') }); }, async lose(how) { lost.push(how); gone = true; }, async tool(name, { lead, ...args }) {
      if (gone) throw new Error('bridge stopped');
      calls.push([name, args]);
      assert.deepEqual(lead, { session });
      if (name === 'companion_send') {
        const id = `id-${n}-${jobs.size + 1}`, thread = args.thread ?? 'th-' + n;
        const end = { ok: true, status: 'completed', thread, job_id: id, content: finalText, meta: { usage: { total_tokens: 36 },
          stop_evidence: { gone: true, survivors: 0, signals: n, cleanup_ms: n }, work_summary: { transcript: { recognized: true, unrecognized: 0, path: env.HOME } } } };
        change(end, n);
        jobs.set(id, end);
        const held = args.task.startsWith('hold ');
        save('jobs', id, held ? { processes: { pid: 40, processes: [] } }
          : { processes: { pgid: 20, processes: [{ pid: 20, pgid: 20 }, { pid: 22, pgid: 22 }] }, cleanup: { gone: true } });
        if (held) {
          Object.assign(end, { status: 'cancelled', content: '', looks: 0 });
          Object.assign(end.meta, { cause: 'bridge_loss', work_summary: undefined });
        } else if (!args.task.startsWith('open ')) for (let i = 0; i < told; i++) await tell(id, last);
        last = id;
        return { ok: true, status: 'still_running', thread, job_id: id };
      }
      const job = jobs.get(args.job_id);
      if (job.looks < saves && (name !== 'companion_status' || ++job.looks < saves)) return { ok: false, status: 'job_not_controlled' };
      if (job.looks) save('results', args.job_id, { stopEvidence: { gone: true } });
      const { status, thread, looks, ...rest } = job;
      return name === 'companion_status' ? { status, thread, job_id: args.job_id, started_at: n, transcript: { session_id: 'session-' + n } }
        : { action: name.slice(10), status, thread, ...rest };
    } };
  }
  const expected = dir ?? join(base, 'expected');
  const code = await runLive(tools, inHome, new AbortController().signal, { scenarios, expected, start, settleMs: 0, print: line => lines.push(line),
    census: async () => rows(++looks), bystand: async () => { bystanders++; return { pid: 99, async stop() { stopped.push('bystander'); } }; }, ...options });
  assert.deepEqual(readdirSync(base).filter(name => name.startsWith('r-')), [], 'a root was left behind');
  // Every one that started, a lost bridge too: nothing else knows that it is really gone.
  assert.deepEqual(['bystander', 'bridge'].map(kind => stopped.filter(name => name === kind).length), [bystanders, bridges]);
  return { code, lines, text: lines.join('\n'), calls, expected, lost, bridges };
}

const late = { available: false, reason: 'timeout', files: [] };
for (const [rule, reason, fault] of [
  ['another status', /status failed \(failed in companion_status\), expected completed/, { change: end => { end.status = 'failed'; } }],
  ['another text', /answer "Info: x\\nfixture-done", expected "fixture-done"/, { change: end => { end.content = 'Info: x\nfixture-done'; } }],
  ['a reported survivor', /did not see the job stop: .*"survivors":1/, { change: end => { end.meta.stop_evidence.survivors = 1; } }],
  ['a stop nobody verified', /did not see the job stop: .*"gone":false/, { change: end => { end.meta.stop_evidence.gone = false; } }],
  ["a process in the job's group", /left in the job's process group: 21 stray/, { rows: () => [...people, row(21, 1, 20, 'stray')] }],
  ['a process in a group the job opened', /left in the job's process group: 23 stray/, { rows: () => [...people, row(23, 1, 22, 'stray')] }],
  ['a child under the bridge', /left under the bridge: 30 helper, 31 grandchild/, { rows: () => [...people, row(31, 30, 31, 'grandchild'), row(30, 10, 10, 'helper')] }],
  ['a dead bystander', /the bystander process is gone/, { rows: look => look > 1 ? people.slice(0, 1) : people }],
  ["another process with the bystander's number", /the bystander process is gone/, { rows: look => look > 1 ? [people[0], row(99, 1, 99, 'other', 'later')] : people }],
  ['no notice', /not finished after 0.3 s and no notice of job id-1-1/, { told: 0, deadlineMs: 300 }],
  ['two notices', /the lead got 2 notices of job id-1-1, expected 1/, { told: 2 }],
  ['a second notice as the bridge stops', /the lead got 2 notices of job id-1-1, expected 1/, { atStop: ({ tell }) => tell() }],
  ['a notice of an end that a cancel returned', /the lead got 1 notices of job id-1-1, expected 0/, { scenarios: { command: { tools: ['claude'], async play({ send, end, cancel }) {
    const sent = await send({ task: firstPrompt });
    await end(sent, { status: 'completed', text: finalText, answer: await cancel({ job_id: sent.job_id }) });
  } } } }],
  ['a line Claude would not read', /no notice of a job: \["plain text"\]/, { async atStop({ env }) {
    await once(createConnection(env.CLAUDE_CODE_MESSAGING_SOCKET).end('plain text'), 'close');
  } }],
  ['no usage', /no usage: .*"total_tokens":0/, { change: end => { end.meta.usage.total_tokens = 0; } }],
  ['an unknown transcript', /transcript not recognized/, { change: end => { end.meta.work_summary.transcript.recognized = false; } }],
  ['an unknown transcript row', /transcript not recognized/, { change: end => { end.meta.work_summary.transcript.unrecognized = 1; } }],
  ['a snapshot that timed out', /ms the worktree snapshot timed out after 5 s, so this result is not comparable: run the row again, /, { change: end => { end.meta.work_summary.worktree = late; } }],
  ['a job without the standard ending', /no standard ending for job id-1-1$/m, { scenarios: { command: { tools: ['claude'], play: ({ send }) => send({ task: firstPrompt }) } } }],
  ['a caught failure', /no standard ending for job id-1-1$/m, { change: end => { end.status = 'failed'; },
    scenarios: { command: { tools: ['claude'], play: lead => command.play(lead).catch(() => {}) } } }],
  ['a lost bridge that the scenario does not name', /cause bridge_loss: `notices` goes with/, { change: end => { end.meta.cause = 'bridge_loss'; } }],
  ['`notices` for a job that kept its bridge', /cause native_complete: `notices` goes with/, { change: end => { end.meta.cause = 'native_complete'; },
    scenarios: { command: { tools: ['claude'], play: async ({ send, end }) => end(await send({ task: firstPrompt }), { status: 'completed', text: finalText, notices: 0 }) } } }],
  ['a refused send', /no job was started: .*RECURSION_REFUSED/, { scenarios: { command: { tools: ['claude'], play: ({ end }) => end({ ok: false, code: 'RECURSION_REFUSED' }, { status: 'completed' }) } } }],
]) test('--accept cannot let through ' + rule, async t => {
  const { code, lines, text, expected } = await simulate(t, { accept: true, ...fault });
  assert.equal(code, 1);
  assert.match(lines[0], /^claude command fail \d+ms /);
  assert.match(text, reason);
  assert.equal(existsSync(expected), false);
});

test('a result is recorded after three equal runs and compared from then on', async t => {
  const first = await simulate(t);
  assert.equal(first.code, 1);
  assert.match(first.lines[0], /^claude command fail \d+ms no expected file: record it with --accept$/);
  const recorded = await simulate(t, { accept: true });
  assert.equal(recorded.code, 0, recorded.text);
  assert.match(recorded.text, /^claude command pass \d+ms accepted$/);
  assert.equal(recorded.calls.filter(([name]) => name === 'companion_send').length, 3);
  const file = readFileSync(join(recorded.expected, 'claude/command.json'), 'utf8');
  assert.match(file, /"job_id": "<job 1>"/);
  assert.match(file, /\n$/);
  const again = await simulate(t, { dir: recorded.expected });
  assert.match(again.text, /^claude command pass \d+ms$/);
  assert.equal(again.code, 0);
  const edited = await simulate(t, { dir: recorded.expected, change: end => { end.meta.work_summary.edits = [{ path: 'a' }]; } });
  assert.equal(edited.code, 1);
  assert.match(edited.lines[0], /the result is not the expected one$/);
  assert.match(edited.lines[1], /^  0\.result\.meta\.work_summary\.edits: expected undefined, got \[\{"path":"a"\}\]$/);
  const timedOut = await simulate(t, { dir: recorded.expected, change: end => { end.meta.work_summary.worktree = late; } });
  assert.match(timedOut.text, /^claude command fail \d+ms the worktree snapshot timed out [^\n]*$/, 'the late snapshot must be the reason, with no difference under it');
});

test('--accept writes nothing when the three runs differ', async t => {
  const { code, text, expected } = await simulate(t, { accept: true, change: (end, n) => { end.meta.detail = n < 3 ? 'same' : 'other'; } });
  assert.equal(code, 1);
  assert.match(text, /the three runs differ, nothing written\n  0\.result\.meta\.detail: expected "same", got "other"$/);
  assert.equal(existsSync(expected), false);
});

test('equal ids stay equal under the mask and nothing else is hidden', t => {
  const root = mkdtempSync(join(tmpdir(), 'live-mask-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const job = (id, notice, exitCode) => ({ acknowledgement: { thread: 'th-1', job_id: id }, notice, status: { thread: 'th-1', job_id: id, started_at: 5, terminal_at: null,
    cwd: root + '/work', detail: 'asked 127.0.0.1:4242', transcript: { session_id: 's-1', path: root.replace(/[^a-zA-Z0-9]/g, '-') + '/2026/12/31/rollout-2026-12-31T00-15-58-s-1.jsonl' } },
  result: { job_id: id, meta: { stop_evidence: { signals: 3, cleanup_ms: 1.5, survivors: 0 }, work_summary: { commands: [{ exitCode }], transcript: { version: '2.1.358' } }, usage: { total_tokens: 36 } } } });
  const [a, b] = mask([job('j-1', 'job j-1', 0), job('j-2', 'job j-2 after j-1', 127)], root, 'http://127.0.0.1:4242');
  assert.deepEqual([a.acknowledgement, b.acknowledgement], [{ thread: '<thread 1>', job_id: '<job 1>' }, { thread: '<thread 1>', job_id: '<job 2>' }]);
  assert.equal(b.notice, 'job <job 2> after <job 1>');
  assert.deepEqual(b.status, { thread: '<thread 1>', job_id: '<job 2>', started_at: '<time>', terminal_at: null, cwd: '<root>/work', detail: 'asked <model>',
    transcript: { session_id: '<session 1>', path: '<root>/<date>/rollout-<time>-<session 1>.jsonl' } });
  assert.deepEqual(b.result.meta, { stop_evidence: { signals: '<count>', cleanup_ms: '<ms>', survivors: 0 }, work_summary: { commands: [{ exitCode: 127 }], transcript: { version: '<version>' } }, usage: { total_tokens: 36 } });
});

test('a follow-up, an open wait and a cancel each end with the notices the bridge sends', async t => {
  const play = async ({ send, end, wait, cancel }) => {
    const first = await send({ task: firstPrompt });
    await end(first, { status: 'completed', text: finalText });
    await end(await send({ task: followUp, thread: first.thread }), { status: 'completed', text: finalText });
    for (const [task, call] of [['open wait', wait], ['open cancel', cancel]]) {
      const sent = await send({ task });
      assert.equal((await end(sent, { status: 'completed', text: finalText, answer: await call({ job_id: sent.job_id }) })).notice, null);
    }
  };
  const { code, text, calls } = await simulate(t, { accept: true, scenarios: { three: { tools: ['claude'], play } } });
  assert.equal(code, 0, text);
  const [first, next] = calls.filter(([name]) => name === 'companion_send').map(([, args]) => args);
  assert.deepEqual(Object.keys(first), ['companion', 'cwd', 'task']);
  assert.deepEqual(next, { task: followUp, thread: 'th-1' });
});

test('`prepare` changes what every bridge starts with, before anything has started', async t => {
  const seen = [];
  const prepare = ({ env, ...home }) => {
    seen.push([Object.keys(home), home.bin, existsSync(join(home.cwd, '.git')), existsSync(join(home.root, 'inbox'))]);
    env.CLAUDE_BIN = 'slow';
  };
  const play = async lead => {
    await lead.bridge();
    await command.play(lead);
    assert.deepEqual([lead.bin, lead.env.CLAUDE_BIN], ['/bin/claude', 'slow']);
  };
  const { code, text } = await simulate(t, { accept: true, scenarios: { command: { ...command, prepare, play } }, atStart: env => seen.push(env.CLAUDE_BIN) });
  assert.equal(code, 0, text);
  assert.deepEqual(seen.slice(0, 3), [[['tool', 'bin', 'root', 'cwd', 'url'], '/bin/claude', true, false], 'slow', 'slow']);
});

for (const how of ['close', 'SIGTERM', 'SIGKILL']) test('a real bridge is lost by ' + how + ' and rejects its open and its later calls', async t => {
  const repo = mkdtempSync(join(tmpdir(), 'live-lose-')), saw = join(repo, 'saw');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, 'bridge-server'));
  writeFileSync(join(repo, 'bridge-server/server.mjs'), `import { createInterface } from 'node:readline';
    import { writeFileSync } from 'node:fs';
    const end = how => { writeFileSync(${JSON.stringify(saw)}, how); process.exit(); };
    process.on('SIGTERM', () => end('SIGTERM'));
    createInterface({ input: process.stdin }).on('close', () => end('close')).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }));
    });`);
  const bridge = await startBridge('fixture', { repo, env: { PATH: process.env.PATH } });
  await Promise.all([assert.rejects(bridge.tool('companion_wait', {}), /^Error: bridge closed$/), bridge.lose(how)]);
  assert.throws(() => process.kill(bridge.pid, 0), { code: 'ESRCH' });
  assert.equal(existsSync(saw) && readFileSync(saw, 'utf8'), how === 'SIGKILL' ? false : how);
  await assert.rejects(bridge.tool('companion_status', {}), /^Error: bridge stopped$/);
  await bridge.stop();
});

test('a kill that the caller holds back finds the bridge stopped at each look and comes once the caller lets it', async t => {
  const repo = mkdtempSync(join(tmpdir(), 'live-lose-')), ticks = join(repo, 'ticks'), looks = [];
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  mkdirSync(join(repo, 'bridge-server'));
  writeFileSync(ticks, '0');
  writeFileSync(join(repo, 'bridge-server/server.mjs'), `import { createInterface } from 'node:readline';
    import { writeFileSync } from 'node:fs';
    let ticks = 0;
    setInterval(() => writeFileSync(${JSON.stringify(ticks)}, String(++ticks)), 1);
    createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }));
    });`);
  const bridge = await startBridge('fixture', { repo, env: { PATH: process.env.PATH } });
  while (readFileSync(ticks, 'utf8') === '0') await delay(5);
  // Each look lasts 30 ms, in which a running bridge would write about 30 times.
  await bridge.lose('SIGKILL', () => {
    const before = readFileSync(ticks, 'utf8');
    for (const end = Date.now() + 30; Date.now() < end;);
    looks.push(before === readFileSync(ticks, 'utf8'));
    return looks.length < 3;
  });
  assert.deepEqual(looks, [true, true, true]);
  assert.throws(() => process.kill(bridge.pid, 0), { code: 'ESRCH' });
  await bridge.stop();
});

test('after a loss the next bridge ends the job once its end is saved, and goes on with the thread', async t => {
  const play = how => async ({ send, status, lose, bridge }) => {
    const sent = await send({ task: 'hold ' });
    await lose(how);
    await assert.rejects(status({ job_id: sent.job_id }), /bridge stopped/);
    const next = await bridge();
    const { notice, result } = await next.end(sent, { status: 'cancelled', notices: 0 });
    assert.deepEqual([notice, result.meta.cause], [null, 'bridge_loss']);
    await next.end(await next.send({ task: followUp, thread: sent.thread }), { status: 'completed', text: finalText });
  };
  const hows = ['SIGKILL', 'SIGTERM', 'close'];
  const { code, text, lost, bridges } = await simulate(t, { accept: true, scenarios: Object.fromEntries(hows.map(how => [how, { tools: ['claude'], play: play(how) }])) });
  assert.equal(code, 0, text);
  assert.deepEqual([lost, bridges], [hows.flatMap(how => [how, how, how]), 18]);
  // What the companion had answered before the loss is kept. The end that a later send saves is told to the inbox.
  const answered = await simulate(t, { accept: true, change: end => { end.meta.cause = 'bridge_loss'; delete end.meta.work_summary; }, scenarios: { command: { tools: ['claude'],
    play: async ({ send, end }) => end(await send({ task: firstPrompt }), { status: 'completed', text: finalText, notices: 1 }) } } });
  assert.equal(answered.code, 0, answered.text);
});

test("`prompt` gives what the bridge's own hook tells the lead's session at its next prompt, and nothing without news", async t => {
  const play = async lead => {
    const sent = await lead.send({ task: firstPrompt }), { thread, job_id: jobId } = sent;
    assert.equal(await lead.prompt(), '');
    const files = { ['state/threads/' + thread]: { thread, companion: 'claude', title: 'fixture', lead: { host: 'claude', session: 'live-lead', agent: null } },
      ['state/jobs/' + jobId]: { thread, jobId, generation: 1, cleanup: { gone: true } }, ['state/results/' + jobId]: { thread, jobId, outcome: 'completed', text: finalText } };
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(dirname(join(lead.root, name)), { recursive: true });
      writeFileSync(join(lead.root, name + '.json'), JSON.stringify(content));
    }
    mkdirSync(join(lead.root, 'runtime/news'), { recursive: true });
    writeFileSync(join(lead.root, 'runtime/news/live-lead'), '');
    assert.match(await lead.prompt(), new RegExp(`^## ${jobId} · completed · claude · fixture · .*\n${finalText}$`));
    assert.equal(await lead.prompt(), '');
    await lead.end(sent, { status: 'completed', text: finalText });
  };
  const { code, text } = await simulate(t, { accept: true, scenarios: { news: { tools: ['claude'], play } } });
  assert.equal(code, 0, text);
});

test('an end that nobody saves after a loss fails the scenario with that reason', async t => {
  const play = async ({ send, lose, bridge }) => {
    const sent = await send({ task: 'hold ' });
    await lose('close');
    const { end } = await bridge();
    await end(sent, { status: 'cancelled', notices: 0 });
  };
  // Never saved, and not a deadline that the third look races: on the Linux runner that look came first.
  const { lines } = await simulate(t, { scenarios: { lost: { tools: ['claude'], play } }, saves: Infinity, deadlineMs: 1000 });
  assert.match(lines[0], /not finished after 1 s and no saved end of job id-1-1; process tree cleanup unverified: no verified end of job id-1-1$/);
});

test('a second bridge ends a job of the first, and a child left under either one fails it', async t => {
  const play = async ({ send, bridge }) => {
    const second = await bridge();
    await second.end(await send({ task: firstPrompt }), { status: 'completed', text: finalText });
  };
  const scenarios = { two: { tools: ['claude'], play } };
  const { code, text } = await simulate(t, { accept: true, scenarios });
  assert.equal(code, 0, text);
  for (const parent of [10, 11]) {
    const { lines } = await simulate(t, { scenarios, rows: () => [...people, row(50, parent, 50, 'helper')] });
    assert.match(lines[0], /left under the bridge: 50 helper/);
  }
});

// A killed bridge with a CLI of its own group, a git in the bridge's group, and what the CLI started after the loss.
function orphans() {
  const [cli, git] = [row(40, 10, 40, 'cli'), row(41, 10, 10, 'git')], killed = [];
  let table = people;
  return { killed, rows: () => table, kill(pid, signal) { killed.push([pid, signal]); table = table.filter(row => row.pid !== pid); },
    async lost({ send, lose }, ...how) {
      const sent = await send({ task: 'hold ' });
      table = [...people, cli, git];
      await lose(...how);
      table = [...people, { ...cli, ppid: 1 }, { ...git, ppid: 1 }, row(42, 40, 42, 'tool'), row(43, 1, 43, 'stranger')];
      return sent;
    } };
}

test('what ran under a lost bridge must be gone, though no record names it', async t => {
  const { lost, rows } = orphans();
  const play = async lead => {
    const sent = await lost(lead, 'SIGKILL'), next = await lead.bridge();
    await next.end(sent, { status: 'cancelled', notices: 0 });
  };
  const { lines } = await simulate(t, { rows, scenarios: { one: { tools: ['claude'], play } } });
  assert.match(lines[0], /ms left in the job's process group: 40 cli; process tree cleanup unverified: 40 cli, 41 git$/);
});

test('the runner stops what a scenario left on purpose, and nothing that it did not name', async t => {
  const scenario = (left, how) => ({ tools: ['claude'], async play(lead) { await left.lost(lead, ...how); throw new Error('stop here'); } });
  for (const how of [['SIGKILL'], ['close', { orphans: true }]]) {
    const left = orphans(), { lines } = await simulate(t, { rows: left.rows, kill: left.kill, scenarios: { one: scenario(left, how), two: command } });
    assert.match(lines[0], /ms stop here; process tree cleanup unverified: 40 cli, 41 git$/);
    assert.match(lines.at(-1), /^claude two fail \d+ms previous cleanup unverified$/);
    assert.deepEqual(left.killed, []);
  }
  const left = orphans(), { lines, text } = await simulate(t, { rows: left.rows, kill: left.kill, scenarios: { one: scenario(left, ['SIGKILL', { orphans: true }]), two: command } });
  assert.match(lines[0], /^claude one fail \d+ms stop here$/);
  assert.match(text, /^claude two fail \d+ms no expected file/m);
  assert.deepEqual(left.killed, [[40, 'SIGKILL'], [42, 'SIGKILL'], [41, 'SIGKILL']]);
});

test('`reap` stops what was left on purpose at once, and says what still ran', async t => {
  const { lost, rows, kill, killed } = orphans();
  const play = async lead => {
    const sent = await lost(lead, 'SIGKILL', { orphans: true });
    assert.deepEqual([await lead.reap(), await lead.reap()], [['cli', 'tool', 'git'], []]);
    await (await lead.bridge()).end(sent, { status: 'cancelled', notices: 0 });
  };
  const { code, text } = await simulate(t, { accept: true, rows, kill, scenarios: { one: { tools: ['claude'], play } } });
  assert.equal(code, 0, text);
  assert.equal(killed.length, 9);
});

test('every bridge is stopped when `play` throws, also one that is starting and one beside another that will not go', async t => {
  let stops = 0;
  const play = async ({ bridge }) => { await bridge(); void bridge(); throw new Error('stop here'); };
  const { lines, bridges } = await simulate(t, { scenarios: { one: { tools: ['claude'], play } }, atStop: () => { if (!stops++) throw new Error('bridge exit unverified'); } });
  assert.match(lines[0], /^claude one fail \d+ms stop here; bridge exit unverified$/);
  assert.equal(bridges, 3);
});

test("an unverified cleanup stops the CLI's other scenarios and no other CLI's", async t => {
  const played = [];
  const scenario = { tools: ['claude', 'codex'], play(lead) { played.push(lead.tool); return command.play(lead); } };
  const { code, lines } = await simulate(t, { scenarios: { one: scenario, two: scenario }, tools: ['claude', 'codex'],
    rows: () => played.at(-1) === 'claude' ? [...people, row(21, 1, 20, 'stray')] : people });
  assert.equal(code, 1);
  const results = lines.filter(line => /^c/.test(line)).map(line => line.replace(/ \d+ms/, ''));
  assert.match(results[0], /^claude one fail .*process tree cleanup unverified: 21 stray$/);
  assert.equal(results[1], 'claude two fail previous cleanup unverified');
  assert.match(results[2], /^codex one fail no expected file/);
  assert.deepEqual(played, ['claude', 'codex', 'codex']);
});

test("a scenario's replies answer its turns' own requests in order, and one too many is refused", async t => {
  // Shared by the three runs of --accept, so a run must not use it up.
  const replies = [{ text: 'one' }, { run: 'echo two' }], seen = [];
  const play = async ({ url, script, requests }) => {
    for (const [path, { key, advertise, read }] of Object.entries(wires)) {
      const ask = names => fetch(url + path, { method: 'POST', body: JSON.stringify({ model: 'fixture', tools: names.map(advertise), [key]: [user(firstPrompt)] }) });
      const say = async (...names) => read(await events(await ask(names)));
      script(replies);
      const said = [await say(), await say('Edit', 'Bash'), await say('session_title'), await say('Edit', 'Bash')];
      assert.deepEqual(said.map(({ text, call }) => call ? JSON.parse(call.args).command : text), [finalText, 'one', finalText, 'echo two']);
      const refused = await ask(['Edit', 'Bash']);
      assert.deepEqual([refused.status, (await refused.json()).error.message], [400, 'the scenario scripted no further reply']);
    }
    seen.push(requests.length);
  };
  const { code, text } = await simulate(t, { accept: true, scenarios: { list: { tools: ['claude'], play } } });
  assert.equal(code, 0, text);
  assert.deepEqual(seen, [15, 15, 15]);
});

test('an error in a script fails the scenario with its text, also one in `after`', async t => {
  for (const respond of [() => assert.fail('not this one'), () => ({ text: 'never', after: Promise.reject(new Error('not this one')) })]) {
    const play = async ({ url, script, signal }) => {
      script(respond);
      await fetch(url + '/v1/messages', { method: 'POST', body: '{"messages":[]}', signal }).then(response => response.text());
    };
    const { code, lines } = await simulate(t, { scenarios: { broken: { tools: ['claude'], play } } });
    assert.equal(code, 1);
    assert.match(lines[0], /^claude broken fail \d+ms not this one$/);
  }
});

test('an interrupted pass stops what it started and runs nothing more', async t => {
  const stop = new AbortController();
  const hung = { tools: ['claude'], play() { stop.abort(); return new Promise(() => {}); } };
  const base = mkdtempSync(join(tmpdir(), 'live-stop-')), lines = [], stopped = [];
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const inHome = (tool, url, exercise) => { mkdirSync(join(base, 'work')); return exercise({ env: { PATH: process.env.PATH, HOME: base }, cwd: join(base, 'work'), root: base }); };
  const code = await runLive(['claude'], inHome, stop.signal, { scenarios: { one: hung, two: hung }, print: line => lines.push(line), census: async () => people,
    start: async () => ({ async stop() { stopped.push('bridge'); } }), bystand: async () => ({ pid: 99, async stop() { stopped.push('bystander'); } }) });
  assert.equal(code, 1);
  assert.deepEqual(stopped, ['bridge', 'bystander']);
  assert.match(lines[0], /^claude one fail \d+ms probe interrupted$/);
  assert.match(lines.at(-1), /^claude two fail \d+ms probe interrupted$/);
});

test('the bystander is a process group of its own until it is stopped', async () => {
  const bystander = await startBystander(tmpdir());
  const find = async () => (await processes()).find(process => process.pid === bystander.pid);
  const { pgid, ppid, born, command } = await find();
  assert.deepEqual([pgid, ppid, command], [bystander.pid, process.pid, 'sleep 600']);
  assert.match(born, /\d\d:\d\d:\d\d \d{4}$/);
  await bystander.stop();
  assert.equal(await find(), undefined);
});

test('--live reports a missing executable for each scenario and leaves no folder', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'upgrade-live-test-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [join(import.meta.dirname, 'run.mjs'), '--live', 'claude'], {
    env: { ...process.env, PATH: tmp, TMPDIR: tmp, CLAUDE_BIN: join(tmp, 'absent') }, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /^(claude \S+ fail \d+ms Executable unavailable\n)+$/);
  assert.deepEqual(readdirSync(tmp), []);
});

test('scenarios import only the shared texts and node modules', () => {
  const dir = join(import.meta.dirname, 'scenarios');
  for (const file of readdirSync(dir)) {
    const source = readFileSync(join(dir, file), 'utf8');
    for (const [, from] of source.matchAll(/\b(?:from|import)\s*\(?\s*['"`]([^'"`]+)/g)) {
      assert.ok(from === '../provider.mjs' || from.startsWith('node:'), `${file} imports ${from}`);
    }
  }
});
