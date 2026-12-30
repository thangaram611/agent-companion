// Hand-run only. Adapters are imported after moving the process into the probe home.
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ProcessSupervisor, readProcessTable } from '../../bridge-server/controller/process-supervisor.mjs';
import { bounded, systemClock } from '../../bridge-server/controller/clock.mjs';
import { configureGrokFixture, finalText, firstPrompt, followUp, scriptedProvider } from './provider.mjs';

const check = (ok, message) => { if (!ok) throw new Error(message); };
const scenarios = tool => ['command', 'cold-follow-up', 'interrupt', ...(tool === 'opencode' ? ['http-500', 'automations'] : tool === 'grok' ? ['background'] : [])];

async function adapterFactory(tool, env, url) {
  if (tool === 'codex') {
    mkdirSync(env.CODEX_HOME, { recursive: true });
    writeFileSync(join(env.CODEX_HOME, 'config.toml'),
      `model = "fixture"\nmodel_provider = "fixture"\n[model_providers.fixture]\nname = "Fixture"\nbase_url = "${url}/v1"\nwire_api = "responses"\n`);
    const { CodexAdapter } = await import('../../bridge-server/adapters/codex.mjs');
    return () => new CodexAdapter({ env });
  }
  if (tool === 'grok' || tool === 'copilot') {
    if (tool === 'grok') configureGrokFixture(env, url);
    const { acpProvider } = await import('../../bridge-server/adapters/acp.mjs');
    return acpProvider(tool, { env }).create;
  }
  if (tool === 'claude') {
    const { ClaudeAdapter } = await import('../../bridge-server/adapters/claude.mjs');
    return () => new ClaudeAdapter({ env });
  }
  mkdirSync(dirname(env.OPENCODE_DB), { recursive: true });
  const config = join(env.XDG_CONFIG_HOME, 'opencode');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'opencode.json'), JSON.stringify({
    enabled_providers: ['fixture'], model: 'fixture/fixture', small_model: 'fixture/fixture',
    provider: { fixture: { npm: '@ai-sdk/openai-compatible', name: 'Fixture', options: { baseURL: url + '/v1', apiKey: 'fixture' },
      models: { fixture: { name: 'Fixture' } } } },
  }));
  const { opencodeProvider } = await import('../../bridge-server/adapters/opencode.mjs');
  return opencodeProvider({ env }).create;
}

// Tee the very stream consumed by observe(), before its session-id filter.
// A second /event subscription would have different start and end boundaries.
function tapEvents(adapter, seen, retry) {
  const stream = adapter.stream;
  stream.setEncoding('utf8');
  const chunks = stream[Symbol.asyncIterator]();
  stream[Symbol.asyncIterator] = async function* () {
    let pending = '';
    for await (const chunk of chunks) {
      pending += chunk;
      const frames = pending.split(/\r?\n\r?\n/);
      pending = frames.pop();
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
        if (!data.trim()) continue;
        const event = JSON.parse(data);
        seen.add(event.type);
        if (event.type === 'session.retry.scheduled' && event.data?.sessionID === adapter.sessionId) retry.resolve();
      }
      yield chunk;
    }
  };
}

async function savedTranscript(request) {
  const { locateTranscript, readTranscript } = await import('../../lib/transcripts.mjs');
  const locator = locateTranscript(request);
  return locator && readTranscript(locator);
}

function transcriptFailure(saved) {
  if (!saved) return 'missing saved transcript';
  if (!saved.format.recognized) return 'unrecognized transcript: ' + saved.format.detail;
  if (!saved.items.some(i => i.kind === 'command' && i.exitCode === 0 && i.output.includes('fixture-ok'))) {
    return 'missing successful fixture-ok command in saved transcript';
  }
}

