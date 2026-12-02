// Operator-run account check on the signed-in Grok CLI: one cold follow-up and four
// fresh sends. Grok keeps its own login. Bridge state and the work folder are throwaway.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startBridge, record, eventually } from './bridge-client.mjs';

const [model, effort] = process.argv.slice(2);
assert.ok(model, 'usage: node probes/smoke/acp-grok.mjs <model> [effort]');
const root = mkdtempSync(join(tmpdir(), 'grok-account-check-'));
const work = join(root, 'work');
const env = { ...process.env, AGENT_COMPANION_HOME: join(root, 'bridge'), AGENT_RUNTIME_DIR: join(root, 'runtime') };
const word = 'FRUIT' + randomBytes(4).toString('hex').toUpperCase();
const owner = 'grok-smoke-child';
let bridge;
try {
  mkdirSync(work);
  writeFileSync(join(work, 'README.md'), 'The magic word is ' + word + '.\n');
  bridge = await startBridge('grok-smoke-' + Date.now(), { env });
  const send = async (task, options = {}) => {
    const sent = await bridge.tool('companion_send', { companion: 'grok', cwd: work, task,
      ...(options.thread ? {} : { model }), ...options }, owner);
    assert.equal(sent.ok, true);
    return sent.job_id;
  };
  const wait = async id => {
    const result = await bridge.wait(id, owner);
    assert.equal(result.status, 'completed');
    return result;
  };
  const job = id => record('jobs', id, env.AGENT_COMPANION_HOME);
  const firstId = await send('Read README.md and reply with only its magic word.');
  const first = await wait(firstId);
  assert.ok(first.content.includes(word));
  assert.equal(first.meta.usage.source, 'grok-acp');
  assert.ok(first.meta.usage.input_tokens > 0 && first.meta.usage.output_tokens > 0);
  assert.equal(first.meta.stop_evidence.gone, true);
  assert.ok((await bridge.readResource(first.meta.digest_uri)).includes(word));

  const secondId = await send('Reply from memory with the magic word you reported. Do not read any files.', { thread: first.thread });
  const second = await wait(secondId);
  assert.ok(job(firstId).processes.pid && job(secondId).processes.pid);
  assert.notEqual(job(secondId).processes.pid, job(firstId).processes.pid);
  assert.ok(job(firstId).historyId);
  assert.equal(job(secondId).historyId, job(firstId).historyId);
  assert.ok(second.content.includes(word));

  const background = await wait(await send('Run exactly `sleep 8 && echo SLEPT > slept.txt` with run_terminal_command and block_until_ms: 0. Reply STARTED immediately. When notified of completion, reply RESTED.'));
  assert.match(background.content, /\bRESTED\s*$/);
  assert.equal(readFileSync(join(work, 'slept.txt'), 'utf8'), 'SLEPT\n');
  assert.equal(background.meta.usage.source, 'grok-acp');
  const wake = background.meta.usage.partial ? 'turn kept open after end_turn' : 'model waited inside the prompt';

  const cancelId = await send('Run `sleep 60` and wait for it to finish.');
  const active = await eventually(async () => {
    const status = await bridge.tool('companion_status', { job_id: cancelId }, owner);
    assert.equal(status.status, 'running');
    return status.active_command?.includes('sleep 60') && status;
  }, 'sleep 60 running', 120_000);
  assert.deepEqual(active.interventions, { default: 'queue', steer: false, queue: true, interrupt: true });
  const cancelled = await bridge.tool('companion_cancel', { job_id: cancelId }, owner);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.meta.stop_evidence.gone, true);

  const pinned = await wait(await send('Reply only PINNED.', effort ? { effort } : {}));
  assert.equal(pinned.meta.selected_model, model);
  assert.equal(pinned.meta.effective_model, model);
  if (effort) assert.equal(pinned.meta.effective_effort, effort);
  console.log('PASS Grok Build completion, cold memory, background (' + wake + '), cancel and model selection');
} finally {
  await bridge?.stop();
  rmSync(root, { recursive: true, force: true });
}
