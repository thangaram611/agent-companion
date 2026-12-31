// A bridge has stopped a finished job's CLI and still saves its end when another bridge starts on the same state, or
// when it is lost itself. Nobody may take the finished job for a lost one, the lead must hear of each once, and the
// thread must go on.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { finalText, firstPrompt, followUp } from '../provider.mjs';

// What the lead's next prompt brings it: the bridge's own hook, run as Claude runs it.
const prompted = ({ env, repo, cwd, signal }) => new Promise((resolve, reject) => {
  const child = execFile('bash', [join(repo, 'hooks/hook.sh'), 'prompt'], { cwd, env, signal },
    (error, stdout) => error ? reject(error) : resolve(stdout && JSON.parse(stdout).hookSpecificOutput.additionalContext));
  child.stdin.end(JSON.stringify({ session_id: 'live-lead', hook_event_name: 'UserPromptSubmit', prompt: 'Go on.' }));
});

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  // The last thing a bridge does before it saves an end is a snapshot of the work folder, and only its snapshots give git
  // this setting. `git` waits there while `hold` exists: the bridge ends it after 5 s, and an orphan ends after 20 s.
  // `ps` ends the cleanup watcher at its first listing while `unwatched` exists.
  prepare({ env, root }) {
    const bin = join(root, 'bin'), real = `PATH='${env.PATH}'; exec`;
    mkdirSync(bin);
    writeFileSync(join(bin, 'git'), `#!/bin/sh
case "$*" in *core.splitIndex=false*)
  n=0; while [ -e '${root}/hold' ] && [ $n -lt 400 ]; do touch '${root}/held'; sleep 0.05; n=$((n + 1)); done ;;
esac
${real} git "$@"
`, { mode: 0o755 });
    writeFileSync(join(bin, 'ps'), `#!/bin/sh
if [ -e '${root}/unwatched' ]; then
  case $(/bin/ps -o command= -p $PPID) in *watcher.mjs*) mv '${root}/unwatched' '${root}/watcher-died'; kill -KILL $PPID; exit 1 ;; esac
fi
${real} ps "$@"
`, { mode: 0o755 });
    env.PATH = `${bin}:${env.PATH}`;
  },
  async play(lead) {
    const { tool, env, root, bridge, script, requests, signal } = lead, hold = join(root, 'hold'), held = join(root, 'held');
    const model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    const until = async check => { while (!await check()) await delay(20, undefined, { signal }); };
    // Plays a job until its bridge has stopped the CLI and is held before the save.
    const saving = async (on, task, ...replies) => {
      const ready = Promise.withResolvers();
      script([...replies, { text: finalText, after: ready.promise }]);
      const sent = await on.send(task);
      rmSync(held, { force: true });
      writeFileSync(hold, ''); // Not before: a job's start takes a snapshot too.
      ready.resolve();
      await until(() => existsSync(held));
      return sent;
    };

    const first = await saving(lead, { task: firstPrompt, model }, { run: 'echo fixture-ok' }), { thread } = first, follow = { task: followUp, thread };
    const second = await bridge();
    for (const action of ['status', 'wait', 'cancel']) {
      const answer = await second[action]({ job_id: first.job_id });
      assert.equal(answer.code, 'job_not_controlled', `the first bridge still saves the finished job, and ${action} on the second says ${JSON.stringify(answer)}`);
    }
    const early = await second.send(follow);
    assert.equal(early.code, 'previous_job_unverified', 'a follow-up while the first bridge still saves the job got ' + JSON.stringify(early));
    rmSync(hold);
    await second.end(first, { status: 'completed', text: finalText });

    // The second bridge is lost at the same point. The cleanup watcher saves the end.
    const watched = await saving(second, follow);
    await second.lose('close');
    rmSync(hold);
    const third = await bridge();
    await until(async () => (await third.status(watched)).status !== 'job_not_controlled');
    await until(() => existsSync(join(root, 'runtime/news/live-lead')));
    const told = await prompted(lead);
    assert.equal(told.split(watched.job_id).length - 1, 1, "the lead's next prompt must name the finished job once: " + JSON.stringify(told));
    assert.ok(told.includes(finalText), "the lead's next prompt lacks the answer of the finished job: " + JSON.stringify(told));
    assert.equal(await prompted(lead), '', 'the lead heard of the finished job again at the prompt after that');
    const { content } = await third.wait({ job_id: watched.job_id });
    await third.end(watched, { status: 'completed', text: content, notices: 0 });

    // And the third, whose watcher dies before it can save anything.
    const unwatched = await saving(third, follow);
    writeFileSync(join(root, 'unwatched'), '');
    await third.lose('close');
    rmSync(hold);
    await until(() => existsSync(join(root, 'watcher-died')));
    const fourth = await bridge(), before = requests.filter(request => request.turn).length;
    script([{ text: finalText }]);
    const last = await fourth.send(follow);
    assert.ok(last.ok, 'a bridge was lost while it saved a finished job, and the thread refuses a follow-up: ' + JSON.stringify(last));
    await fourth.end(last, { status: 'completed', text: finalText });
    assert.ok(requests.filter(request => request.turn)[before].began.includes(firstPrompt), "the last follow-up lacks the thread's first prompt");
    await fourth.end(unwatched, { status: 'completed', text: finalText, notices: 0 });
  },
};
