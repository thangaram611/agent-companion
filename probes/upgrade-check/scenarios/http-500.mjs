// The model answers HTTP 500 and says not to retry, so OpenCode ends the turn itself and the lead must hear why.
import assert from 'node:assert/strict';
import { firstPrompt } from '../provider.mjs';

export default {
  tools: ['opencode'],
  async play({ send, script, end, requests }) {
    script(() => 'error');
    await end(await send({ task: firstPrompt, model: 'fixture/fixture' }), { status: 'failed', text: 'fixture failure' });
    assert.equal(requests.filter(request => request.call).length, 1, 'OpenCode asked again after an answer that said not to');
  },
};
