// A command that outlives its turn. The job lasts until Grok has woken the model with the command's result.
import assert from 'node:assert/strict';
import { finalText, firstPrompt } from '../provider.mjs';

export default {
  tools: ['grok'],
  async play({ send, script, end, requests }) {
    script(() => 'background');
    const { result } = await end(await send({ task: firstPrompt }), { status: 'completed', text: 'interim-answer\n\n' + finalText });
    assert.ok(requests.some(request => request.backgroundResult), 'the model never got the result of its background command');
    // Each scripted call reports 18 tokens. Two answer the prompt; more means the wake was counted.
    assert.ok(result.meta.usage.total_tokens > 36, 'the wake is missing from the usage: ' + JSON.stringify(result.meta.usage));
  },
};
