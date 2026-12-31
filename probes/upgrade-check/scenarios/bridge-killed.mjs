// The bridge is killed while the first job of a thread runs, so nobody stops its CLI. A new bridge must not take that
// job over while the CLI lives, must end it once the CLI is gone, tell the lead once and go on with the thread.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { finalText, firstPrompt, followUp } from '../provider.mjs';

// The CLIs that live on under a silent model when their bridge is killed. The others leave by themselves.
const livesOn = ['claude', 'opencode'];
// The process groups in the bridge's record of the job. Nothing here is stopped: Grok's daemon has a group of its own,
// where a script starts `sleep 99` when Grok goes and ends it with the daemon. Whoever kills that script leaves the
// sleep behind. Signal 0 only asks whether a group is empty.
const groups = (root, job_id) => new Set(JSON.parse(readFileSync(join(root, 'state/jobs', job_id + '.json'), 'utf8')).processes.processes.map(row => row.pgid));
const empty = group => { try { process.kill(-group, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };

// What the lead's next prompt brings it: the bridge's own hook, run as Claude runs it.
const prompted = ({ env, repo, cwd, signal }) => new Promise((resolve, reject) => {
  const child = execFile('bash', [join(repo, 'hooks/hook.sh'), 'prompt'], { cwd, env, signal },
    (error, stdout) => error ? reject(error) : resolve(stdout && JSON.parse(stdout).hookSpecificOutput.additionalContext));
  child.stdin.end(JSON.stringify({ session_id: 'live-lead', hook_event_name: 'UserPromptSubmit', prompt: 'Go on.' }));
});

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  async play(lead) {
    const { tool, env, root, send, script, lose, reap, bridge, requests, signal } = lead;
    const model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    const turns = () => requests.filter(request => request.turn);

    script([{ hold: true }]);
    const lost = await send({ task: firstPrompt, model }), { thread, job_id } = lost;
    while (!turns().length) await delay(20, undefined, { signal });
    // Claude keeps a queued message itself, so this one outlives the bridge, and nobody can tell whether Claude started it.
    if (tool === 'claude') assert.ok((await send({ task: 'Then mind the queue.', thread, mode: 'queue' })).ok, 'the running job did not take a queued message');
    const lives = livesOn.includes(tool);
    await lose('SIGKILL', { orphans: lives });
    for (const limit = Date.now() + 30_000; !lives && ![...groups(root, job_id)].every(empty);) {
      assert.ok(Date.now() < limit, 'the CLI still runs 30 s after its bridge was killed, and it used to leave by itself');
      await delay(20, undefined, { signal });
    }

    const next = await bridge(), follow = { task: followUp, thread };
    if (lives) {
      for (const action of ['status', 'wait', 'cancel']) {
        const answer = await next[action]({ job_id });
        assert.equal(answer.code, 'job_not_controlled', `the CLI of the lost job lives, and ${action} on the new bridge says ${JSON.stringify(answer)}`);
      }
      const early = await next.send(follow);
      assert.equal(early.code, 'previous_job_unverified', 'a follow-up beside the living CLI of the lost job got ' + JSON.stringify(early));
      assert.ok((await reap()).length, 'the CLI of the lost job had gone by itself, so the refusals before prove nothing');
    } else {
      const { status } = await next.status({ job_id });
      assert.equal(status, 'cancelled', 'the lost job was gone when the new bridge started, and its status there is ' + status);
      const told = await prompted(lead);
      assert.equal(told.split(job_id).length - 1, 1, "the lead's next prompt must name the lost job once: " + JSON.stringify(told));
      assert.equal(await prompted(lead), '', 'the lead heard of the lost job again at the prompt after that');
      await next.end(lost, { status: 'cancelled', notices: 0 });
    }

    script([{ run: 'echo second-ok' }, { text: finalText }]);
    const second = await next.send(follow);
    assert.ok(second.ok, 'nothing of the lost job runs any more, and its thread still refuses a follow-up: ' + JSON.stringify(second));
    await next.end(second, { status: 'completed', text: finalText });
    assert.ok(turns()[1].began.includes(firstPrompt), 'the follow-up ran without the first task');
    if (lives) {
      const { result } = await next.end(lost, { status: 'cancelled', notices: 1 });
      if (tool === 'claude') assert.equal(result.meta.interventions?.[0].state, 'unanswered', 'what the new bridge says of the message that Claude still held');
    }
  },
};
