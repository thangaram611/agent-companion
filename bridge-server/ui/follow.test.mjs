import '../../test/sandbox-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFollow, JobTranscript } from './follow.mjs';
import { codexItem, uiFixture } from '../../test/ui-fixture.mjs';
import { jobs, saved, sweep } from '../../test/copilot-follow-up.mjs';
import { failedEdits, recordings } from '../../test/failed-edits.mjs';
import { itemLines } from './rows.mjs';

const LAUNCH = fileURLToPath(new URL('../../hooks/launch-ui.sh', import.meta.url));
const follow = (f, jobId) => createFollow({ dir: f.states.claude, jobId, env: f.env, now: () => f.NOW, alive: () => true });
const lines = out => out.lines.map(line => JSON.parse(line));

test('a running job: its records with the branch, then its own turn with labels; nothing again until something changes', t => {
  const f = uiFixture(t), job = follow(f, 'run-1');
  const out = job.tick();
  assert.equal(out.ended, false);
  const [first, second, ...rest] = lines(out);
  assert.deepEqual(rest, []);
  assert.equal(first.job.status, 'running');
  assert.equal(first.job.branch, 'main');
  assert.equal(first.job.record.jobId, 'run-1');
  assert.equal(first.job.result, null);
  // turn-1 is an earlier job's turn; the session's base instructions are preamble.
  assert.deepEqual(second.items.map(item => item.kind), ['user', 'reasoning', 'command', 'edit', 'command', 'assistant']);
  assert.deepEqual(second.turn, { ids: second.items.map(item => item.id), earlier: 0, labels: { [second.items[0].id]: 'task' }, taken: [],
    located: true, format: { version: '0.169.0', detail: 'native transcript' } });
  assert.deepEqual(job.tick(), { lines: [], ended: false });

  f.append([codexItem('turn-2', { type: 'AgentMessage', id: 'a2', content: [{ type: 'text', text: 'Fixed.' }] })]);
  const [next] = lines(job.tick());
  assert.equal(next.turn.ids.length, 7);
  assert.deepEqual(next.items.map(item => item.text), ['Fixed.'], 'only the new item is sent again');
});

test("a recorded message the transcript shows is taken and labelled by its sender; the record's change is sent", t => {
  const f = uiFixture(t), job = follow(f, 'run-1');
  job.tick();
  f.setJob('run-1', () => ({ interventions: [
    { id: 'l0', from: 'caller', mode: 'steer', text: 'Lead steer.', at: f.NOW, state: 'joined' },
    { id: 'u1', from: 'user', mode: 'queue', text: 'Then the logout route.', at: f.NOW, state: 'accepted' }] }));
  f.append([codexItem('turn-2', { type: 'UserMessage', id: 'x1', content: [{ type: 'text', text: 'Lead steer.' }] })]);
  const [changed, turn] = lines(job.tick());
  assert.equal(changed.job.record.interventions.length, 2);
  assert.deepEqual(turn.turn.taken, ['l0']);
  assert.equal(turn.turn.labels[turn.items[0].id], 'lead');
});

test('only the last 100 items travel, with the count before them', t => {
  const f = uiFixture(t);
  f.append(Array.from({ length: 120 }, (_, i) => codexItem('turn-2', { type: 'AgentMessage', id: `m${i}`, content: [{ type: 'text', text: `step ${i}` }] })));
  const [, { turn, items }] = lines(follow(f, 'run-1').tick());
  assert.equal(turn.ids.length, 100);
  assert.equal(turn.earlier, 26);
  assert.equal(items.at(-1).text, 'step 119');
  assert.deepEqual(turn.labels, {}, 'the task is before the tail');
});

test('a finished job is read once with its result, then the follow ends', t => {
  const f = uiFixture(t);
  const out = follow(f, 'done-1').tick();
  assert.equal(out.ended, true);
  const [{ job }, { turn, items }] = lines(out);
  assert.equal(job.status, 'completed');
  assert.equal(job.result.outcome, 'completed');
  assert.equal(job.branch, 'auth-guard');
  assert.equal(turn.located, true);
  assert.equal(items[0].kind, 'user');
  assert.equal(items.at(-1).kind, 'assistant');
});

