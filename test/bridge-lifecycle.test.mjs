import './sandbox-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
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

const REPO = fileURLToPath(new URL('..', import.meta.url));

function startup(home, job = false, extraEnv = {}, nodeArgs = [join(REPO, 'bridge-server/server.mjs')]) {
  const log = join(home, 'bridge.log');
  const env = { ...process.env, HOME: home, AGENT_BRIDGE_LOG_FILE: log, ...extraEnv };
  if (job) env.AGENT_COMPANION_JOB = 'fixture';
  else delete env.AGENT_COMPANION_JOB;
  const result = spawnSync(process.execPath, nodeArgs, {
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

test('two hosts sharing an install that has its own packages write one launcher, once', () => {
  const home = mkdtempSync(join(homedir(), 'shared-'));
  const launcher = join(home, '.local/bin/agent-companion');
  startup(home, false, { AGENT_COMPANION_HOST: 'claude' });
  const first = readFileSync(launcher, 'utf8');
  assert.equal(first.trimEnd().split('\n').length, 3);
  const copilotHome = join(home, '.copilot'); // hooks/launch-agent-bridge.sh exports PLUGIN_DATA for Copilot
  const log = startup(home, false, { AGENT_COMPANION_HOST: 'copilot', COPILOT_HOME: copilotHome, PLUGIN_DATA: join(copilotHome, 'agent-companion/deps') });
  assert.equal(readFileSync(launcher, 'utf8'), first);
  assert.doesNotMatch(log, /launcher updated/);
});

test("a bridge started from a copy without packages names its host's packages folder on the launcher", () => {
  const home = realpathSync(mkdtempSync(join(homedir(), 'copy-'))); // the bridge names its own real path
  const root = join(home, "plugin's copy");
  for (const dir of ['bridge-server', 'lib', 'hooks', 'scripts']) {
    cpSync(join(REPO, dir), join(root, dir), { recursive: true, filter: source => !source.endsWith('/node_modules') });
  }
  // Copilot keeps a plugin copy's packages in its own folder; the preload resolves them from there.
  const data = join(home, '.copilot/agent-companion/deps');
  mkdirSync(join(data, 'bridge-server'), { recursive: true });
  symlinkSync(realpathSync(join(REPO, 'bridge-server/node_modules')), join(data, 'bridge-server/node_modules'));
  startup(home, false, { AGENT_COMPANION_HOST: 'copilot', COPILOT_HOME: join(home, '.copilot'), PLUGIN_DATA: data },
    ['--import', join(root, 'hooks/launch-agent-bridge.mjs'), join(root, 'bridge-server/server.mjs')]);
  assert.deepEqual(readFileSync(join(home, '.local/bin/agent-companion'), 'utf8').split('\n').slice(2, 4), [
    `export AGENT_COMPANION_UI_PLUGIN_DATA='${data}'`,
    `exec /bin/bash '${root.replace("'", "'\\''")}/hooks/launch-ui.sh' "$@"`,
  ]);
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
