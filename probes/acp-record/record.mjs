// Hand-run only. Importing this file performs no IO and starts no runtime.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { configureGrokFixture, noticesProvider, scriptedProvider } from '../upgrade-check/provider.mjs';
import { createScrubber } from './scrub.mjs';

export const SCENARIOS = ['turn-command', 'effort', 'cancel', 'signed-out'];
export const COPILOT_SCENARIOS = [...SCENARIOS, 'steer', 'notices'];
export const GROK_SCENARIOS = [...SCENARIOS, 'background', 'subagent', 'monitor'];
const prompts = {
  background: 'Start the background shell fixture and report when it finishes.',
  subagent: 'Start a background subagent and report when it finishes.',
  monitor: 'Monitor the shell fixture and report the match and the exit.',
  'turn-command': 'Run the shell command `echo fixture-ok` and reply with its output.',
  steer: 'Run the shell command `sleep 5; echo fixture-ok` once and reply with its output.',
  notices: 'Create the fixture file, ask a subagent, then reply.',
  effort: 'Reply with just the word ready.',
  cancel: 'Write a detailed, numbered explanation of every integer from 1 to 10000. Do not summarize or stop early.',
};

const byokKeys = ['COPILOT_PROVIDER_BASE_URL', 'COPILOT_PROVIDER_TYPE', 'COPILOT_MODEL', 'COPILOT_OFFLINE'];
const readRows = path => readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse);
const requireThat = (condition, message) => { if (!condition) throw new Error(message); };

// The same real adapter calls are used by recording and fixture acceptance tests.
export async function exerciseScenario(adapter, { scenario, cwd, env, supervisor, model = env.COPILOT_MODEL }) {
  const effort = scenario === 'effort' ? 'low' : undefined;
  await adapter.start({ cwd, env, supervisor, model, effort });
  let history;
  try { history = await adapter.openHistory({ effort }); }
  catch (err) {
    if (scenario !== 'signed-out' || err.code !== 'AUTH_REQUIRED') throw err;
    return { error: err.code };
  }
  requireThat(scenario !== 'signed-out', 'signed-out: session/new unexpectedly succeeded');
  if (effort) requireThat(history.effectiveEffort === effort, 'effort: low was not confirmed');
  let acted;
  const act = { cancel: () => adapter.interrupt(),
    steer: () => adapter.steer({ text: 'Also put the word PINEAPPLE in your final reply.' }) }[scenario];
  if (act) {
    const notify = adapter.connection._onNotification.bind(adapter.connection);
    adapter.connection._onNotification = frame => {
      notify(frame);
      // Mid-turn: once the model streams. Copilot 1.0.113 stops at once, so a
      // cancel on its first update (session_info_update) lands before any tokens.
      if (!acted && frame.method === 'session/update' && frame.params?.sessionId === history.historyId
        && (adapter.descriptor.id === 'grok' || scenario === 'steer' ? frame.params.update?.sessionUpdate === 'tool_call'
          : ['agent_thought_chunk', 'agent_message_chunk'].includes(frame.params?.update?.sessionUpdate))) {
        acted = act();
        acted.catch(() => {});
      }
    };
  }
  await adapter.deliver({ text: prompts[scenario] });
  const result = await adapter.observe({ onProgress() {} });
  const steered = await acted;
  requireThat(result.outcome === (scenario === 'cancel' ? 'interrupted' : 'completed'), `${scenario}: unexpected adapter outcome ${result.outcome}`);
  if (scenario === 'effort') requireThat(result.text.trim(), 'effort: missing reply text');
  return { history, result, steered };
}