test('a stopping job whose process is gone is read until its result, then the follow ends with it', t => {
  const f = uiFixture(t);
  let alive = true;
  const job = createFollow({ dir: f.states.claude, jobId: 'run-1', env: f.env, now: () => f.NOW, alive: () => alive });
  job.tick();
  // A cancel, as measured live: the controller kills the tree and records
  // `stopping`, and writes the result only after verifying the tree is gone.
  f.setJob('run-1', () => ({ state: 'stopping', stopCause: 'user_cancel' }));
  alive = false;
  f.append([codexItem('turn-2', { type: 'AgentMessage', id: 'a9', content: [{ type: 'text', text: 'Stopped mid-way.' }] })]);
  const stopping = job.tick();
  assert.equal(stopping.ended, false);
  assert.equal(lines(stopping)[0].job.status, 'unknown');
  f.append([codexItem('turn-2', { type: 'AgentMessage', id: 'a10', content: [{ type: 'text', text: 'Last words.' }] })]);
  writeFileSync(join(f.states.claude, 'results', 'run-1.json'), JSON.stringify({ thread: 'th-run', jobId: 'run-1', generation: 1, outcome: 'interrupted', cause: 'user_cancel', finishedAt: f.NOW }));
  f.setJob('run-1', () => ({ state: 'closed' }));
  const out = job.tick(), [first, second] = lines(out);
  assert.equal(out.ended, true);
  assert.equal(first.job.result.outcome, 'interrupted');
  assert.deepEqual(second.items.map(item => item.text), ['Last words.'], 'the transcript is read to its end');
});

test("a Copilot follow-up shows its own turn, its first message as the task and its queued one as the lead's", t => {
  const path = join(uiFixture(t).root, 'events.jsonl');
  writeFileSync(path, saved);
  const shown = (i, interventions = []) => {
    const job = { companion: 'copilot', result: {}, record: { ...jobs[i], interventions, transcript: { companion: 'copilot', kind: 'jsonl', path, sessionId: 'saved' } } };
    const view = new JobTranscript();
    view.poll(job, true);
    const { list, labels } = view.select(job);
    return list.filter(item => ['user', 'assistant', 'error'].includes(item.kind)).map(item => [labels.get(item.id) ?? item.kind, item.text ?? item.error.message]);
  };
  assert.deepEqual(shown(1), [['task', 'second'], ['assistant', 'a good answer']]);
  assert.deepEqual(shown(2, [{ id: 'q', from: 'caller', mode: 'queue', text: 'REFUSE fourth' }]),
    [['task', 'SLOW third'], ['assistant', 'slow answer'], ['lead', 'REFUSE fourth'], ['error', '400 fixture refusal']]);
});

test("a Copilot job's rows say what each step did, and its follow-up opens on its task", t => {
  const path = join(uiFixture(t).root, 'events.jsonl');
  writeFileSync(path, sweep.saved);
  // The first row of each item; an edit has one for each file.
  const rows = i => {
    const job = { companion: 'copilot', result: {}, record: { ...sweep.jobs[i], transcript: { companion: 'copilot', kind: 'jsonl', path, sessionId: 'saved' } } };
    const view = new JobTranscript();
    view.poll(job, true);
    const { list, labels } = view.select(job);
    return list.flatMap(item => {
      const all = itemLines(item, { ended: true, cwd: '/tmp/fixture/work', label: labels.get(item.id) });
      return (item.kind === 'edit' ? all : all.slice(0, 1)).map(({ segs, right }) => segs.map(([text]) => text).join('').replace(/\s+/g, ' ').slice(0, 28) + (right ? ` [${right[0][0]}]` : ''));
    });
  };
  assert.deepEqual(rows(0), [
    'task SWEEP one', 'think I should look first.', 'I will start.', '$ echo oops >&2; exit 3 [exit 3]',
    '✎ kept.txt added', '✎ moved.txt added', '✎ gone.txt added',
    '✎ kept.txt updated', '✎ renamed.txt added', '✎ moved.txt deleted', '✎ gone.txt deleted',
    '▸ create {"path":"/tmp/fixtu [failed]', '▸ apply_patch *** Begin Patc [failed]', '✎ half.txt added',
    '▸ skill {"skill":"fixture-sk', '▸ skill {"skill":"fixture-sk', '▸ view {"path":"/tmp/fixture', '▸ fix-boom {} [failed]',
    '▸ task {"description":"run c', '▸ subagent', '▸ agent_message', '$ echo child-shell [ok]', '▸ agent_message',
    '▸ task {"description":"bad c', '▸ subagent [failed]', '$ sleep 60 [cancelled]', '✗ query: 400 child refusal',
    '▸ agent_completed [failed]', '▸ read_agent {"agent_id":"id [failed]', '▸ stop_bash {"shellId":"stop',
    '$ sleep 1; exit 5 [exit 5]', '▸ read_bash {"shellId":"read', '$ sleep 1; exit 6 [exit 6]', '$ sleep 8; exit 7 [exit 7]', '$ sleep 60 [unfinished]',
    'Waiting for it.', '▸ shell_detached_completed', '▸ read_bash {"shellId":"deta', 'It ended.',
    '▸ shell_completed', '▸ read_bash {"shellId":"wait', 'It ended.']);
  assert.deepEqual(rows(1), ['task plain two', 'plain answer']);
});

