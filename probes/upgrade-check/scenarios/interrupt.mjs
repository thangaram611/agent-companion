// The lead cancels two jobs: one while its model says nothing at all, one while a command of it runs.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { firstPrompt } from '../provider.mjs';

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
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
      const { status } = await end(sent, { status: 'cancelled', answer: await cancel({ job_id }) });
      assert.equal(status.active_command, null, 'companion_status still shows a command as active on the ended job: ' + status.active_command);
    }
  },
};
