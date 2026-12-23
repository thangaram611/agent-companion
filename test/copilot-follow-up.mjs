// Recorded 2026-12-23 on Copilot CLI 1.0.129 with a scripted model: three jobs on
// one thread, so one saved session, with each job's startedAt and stopDecidedAt.
// 1 runs a command, creates a file and is refused; 2 answers; 3 answers, then its
// queued message is refused. Strings over 2000 characters are trimmed and the run
// root is /tmp/fixture.
import { readFileSync } from 'node:fs';

const read = name => readFileSync(new URL(`./fixtures/transcripts/copilot/${name}.jsonl`, import.meta.url), 'utf8');
const windows = times => times.map(pair => pair.map(time => Date.parse(`2026-12-23T${time}Z`))).map(([startedAt, stopDecidedAt]) => ({ startedAt, stopDecidedAt }));
export const saved = read('follow-up');
export const jobs = windows([['16:01:27.239', '16:01:35.053'], ['16:01:38.459', '16:01:39.807'], ['16:01:41.528', '16:01:45.641']]);

// The same day and CLI, two jobs on one thread. The first writes every event type and
// result shape an ordinary job was seen to write: thinking, commands that fail, run in
// the background, detach or are stopped, patches that add, move, delete or fail partway,
// a refused tool, a skill, an image, an MCP error, a subagent that works, one that fails,
// a warning and a compaction. The second only answers. Strings over 300 characters are trimmed.
export const sweep = { saved: read('sweep-1') + read('sweep-2') + read('sweep-3'), jobs: windows([['17:02:29.344', '17:02:42.441'], ['17:02:42.819', '17:02:43.314']]) };
