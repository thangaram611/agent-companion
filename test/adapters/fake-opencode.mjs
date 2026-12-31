#!/usr/bin/env node
// HTTP shapes follow bridge-server/adapters/opencode.test.mjs and the measured 2.2.5
// contract. Native history is a fixture file so a second process can resume it.
import { createServer } from 'node:http';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { registerHooks } from 'node:module';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, appendFileSync, renameSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';

// OpenCode 2.5.1's start, as measured: Bun runs BUN_INSPECT_PRELOAD before the
// program, which then asks for the automations role with this statement.
async function claimAutomations(path) {
  const bunSqlite = `import { DatabaseSync } from 'node:sqlite';
    export class Database extends DatabaseSync { run(sql) { this.exec(sql); } query(sql) { return this.prepare(sql); } }`;
  registerHooks({ resolve: (name, context, next) => name === 'bun:sqlite'
    ? { url: 'data:text/javascript,' + encodeURIComponent(bunSqlite), shortCircuit: true } : next(name, context) });
  if (process.env.BUN_INSPECT_PRELOAD) await import(process.env.BUN_INSPECT_PRELOAD);
  const { Database } = await import('bun:sqlite');
  const db = new Database(path), now = Date.now();
  const save = (key, value) => db.query(`insert into "kv" ("key", "value", "time_created", "time_updated") values (?, ?, ?, ?)
    on conflict ("kv"."key") do update set "value" = ?, "time_updated" = ?
    where json_extract("kv"."value", '$.owner') = ? or json_extract("kv"."value", '$.until') <= ? returning "key"`)
    .all(key, value, now, now, value, now, 'job', now);
  save('automation:leader', JSON.stringify({ owner: 'job', until: now + 60_000 }));
  save('other', '{}');
  db.close();
  writeFileSync(path + '.env', String(process.env.BUN_INSPECT_PRELOAD));
}

