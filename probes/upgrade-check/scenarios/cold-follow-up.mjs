// Two jobs on one thread. The second starts a new process and must have the first in its history, not in its summary.
import assert from 'node:assert/strict';
import { finalText, firstPrompt, followUp } from '../provider.mjs';

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  async play({ tool, env, send, end, requests }) {
    const model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    const first = await send({ task: firstPrompt, model });
    await end(first, { status: 'completed', text: finalText });
    const before = requests.length;
    const { result } = await end(await send({ task: followUp, thread: first.thread }), { status: 'completed', text: finalText });
    const second = requests.slice(before);
    // OpenCode may also ask for a title. Only a turn's own request can call the shell.
    assert.ok(second.find(request => request.call)?.replayed, "the second job's first request lacks the earlier prompt and answer");
    assert.ok(second.some(request => request.output), 'the model never got fixture-ok back from the second command');
    const { commands } = result.meta.work_summary;
    assert.equal(commands?.length, 1, "the second job's summary must list its own command alone: " + JSON.stringify(commands));
  },
};
