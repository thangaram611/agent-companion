// Recorded 2026-12-31 with a scripted model on Claude Code 2.1.358 and Grok Build 2.0.31: one thread of three jobs. In the
// first the companion runs a command, starts a worker, a subagent that the model refuses after its command and, on Claude,
// a fork, then runs a command. The worker runs a command, makes a file, fails an edit, starts a subagent of its own and
// runs a command that fails. The second job starts one subagent. The cancel of the third stops its subagent during a
// command. Claude's strings over 300 characters are trimmed, its ids are renumbered and its setup records are left out.
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = new URL('./fixtures/transcripts/', import.meta.url), turn = n => ({ nativeTurnIds: [`00000000-0000-4000-8000-${String(n).padStart(12, '0')}`] });
// What selects each job's items.
export const jobs = {
  claude: [turn(2), turn(31), turn(39)],
  grok: [{ startedAt: 1798725756790, finishedAt: 1798725765353 }, { startedAt: 1798725765857, finishedAt: 1798725769828 }, { startedAt: 1798725770248, finishedAt: 1798725772513 }],
};
const starts = { parent: ['worker', 'refused', 'second', 'cancelled'], worker: ['nested'] };
// Saves the histories as the CLI does and returns the thread's locator. `sessions` holds each Grok session's id by its name.
export function savedSubagents(companion, dir) {
  if (companion === 'claude') {
    cpSync(new URL('claude-subagents/', root), dir, { recursive: true });
    return { locator: { companion, kind: 'jsonl', path: join(dir, 'parent.jsonl'), sessionId: 'saved' } };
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
  return { sessions, home, locator: { companion, kind: 'sqlite', path: path('parent'), sessionId: sessions.parent } };
}