const row = { pid: process.pid, ppid: process.ppid, pgid: process.pid, birthTime: `${process.pid}:${performance.timeOrigin}` };
// A Bun program the job runs. Its one argument reads like the server's five.
const PROGRAM = 'serve --hostname 127.0.0.1 --port 0';
if (process.argv[2] === 'tool') {
  process.send(row);
  process.on('message', () => {});
} else if (process.argv[2] === PROGRAM) {
  await claimAutomations(process.env.FAKE_OPENCODE_DATABASE);
} else {
  const dir = process.env.FAKE_OPENCODE_DIR;
  const mode = process.env.FAKE_OPENCODE_MODE;
  const log = (event) => appendFileSync(join(dir, 'requests.jsonl'), JSON.stringify({ pid: process.pid, ...event }) + '\n');
  // One step waits for the test's release file: `boot` or a request path.
  const hold = async (step) => {
    if (step !== process.env.FAKE_OPENCODE_HOLD) return;
    log({ held: step });
    while (!existsSync(join(dir, 'release'))) await delay(5);
  };
  const rows = [row];
  const saveRows = () => {
    const path = join(dir, `${process.pid}.json`);
    writeFileSync(path + '.tmp', JSON.stringify(rows));
    renameSync(path + '.tmp', path);
  };
  saveRows();
  log({ argv: process.argv.slice(2), cwd: process.cwd(), pwd: process.env.PWD });
  if (process.argv[2] !== 'serve') process.exit(90); // readiness must not probe
  if (mode === 'crash') process.exit(1);
  if (mode === 'automations') await claimAutomations(process.env.FAKE_OPENCODE_DATABASE);
  if (mode === 'node-build') spawnSync(process.execPath, [import.meta.filename, PROGRAM], { stdio: 'inherit' });
  const captured = name => JSON.parse(readFileSync(new URL(`../fixtures/opencode-${name}.json`, import.meta.url)));
  const capture = mode === 'background' && { ...captured('background-2.4.0'), ...captured('subagent-2.5.1') }[process.env.FAKE_OPENCODE_CAPTURE || 'timeout'];
  let replaySession, replayRunning;
  const store = join(dir, 'history.json');
  let sessions = {};
  try { sessions = JSON.parse(readFileSync(store, 'utf8')); } catch {}
  const save = () => writeFileSync(store, JSON.stringify(sessions));
  const password = randomUUID();
  const auth = 'Basic ' + Buffer.from('opencode:' + password).toString('base64');
  const streams = new Set();
  const defaults = { providerID: 'fixture', id: process.env.FAKE_OPENCODE_DEFAULT || 'first', variant: 'default' };
  const earlyDefault = { providerID: 'early', id: 'transient', variant: 'default' };
  const earlyModel = { ...earlyDefault, variants: [{ id: 'low' }] };
  let catalogReads = 0;
  const currentDefault = () => mode === 'staged-catalog' && catalogReads <= 3 ? earlyDefault : defaults;
  let active, tool, selectionWritten = false;
  const emit = (type, data) => {
    const frame = `data: ${JSON.stringify({ type, data })}\r\n\r\n`;
    for (const stream of streams) stream.write(frame);
  };
  async function spawnTool() {
    tool = fork(import.meta.filename, ['tool'], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const [toolRow] = await once(tool, 'message');
    rows.push(toolRow); saveRows();
  }
  function replay(events) {
    for (const { type, data } of events) if (capture.child && data.sessionID === capture.child) emit(type, withPid(data)); else {
      if (type === 'session.execution.started') replayRunning = true;
      if (['session.execution.succeeded', 'session.execution.interrupted', 'session.execution.failed'].includes(type)) replayRunning = false;
      emit(type, { ...withPid(data), sessionID: replaySession.id });
    }
  }
  function withPid(data) { return { ...data, ...(data.metadata?.pid && { metadata: { ...data.metadata, pid: tool.pid } }) }; }
  const finish = (outcome) => {
    if (!active) return;
    const { session, assistant, user } = active;
    assistant.tokens = { input: 11, output: 3, cache: { read: 2, write: 0 }, reasoning: 0 };
    assistant.cost = 0.01;
    const idle = { id: randomUUID(), time: { created: Date.now() }, type: 'idle', outcome };
    if (mode === 'quota') {
      const error = { type: 'provider.quota', message: 'Add usage credits or subscribe and save up to 66%: https://ollama.com/plans (ref: quota-fixture)',
        status: 402, response: { body: 'SECRET_RESPONSE_BODY', headers: { authorization: 'Bearer SECRET_HEADER' } } };
      Object.assign(assistant, { agent: 'build', time: { created: Date.now(), completed: Date.now() }, finish: 'error' });
      if (process.env.FAKE_OPENCODE_QUOTA_SOURCE !== 'idle') assistant.error = error;
      if (process.env.FAKE_OPENCODE_QUOTA_SOURCE !== 'assistant') idle.error = error;
      if (process.env.FAKE_OPENCODE_EMPTY_FINAL === '1') session.messages.push({ ...assistant, id: randomUUID(), content: [] });
    }
    session.messages.push(idle);
    session.outcome = outcome;
    save();
    // A step that an interrupt cut off says its tokens as it fails, and none when the model was in the middle of its answer.
    if (process.env.FAKE_OPENCODE_CUT_ANSWER === '1') delete assistant.tokens;
    emit(outcome === 'interrupted' ? 'session.step.failed' : 'session.step.ended', { sessionID: session.id, assistantMessageID: assistant.id, ...assistant, finish: 'stop' });
    emit(`session.execution.${outcome}`, { sessionID: session.id, inputID: user.id });
    active = null;
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const reply = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(value === undefined ? undefined : JSON.stringify(value)); };
    if (req.headers.authorization !== auth) return reply(401, {});
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const path = url.pathname;
    log({ path, query: url.search, method: req.method, body });
    await hold(path);
    if (path === '/api/info') return reply(200, { version: '2.2.5', pid: process.pid });
    if (path === '/api/model' && (req.method !== 'GET' || url.searchParams.get('directory') !== process.cwd())) return reply(400, { error: 'model enumeration requires GET and directory' });
    if (path === '/api/model' || path === '/api/model/default') {
      catalogReads++;
      if ((mode === 'empty-catalog' && !existsSync(join(dir, 'catalog-loaded'))) || (mode === 'staged-catalog' && catalogReads === 1))
        return reply(200, { data: path === '/api/model' ? [] : null });
      if (mode === 'staged-catalog' && catalogReads <= 3)
        return reply(200, { data: path === '/api/model' ? [earlyModel] : currentDefault() });
    }
    if (path === '/api/model' && mode === 'models-unavailable') return reply(503, {});
    if (path === '/api/model') return reply(200, { data: JSON.parse(process.env.FAKE_OPENCODE_MODELS || 'null') ||
      ['first', 'second', 'chosen', 'bare'].map(id => ({ providerID: 'fixture', id, variants: id === 'bare' ? [] : [
        { id: id === 'chosen' ? 'fast' : 'soft', settings: { reasoningEffort: 'low' } },
        { id: 'default', settings: { reasoningEffort: 'medium' } },
        { id: 'high', settings: { reasoningEffort: 'high' } },
      ] })).concat(mode === 'staged-catalog' ? [earlyModel] : []) });
    if (path === '/api/model/default') return reply(200, { data: defaults });
    if (path === '/api/fixture/finish' && mode === 'interventions') {
      finish(body?.outcome || 'succeeded');
      return reply(200, {});
    }
    if (path === '/api/fixture/replay' && capture) {
      if (body.messages) { replaySession.messages = body.messages.toReversed(); save(); }
      replay(body.events);
      return reply(200, {});
    }
    if (capture && path.startsWith('/api/experimental/job/') && path.endsWith('/cancel')) {
      if (tool.exitCode === null && tool.signalCode === null) { tool.kill(); await once(tool, 'exit'); }
      return reply(204);
    }
    if (path === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': connected\r\n\r\n');
      streams.add(res);
      res.on('close', () => streams.delete(res));
      return;
    }
    if (path.startsWith('/api/shell/')) return reply(200, { data: { id: 'sh_fixture', pid: tool?.pid, command: 'fixture tool', status: 'running' } });
    if (path === '/api/session' && req.method === 'POST') {
      const session = { id: 'ses_' + randomUUID(), location: body.location, messages: [] };
      sessions[session.id] = session; save();
      return reply(200, { data: session });
    }
    const [, id, operation] = path.match(/^\/api\/session\/([^/]+)(?:\/(.+))?$/) || [];
    const session = sessions[id];
    if (id === capture.child && operation === 'interrupt') return reply(200, { interrupted: true });
    if (!session) return reply(404, {});
    if (!operation && selectionWritten) {
      if (mode === 'model-read-lost') { req.socket.destroy(); return; }
      if (mode === 'session-lost-after-model') return reply(404, {});
    }
    if (!operation) return reply(200, { data: session });
    if (operation === 'model') {
      if (mode === 'model-write-lost') { req.socket.destroy(); return; }
      selectionWritten = true;
      if (mode === 'model-rejected') return reply(400, {});
      if (mode !== 'model-ignored') session.model = { ...body.model, variant: body.model.variant || 'default' };
      save(); return reply(mode === 'bad-model-ack' ? 200 : 204);
    }
    if (operation === 'message') {
      // Force paging; an older turn must not contaminate this turn's usage.
      const messages = session.messages.toReversed();
      const offset = Number(url.searchParams.get('cursor') || 0);
      return reply(200, { data: messages.slice(offset, offset + 2), cursor: { next: offset + 2 < messages.length ? String(offset + 2) : null } });
    }
    if (operation === 'interrupt' && capture && !active) return reply(200, { interrupted: replayRunning });
    if (operation === 'interrupt') {
      if (tool && tool.exitCode === null) { tool.kill(); await once(tool, 'exit'); }
      reply(200, { interrupted: Boolean(active) });
      // OpenCode 2.5.1 ends the turn a few milliseconds after it has acknowledged the interrupt.
      if (process.env.FAKE_OPENCODE_DEFER_INTERRUPT !== '1') setTimeout(finish, 5, 'interrupted');
      return;
    }
    if (operation !== 'prompt') return reply(404, {});
    if (capture && !replaySession) {
      replaySession = session;
      await spawnTool();
      return reply(200, { data: { id: capture.messages.at(-1).id, sessionID: id } });
    }
    const user = { id: 'msg_' + randomUUID(), type: 'user', text: body.text };
    if (active && mode === 'interventions') {
      // A steer is a new stored user message between steps of the same run.
      active.assistant.tokens = { input: 7, output: 2 };
      active.assistant.cost = 0.02;
      emit('session.step.ended', { sessionID: id, assistantMessageID: active.assistant.id, ...active.assistant });
      session.messages.push(user);
      const assistant = { id: 'msg_' + randomUUID(), type: 'assistant', model: { ...defaults },
        content: [{ type: 'text', text: 'steered: ' + body.text }] };
      session.messages.push(assistant); active.assistant = assistant; save();
      emit('session.inbox.delivered', { sessionID: id, inboxID: user.id });
      emit('session.step.started', { sessionID: id, assistantMessageID: assistant.id, model: assistant.model });
      emit('session.text.delta', { sessionID: id, assistantMessageID: assistant.id, ordinal: 0, delta: assistant.content[0].text });
      if (process.env.FAKE_OPENCODE_FINISH_BEFORE_STEER_ACK === '1') finish('succeeded');
      return reply(200, { data: { ...user, sessionID: id,
        delivery: process.env.FAKE_OPENCODE_STEER_DELIVERY || 'steer' } });
    }
    session.messages.push(user); save();
    const assistant = { id: 'msg_' + randomUUID(), type: 'assistant', model: { ...(session.model || currentDefault()) }, content: [] };
    if (mode === 'execution-mismatch') assistant.model.id = 'different';
    session.messages.push(assistant);
    active = { session, assistant, user };
    if (mode === 'no-ack') { req.socket.destroy(); return; }
    if (mode === 'hang-ack') return;
    // Terminal events deliberately precede the HTTP acknowledgement.
    emit('session.execution.succeeded', { sessionID: 'foreign' });
    emit('session.text.delta', { sessionID: 'foreign', assistantMessageID: 'foreign', ordinal: 0, delta: 'WRONG' });
    emit('session.step.started', { sessionID: id, assistantMessageID: assistant.id, model: assistant.model });
    const answer = body.text === 'recall' ? session.messages.find(m => m.type === 'user').text : 'answer: ' + body.text;
    if (mode !== 'quota' || process.env.FAKE_OPENCODE_PARTIAL === '1') {
      assistant.content.push({ type: 'text', text: answer });
      emit('session.text.delta', { sessionID: id, assistantMessageID: assistant.id, ordinal: 0, delta: answer });
    }
    if (['tool', 'retry'].includes(mode)) {
      await spawnTool();
      emit('session.tool.progress', { sessionID: id, assistantMessageID: assistant.id, id: 'tool', metadata: { shellID: 'sh_fixture' } });
      if (mode === 'retry') emit('session.retry.scheduled', { sessionID: id, assistantMessageID: assistant.id, attempt: 2, at: Date.now(), error: { type: 'rate_limit', message: 'retrying' } });
    } else if (mode === 'interventions') {
      emit('session.tool.called', { sessionID: id, assistantMessageID: assistant.id, id: 'held', input: { command: 'active ' + body.text } });
      emit('session.retry.scheduled', { sessionID: id, assistantMessageID: assistant.id, attempt: 2 });
    } else if (mode !== 'drop-stream' && mode !== 'die') {
      finish(['provider-error', 'quota'].includes(mode) ? 'failed' : 'succeeded');
    }
    reply(200, mode === 'bad-ack' ? {} : { data: { ...user, sessionID: id } });
    if (mode === 'drop-stream') for (const stream of streams) stream.end();
    if (mode === 'die') setTimeout(() => process.exit(2), 25);
  });
  server.listen(0, '127.0.0.1', async () => {
    if (mode === 'no-boot') return;
    await hold('boot');
    process.stdout.write(`server listening on http://127.0.0.1:${server.address().port}\nserver pass`);
    setImmediate(() => process.stdout.write(`word ${password.slice(0, 8)}`));
    setTimeout(() => process.stdout.write(password.slice(8) + '\n'), 5);
  });
}
