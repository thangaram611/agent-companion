// Recorded 2026-12-31 with a scripted model on Claude Code 2.1.358, Grok Build 2.0.31 and Codex 0.180.0: one thread of three
// jobs. In the first the companion runs a command, starts a worker, a subagent that the model refuses after its command and,
// on Claude, a fork, then runs a command. The worker runs a command, makes a file, fails an edit, starts a subagent of its own
// and runs a command that fails. The second job starts one subagent. The cancel of the third stops its subagent during a
// command. On Codex every subagent but the refused one is a fork, and a fourth job gives the worker of the first more to do.
// `flat` is a second Codex thread, of one job, whose model had the older agent tools: its own file and its subagent's.
// Claude's and Codex's strings over 300 characters are trimmed, their ids are renumbered and their setup records are left out.
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = new URL('./fixtures/transcripts/', import.meta.url), id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, turn = n => ({ nativeTurnIds: [id(n)] });
// What selects each job's items.
export const jobs = {
  claude: [turn(2), turn(31), turn(39)],
  grok: [{ startedAt: 1798725756790, finishedAt: 1798725765353 }, { startedAt: 1798725765857, finishedAt: 1798725769828 }, { startedAt: 1798725770248, finishedAt: 1798725772513 }],
  codex: [turn(2), turn(30), turn(42), turn(51)],
};
const starts = { parent: ['worker', 'refused', 'second', 'cancelled'], worker: ['nested'] };
const rollout = (time, n) => `2026/12/31/rollout-2026-12-31T20-${time}-${id(n)}.jsonl`;
// Saves the histories as the CLI does and returns the thread's locator, and where the history of the second job's subagent
// is. `sessions` holds each Grok session's id by its name.
export function savedSubagents(companion, dir) {
  if (companion !== 'grok') {
    cpSync(new URL(`${companion}-subagents/`, root), dir, { recursive: true });
    const [path, second, ...flat] = { claude: ['parent.jsonl', 'parent/subagents/agent-a0000000000000003.jsonl'],
      codex: [rollout('05-25', 1), rollout('05-28', 34), rollout('07-43', 201), rollout('07-43', 206)] }[companion].map(file => join(dir, file));
    return { locator: { companion, kind: 'jsonl', path, sessionId: 'saved' }, second, flat };
  }
  const sessions = {}, home = join(dir, 'agent-host'), path = name => join(home, 'sessions', sessions[name], 'session.sqlite');
  for (const file of readdirSync(new URL('grok/subagents/', root))) {
    const sql = readFileSync(new URL(`grok/subagents/${file}`, root), 'utf8'), name = file.replace('.sql', '');
    sessions[name] = /"sessionId":"([^"]+)"/.exec(sql)[1];
    mkdirSync(join(home, 'sessions', sessions[name]), { recursive: true });
    const db = new DatabaseSync(path(name));
    db.exec(sql);
    db.close();
  }
  for (const [parent, children] of Object.entries(starts)) {
    const list = join(home, 'projects', 'fixture', 'agent-transcripts', sessions[parent], 'subagents');
    mkdirSync(list, { recursive: true });
    for (const child of children) writeFileSync(join(list, sessions[child] + '.jsonl'), '');
  }
  return { sessions, home, second: dirname(path('second')), locator: { companion, kind: 'sqlite', path: path('parent'), sessionId: sessions.parent } };
}
