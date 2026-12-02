import http from 'node:http';
import { randomUUID } from 'node:crypto';

const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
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
export function scriptedProvider(paths) {
  return http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    let body = null; try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch {}
    const path = new URL(req.url, 'http://x').pathname;
    const tools = (body?.tools || []).map(tool => tool.name);
    const last = body?.messages?.at(-1);
    const hasToolResult = Array.isArray(last?.content) && last.content.some(part => part.type === 'tool_result');
    paths.push(req.method + ' ' + path);
    if (req.method !== 'POST' || path !== '/v1/messages') { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"type":"error","error":{"type":"not_found_error","message":"scripted stub"}}'); }
    if (tools.includes('Bash') && !hasToolResult) return sse(res, reply(body.model, { type: 'tool_use', id: 'toolu_fixture1', name: 'Bash', input: {} },
      [{ type: 'input_json_delta', partial_json: JSON.stringify({ command: 'echo fixture-ok', description: 'fixture' }) }], 'tool_use'));
    return sse(res, reply(body?.model, { type: 'text', text: '' }, [{ type: 'text_delta', text: 'fixture-done' }], 'end_turn'));
  });
}
