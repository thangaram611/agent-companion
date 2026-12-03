import './sandbox-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
for (const trigger of ['SIGINT', 'SIGTERM', 'EOF']) {
  test(`bridge loss: ${trigger} invokes the registered async hook once and waits before exit`, { timeout: 15_000 }, async (t) => {
    const server = new URL('../bridge-server/server.mjs', import.meta.url);
    const preload = `
      import { registerBridgeLossHandler } from ${JSON.stringify(server.href)};
      registerBridgeLossHandler(async () => {
        process.send('loss-start');
        await new Promise(resolve => process.once('message', resolve));
        process.send('loss-finished');
      });
      process.send('ready');
    `;
    const env = { ...process.env };
    delete env.CLAUDE_CODE_SESSION_ID;
    const child = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, fileURLToPath(server)], { env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    const messages = [];
    child.on('message', (msg) => messages.push(msg));
    let stderr = '';
    child.stderr.on('data', (part) => { stderr += part; });
    const exited = once(child, 'exit');
    const nextMessage = () => Promise.race([
      once(child, 'message').then(([message]) => message),
      exited.then(([code, signal]) => { throw new Error(`bridge exited early (${code ?? signal}): ${stderr}`); }),
    ]);
    assert.equal(await nextMessage(), 'ready');
    const started = nextMessage();
    if (trigger === 'EOF') child.stdin.end();
    else child.kill(trigger);
    assert.equal(await started, 'loss-start');
    // Exercise duplicates and the signal/EOF race while cleanup is awaiting.
    child.kill('SIGINT');
    child.kill('SIGTERM');
    child.stdin.end();
    assert.equal(child.exitCode, null);
    child.send('finish');
    const [code, signal] = await exited;
    assert.equal(signal, null);
    assert.equal(code, { SIGINT: 130, SIGTERM: 143, EOF: 0 }[trigger]);
    assert.deepEqual(messages, ['ready', 'loss-start', 'loss-finished']);
  });
}

function startup(home, job = false) {
  const log = join(home, 'bridge.log');
  const env = { ...process.env, HOME: home, AGENT_BRIDGE_LOG_FILE: log };
  if (job) env.AGENT_COMPANION_JOB = 'fixture';
  else delete env.AGENT_COMPANION_JOB;
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../bridge-server/server.mjs', import.meta.url))], {
    env, encoding: 'utf8', input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } }) + '\n',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^[^\r\n]+\n$/);
  const frame = JSON.parse(result.stdout);
  assert.equal(frame.jsonrpc, '2.0');
  assert.equal(frame.id, 1);
  assert.equal(frame.result.serverInfo.name, 'agent-bridge');
  return readFileSync(log, 'utf8');
}

test('startup installs the launcher, logs once and emits only the MCP reply', () => {
  const home = mkdtempSync(join(homedir(), 'startup-'));
  const log = startup(home);
  const launcher = join(home, '.local/bin/agent-companion');
  const target = fileURLToPath(new URL('../hooks/launch-ui.sh', import.meta.url));
  assert.equal(readFileSync(launcher, 'utf8').split('\n')[2], `exec /bin/bash '${target}' "$@"`);
  assert.equal(log.split('launcher installed').length - 1, 1);
});

test('a companion bridge serves MCP without creating the launcher directory', () => {
  const home = mkdtempSync(join(homedir(), 'companion-'));
  assert.doesNotMatch(startup(home, true), /launcher/);
  assert.equal(existsSync(join(home, '.local')), false);
  assert.match(startup(home), /launcher installed/);
});

test('a launcher write failure is logged and the bridge still answers initialize', () => {
  const home = mkdtempSync(join(homedir(), 'blocked-'));
  writeFileSync(join(home, '.local'), 'blocks the bin directory');
  assert.match(startup(home), /\[WARN\].*launcher.*ENOTDIR/);
});
