// One job, one shell command, one answer.
import assert from 'node:assert/strict';
import { finalText, firstPrompt } from '../provider.mjs';

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  async play({ tool, env, send, end, requests }) {
    // A named model takes the companion's own way to select one. The other three inherit theirs.
    const model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    await end(await send({ task: firstPrompt, model }), { status: 'completed', text: finalText });
    assert.ok(requests.some(request => request.output), 'the model never got fixture-ok back from its command');
  },
};
