import '../test/sandbox-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readTranscript } from './transcripts.mjs';
import { selectTurnItems, summarizeWork } from './work-summary.mjs';
import { jobs, saved, sweep } from '../test/copilot-follow-up.mjs';
import { failedEdits, recordings } from '../test/failed-edits.mjs';
const root = new URL('../test/fixtures/transcripts/', import.meta.url);
const unavailable = { available: false, reason: 'not_git_worktree' };
function fixture(t, companion) {
  const dir = mkdtempSync(join(tmpdir(), 'summary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'transcript');
  if (companion === 'opencode') {
    const db = new DatabaseSync(path);
    db.exec(readFileSync(new URL('opencode/opencode.sql', root), 'utf8')); db.close();
  } else {
    const folder = new URL(`${companion}/`, root);
    writeFileSync(path, readdirSync(folder).filter(n => n.startsWith(companion === 'copilot' ? 'failure' : 'transcript')).sort().map(n => readFileSync(new URL(n, folder), 'utf8')).join(''));
  }
  return { companion, path, kind: companion === 'opencode' ? 'sqlite' : 'jsonl', sessionId: companion === 'opencode' ? 'ses_e229ce437ffeBST2EZW9xCg9Wa' : companion };
}
for (const companion of ['codex', 'claude', 'opencode', 'copilot']) test(`${companion}: fixture summary and turn isolation`, t => {
  const locator = fixture(t, companion), transcript = readTranscript(locator);
  const first = transcript.items.find(i => i.kind === 'user');
  const items = selectTurnItems(transcript.items, { companion, nativeTurnId: first.turnId, startedAt: Date.parse(first.at) });
  const summary = summarizeWork({ locator, transcript, items, worktree: unavailable });
  assert.equal(summary.transcript.recognized, true);
  if (companion === 'copilot') {
    assert.equal(summary.errors[0].type, 'rate_limit');
    assert.match(summary.errors[0].message, /429/);
  } else {
    for (const [command, code] of [['echo FIXTURE-OK', 0], ['ls /nonexistent-fixture-path', 1]]) assert.ok(summary.commands.some(c => (Array.isArray(c.command) ? c.command.includes(command) : c.command === command) && c.exitCode === code));
    assert.equal(summary.edits.filter(e => e.path.endsWith('notes.txt')).length, 1);
    assert.equal(summary.edits.find(e => e.path.endsWith('notes.txt')).change, 'add');
    assert.deepEqual(summary.errors, []);
    const next = transcript.items.find(i => i.kind === 'user' && /AGAIN/.test(i.text));
    assert.ok(next);
    const followup = summarizeWork({ locator, transcript, items: selectTurnItems(transcript.items, { companion, nativeTurnId: next.turnId }), worktree: unavailable });
    assert.deepEqual(followup.commands, []);
    assert.deepEqual(followup.edits, []);
    assert.deepEqual(selectTurnItems(transcript.items, { companion, nativeTurnId: null }), []);
  }
});
test('Antigravity, Grok and Copilot select by creation time; summaries bound lists and text', () => {
  const items = [{ at: '2026-11-15T00:00:00Z' }, { at: '2026-11-15T00:00:01Z' }, { at: null }];
  for (const companion of ['antigravity', 'grok', 'copilot']) assert.deepEqual(selectTurnItems(items, { companion, startedAt: Date.parse('2026-11-15T00:00:01Z') }), [items[1]]);
  const summary = summarizeWork({ items: Array.from({ length: 60 }, (_, i) => [
    { kind: 'command', command: 'x'.repeat(3000), exitCode: 0, status: 'completed' },
    { kind: 'edit', paths: [{ path: `${i}.txt`, change: 'add' }] },
    { kind: 'error', error: { type: 'test', message: 'x'.repeat(3000) } },
  ]).flat(), worktree: { available: true, files: Array.from({ length: 60 }, (_, i) => ({ path: `${i}` })) } });
  assert.equal(summary.commands.length, 20); assert.equal(summary.commandsOmitted, 40);
  assert.equal(summary.edits.length, 50); assert.equal(summary.editsOmitted, 10);
  assert.equal(summary.worktree.files.length, 50); assert.equal(summary.worktree.filesOmitted, 10);
  assert.ok(summary.errors.length <= 20); assert.ok(summary.errors[0].message.length <= 500);
  assert.ok(summary.commands[0].command.length <= 200);
  assert.match(summary.worktree.note, /any writer/); assert.match(summary.worktree.note, /excludes ignored files/);
});

// Measured 2026-12-02: Codex wrote three images through base64 heredocs and its
// result carried about 40 KB of base64 in the summary's commands.
test('a summary shows what each command ran, not what it carried', () => {
  const heredoc = "base64 -D > hero.png <<'EOF'\n" + 'A'.repeat(100_000);
  const shell = { kind: 'command', command: ['/bin/zsh', '-lc', heredoc], exitCode: 0, status: 'completed' };
  const longArgv = { kind: 'command', command: Array.from({ length: 40 }, () => 'B'.repeat(5000)), exitCode: 0, status: 'completed' };
  const { commands } = summarizeWork({ items: [longArgv, ...Array.from({ length: 30 }, () => shell)] });
  assert.ok(JSON.stringify(commands).length < 8000, `commands took ${JSON.stringify(commands).length} bytes`);
  assert.deepEqual(commands[1].command.slice(0, 2), ['/bin/zsh', '-lc']);
  assert.match(commands[1].command[2], /^base64 -D > hero\.png <<'EOF'\nA+…$/);
  assert.ok(commands[0].command.join(' ').length <= 220, 'a long argv is bounded as a whole');
  assert.deepEqual(summarizeWork({ items: [{ kind: 'command', command: ['git', 'status'], exitCode: 0 }] }).commands[0].command, ['git', 'status']);
  // A command is a tool argument the model wrote, so any JSON value can arrive (found in review, 2026-12-02).
  const bounded = command => JSON.stringify(summarizeWork({ items: [{ kind: 'command', command, exitCode: 0 }] }).commands[0].command ?? null).length;
  const big = 'A'.repeat(100_000);
  for (const [name, command] of Object.entries({ 'an object part': [{ blob: big }], 'a nested array part': [[big]],
    'empty parts': Array.from({ length: 50_000 }, () => ''), 'an object': { blob: big }, 'a number': 7, nothing: null }))
    assert.ok(bounded(command) < 1000, `${name} took ${bounded(command)} bytes`);
});

test('once a job has ended, items the native store still shows running are reported unfinished', () => {
  const items = [{ kind: 'command', command: 'sleep 30', status: 'running', exitCode: null }, { kind: 'command', command: 'echo ok', status: 'completed', exitCode: 0 }];
  assert.deepEqual(summarizeWork({ items, ended: true }).commands.map(c => c.status), ['unfinished', 'completed']);
  assert.deepEqual(summarizeWork({ items }).commands.map(c => c.status), ['running', 'completed']);
});

test('a refused command carries its refusal reason into the summary', () => {
  const items = [{ kind: 'command', command: 'echo no', status: 'failed', exitCode: null, denied: 'Denied by user (*).' }];
  assert.deepEqual(summarizeWork({ items, ended: true }).commands, [{ command: 'echo no', exitCode: null, status: 'failed', denied: 'Denied by user (*).' }]);
});

for (const companion of ['codex', 'claude']) test(`${companion}: selects every job turn once, excluding earlier session work`, () => {
  const items = ['earlier', 'first', 'joined', 'next'].map(turnId => ({ turnId, kind: 'command', command: turnId, exitCode: 0 }));
  const selected = selectTurnItems(items, { companion, nativeTurnId: 'first',
    nativeTurnIds: companion === 'claude' ? ['first', 'next'] : ['first', 'joined', 'next', 'first'], interventions: [{ id: 'joined' }] });
  assert.deepEqual(summarizeWork({ items: selected }).commands.map(c => c.command), ['first', 'joined', 'next']);
});

test('Antigravity selects the job time window on a resumed trajectory, including its retry errors', t => {
  const dir = mkdtempSync(join(tmpdir(), 'summary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'history.db'), db = new DatabaseSync(path);
  db.exec(readFileSync(new URL('../test/controller/antigravity.sql', import.meta.url), 'utf8')); t.after(() => db.close());
  const locator = { companion: 'antigravity', kind: 'sqlite', path, sessionId: 'native-history' };
  const transcript = readTranscript(locator);
  const items = selectTurnItems(transcript.items, { companion: 'antigravity', startedAt: 1800000013123, finishedAt: 1800000016123 });
  assert.deepEqual(items.map(i => i.kind), ['user', 'error', 'error', 'assistant']);
  assert.deepEqual(summarizeWork({ locator, transcript, items }).errors.map(e => e.type), ['UNAVAILABLE', 'UNAVAILABLE']);
  // An earlier job ended on its second retry; a later prompt followed.
  db.exec('DELETE FROM steps WHERE idx IN (16,18)');
  const resumed = readTranscript(locator).items;
  const previous = selectTurnItems(resumed, { companion: 'antigravity', startedAt: 1800000013123, finishedAt: 1800000016123 });
  assert.equal(previous.at(-1).error.type, 'UNAVAILABLE');
  assert.equal(previous.at(-1).terminal, true);
  const bothTurns = selectTurnItems(resumed, { companion: 'antigravity', startedAt: 1800000013123 });
  assert.ok(bothTurns.every(i => !i.terminal), 'an earlier native turn cannot decide a multi-turn job');
});

test('Copilot selects each job of a resumed session, with its queued message, its own work and its own error', t => {
  const dir = mkdtempSync(join(tmpdir(), 'summary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'events.jsonl');
  writeFileSync(path, saved);
  const { items } = readTranscript({ companion: 'copilot', kind: 'jsonl', path, sessionId: 'saved' });
  const select = (startedAt, finishedAt) => {
    const turn = selectTurnItems(items, { companion: 'copilot', startedAt, finishedAt }), summary = summarizeWork({ items: turn });
    return { said: turn.filter(i => ['user', 'assistant'].includes(i.kind) && i.text).map(i => i.text), commands: summary.commands.map(c => c.command),
      edits: summary.edits.map(e => e.path), errors: summary.errors.map(e => e.message), ended: turn.filter(i => i.terminal).map(i => i.error.message) };
  };
  const refused = ['400 fixture refusal'];
  const [first, second, third] = jobs;
  assert.deepEqual(select(first.startedAt, first.stopDecidedAt), { said: ['BREAK one'], commands: ['echo FIRST-JOB'], edits: ['/tmp/fixture/work/first.txt'], errors: refused, ended: refused });
  assert.deepEqual(select(second.startedAt, second.stopDecidedAt), { said: ['second', 'a good answer'], commands: [], edits: [], errors: [], ended: [] });
  assert.deepEqual(select(third.startedAt, third.stopDecidedAt), { said: ['SLOW third', 'slow answer', 'REFUSE fourth'], commands: [], edits: [], errors: refused, ended: refused });
  assert.deepEqual(select(third.startedAt).said, ['SLOW third', 'slow answer', 'REFUSE fourth'], 'a running job has no end yet');
});

test("Copilot's summary lists what a job's tools changed and how its background commands ended", t => {
  const dir = mkdtempSync(join(tmpdir(), 'summary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'events.jsonl');
  writeFileSync(path, sweep.saved);
  const locator = { companion: 'copilot', kind: 'jsonl', path, sessionId: 'saved' }, transcript = readTranscript(locator);
  const [first, second] = sweep.jobs.map(({ startedAt, stopDecidedAt }) => summarizeWork({ locator, transcript, ended: true,
    items: selectTurnItems(transcript.items, { companion: 'copilot', startedAt, finishedAt: stopDecidedAt }) }));
  assert.deepEqual(first.transcript, { companion: 'copilot', path, version: '1.0.129', recognized: true, unrecognized: 0 });
  assert.deepEqual(first.commands.map(c => [c.command, c.exitCode, c.status]), [['echo oops >&2; exit 3', 3, 'completed'], ['echo child-shell', 0, 'completed'],
    ['sleep 60', null, 'cancelled'], ['sleep 1; exit 5', 5, 'completed'], ['sleep 1; exit 6', 6, 'completed'], ['sleep 8; exit 7', 7, 'completed'], ['sleep 60', null, 'unfinished']]);
  assert.deepEqual(first.edits.map(e => [e.change, e.path.replace('/tmp/fixture/work/', '')]),
    [['add', 'kept.txt'], ['delete', 'moved.txt'], ['delete', 'gone.txt'], ['add', 'renamed.txt'], ['add', 'half.txt']], 'never.txt was refused');
  assert.deepEqual(first.errors, [{ type: 'query', message: '400 child refusal' }]);
  assert.deepEqual([second.commands, second.edits, second.errors], [[], [], []]);
});

for (const [name, { summary, commands = [], work }] of Object.entries(recordings)) test(`${name}: the summary lists only edits that happened and commands that ran`, t => {
  const dir = mkdtempSync(join(tmpdir(), 'summary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const job = failedEdits(name, dir), { items } = readTranscript(job.transcript);
  const found = summarizeWork({ items: selectTurnItems(items, job), ended: true });
  assert.deepEqual(found.edits.map(e => `${e.change} ${e.path.replace(work, '')}`), summary);
  assert.deepEqual(found.commands.map(c => [c.command].flat().at(-1)), commands);
});
