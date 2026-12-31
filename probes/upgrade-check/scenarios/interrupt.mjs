// The lead cancels two jobs: one while its model says nothing at all, one while a command of it runs.
// On Claude, which has a queue of its own, a steer waits there and a queued message in the bridge. Neither may reach the model.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { firstPrompt } from '../provider.mjs';

const waiting = { steer: 'Mind the steer.', queue: 'Then mind the queue.' };

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  // OpenCode takes a snapshot of a git repository before it says what a cut-off step spent. With it the usage is there
  // in one run and only marked `partial` in the next (175 to 440 ms, and the adapter gives it 400).
  prepare({ tool, env }) {
    if (tool !== 'opencode') return;
    const file = join(env.XDG_CONFIG_HOME, 'opencode', 'opencode.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file)), snapshots: false }));
  },
  async play({ tool, env, cwd, send, cancel, script, end, requests, signal }) {
    const model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    for (const [reply, busy] of [
      // Not one event, so there is nothing a CLI could count before the cancel or after it.
      [{ hold: true }, () => requests.some(request => request.turn)],
      // Status names a command before its process exists. Only the command itself can say that it runs.
      [{ run: 'echo started > started; sleep 30' }, () => existsSync(join(cwd, 'started'))],
    ]) {
      script([reply]);
      const sent = await send({ task: firstPrompt, model }), { job_id } = sent;
      while (!busy()) await delay(20, undefined, { signal });
      if (tool === 'claude') for (const [mode, task] of Object.entries(waiting)) assert.ok((await send({ task, thread: sent.thread, mode })).ok, `the running job did not take a ${mode} message`);
      const { status, result } = await end(sent, { status: 'cancelled', answer: await cancel({ job_id }) });
      if (tool === 'claude') {
        assert.deepEqual(Object.values(waiting).filter(text => requests.some(request => (request.began + request.text).includes(text))), [], 'a message that waited behind the cancelled turn reached the model');
        assert.deepEqual(result.meta.interventions.map(message => message.state), ['not_delivered', 'not_delivered'], 'what the cancelled job says of the messages that waited');
      }
      assert.equal(status.active_command, null, 'companion_status still shows a command as active on the ended job: ' + status.active_command);
      // The call that asked for the command reports 18 tokens. A CLI that ends too late to say so must say that it is incomplete.
      const { usage } = status, spent = reply.run ? 18 : 0;
      assert.ok(usage?.partial || (usage?.total_tokens ?? 0) === spent,
        `the model answered calls of ${spent} tokens. The cancelled job's usage does not count them and does not say that it is incomplete: ${JSON.stringify(usage)}`);
    }
  },
};
