import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export function configureGrokFixture(env, url, customModel = true) {
  Object.assign(env, { GROK_HOME: join(env.HOME, '.grok'), GROK_XAI_API_BASE_URL: url,
    GROK_CLI_CHAT_PROXY_BASE_URL: url, GROK_TELEMETRY_ENABLED: '0', GROK_TELEMETRY_TRACE_UPLOAD: '0' });
  mkdirSync(env.GROK_HOME, { recursive: true, mode: 0o700 });
  if (customModel) writeFileSync(join(env.GROK_HOME, 'config.toml'),
    `[models]\ndefault = "fixture"\n[model.fixture]\nmodel = "fixture"\nname = "Fixture"\nbase_url = "${url}/v1"\n` +
    'api_key = "fixture"\napi_backend = "chat_completions"\ncontext_window = 32768\nsupports_reasoning_effort = true\n', { mode: 0o600 });
}

const sse = (res, events, hold = false) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const event of events) {
    if (event.type) res.write('event: ' + event.type + '\n');
    res.write('data: ' + (event === '[DONE]' ? event : JSON.stringify(event)) + '\n\n');
    if (hold) return; // Leave the stream open at its first native event.
  }
  res.end();
};
const reply = (model, block, deltas, stopReason) => [
  { type: 'message_start', message: { id: `msg_${randomUUID().slice(0, 8)}`, type: 'message', role: 'assistant', model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 11, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: block },
  ...deltas.map(delta => ({ type: 'content_block_delta', index: 0, delta })),
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 7 } },
  { type: 'message_stop' },
];
export const finalText = 'fixture-done';
export const firstPrompt = 'Run the upgrade fixture.';
export const followUp = 'Repeat the upgrade fixture.';
const command = 'echo fixture-ok';
const childPrompt = 'Reply with just child-done.';

function responses(res, model, call, hold) {
  const id = 'resp_' + randomUUID();
  const item = call
    ? { type: 'function_call', id: 'fc_' + randomUUID(), call_id: call.id, name: call.name, arguments: JSON.stringify(call.args), status: 'completed' }
    : { type: 'message', id: 'msg_' + randomUUID(), role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: finalText, annotations: [] }] };
  const response = { id, object: 'response', model, created_at: Math.floor(Date.now() / 1000) };
  sse(res, [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', ...(call ? { arguments: '' } : { content: [] }) } },
    ...(!call ? [{ type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: item.id, part: { ...item.content[0], text: '' } }] : []),
    call ? { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: item.arguments }
      : { type: 'response.output_text.delta', output_index: 0, item_id: item.id, content_index: 0, delta: finalText },
    call ? { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: item.arguments }
      : { type: 'response.output_text.done', output_index: 0, item_id: item.id, content_index: 0, text: finalText },
    ...(!call ? [{ type: 'response.content_part.done', output_index: 0, content_index: 0, item_id: item.id, part: item.content[0] }] : []),
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { ...response, status: 'completed', output: [item], usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } } },
  ].map((event, sequence_number) => ({ ...event, sequence_number })), hold);
}

