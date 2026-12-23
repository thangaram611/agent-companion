// Recorded 2026-12-23 on Copilot CLI 1.0.129 with a scripted model: three jobs on
// one thread, so one saved session, with each job's startedAt and stopDecidedAt.
// 1 runs a command, creates a file and is refused; 2 answers; 3 answers, then its
// queued message is refused. Strings over 2000 characters are trimmed and the run
// root is /tmp/fixture.
import { readFileSync } from 'node:fs';

export const saved = readFileSync(new URL('./fixtures/transcripts/copilot/follow-up.jsonl', import.meta.url), 'utf8');
export const jobs = [['16:01:27.239', '16:01:35.053'], ['16:01:38.459', '16:01:39.807'], ['16:01:41.528', '16:01:45.641']]
  .map(times => times.map(time => Date.parse(`2026-12-23T${time}Z`))).map(([startedAt, stopDecidedAt]) => ({ startedAt, stopDecidedAt }));
