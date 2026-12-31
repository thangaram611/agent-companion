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

const stream = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' };
const sse = (res, events, hold = false) => {
  res.writeHead(200, stream);
  for (const event of events) {
    if (event.type) res.write('event: ' + event.type + '\n');
    res.write('data: ' + (event === '[DONE]' ? event : JSON.stringify(event)) + '\n\n');
    if (hold) return; // Leave the stream open at its first native event.
  }
  res.end();
};
export const finalText = 'fixture-done';
export const firstPrompt = 'Run the upgrade fixture.';
export const followUp = 'Repeat the upgrade fixture.';
const command = 'echo fixture-ok';
const childPrompt = 'Reply with just child-done.';

// Each wire says a text, a call, or the text and then the call. Arguments given as a string go out as they are.
const written = args => typeof args === 'string' ? args : JSON.stringify(args);

function messages(res, model, text, call, hold) {
  const blocks = [...(text ? [[{ type: 'text', text: '' }, { type: 'text_delta', text }]] : []),
    ...(call ? [[{ type: 'tool_use', id: call.id, name: call.name, input: {} }, { type: 'input_json_delta', partial_json: written(call.args) }]] : [])];
  sse(res, [
    { type: 'message_start', message: { id: `msg_${randomUUID().slice(0, 8)}`, type: 'message', role: 'assistant', model, content: [],
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 11, output_tokens: 1 } } },
    ...blocks.flatMap(([content_block, delta], index) => [{ type: 'content_block_start', index, content_block },
      { type: 'content_block_delta', index, delta }, { type: 'content_block_stop', index }]),
    { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } },
    { type: 'message_stop' },
  ], hold);
}

function responses(res, model, text, call, hold) {
  const id = 'resp_' + randomUUID();
  const said = text && { type: 'message', id: 'msg_' + randomUUID(), role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  const called = call && (call.custom
    ? { type: 'custom_tool_call', id: 'ctc_' + randomUUID(), call_id: call.id, name: call.name, input: written(call.args), status: 'completed' }
    : { type: 'function_call', id: 'fc_' + randomUUID(), call_id: call.id, name: call.name, namespace: call.namespace, arguments: written(call.args), status: 'completed' });
  const output = [said, called].filter(Boolean), response = { id, object: 'response', model, created_at: Math.floor(Date.now() / 1000) };
  const parts = (item, output_index) => {
    const at = { output_index, item_id: item.id }, part = item.content?.[0];
    const field = item === said ? 'content' : call.custom ? 'input' : 'arguments', kind = call?.custom ? 'custom_tool_call_input' : 'function_call_arguments';
    return [
      { type: 'response.output_item.added', output_index, item: { ...item, status: 'in_progress', [field]: part ? [] : '' } },
      ...(part ? [
        { type: 'response.content_part.added', ...at, content_index: 0, part: { ...part, text: '' } },
        { type: 'response.output_text.delta', ...at, content_index: 0, delta: text },
        { type: 'response.output_text.done', ...at, content_index: 0, text },
        { type: 'response.content_part.done', ...at, content_index: 0, part },
      ] : [
        { type: `response.${kind}.delta`, ...at, delta: item[field] },
        { type: `response.${kind}.done`, ...at, [field]: item[field] },
      ]),
      { type: 'response.output_item.done', output_index, item },
    ];
  };
  sse(res, [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    ...output.flatMap(parts),
    { type: 'response.completed', response: { ...response, status: 'completed', output, usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18 } } },
  ].map((event, sequence_number) => ({ ...event, sequence_number })), hold);
}

function chat(res, model, text, call, hold) {
  const base = { id: 'chatcmpl-' + randomUUID(), object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model };
  const chunk = (delta, finish_reason = null) => ({ ...base, choices: [{ index: 0, delta, finish_reason }] });
  sse(res, [
    chunk({ role: 'assistant' }),
    ...(text ? [chunk({ content: text })] : []),
    ...(call ? [chunk({ tool_calls: [{ index: 0, id: call.id, ...(call.custom ? { type: 'custom', custom: { name: call.name, input: written(call.args) } }
      : { type: 'function', function: { name: call.name, arguments: written(call.args) } }) }] })] : []),
    chunk({}, call ? 'tool_calls' : 'stop'),
    { ...base, choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 } },
    '[DONE]',
  ], hold);
}

const wires = { '/v1/messages': messages, '/v1/responses': responses, '/v1/chat/completions': chat };

