import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createTurnAccumulator, parseOpenCodeModel } from './opencode-protocol.mjs';
const V2 = JSON.parse(readFileSync(new URL('../../test/fixtures/opencode-v2-turn.json', import.meta.url), 'utf8'));
const background = JSON.parse(readFileSync(new URL('../../test/fixtures/opencode-background-2.4.0.json', import.meta.url), 'utf8'));
const frame = (evt) => `data: ${JSON.stringify(evt)}\n\n`;
test('captured native v2 events retain final text, earlier tool steps and per-turn usage', () => {
  const acc = createTurnAccumulator(V2.sessionId);
  feed(acc, V2.events.map(frame));
  assert.equal(acc.terminal.status, 'completed');
  const snap = acc.snapshot();
  assert.equal(snap.message, 'MANGO');
  assert.equal(snap.thoughts, '');
  assert.equal(snap.toolCalls.length, 1);
  assert.equal(snap.toolCalls[0].name, 'read');
  assert.equal(snap.toolCalls[0].input.path, 'README.md');
  assert.deepEqual(snap.usage, {
    source: 'opencode-server', input_tokens: 7078, output_tokens: 62, cached_input_tokens: 8816,
    cache_write_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: 7140,
    model: 'gpt-oss:120b', cost: 0.001097944 + 0.00012438, cost_unit: 'usd',
  });
});

test('v2 global events ignore foreign sessions and classify interrupted/failed executions', () => {
  const acc = createTurnAccumulator(V2.sessionId);
  feed(acc, background.explicit.events.map(frame));
  assert.equal(acc.terminal, null);
  assert.equal(acc.sawEvent, false);
  assert.deepEqual(acc.snapshot(), { message: '', thoughts: '', toolCalls: [], error: null });
  feed(acc, [frame({ type: 'session.execution.interrupted', data: { sessionID: V2.sessionId } })]);
  assert.equal(acc.terminal.status, 'cancelled');
  const failed = createTurnAccumulator(V2.sessionId);
  feed(failed, [frame({ type: 'session.execution.failed', data: { sessionID: V2.sessionId, error: { type: 'ProviderError', message: 'quota exhausted' } } })]);
  assert.equal(failed.terminal.status, 'failed');
  assert.equal(failed.snapshot().error, 'quota exhausted');
});

function feed(acc, frames) {
  for (const f of frames) acc.push(f);
  acc.flush();
}

test('a tool-only answer keeps reasoning separate and usage arrives at step end', () => {
  const acc = createTurnAccumulator(V2.sessionId);
  const stepEnd = V2.events.findIndex(e => e.type === 'session.step.ended');
  feed(acc, V2.events.slice(0, stepEnd).map(frame));
  assert.equal('usage' in acc.snapshot(), false);
  feed(acc, [V2.events[stepEnd], V2.events.find(e => e.type === 'session.execution.succeeded')].map(frame));
  assert.equal(acc.terminal.status, 'completed');
  const snapshot = acc.snapshot();
  assert.equal(snapshot.message, '');
  assert.equal(snapshot.thoughts, V2.messages.find(m => m.type === 'assistant').content[0].text);
  assert.deepEqual(snapshot.toolCalls, [{ name: 'read', input: { path: 'README.md', limit: 2000, offset: 1 } }]);
  assert.equal(snapshot.usage.input_tokens, 7012);
});

test('usage adds up over executions and counts a step that an interrupt cut off; text starts again', () => {
  const acc = createTurnAccumulator(V2.sessionId), at = type => V2.events.find(e => e.type === type);
  feed(acc, V2.events.map(frame));
  const { input_tokens } = acc.snapshot().usage;
  const event = (type, data) => frame({ type: 'session.' + type, data: { sessionID: V2.sessionId, ...data } });
  feed(acc, [event('execution.started')]);
  assert.deepEqual([acc.terminal, acc.snapshot().message, acc.snapshot().usage.input_tokens], [null, '', input_tokens]);
  feed(acc, [event('step.started', { assistantMessageID: 'cut' }), event('tool.input.started', { assistantMessageID: 'cut', id: 'call', name: 'shell' })]);
  assert.equal(acc.uncounted, true, 'the model has said something, and its tokens are not known');
  feed(acc, [event('step.failed', { assistantMessageID: 'cut', tokens: at('session.step.ended').data.tokens, error: { message: 'Step interrupted' } }), event('execution.interrupted')]);
  assert.equal(acc.uncounted, false);
  assert.equal(acc.snapshot().usage.input_tokens, input_tokens + 7012);
  assert.equal(acc.terminal.status, 'cancelled');
  feed(acc, [event('step.started', { assistantMessageID: 'silent' }), event('step.failed', { assistantMessageID: 'silent' })]);
  assert.equal(acc.uncounted, false, 'a model that said nothing answered no call');
});

test('split SSE frames assemble text across ordinals', () => {
  const acc = createTurnAccumulator(V2.sessionId);
  const ended = V2.events.find(e => e.type === 'session.text.ended');
  const first = frame(ended);
  const cut = first.indexOf(ended.data.text) + 1;
  acc.push(first.slice(0, cut));
  assert.equal(acc.snapshot().message, '');
  acc.push(first.slice(cut));
  assert.equal(acc.snapshot().message, 'MANGO');
  acc.push(frame({ ...ended, data: { ...ended.data, ordinal: 1, text: '!' } }));
  assert.equal(acc.snapshot().message, 'MANGO!');
});

test('model parser splits provider/model and rejects malformed values', () => {
  assert.equal(parseOpenCodeModel(null), null);
  assert.deepEqual(parseOpenCodeModel('ollama-cloud/gpt-oss:120b'), { providerID: 'ollama-cloud', modelID: 'gpt-oss:120b' });
  for (const raw of ['noslash', '/leading', 'trailing/']) assert.equal(parseOpenCodeModel(raw), null);
});
