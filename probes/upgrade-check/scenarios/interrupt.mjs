// The lead cancels a job while it is busy: the model holds its answer or, on Grok, has asked for a long command.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { firstPrompt } from '../provider.mjs';

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  async play({ tool, env, send, status, cancel, script, end, requests, signal }) {
    const grok = tool === 'grok', model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    script(request => grok ? 'cancel' : request.call && 'hold');
    const sent = await send({ task: firstPrompt, model }), { job_id } = sent;
    const busy = async () => grok ? (await status({ job_id })).active_command === 'sleep 15' : requests.some(request => request.call);
    while (!await busy()) await delay(20, undefined, { signal });
    const { status: ended } = await end(sent, { status: 'cancelled', answer: await cancel({ job_id }) });
    assert.equal(ended.active_command, null, 'companion_status still shows a command as active on the ended job: ' + ended.active_command);
  },
};