function chat(res, model, call, hold, text = finalText) {
  const base = { id: 'chatcmpl-' + randomUUID(), object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model };
  const chunk = (delta, finish_reason = null) => ({ ...base, choices: [{ index: 0, delta, finish_reason }] });
  sse(res, [
    chunk({ role: 'assistant' }),
    chunk(call ? { tool_calls: [{ index: 0, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
      : { content: text }),
    chunk({}, call ? 'tool_calls' : 'stop'),
    { ...base, choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } },
    '[DONE]',
  ], hold);
}

// Inspect only native tool results and visible message text. Never retain request bodies.
function texts(content) {
  if (typeof content === 'string') return [content];
  return Array.isArray(content) ? content.flatMap(block => typeof block.text === 'string' ? [block.text] : []) : [];
}

function replayed(input) {
  const has = (role, text, from) => input.findIndex((item, i) => i > from && item.role === role &&
    texts(item.content).some(value => value.split(/\r?\n/).some(line => line.trim() === text)));
  const first = has('user', firstPrompt, -1);
  const answer = has('assistant', finalText, first);
  return first >= 0 && answer > first && has('user', followUp, answer) > answer;
}

export function scriptedProvider(paths, observe = () => {}) {
  const issued = new Set();
  let backgroundCall;
  const server = http.createServer({ requestTimeout: 10_000, headersTimeout: 10_000 }, async (req, res) => {
    const chunks = [];
    let body;
    try {
      for await (const chunk of req) chunks.push(chunk);
      body = JSON.parse(Buffer.concat(chunks).toString());
    } catch { /* Unrecognized requests receive the fixture's 404 below. */ }
    const path = new URL(req.url, 'http://x').pathname;
    paths.push(req.method + ' ' + path);
    if (req.method !== 'POST' || !['/v1/messages', '/v1/responses', '/v1/chat/completions'].includes(path) || !body) {
      res.writeHead(404, { 'content-type': 'application/json' });
      return res.end('{"type":"error","error":{"type":"not_found_error","message":"scripted stub"}}');
    }
    const tools = (body.tools || []).map(tool => tool.name || tool.function?.name).filter(Boolean);
    const shell = tools.find(name => ['exec_command', 'Bash', 'bash', 'shell', 'Shell'].includes(name));
    const input = [body.input, body.messages].find(Array.isArray) ?? [];
    const last = input.at(-1);
    const block = Array.isArray(last?.content) && last.content.find(part => part.type === 'tool_result');
    const resultId = block?.tool_use_id ?? last?.tool_call_id ?? last?.call_id;
    const result = issued.has(resultId) && (block || last.role === 'tool' || last.type === 'function_call_output');
    const output = Boolean(result && !block?.is_error && texts(block?.content ?? last.output ?? last.content)
      .some(text => /^\s*fixture-ok\s*$/m.test(shell === 'Shell' && text.startsWith('"') ? JSON.parse(text) : text)));
    let call = shell && !result ? { name: shell, id: (path === '/v1/messages' ? 'toolu_' : 'call_') + randomUUID(),
      args: shell === 'exec_command' ? { cmd: command } : { command, description: 'fixture' } } : null;
    const mode = observe({ path, model: body.model, tools, call: call?.name, output, backgroundResult: Boolean(result && resultId === backgroundCall), replayed: replayed(input) });
    let chatText = finalText;
    if (shell === 'Shell') {
      if (['background', 'monitor', 'subagent'].includes(mode)) {
        if (backgroundCall) call = null;
        if (call) {
          backgroundCall = call.id;
          if (mode === 'subagent') {
            call.name = 'Task';
            call.args = { description: 'fixture child', prompt: childPrompt, subagent_type: 'generalPurpose', run_in_background: true };
          } else {
            call.args.block_until_ms = 0;
            call.args.command = mode === 'monitor' ? 'sleep 1; echo fixture-ok; sleep 3; echo fixture-end' : 'sleep 2; echo fixture-ok';
            if (mode === 'monitor') call.args.notify_on_output = { pattern: 'fixture-ok', reason: 'fixture watch' };
          }
        } else if (result) chatText = 'interim-answer';
        // The parent wake quotes the child prompt but also contains the Task call.
        else if (mode === 'subagent' && last.role === 'user' && texts(last.content).some(text => text.includes(childPrompt))
          && !input.some(item => item.role === 'assistant' && item.tool_calls?.length)) {
          await delay(1500);
          chatText = 'child-done';
        }
      }
      if (mode === 'effort') call = null;
      if (mode === 'turn-command' && result) chatText = 'fixture-ok';
      if (mode === 'cancel' && call) call.args.command = 'sleep 15';
    }
    const hold = shell && mode === 'hold';
    if (shell && mode === 'error') {
      res.writeHead(500, { 'content-type': 'application/json', 'x-should-retry': 'false' });
      return res.end('{"error":{"message":"fixture failure"}}');
    }
    if (call) issued.add(call.id);
    if (path === '/v1/chat/completions') return chat(res, body.model, call, hold, chatText);
    if (path === '/v1/responses') return responses(res, body.model, call, hold);
    if (call) return sse(res, reply(body.model, { type: 'tool_use', id: call.id, name: call.name, input: {} },
      [{ type: 'input_json_delta', partial_json: JSON.stringify(call.args) }], 'tool_use'), hold);
    return sse(res, reply(body.model, { type: 'text', text: '' }, [{ type: 'text_delta', text: finalText }], 'end_turn'));
  });
  server.setTimeout(20_000, socket => socket.destroy());
  return server;
}

// One Copilot turn with each kind of text that is not its answer: a model call refused once and
// retried, a file created, a subagent, and a reply cut off and started again.
export function noticesProvider(file) {
  const steps = [{ status: 500 }, { text: 'Making it.', call: ['create', { path: file, file_text: 'fixture\n' }] },
    { call: ['task', { description: 'fixture child', prompt: childPrompt, agent_type: 'general-purpose', name: 'kid', mode: 'sync' }] },
    { text: 'Half an ans', cut: true }, { text: finalText }];
  return http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const messages = req.url.endsWith('/chat/completions') ? JSON.parse(Buffer.concat(chunks)).messages : [];
    const step = !messages.length ? { status: 404 }
      : texts(messages.at(-1).content).some(text => text.includes(childPrompt)) ? { text: 'child-done' } : steps.shift() ?? { status: 400 };
    if (step.status) {
      res.writeHead(step.status, { 'content-type': 'application/json' });
      return res.end('{"error":{"message":"fixture failure"}}');
    }
    const base = { id: 'chatcmpl-' + randomUUID(), object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'fixture' };
    const chunk = (delta, finish_reason = null) => ({ ...base, choices: [{ index: 0, delta, finish_reason }] });
    const said = step.text ? [chunk({ role: 'assistant', content: step.text })] : [];
    if (step.cut) {
      sse(res, said, true);
      await delay(300);
      return res.destroy();
    }
    sse(res, [...said,
      ...(step.call ? [chunk({ tool_calls: [{ index: 0, id: 'call_' + randomUUID(), type: 'function', function: { name: step.call[0], arguments: JSON.stringify(step.call[1]) } }] })] : []),
      chunk({}, step.call ? 'tool_calls' : 'stop'),
      { ...base, choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } }, '[DONE]']);
  });
}