export async function runScenarios({ tool, env, cwd, create, supervise = () => new ProcessSupervisor(),
  transcript = savedTranscript, overdueMs = 3000, signal, wire, print }) {
  let historyId, failed = false, cleanupFailed = false;
  for (const name of scenarios(tool)) {
    const start = performance.now();
    if (cleanupFailed || signal.aborted) {
      print(`${tool} ${name} fail 0ms ${cleanupFailed ? 'previous cleanup unverified' : 'probe interrupted'}`);
      failed = true;
      continue;
    }
    const seen = new Set();
    const adapter = create(), supervisor = supervise();
    const shellInterrupt = tool === 'grok' && name === 'interrupt';
    const held = Promise.withResolvers(), retry = Promise.withResolvers();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    let backgroundResult = false, called = false, output = false, replayed = false, failure, lastRequest;
    wire.observe = request => {
      lastRequest = { path: request.path, model: request.model, tools: request.tools };
      if (request.call && !called) replayed = request.replayed;
      called ||= Boolean(request.call);
      output ||= request.output;
      if (name === 'background') {
        backgroundResult ||= request.backgroundResult;
        return 'background';
      }
      if (shellInterrupt) return 'cancel';
      if (request.call && (name === 'interrupt' || name === 'http-500')) {
        held.resolve();
        return name === 'interrupt' ? 'hold' : 'error';
      }
    };
    async function turn() {
      deadline.throwIfAborted();
      const resume = name === 'cold-follow-up';
      check(!resume || historyId, 'no saved history');
      // The static upgrade check owns schema generation. Run the native turn here.
      const job = { env, cwd, supervisor, historyId: resume ? historyId : undefined, checkContract: false,
        model: tool === 'opencode' ? 'fixture/fixture' : env?.COPILOT_MODEL };
      await adapter.start(job);
      deadline.throwIfAborted();
      const history = await adapter.openHistory(job);
      check(history.historyId && (!resume || history.historyId === historyId), 'history identity mismatch');
      if (name === 'command') historyId = history.historyId;
      deadline.throwIfAborted();
      if (name === 'automations') {
        // Saved like the owner's own, due in a second, with no other server to
        // run it. An unguarded job's server runs it on time.
        const path = '/experimental/automation';
        const { id } = (await adapter._request(path, { method: 'POST', body: { sessionID: history.historyId, name: 'fixture',
          trigger: { type: 'at', at: 'in 1 second' }, action: { type: 'prompt', prompt: firstPrompt } } })).data.data;
        await delay(overdueMs, undefined, { signal: deadline });
        const automation = (await adapter._request(path + '/' + id)).data.data;
        check(automation.status === 'active' && automation.runCount === 0, "the job's server ran a saved automation");
        return;
      }
      await adapter.deliver({ text: resume ? followUp : firstPrompt });
      deadline.throwIfAborted();
      if (tool === 'opencode') tapEvents(adapter, seen, retry);
      const terminal = adapter.observe({ onProgress(progress) {
        if (shellInterrupt && progress.activeCommand === 'sleep 15') held.resolve();
      } });
      if (name === 'interrupt' || name === 'http-500') {
        const first = await Promise.race([held.promise.then(() => 'requested'), terminal]);
        check(first === 'requested', 'turn ended before provider request');
        if (name === 'http-500') {
          // A retry schedule proves the client saw the 500. Stop at that event
          // rather than waiting for an upgraded CLI's retry budget to expire.
          const result = await Promise.race([terminal, retry.promise.then(() => null)]);
          if (result) { check(result.outcome === 'failed', 'expected failed turn after HTTP 500'); return; }
        }
        deadline.throwIfAborted();
        await adapter.interrupt(tool === 'opencode' ? { drain: true } : undefined);
        check(['interrupted', 'cancelled'].includes((await terminal).outcome), 'missing interrupt outcome');
        return;
      }
      const result = await terminal;
      if (name === 'background') {
        check(backgroundResult, 'missing background shell tool result');
        check(result.outcome === 'completed' && result.text === 'interim-answer\n\n' + finalText, 'missing parent wake answer');
        // Each scripted call reports 18 tokens. Two answer the prompt; more means the wake was counted.
        check(result.usage?.total_tokens > 36, 'missing wake usage');
        return;
      }
      check(result.outcome === 'completed' && result.text?.trim() === finalText, 'missing completed final answer');
      check(called && output, 'missing shell call or fixture-ok in its tool result');
      check(!resume || replayed, 'first resumed request lacks the earlier user turn and answer');
      check(result.usage?.total_tokens > 0, 'missing turn usage');
      if (name !== 'command') return;
      // The native save can trail the answer. Keep the latest reason for the deadline.
      const request = { companion: tool, historyId, nativeRefs: result.nativeRefs, env };
      for (;;) {
        failure = transcriptFailure(await transcript(request));
        if (!failure) return;
        await delay(100, undefined, { signal: deadline });
      }
    }
    try {
      await Promise.race([turn(), once(deadline, 'abort').then(() => deadline.throwIfAborted())]);
    } catch (error) {
      if (!deadline.aborted || !failure) failure = error.code && typeof error.code === 'string' ? error.code : error.message;
    } finally {
      wire.observe = undefined;
      try {
        await bounded(systemClock, () => adapter.close(), 2000, 'adapter close timed out');
        const child = supervisor.child;
        // Give stdio CLIs time to flush the history the next job will open.
        if (name === 'command' && tool !== 'opencode' && child?.exitCode === null && child.signalCode === null) {
          await once(child, 'exit', { signal: AbortSignal.timeout(1500) }).catch(error => {
            if (error.name !== 'AbortError') throw error;
          });
        }
      }
      catch (error) { failure = error.code && typeof error.code === 'string' ? error.code : error.message; }
      const stopped = await supervisor.terminate({ graceMs: 150 });
      cleanupFailed = !stopped.gone;
      if (cleanupFailed) failure = 'process tree cleanup unverified';
    }
    const ms = Math.round(performance.now() - start);
    print(`${tool} ${name} ${failure ? 'fail' : 'pass'} ${ms}ms` + (failure ? ' ' + failure : '') +
      (failure && tool === 'opencode' ? ' events=' + [...seen].sort().join(',') : '') +
      (failure && lastRequest ? ' request=' + JSON.stringify(lastRequest) : ''));
    failed ||= Boolean(failure);
  }
  return Number(failed);
}

export async function runLive(selected, inHome, signal, print = console.log) {
  let failed = 0;
  for (const tool of selected) {
    if (signal.aborted) return 1;
    const start = performance.now();
    const wire = {};
    const server = scriptedProvider([], request => wire.observe?.(request));
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const url = 'http://127.0.0.1:' + server.address().port;
      await inHome(tool, url, async ({ env, cwd }) => {
        const previous = process.env;
        process.env = env;
        try {
          // If the supervisor cannot census, it cannot verify a tree it spawns.
          try { await readProcessTable(); }
          catch (error) { throw new Error('supervisor ps: ' + error.message); }
          const create = await adapterFactory(tool, env, url);
          if (await runScenarios({ tool, env, cwd, create, signal, wire, print })) failed = 1;
        } finally { process.env = previous; }
      });
    } catch (error) {
      failed = 1;
      for (const name of scenarios(tool)) print(`${tool} ${name} fail ${Math.round(performance.now() - start)}ms ${error.message}`);
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
  return failed || Number(signal.aborted);
}