for (const [name, { companion, edits, failed, work }] of Object.entries(recordings)) test(`${name}: a job's rows show a failed edit as a failed call with its reason`, t => {
  const record = failedEdits(name, uiFixture(t).root), view = new JobTranscript();
  view.poll({ companion, record, result: {} }, true);
  const rows = view.select({ companion, record, result: {} }).list.filter(item => ['edit', 'tool'].includes(item.kind))
    .map(item => itemLines(item, { ended: true, cwd: work.slice(0, -1) }).map(({ segs, right }) => segs.map(([text]) => text).join('') + (right ? ` [${right[0][0]}]` : '')));
  const done = { add: 'added', update: 'updated', delete: 'deleted' };
  assert.deepEqual(rows.filter(([head]) => head.startsWith('✎')), edits.map(paths => paths.map(p => p.split(' ')).map(([change, path]) => `✎ ${path}  ${done[change]}`)));
  const calls = rows.filter(([head]) => /^▸ .* \[failed\]$/.test(head));
  assert.equal(calls.length, failed.length);
  for (const [i, [tool, , reason]] of failed.entries()) { assert.ok(calls[i][0].startsWith(`▸ ${tool}`)); assert.match(calls[i].slice(1).join('\n'), new RegExp(reason.source.replace('^', ''))); }
});

test('a job whose transcript is not found yet says so, and a missing record is an error', t => {
  const f = uiFixture(t);
  const [, { turn, items }] = lines(follow(f, 'op-1').tick());
  assert.deepEqual(items, []);
  assert.equal(turn.located, false);
  assert.throws(() => follow(f, 'gone').tick(), /no job record gone/);
  assert.throws(() => follow(f, '../x'), /invalid record id/);
});

test('through launch-ui.sh: follow needs no UI packages, prints JSON lines and exits after a finished job', t => {
  const f = uiFixture(t);
  const env = { PATH: process.env.PATH, ...f.env, AGENT_COMPANION_HOME: f.states.claude };
  const done = spawnSync('/bin/bash', [LAUNCH, 'follow', f.states.claude, 'done-1'], { env, encoding: 'utf8', timeout: 20_000 });
  assert.equal(done.status, 0, done.stderr);
  const out = done.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(out[0].job.result.outcome, 'completed');
  assert.ok(out[1].turn.ids.length > 0);

  const bad = spawnSync('/bin/bash', [LAUNCH, 'follow', 'relative', 'done-1'], { env, encoding: 'utf8', timeout: 20_000 });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage: agent-companion follow <state dir> <job id>/);
  const gone = spawnSync('/bin/bash', [LAUNCH, 'follow', join(f.root, 'nowhere'), 'done-1'], { env, encoding: 'utf8', timeout: 20_000 });
  assert.equal(gone.status, 1);
  assert.match(gone.stderr, /agent-companion follow: no job record done-1/);
});