function validateCapture(scenario, rows, observed) {
  const client = method => rows.filter(row => row.dir === 'client' && row.frame.method === method).map(row => row.frame);
  const answer = request => rows.find(row => row.dir === 'agent' && !row.frame.method && row.frame.id === request?.id)?.frame;
  requireThat(client('initialize').length === 1 && client('session/new').length === 1, `${scenario}: expected one fresh session`);
  if (scenario === 'signed-out') {
    requireThat(observed.error === 'AUTH_REQUIRED' && answer(client('session/new')[0])?.error?.code === -32000
      && client('session/prompt').length === 0, 'signed-out: expected session/new -32000 and AUTH_REQUIRED');
    return;
  }
  requireThat(client('session/prompt').length === 1, `${scenario}: expected one prompt`);
  const prompt = answer(client('session/prompt')[0])?.result;
  requireThat(prompt?.stopReason === (scenario === 'cancel' ? 'cancelled' : 'end_turn'), `${scenario}: unexpected prompt stop reason`);
  if (scenario === 'cancel') {
    const firstUpdate = rows.findIndex(row => row.dir === 'agent' && row.frame.method === 'session/update');
    const cancel = rows.findIndex(row => row.dir === 'client' && row.frame.method === 'session/cancel');
    requireThat(firstUpdate >= 0 && cancel > firstUpdate && client('session/cancel').length === 1, 'cancel: expected cancellation after a session/update');
  }
  if (scenario === 'effort') {
    const option = answer(client('session/new')[0])?.result?.configOptions?.find(option => option.category === 'thought_level');
    const set = client('session/set_config_option').find(frame => frame.params.configId === option?.id && frame.params.value === 'low');
    requireThat(set && answer(set)?.result?.configOptions?.some(entry => entry.id === option.id && entry.currentValue === 'low'),
      'effort: missing thought_level set/confirmation on the wire');
  }
  if (['background', 'subagent', 'monitor'].includes(scenario)) {
    // Session ids are scrubbed; use the parent returned on this recorded wire.
    const parent = answer(client('session/new')[0]).result.sessionId;
    const updates = method => rows.filter(row => row.dir === 'agent' && row.frame.method === method && row.frame.params.sessionId === parent)
      .map(row => row.frame.params.update);
    const notices = updates('_x.ai/session_notification');
    const monitor = scenario === 'monitor';
    if (scenario === 'subagent') {
      const child = notices.find(u => u.sessionUpdate === 'subagent_spawned')?.subagent_id;
      requireThat(child && notices.some(u => u.sessionUpdate === 'subagent_finished' && u.subagent_id === child),
        'subagent: missing matching spawn and finish');
    } else {
      const task = updates('_x.ai/task_backgrounded')[0];
      requireThat(task?.task_id && updates('_x.ai/task_completed').some(u => u.task_snapshot.task_id === task.task_id),
        `${scenario}: missing matching task start and completion`);
      if (monitor) requireThat(task.monitor_description && updates('_x.ai/monitor_event').some(u => u.task_id === task.task_id),
        'monitor: missing description or matching event');
    }
    const prefix = scenario === 'subagent' ? 'subagent-completed-' : 'task-completed-';
    const wakes = notices.filter(u => u.sessionUpdate === 'turn_completed' && u.prompt_id.startsWith(prefix));
    const count = monitor ? 2 : 1;
    requireThat(wakes.length === count && observed.result.usage?.input_tokens > prompt._meta.usage.inputTokens
      && observed.result.text === 'interim-answer' + '\n\nfixture-done'.repeat(count),
      `${scenario}: missing parent wake completion, wake usage or extended answer`);
  }
  if (scenario === 'steer') {
    requireThat(answer(client('_session/steering')[0])?.result?.outcome === 'injected' && observed.steered.accepted
      && /fixture-ok[^]*PINEAPPLE/.test(observed.result.text), 'steer: expected injected and one answer to both messages');
  }
  if (scenario === 'notices') {
    const said = rows.map(row => row.frame.params?.update).filter(update => update?.sessionUpdate === 'agent_message_chunk')
      .map(({ messageId, content, _meta }) => [_meta?.['github.com/copilot']?.agentId ? 'subagent' : messageId ? 'model' : 'copilot', content.text]);
    const copilot = said.filter(([from]) => from === 'copilot').map(([, text]) => text);
    requireThat(copilot.length === 3 && copilot.filter(text => /^Info: .* Retrying\.\.\.$/.test(text)).length === 2 && copilot.includes('Info: /fixture/cwd/a.txt')
      && said.some(([from]) => from === 'subagent') && said.some(([from, text]) => from === 'model' && text === 'Half an ans'),
      'notices: expected two retries, a created file, a subagent and a reply cut off');
  }
  if (scenario === 'turn-command') {
    const updates = rows.filter(row => row.dir === 'agent' && row.frame.method === 'session/update').map(row => row.frame.params?.update);
    const command = updates.find(update => update?.sessionUpdate === 'tool_call' && (update.kind === 'execute' || update.title === 'run_terminal_command')
      && JSON.stringify(update.rawInput ?? null).includes('echo fixture-ok'));
    requireThat(command && updates.some(update => update?.toolCallId === command.toolCallId && update.status === 'completed'
      && JSON.stringify(update.rawOutput ?? update.content ?? '').includes('fixture-ok'))
      && observed.result.text.includes('fixture-ok'), 'turn-command: missing completed echo fixture-ok tool/output/reply');
  }
}

