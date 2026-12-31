// The runner owns this worker's process group, deadline and throwaway cwd.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { COMPANIONS } from '../../lib/companion-registry.mjs';
import { ACP_PROTOCOL_VERSION } from '../../bridge-server/adapters/acp-protocol.mjs';
import { claudeArgs, claudeEnv } from '../../bridge-server/adapters/claude-protocol.mjs';
import { SCHEMA_GENERATOR_ARGS, distillAppServerSchema, parseCodexVersion } from '../../lib/codex-app-server-contract.mjs';
import { acpSurface, grokSurface, claudeSurface, openapiSurface } from './surface.mjs';
import { configureGrokFixture, firstPrompt, scriptedProvider } from './provider.mjs';
import { usedEvents, usedOperations } from './used.mjs';

const [tool, bin] = process.argv.slice(2);
const env = process.env;
const cwd = process.cwd();
// A runner crash closes IPC even when its normal finally blocks cannot run.
process.once('disconnect', () => process.kill(-process.pid, 'SIGKILL'));
function start(args, childEnv = env) {
  const child = spawn(bin, args, { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr.resume();
  return child;
}
async function acp() {
  const descriptor = COMPANIONS[tool].acp;
  if (tool !== 'antigravity') {
    const server = scriptedProvider([]);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    if (tool === 'grok') configureGrokFixture(env, url);
    else env.COPILOT_PROVIDER_BASE_URL = url + '/v1';
  }
  const argv = descriptor.args({ env });
  const child = start(argv);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const updates = [];
  async function request(id, method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    for (;;) {
      const line = await lines.next();
      if (line.done) throw new Error('ACP closed during ' + method);
      const f = JSON.parse(line.value);
      if (f.method === 'session/update') updates.push(f.params.update.sessionUpdate);
      if (f.id !== id) continue;
      if (!f.result) throw new Error(method + ' refused (' + f.error?.code + ')');
      return f.result;
    }
  }
  const init = await request(1, 'initialize', { protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: descriptor.clientName, version: '1.0.0' } });
  const session = tool !== 'antigravity' && await request(2, 'session/new', { cwd, mcpServers: [] });
  if (tool === 'grok') return { version: init._meta.agentVersion, surface: grokSurface(init, session, argv) };
  if (tool === 'antigravity') return { version: init.agentInfo.version, surface: acpSurface(init) };
  await request(3, 'session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: firstPrompt }] });
  return { version: init.agentInfo.version, surface: acpSurface(init, session, updates) };
}

async function claude() {
  const paths = [];
  const server = scriptedProvider(paths);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const childEnv = claudeEnv({ ...env, ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + server.address().port }, cwd);
  const child = start(claudeArgs({ env: childEnv, historyId: randomUUID() }), childEnv);
  // As the adapter sends it. Claude reports a message's course (command_lifecycle, user_message_uuids) only by its uuid.
  child.stdin.write(JSON.stringify({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: 'run the fixture' } }) + '\n');
  const frames = [];
  for await (const line of createInterface({ input: child.stdout })) {
    const f = JSON.parse(line);
    frames.push(f);
    if (f.type === 'result') return claudeSurface(frames, paths);
  }
  throw new Error('Claude closed before result');
}

async function opencode() {
  mkdirSync(dirname(env.OPENCODE_DB), { recursive: true });
  const child = start(['serve', '--hostname', '127.0.0.1', '--port', '0']);
  const boot = await new Promise((resolve, reject) => {
    let output = '';
    function read(chunk) {
      output += chunk;
      const url = output.match(/^server listening on (http:\/\/127\.0\.0\.1:\d+)\r?$/m)?.[1];
      const password = output.match(/^server password ([^\r\n]+)\r?\n/m)?.[1];
      if (url && password) resolve({ url, password });
    }
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('close', code => reject(new Error('OpenCode bootstrap exited ' + code + (output.match(/EPERM|EACCES/)?.[0] || ''))));
  });
  const request = async path => {
    const authorization = 'Basic ' + Buffer.from('opencode:' + boot.password).toString('base64');
    const r = await fetch(boot.url + path, { headers: { authorization }, signal: AbortSignal.timeout(5000), redirect: 'error' });
    if (!r.ok) throw new Error(path + ' HTTP ' + r.status);
    return r.json();
  };
  const [info, spec] = await Promise.all([request('/api/info'), request('/openapi.json')]);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(env.OPENCODE_DB, { readOnly: true });
  try {
    const tables = {};
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*'").all()) {
      tables[name] = Object.fromEntries(db.prepare('SELECT name, type FROM pragma_table_info(?)').all(name).map(c => [c.name, c.type]));
    }
    if (!Object.keys(tables).length || info.pid !== child.pid) throw new Error('Invalid private OpenCode instance');
    return { version: info.version, surface: { ...openapiSurface(spec, { operations: usedOperations, events: usedEvents }), tables } };
  } finally { db.close(); }
}

async function codex() {
  async function command(args) {
    const child = start(args);
    const exit = once(child, 'close');
    let output = '';
    for await (const chunk of child.stdout) output += chunk;
    if ((await exit)[0] !== 0) throw new Error('Codex failed: ' + args[0]);
    return output;
  }
  const version = parseCodexVersion(await command(['--version']));
  await command([...SCHEMA_GENERATOR_ARGS, cwd]);
  return { version, surface: distillAppServerSchema(cwd, version) };
}

try {
  const result = await ({ grok: acp, copilot: acp, antigravity: acp, claude, opencode, codex })[tool]();
  if (!result.version) throw new Error('Missing CLI version');
  process.send(result);
} catch (error) { process.send({ error: error.message }); }
