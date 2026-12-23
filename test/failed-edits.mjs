// Recorded 2026-12-24 with a scripted model on Claude Code 2.1.357 and Grok Build 2.0.25: one job whose
// first edits fail (text not found, a read-only folder, a deny rule and, on Grok, a missing file) and
// whose last two work. Claude's strings over 300 characters are trimmed and its ids are renumbered.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const read = name => readFileSync(new URL(`./fixtures/transcripts/${name}`, import.meta.url), 'utf8');
export function failedEdits(companion, dir) {
  const path = join(dir, 'history'), grok = companion === 'grok';
  if (grok) {
    const db = new DatabaseSync(path);
    db.exec(read('grok/failed-edits.sql'));
    db.close();
  } else writeFileSync(path, read('claude/failed-edits.jsonl'));
  const sessionId = grok ? '86de3a5a-c00d-42cf-802b-291714674311' : '00000000-0000-4000-8000-000000000001';
  return { jobId: 'e', companion, historyId: sessionId, text: 'Edit the fixture files.', startedAt: 0,
    nativeTurnId: grok ? null : '00000000-0000-4000-8000-000000000003',
    transcript: { companion, kind: grok ? 'sqlite' : 'jsonl', path, sessionId } };
}
export const work = { claude: '/tmp/fixture/work/', grok: '/private/tmp/grok-fixture/work/' };