async function bounded(work, ms, signal) {
  let timer, abort;
  try {
    signal?.throwIfAborted();
    return await Promise.race([work(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('ACP recording timed out')), ms);
      abort = () => reject(new Error('ACP recording interrupted'));
      signal?.addEventListener('abort', abort, { once: true });
    })]);
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}

function resolveBinary(env, descriptor) {
  const binary = env[descriptor.binaryEnv] || descriptor.binaryNames[0];
  const candidates = binary.includes('/') ? [resolve(binary)] : env.PATH.split(delimiter).map(dir => resolve(dir, binary));
  const found = candidates.find(file => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } });
  requireThat(found, `Install ${descriptor.displayName} or set ${descriptor.binaryEnv} to its executable`);
  return found;
}

function scrubPaths(pairs) {
  // macOS /var and /private/var aliases can both appear on the wire.
  return pairs.flatMap(([path, placeholder]) => {
    const canonical = realpathSync(path);
    return [...new Set([path, canonical])].map(from => [from, placeholder]);
  });
}

export async function recordAcp({ companion = 'copilot', selected = companion === 'grok' ? GROK_SCENARIOS : COPILOT_SCENARIOS,
  outputDir = fileURLToPath(new URL(`../../test/fixtures/acp/${companion}`, import.meta.url)), source = process.env,
  timeoutMs = 180_000, signal, report = console.log } = {}, { check, createSupervisor } = {}) {
  requireThat(['copilot', 'grok'].includes(companion), 'Expected copilot or grok');
  const grok = companion === 'grok', scenarios = grok ? GROK_SCENARIOS : COPILOT_SCENARIOS;
  requireThat(selected.length && selected.every(scenario => scenarios.includes(scenario)), `Scenarios: ${scenarios.join(', ')}`);
  const operator = userInfo();
  const forbidden = [...new Set([operator.username, operator.homedir, source.HOME].filter(Boolean))];
  const temp = tmpdir();
  const root = mkdtempSync(join(temp, 'acp-record-'));
  const previousEnv = process.env;
  // BASE_DIR binds on import. Bootstrap before even importing the shared
  // harness, then keep every runtime module on this disposable state root.
  process.env = { PATH: source.PATH, HOME: join(root, 'home'), AGENT_COMPANION_HOME: join(root, 'state'),
    AGENT_RUNTIME_DIR: join(root, 'runtime'), AGENT_COMPANION_HOST: 'codex',
    ...(source.NODE_TEST_CONTEXT ? { NODE_TEST_CONTEXT: source.NODE_TEST_CONTEXT } : {}) };
  const saved = [];
  let provider;
  try {
    const { companionEnv, isolatedEnv, checkOllama } = await import('../free-backends/run.mjs');
    if (!grok && selected.some(scenario => scenario !== 'notices')) await (check || checkOllama)({ signal });
    const { AcpAdapter } = await import('../../bridge-server/adapters/acp.mjs');
    const { ProcessSupervisor } = await import('../../bridge-server/controller/process-supervisor.mjs');
    const { getCompanionById } = await import('../../lib/companion-registry.mjs');
    const descriptor = getCompanionById(companion);
    for (const scenario of selected) {
      signal?.throwIfAborted();
      const scenarioRoot = join(root, scenario);
      const cwd = join(scenarioRoot, 'work');
      let url = 'http://127.0.0.1:11434';
      if (grok || scenario === 'notices') {
        provider = grok ? scriptedProvider([], () => scenario) : noticesProvider(join(cwd, 'a.txt'));
        provider.listen(0, '127.0.0.1');
        await once(provider, 'listening');
        url = 'http://127.0.0.1:' + provider.address().port;
      }
      const env = (grok ? isolatedEnv : companionEnv)({ root: scenarioRoot, companion, proxyUrl: url, source });
      if (grok) configureGrokFixture(env, url, scenario !== 'signed-out');
      else if (provider) env.COPILOT_MODEL = 'fixture';
      if (scenario === 'signed-out') for (const key of byokKeys) delete env[key];
      env.AGENT_RUNTIME_DIR = join(scenarioRoot, 'runtime');
      process.env.TMPDIR = env.TMPDIR; // Includes the adapter's private OTEL scratch directory.
      for (const dir of [cwd, env.HOME, env.TMPDIR, env.CODEX_HOME, env.CLAUDE_CONFIG_DIR, env.COPILOT_HOME,
        env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_STATE_HOME, env.XDG_CACHE_HOME, env.AGENT_COMPANION_HOME, env.AGENT_RUNTIME_DIR]) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      const binary = resolveBinary(env, descriptor);
      let version;
      try { version = execFileSync(binary, ['--version'], { cwd, env, encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/)[0]; }
      catch { throw new Error(`${descriptor.displayName} --version failed`); }
      requireThat(version, `${descriptor.displayName} --version returned no first line`);
      const model = grok && scenario !== 'signed-out' ? 'fixture' : env.COPILOT_MODEL;
      const header = { fixture: 'acp-replay', companion, version, recordedAt: new Date().toISOString(), scenario, model: model ?? null };
      const capture = join(scenarioRoot, 'capture.jsonl');
      const paths = scrubPaths([[binary, '/fixture/bin/' + companion], [env.HOME, '/fixture/home'], [cwd, '/fixture/cwd'],
        [env.TMPDIR, '/fixture/tmp'], [root, '/fixture/root'], [temp, '/fixture/tmp']]);
      // The absolute interpreter avoids depending on the operator's node shim.
      env[descriptor.binaryEnv] = join(scenarioRoot, 'tee.mjs');
      writeFileSync(env[descriptor.binaryEnv], `#!${process.execPath}\nimport ${JSON.stringify(new URL('./tee.mjs', import.meta.url).href)};\n`, { mode: 0o700 });
      env._ACP_RECORD = JSON.stringify({ binary, capture, header, paths, forbidden });
      const supervisor = createSupervisor ? createSupervisor({ scenario, env }) : new ProcessSupervisor();
      const adapter = new AcpAdapter(descriptor, { env, log() {} });
      let observed;
      try {
        observed = await bounded(() => exerciseScenario(adapter, { scenario, cwd, env, supervisor, model }), timeoutMs, signal);
      } finally {
        const child = supervisor.child;
        const exited = child && child.exitCode === null && child.signalCode === null ? once(child, 'exit') : Promise.resolve();
        await adapter.close();
        try { await bounded(() => exited, 3000); }
        finally {
          const stopped = await supervisor.terminate({ graceMs: 100 });
          requireThat(stopped.gone, `${scenario}: process cleanup unverified`);
        }
      }
      requireThat(supervisor.child?.exitCode === 0, `${scenario}: tee failed; no fixture saved`);
      const [capturedHeader, ...rows] = readRows(capture);
      validateCapture(scenario, rows, observed);
      // Recheck the complete capture (including the provenance header) before
      // publishing. A refused re-record leaves the previous fixture untouched.
      createScrubber({ forbidden })([capturedHeader, ...rows]);
      mkdirSync(outputDir, { recursive: true });
      const destination = join(outputDir, `${scenario}.jsonl`);
      const staging = join(outputDir, `.${scenario}.${process.pid}.tmp`);
      try {
        writeFileSync(staging, readFileSync(capture), { mode: 0o600, flag: 'wx' });
        renameSync(staging, destination);
      } finally { rmSync(staging, { force: true }); }
      saved.push({ path: destination, ...observed });
      report(`Recorded ${scenario}`);
      if (provider) { provider.closeAllConnections(); provider.close(); provider = null; }
    }
    return saved;
  } finally {
    if (provider) { provider.closeAllConnections(); provider.close(); }
    process.env = previousEnv;
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  try {
    const args = process.argv.slice(2);
    const companion = args[0] === 'grok' || args[0] === 'copilot' ? args.shift() : 'copilot';
    if (args.includes('--help')) console.log(`node probes/acp-record/record.mjs [copilot|grok] [scenario ...]\nOmit scenarios to record all. Copilot uses local Ollama, except notices. Grok and notices use a scripted loopback provider.`);
    else await recordAcp({ companion, selected: args.length ? args : undefined, signal: abort.signal });
  } catch (err) {
    // Native exceptions can contain paths or credentials. Only scrubbed errors
    // reach the terminal; raw wire/error objects are never serialized to files.
    try { console.error(createScrubber({ forbidden: [userInfo().username, userInfo().homedir] })(err.message)); }
    catch { console.error('ACP recording failed; no fixture saved for the failing scenario.'); }
    process.exitCode = 1;
  } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
}
