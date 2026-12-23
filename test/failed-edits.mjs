// Recorded 2026-12-24 with a scripted model on Claude Code 2.1.357, Grok Build 2.0.25, Codex 0.180.0 and
// OpenCode 2.5.1. In each job the first edits fail for real reasons and the last ones work. Codex and
// OpenCode also have patches that failed partway. Codex runs a patch from its patch tool, from a shell
// command and, on its newer models, from a script. OpenCode gives GPT models `patch` in place of `edit`
// and `write`. Strings over 300 characters are trimmed and ids are renumbered, except in Grok's
// file. Codex's files leave out its setup and token records.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, work = '/tmp/fixture/work/';
const claude = { companion: 'claude', sessionId: id(1), turn: id(3), work }, codex = { ...claude, companion: 'codex' };
const opencode = { companion: 'opencode', sessionId: 'ses_fixture1', turn: 'msg_fixture3', work };
// `edits` is what each edit item changed; `failed` is each failed call's name, input and reason. Both in order.
// `summary` is the last change of each path and `commands` the commands that ran, where a recording needs them.
export const recordings = {
  claude: { ...claude, file: 'claude/failed-edits.jsonl', edits: [['update note.txt'], ['add new.txt']],
    failed: [['Edit', /note\.txt/, /String to replace not found/], ['Write', /locked\/x\.txt/, /EACCES: permission denied/], ['Write', /secret\.txt/, /denied by your permission settings/]] },
  grok: { companion: 'grok', sessionId: '86de3a5a-c00d-42cf-802b-291714674311', turn: null, work: '/private/tmp/grok-fixture/work/', file: 'grok/failed-edits.sql', edits: [['update note.txt'], ['add new.txt']],
    failed: [['StrReplace', /note\.txt/, /string to replace was not found/], ['Write', /locked\/x\.txt/, /Write permission denied/], ['Write', /secret\.txt/, /Denied by permission policy/], ['Delete', /absent\.txt/, /File not found/]] },
  codex: { ...codex, file: 'codex/failed-edits.jsonl',
    edits: [['update note.txt', 'add before.txt'], ['add first.txt', 'add keep.txt'], ['add shell.txt'], ['update note.txt'], ['add new.txt']],
    failed: [['apply_patch', /note\.txt/, /Failed to find expected lines/], ['apply_patch', /absent\.txt/, /No such file or directory/], ['apply_patch', /locked\/x\.txt/, /Failed to write file .*locked\/x\.txt/],
      ['apply_patch', /outside\.txt/, /patch rejected: writing outside of the project/], ['apply_patch', /after\.txt/, /Failed to write file .*locked\/y\.txt/], ['apply_patch', /keep\.txt/, /Failed to remove original .*locked\/keep\.txt/],
      ['apply_patch', /note\.txt/, /Failed to find expected lines/], ['apply_patch', /outside\.txt/, /patch rejected: writing outside of the project/], ['apply_patch', /after\.txt/, /Failed to delete file .*locked\/keep\.txt/]] },
  // The fifth script catches its patch's error, so the script completes and only the patch failed. The sixth
  // runs two patches. The seventh builds its file names: built.txt was written, but no record says so.
  'codex script': { ...codex, file: 'codex/failed-edits-script.jsonl', edits: [['update note.txt', 'add before.txt'], ['add one.txt'], ['add two.txt'], ['update note.txt'], ['add new.txt']],
    failed: [['exec', /note\.txt/, /Failed to find expected lines/], ['exec', /locked\/x\.txt/, /Failed to write file .*locked\/x\.txt/], ['apply_patch', /locked\/x\.txt/, /^Failed to write file .*locked\/x\.txt/],
      ['exec', /outside\.txt/, /patch rejected: writing outside of the project/], ['exec', /after\.txt/, /Failed to write file .*locked\/y\.txt/], ['apply_patch', /after\.txt/, /^Failed to write file .*locked\/y\.txt/],
      ['apply_patch', /locked\/x\.txt/, /^Failed to write file .*locked\/x\.txt/],
      ['exec', /two\.txt/, /Failed to write file .*locked\/z\.txt/], ['apply_patch', /two\.txt/, /^Failed to write file .*locked\/z\.txt/],
      ['exec', /built/, /Failed to write file .*locked\/built\.txt/], ['apply_patch', /built\.txt/, /^Failed to write file .*locked\/built\.txt[^]*The record does not say which of its files changed\./]] },
  opencode: { ...opencode, file: 'opencode/failed-edits.sql', edits: [['update note.txt'], ['add new.txt']],
    failed: [['edit', /note\.txt/, /Could not find oldString/], ['edit', /absent\.txt/, /File not found/], ['write', /locked\/x\.txt/, /Unable to write/], ['write', /new\.txt/, /path: Missing key/], ['read', /absent\.txt/, /File not found/]] },
  'opencode patch': { ...opencode, file: 'opencode/failed-patches.sql', edits: [['update note.txt', 'add before.txt'], ['add first.txt', 'add keep.txt'], ['update note.txt'], ['add new.txt'], ['delete del.txt']],
    failed: [['patch', /new\.txt/, /patchText: Missing key/], ['patch', /note\.txt/, /Failed to find expected lines/], ['patch', /absent\.txt/, /file does not exist/], ['patch', /locked\/x\.txt/, /EACCES: permission denied/],
      ['patch', /after\.txt/, /EACCES.*Completed before failure: note\.txt, before\.txt/], ['patch', /keep\.txt/, /Wrote keep\.txt but failed to remove locked\/keep\.txt/]] },
  // Moves, with and without a content change, then calls that never started and one command that did.
  // A file moved onto itself is gone after Codex's patch and stays after OpenCode's.
  'codex moves': { ...codex, file: 'codex/moves-and-refused-calls.jsonl', commands: ['exit 3'],
    edits: [['add m2.txt', 'delete m.txt'], ['add sub/m3.txt', 'delete m2.txt'], ['add m4.txt', 'delete sub/m3.txt'], ['add del.txt', 'delete del.txt'], ['add keep.txt'], ['add note2.txt', 'delete note.txt'], ['add note3.txt', 'delete note2.txt', 'add b.txt']],
    summary: ['delete m2.txt', 'delete m.txt', 'delete sub/m3.txt', 'add m4.txt', 'delete del.txt', 'add keep.txt', 'delete note2.txt', 'delete note.txt', 'add note3.txt', 'add b.txt'],
    failed: [['apply_patch', /m3\.txt/, /hunk for path 'm2\.txt' is empty/], ['apply_patch', /locked\/note\.txt/, /Failed to write file .*locked\/note\.txt/], ['apply_patch', /keep\.txt/, /Failed to remove original .*locked\/keep\.txt/], ['apply_patch', /note2\.txt/, /Failed to write file .*locked\/a\.txt/],
      ['exec_command', /echo x/, /missing field `cmd`/], ['exec_command', /cmd/, /EOF while parsing/], ['nosuchtool', /a/, /unsupported call/], ['write_stdin', /99/, /Unknown process id 99/], ['view_image', /nope\.png/, /unable to locate image/]] },
  'opencode moves': { ...opencode, file: 'opencode/moves-and-refused-calls.sql', commands: ['exit 3'],
    edits: [['add m2.txt', 'delete m.txt'], ['add sub/m3.txt', 'delete m2.txt'], ['add m4.txt', 'delete sub/m3.txt'], ['update del.txt'], ['add keep.txt'], ['add note2.txt', 'delete note.txt'], ['add note3.txt', 'delete note2.txt', 'add b.txt']],
    summary: ['delete m2.txt', 'delete m.txt', 'delete sub/m3.txt', 'add m4.txt', 'update del.txt', 'add keep.txt', 'delete note2.txt', 'delete note.txt', 'add note3.txt', 'add b.txt'],
    failed: [['patch', /m3\.txt/, /hunk for path 'm2\.txt' is empty/], ['patch', /locked\/note\.txt/, /EACCES: permission denied/], ['patch', /keep\.txt/, /Wrote keep\.txt but failed to remove locked\/keep\.txt/], ['patch', /note2\.txt/, /Completed before failure: note2\.txt/],
      ['shell', /echo x/, /command: Missing key/], ['shell', /\{\}/, /could not be parsed as JSON/], ['shell', /nope/, /Working directory does not exist/], ['shell', /soon/, /timeout: Expected number/]] },
};
for (const recording of Object.values(recordings)) recording.summary ??= [...new Set(recording.edits.flat())];
// The job's record. `change` rewrites the recording first.
export function failedEdits(name, dir, change = text => text) {
  const { companion, sessionId, turn, file } = recordings[name], path = join(dir, 'history'), sql = file.endsWith('.sql');
  const recorded = change(readFileSync(new URL(`./fixtures/transcripts/${file}`, import.meta.url), 'utf8'));
  if (sql) {
    const db = new DatabaseSync(path);
    db.exec(recorded);
    db.close();
  } else writeFileSync(path, recorded);
  return { jobId: 'e', companion, historyId: sessionId, text: 'Edit the fixture files.', startedAt: 0, nativeTurnId: turn,
    transcript: { companion, kind: sql ? 'sqlite' : 'jsonl', path, sessionId } };
}
