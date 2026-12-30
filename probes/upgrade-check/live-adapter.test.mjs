import '../../test/sandbox-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { followUp, finalText } from './provider.mjs';
import { runScenarios } from './live-adapter.mjs';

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
  const result = spawnSync(process.execPath, [join(import.meta.dirname, 'run.mjs'), '--live-adapter', 'claude'], {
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
