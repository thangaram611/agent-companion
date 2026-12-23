import '../../test/sandbox-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { scriptedProvider, firstPrompt, followUp, finalText } from './provider.mjs';
import { runScenarios } from './live.mjs';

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

const saved = { format: { recognized: true }, items: [
  { kind: 'command', command: ['/bin/zsh', '-lc', 'echo fixture-ok'], exitCode: 0, output: 'fixture-ok\n<shellId: 0 completed with exit code 0>' },
] };

async function simulate(tool, fault, transcript = () => saved) {
  const lines = [], starts = [], stopped = [], wire = {};
  let job = 0;
  const create = () => {
    const n = ++job, done = Promise.withResolvers();
    return {
      start({ historyId }) { starts.push(historyId); },
      openHistory({ historyId }) { return { historyId: historyId || 'saved-' + n }; },
      deliver({ text }) {
        const mode = wire.observe({ call: 'shell', replayed: text === followUp && fault !== 'replay' });
        if (tool === 'opencode') {
          this.sessionId = 'session';
          this.stream = new PassThrough();
          const frame = 'data: {"type":"session.step.started","data":{"sessionID":"session"}}\r\n\r\n';
          this.stream.write(frame.slice(0, 12));
          this.stream.end(frame.slice(12) + (mode === 'error' ? 'data: {"type":"session.retry.scheduled","data":{"sessionID":"session"}}\n\n' : ''));
        }
        if (tool === 'grok' && n === 3) {
          assert.equal(mode, 'cancel', 'Grok must issue the cancellable shell call');
          this.activeCommand = 'sleep 15';
        }
        if (mode === 'background') {
          wire.observe({ backgroundResult: fault !== 'background-call' });
          done.resolve({ outcome: 'completed', text: fault === 'wake' ? finalText : 'interim-answer\n\n' + finalText,
            usage: { total_tokens: fault === 'wake-usage' ? 36 : 54 } });
          return;
        }
        if (mode) return;
        wire.observe({ output: fault !== 'output' });
        done.resolve({ outcome: 'completed', nativeRefs: { id: n }, text: fault === 'answer' ? '' : finalText, usage: { total_tokens: fault === 'usage' ? 0 : 18 } });
      },
      async observe({ onProgress }) {
        if (this.activeCommand) onProgress({ activeCommand: this.activeCommand });
        if (this.stream) for await (const chunk of this.stream) assert.ok(chunk);
        return done.promise;
      },
      interrupt() { done.resolve({ outcome: fault === 'interrupt' ? 'completed' : 'interrupted' }); },
      _request() { return { data: { data: { id: 'automation', status: 'active', runCount: fault === 'automations' ? 1 : 0 } } }; },
      close() {},
    };
  };
  const supervise = () => ({ terminate() {
    stopped.push(job);
    const cleanupFault = (fault === 'cleanup' && job === 3) || (fault === 'background-cleanup' && job === 4);
    return { gone: !cleanupFault };
  } });
  const code = await runScenarios({ tool, env: { HOME: '/fixture' }, create, supervise, transcript, wire, overdueMs: 0, signal: new AbortController().signal, print: line => lines.push(line) });
  return { lines, code, starts, stopped };
}

test('only command checks the saved transcript for every live companion and retries a late save', async () => {
  for (const tool of ['claude', 'codex', 'copilot', 'opencode', 'grok']) {
    const reads = [];
    const result = await simulate(tool, null, request => {
      reads.push(request);
      return reads.length === 1 ? null : saved;
    });
    assert.equal(result.code, 0, result.lines.join('\n'));
    const expected = { companion: tool, historyId: 'saved-1', nativeRefs: { id: 1 }, env: { HOME: '/fixture' } };
    assert.deepEqual(reads, [expected, expected]);
  }
});

for (const [reason, transcript] of [
  ['missing saved transcript', null],
  ['unrecognized transcript: unknown row', { format: { recognized: false, detail: 'unknown row' }, items: saved.items }],
  ['missing successful fixture-ok command', { format: { recognized: true }, items: [
    { kind: 'command', exitCode: 1, output: 'fixture-ok' }, { kind: 'command', exitCode: 0, output: 'wrong' },
    { kind: 'tool', exitCode: 0, output: 'fixture-ok' },
  ] }],
]) test('command fails at the deadline for ' + reason, async t => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', () => timeout(50));
  const { code, lines } = await simulate('claude', null, () => transcript);
  assert.equal(code, 1);
  assert.match(lines[0], /^claude command fail /);
  assert.ok(lines[0].includes(reason), lines[0]);
  assert.ok(lines.slice(1).every(line => line.includes(' pass ')));
});

test('runner requires cold history on a fresh job and native interruption plus verified cleanup', async () => {
  const { lines, code, starts, stopped } = await simulate('claude');
  assert.equal(code, 0);
  assert.deepEqual(starts, [undefined, 'saved-1', undefined]);
  assert.deepEqual(stopped, [1, 2, 3]);
  assert.deepEqual(lines.map(line => line.replace(/\d+ms$/, 'Nms')), [
    'claude command pass Nms', 'claude cold-follow-up pass Nms', 'claude interrupt pass Nms',
  ]);
  for (const [fault, scenario] of [['answer', 'command'], ['output', 'command'], ['usage', 'command'], ['replay', 'cold-follow-up'], ['interrupt', 'interrupt'], ['cleanup', 'interrupt']]) {
    const failed = await simulate('claude', fault);
    assert.equal(failed.code, 1, fault);
    assert.match(failed.lines.join('\n'), new RegExp('claude ' + scenario + ' fail \\d+ms '), fault);
    assert.deepEqual(failed.stopped, [1, 2, 3]);
  }
});

test('OpenCode lists observed event types only on a failed scenario', async () => {
  const { lines, code } = await simulate('opencode');
  assert.equal(code, 0);
  assert.equal(lines.length, 5);
  for (const line of lines) assert.match(line, /^opencode \S+ pass \d+ms$/);
  assert.match((await simulate('opencode', 'automations')).lines[4], /^opencode automations fail \d+ms the job's server ran a saved automation/);
  const failed = await simulate('opencode', 'interrupt');
  assert.equal(failed.code, 1);
  assert.match(failed.lines[3], /^opencode http-500 fail \d+ms .* events=session.retry.scheduled,session.step.started request=/);
});

test('live CLI reports each scenario and cleans its home when the selected executable is absent', t => {
  const tmp = mkdtempSync(join(tmpdir(), 'upgrade-live-test-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [join(import.meta.dirname, 'run.mjs'), '--live', 'claude'], {
    env: { ...process.env, PATH: tmp, TMPDIR: tmp, CLAUDE_BIN: join(tmp, 'absent') },
    encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /^claude command fail \d+ms Executable unavailable\nclaude cold-follow-up fail \d+ms Executable unavailable\nclaude interrupt fail \d+ms Executable unavailable\n$/);
  assert.deepEqual(readdirSync(tmp), []);
});

test('Grok background requires a correlated shell result, wake usage, wake paragraph and cleanup', async () => {
  const ok = await simulate('grok');
  assert.equal(ok.code, 0, ok.lines.join('\n'));
  assert.deepEqual(ok.stopped, [1, 2, 3, 4]);
  assert.match(ok.lines[3], /^grok background pass /);
  for (const fault of ['background-call', 'wake', 'wake-usage', 'background-cleanup']) {
    const bad = await simulate('grok', fault);
    assert.equal(bad.code, 1, fault);
    assert.match(bad.lines[3], /^grok background fail /);
  }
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
