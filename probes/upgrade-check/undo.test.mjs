import '../../test/sandbox-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { runUndo } from './undo.mjs';

const undo = ({ tools = 'claude', expect = 'the reason', from = 'fixed' } = {}) =>
  `scenario: one\ntools: ${tools}\nexpect: ${expect}\nundoes: abc1234. What it was like.\n\n` +
  `diff --git a/bridge-server/product.txt b/bridge-server/product.txt\n--- a/bridge-server/product.txt\n+++ b/bridge-server/product.txt\n@@ -1 +1 @@\n-${from}\n+broken\n`;

// A checkout with one scenario and these undo files. After each run no copy may be left.
function checkout(t, undos) {
  const base = mkdtempSync(join(tmpdir(), 'undo-test-')), repo = join(base, 'repo'), tmp = join(base, 'tmp'), before = process.env.TMPDIR;
  t.after(() => {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    rmSync(base, { recursive: true, force: true });
  });
  for (const dir of [tmp, ...['undo', 'scenarios'].map(dir => join(repo, 'probes/upgrade-check', dir)), join(repo, 'bridge-server/node_modules')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(repo, '.gitignore'), 'bridge-server/node_modules\n');
  writeFileSync(join(repo, 'probes/upgrade-check/scenarios/one.mjs'), '');
  writeFileSync(join(repo, 'bridge-server/product.txt'), 'fixed\n');
  for (const [name, text] of Object.entries(undos)) writeFileSync(join(repo, 'probes/upgrade-check/undo', name + '.patch'), text);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  process.env.TMPDIR = tmp;
  return { repo, async run(live, { names = [], signal = new AbortController().signal } = {}) {
    const lines = [];
    const code = await runUndo(names, signal, { repo, live, print: line => lines.push(line) });
    assert.deepEqual(readdirSync(tmp), []);
    return { code, lines };
  } };
}
const ended = (output, code = 1) => async () => ({ code, output });

test('an undo is red when each of its CLIs fails for the expected reason, in a copy of the checkout as it is on disk', async t => {
  const { repo, run } = checkout(t, { two: undo({ tools: 'claude copilot' }) });
  writeFileSync(join(repo, 'deleted.txt'), '');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  rmSync(join(repo, 'deleted.txt'));
  writeFileSync(join(repo, 'new.txt'), 'not added');
  const { code, lines } = await run(async ({ scenario, tools, copy }) => {
    assert.deepEqual([scenario, tools], ['one', ['claude', 'copilot']]);
    assert.equal(readFileSync(join(copy, 'bridge-server/product.txt'), 'utf8'), 'broken\n');
    assert.equal(readFileSync(join(copy, 'new.txt'), 'utf8'), 'not added');
    assert.equal(existsSync(join(copy, 'deleted.txt')), false);
    assert.equal(realpathSync(join(copy, 'bridge-server/node_modules')), realpathSync(join(repo, 'bridge-server/node_modules')));
    // A reason can have more than one line, and it can be a difference from the expected file.
    return { code: 1, output: 'claude one fail 5ms status\nthe reason\n  model request {}\n' +
      'copilot one fail 5ms the result is not the expected one\n  0.result.x: expected 1, got the reason\n  2026-12-31T00:00:00.000Z log\n' };
  });
  assert.equal(code, 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^two red \d+ms one on claude, copilot: the reason$/);
  assert.equal(readFileSync(join(repo, 'bridge-server/product.txt'), 'utf8'), 'fixed\n');
});

for (const [title, text, live, said] of [
  ['a patch that no longer applies', undo({ from: 'changed since' }), () => assert.fail('nothing to play'), /the patch no longer applies: .*\n  error: patch failed: bridge-server\/product\.txt:1/],
  ['a scenario that passed', undo(), ended('claude one pass 5ms\n', 0), /the scenario passed on claude: it does not notice what was undone\n  claude one pass 5ms$/],
  ['a scenario that passed on one of two CLIs', undo({ tools: 'claude grok' }), ended('claude one fail 5ms the reason\ngrok one pass 5ms\n'), /the scenario passed on grok: /],
  ['another reason', undo(), ended('claude one fail 5ms not finished after 90 s\n  2026-12-31T00:00:00.000Z the reason\n'),
    /the scenario failed for another reason than "the reason"\n  claude one fail 5ms not finished after 90 s\n/],
  ['a run without a row', undo(), ended('Error: no scenario\n'), /the run broke, exit 1\n  Error: no scenario$/],
  ['a run that was killed', undo(), ended('claude one fail 5ms the reason\n', null), /the run broke, exit null/],
  ['a run that throws', undo(), async () => { throw new Error('no process'); }, /the run broke: no process$/],
]) test(`the undo fails and says why: ${title}`, async t => {
  const { code, lines } = await checkout(t, { it: text }).run(live);
  assert.equal(code, 1);
  assert.match(lines.join('\n'), new RegExp(/^it fail \d+ms /.source + said.source));
});

test('a scenario without an undo file fails the run of all, and only that one', async t => {
  const { repo, run } = checkout(t, { it: undo() });
  writeFileSync(join(repo, 'probes/upgrade-check/scenarios/two.mjs'), '');
  const red = ended('claude one fail 5ms the reason\n');
  const all = await run(red);
  assert.equal(all.code, 1);
  assert.match(all.lines[0], /^two fail no undo file names this scenario/);
  assert.match(all.lines[1], /^it red /);
  assert.equal((await run(red, { names: ['it'] })).code, 0);
});

test('a header line that is missing stops the command before it plays anything', async t => {
  const { run } = checkout(t, { it: undo().replace(/^expect: .*\n/m, '') });
  await assert.rejects(run(() => assert.fail('nothing to play')), /it\.patch has no line "expect: \.\.\."/);
});

test('an interrupted undo is not red, and the next one is not played', async t => {
  const stop = new AbortController();
  const { code, lines } = await checkout(t, { a: undo(), b: undo() }).run(async () => {
    stop.abort();
    return { code: 1, output: 'claude one fail 5ms the reason\n' };
  }, { signal: stop.signal });
  assert.equal(code, 1);
  assert.match(lines.join('\n'), /^a fail \d+ms interrupted\n  claude one fail 5ms the reason$/);
});

// The live proof needs the real CLIs, so CI cannot run it. It can say that a proof has gone stale.
test('each undo file of this checkout still applies, and every scenario has one', () => {
  const here = import.meta.dirname, repo = join(here, '../..');
  const undos = readdirSync(join(here, 'undo')).map(file => [basename(file, '.patch'), join(here, 'undo', file)]);
  for (const [name, file] of undos) {
    const { status, stderr } = spawnSync('git', ['apply', '--check', file], { cwd: repo, encoding: 'utf8' });
    assert.equal(status, 0, `the code that ${name} undoes has changed: refresh the patch and prove it again with --undo ${name}\n${stderr}`);
  }
  const proven = new Set(undos.map(([, file]) => /^scenario: (.+)$/m.exec(readFileSync(file, 'utf8'))?.[1]));
  const unproven = readdirSync(join(here, 'scenarios')).map(file => basename(file, '.mjs')).filter(scenario => !proven.has(scenario));
  assert.deepEqual(unproven, [], 'no undo file names these scenarios, so nothing shows that they can fail');
});
