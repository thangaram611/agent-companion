// The bridge is killed while the first job of a thread runs, so nobody stops its CLI. A new bridge must not take that
// job over while the CLI lives, must end it once the CLI is gone, tell the lead once and go on with the thread.
// On Codex the killed bridge also leaves the thread's lock, as one killed inside a write does. A bridge must still start then.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { finalText, firstPrompt, followUp } from '../provider.mjs';

// The CLIs that live on under a silent model when their bridge is killed. The others leave by themselves.
const livesOn = ['claude', 'opencode'], waiting = 'Then mind the queue.';
// The process groups in the bridge's record of the job. Nothing here is stopped: Grok's daemon has a group of its own,
// where a script starts `sleep 99` when Grok goes and ends it with the daemon. Whoever kills that script leaves the
// sleep behind. Signal 0 only asks whether a group is empty.
const groups = (root, job_id) => new Set(JSON.parse(readFileSync(join(root, 'state/jobs', job_id + '.json'), 'utf8')).processes.processes.map(row => row.pgid));
const empty = group => { try { process.kill(-group, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  async play({ tool, env, root, send, script, lose, reap, bridge, prompt, requests, signal }) {
    const model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    const turns = () => requests.filter(request => request.turn);
    async function leaves(message) {
      for (const limit = Date.now() + 30_000; ![...groups(root, job_id)].every(empty);) {
        assert.ok(Date.now() < limit, message);
        await delay(20, undefined, { signal });
      }
    }

    // Claude has a queue of its own. Its first turn ends when no bridge is there, and it could then start what waits.
    const answer = Promise.withResolvers();
    script(tool === 'claude' ? request => { if (request.turn) return { text: finalText, after: answer.promise }; } : [{ hold: true }]);
    const lost = await send({ task: firstPrompt, model }), { thread, job_id } = lost;
    while (!turns().length) await delay(20, undefined, { signal });
    if (tool === 'claude') assert.ok((await send({ task: waiting, thread, mode: 'queue' })).ok, 'the running job did not take a queued message');
    const lives = livesOn.includes(tool);
    await lose('SIGKILL', { orphans: lives });
    if (!lives) await leaves('the CLI still runs 30 s after its bridge was killed, and it used to leave by itself');

    const follow = { task: followUp, thread };
    if (tool === 'codex') {
      const lock = join(root, 'state/locks', thread + '.lock');
      writeFileSync(lock, '');
      // Without the lock this bridge would save the lost job's end at its start.
      const locked = await bridge(), refused = await locked.send(follow);
      assert.equal(refused.code, 'RECORD_BUSY', "a follow-up on a thread whose lock the killed bridge left got " + JSON.stringify(refused));
      await locked.lose('close');
      rmSync(lock);
    }
    const next = await bridge();
    if (lives) {
      for (const action of ['status', 'wait', 'cancel']) {
        const answer = await next[action]({ job_id });
        assert.equal(answer.code, 'job_not_controlled', `the CLI of the lost job lives, and ${action} on the new bridge says ${JSON.stringify(answer)}`);
      }
      const early = await next.send(follow);
      assert.equal(early.code, 'previous_job_unverified', 'a follow-up beside the living CLI of the lost job got ' + JSON.stringify(early));
      if (tool === 'claude') {
        answer.resolve();
        await leaves('Claude still runs 30 s after its model answered, and it used to leave at the end of its turn');
        assert.ok(!requests.some(request => (request.began + request.text).includes(waiting)), 'the message that waited when the bridge was killed reached the model');
      } else assert.ok((await reap()).length, 'the CLI of the lost job had gone by itself, so the refusals before prove nothing');
    } else {
      const { status } = await next.status({ job_id });
      assert.equal(status, 'cancelled', 'the lost job was gone when the new bridge started, and its status there is ' + status);
      const told = await prompt();
      assert.equal(told.split(job_id).length - 1, 1, "the lead's next prompt must name the lost job once: " + JSON.stringify(told));
      assert.equal(await prompt(), '', 'the lead heard of the lost job again at the prompt after that');
      await next.end(lost, { status: 'cancelled', notices: 0 });
    }

    script([{ run: 'echo second-ok' }, { text: finalText }]);
    const second = await next.send(follow);
    assert.ok(second.ok, 'nothing of the lost job runs any more, and its thread still refuses a follow-up: ' + JSON.stringify(second));
    await next.end(second, { status: 'completed', text: finalText });
    assert.ok(turns()[1].began.includes(firstPrompt), 'the follow-up ran without the first task');
    if (lives) {
      const { result } = await next.end(lost, { status: 'cancelled', notices: 1 });
      if (tool === 'claude') assert.equal(result.meta.interventions?.[0].state, 'not_delivered', 'what the new bridge says of the message that waited');
    }
  },
};