// The error types of https://platform.claude.com/docs/en/api/errors. OpenAI's body has no type of its own around it.
const refusals = { 401: 'authentication_error', 402: 'billing_error', 403: 'permission_error', 404: 'not_found_error', 413: 'request_too_large',
  429: 'rate_limit_error', 504: 'timeout_error', 529: 'overloaded_error' };
function refuse(res, path, { status, message = 'fixture failure', headers, body }) {
  body ??= path === '/v1/messages'
    ? { type: 'error', error: { type: refusals[status] ?? (status < 500 ? 'invalid_request_error' : 'api_error'), message }, request_id: 'req_' + randomUUID() }
    : { error: { message, type: status === 429 ? 'rate_limit_error' : status < 500 ? 'invalid_request_error' : 'server_error', param: null, code: null } };
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(written(body));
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

// What the request says to the model, cut to the bound. `news` came after the model's last answer.
const bound = 2000;
const answered = item => item.role === 'assistant' || item.type === 'function_call' || item.type === 'custom_tool_call';
const asked = items => items.filter(item => item.role === 'user').flatMap(item => texts(item.content)).join('\n').slice(-bound);
function resultIn(news) {
  const [found] = news.flatMap(item => item.role === 'tool' || item.type?.endsWith('_call_output') ? [item]
    : Array.isArray(item.content) ? item.content.filter(part => part.type === 'tool_result') : []);
  // Only Messages marks an error.
  return found ? { error: found.type === 'tool_result' ? Boolean(found.is_error) : null,
    text: texts(found.output ?? found.content).join('\n').slice(0, bound) } : null;
}
function saying(input) {
  const start = input.findIndex(answered), news = input.slice(input.findLastIndex(answered) + 1);
  const last = news.findLast(item => !['system', 'developer'].includes(item.role));
  return { role: last && (last.role ?? 'tool'), result: resultIn(news), text: asked(news), began: asked(start < 0 ? input : input.slice(0, start)) };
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
    const input = [body.input, body.messages].find(Array.isArray) ?? [];
    // Codex's newest models get their tools as an item of the input.
    const later = input.flatMap(item => item.type === 'additional_tools' ? item.tools.flatMap(tool => tool.tools ?? tool) : []);
    const advertised = [...body.tools || [], ...later]
      .map(tool => ({ name: tool.name || tool.function?.name || tool.custom?.name, custom: tool.type === 'custom' }));
    const tools = advertised.map(tool => tool.name).filter(Boolean);
    const shell = tools.find(name => ['exec_command', 'Bash', 'bash', 'shell', 'Shell'].includes(name));
    const last = input.at(-1);
    const block = Array.isArray(last?.content) && last.content.find(part => part.type === 'tool_result');
    const resultId = block?.tool_use_id ?? last?.tool_call_id ?? last?.call_id;
    const result = issued.has(resultId) && (block || last.role === 'tool' || last.type === 'function_call_output');
    const output = Boolean(result && !block?.is_error && texts(block?.content ?? last.output ?? last.content)
      .some(text => /^\s*fixture-ok\s*$/m.test(shell === 'Shell' && text.startsWith('"') ? JSON.parse(text) : text)));
    const shellArgs = command => shell === 'exec_command' ? { cmd: command } : { command, description: 'fixture' };
    const callId = (path === '/v1/messages' ? 'toolu_' : 'call_') + randomUUID();
    let call = shell && !result ? { name: shell, id: callId, args: shellArgs(command) } : null;
    const mode = observe({ path, model: body.model, call: call?.name, shell, output,
      backgroundResult: Boolean(result && resultId === backgroundCall), replayed: replayed(input),
      // Grok asks for a title with one tool, session_title.
      turn: tools.length > 1, ...saying(input), tools });
    if (mode && typeof mode === 'object') {
      const { status, text, run, hold, after } = mode;
      if (after || hold) req.socket.setTimeout(0); // The server drops a connection that says nothing for 20 s.
      await after;
      if (hold) { res.writeHead(200, stream); return res.flushHeaders(); }
      if (status) return refuse(res, path, mode);
      if (run && !shell) return refuse(res, path, { status: 400, message: 'the scenario scripted a command, and this request advertises no shell tool' });
      const next = run ? { name: shell, args: shellArgs(run) } : mode.call;
      if (next) issued.add(callId);
      if (text || next) {
        return wires[path](res, body.model, text, next && { ...next, id: callId, custom: advertised.find(tool => tool.name === next.name)?.custom });
      }
    }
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
    // Messages holds only a call.
    return wires[path](res, body.model, call ? null : chatText, call, hold && (call || path !== '/v1/messages'));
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
