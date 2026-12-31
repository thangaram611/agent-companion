// The lead sends new text to a running job. Four jobs: a steer; a slow first word (Copilot and Grok); a queued message; and
// a message that the model reads and a cancel cuts off, with one still waiting behind it.
import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { finalText, firstPrompt } from '../provider.mjs';

const steer = 'Also mind the steer.', queued = 'Then mind the queue.', waiting = 'And mind the rest.';

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  async play({ tool, env, cwd, send, status, cancel, script, end, requests, signal }) {
    const model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    // Both answer a prompt only when its turn is over, so the bridge asks for a receipt to know that they read it.
    const receipt = ['copilot', 'grok'].includes(tool);
    // The first command writes the marker and runs until the lead removes it, so the turn is busy for as long as it must be.
    const marker = join(cwd, 'busy'), release = () => rmSync(marker);
    const until = async seen => { while (!seen()) await delay(20, undefined, { signal }); };
    const slow = () => delay(12_000, undefined, { signal });
    let before;
    const turns = () => requests.slice(before).filter(request => request.turn);
    // Which of the job's model calls brought this text, counted from 0.
    const brought = text => turns().flatMap((request, i) => request.text.includes(text) ? [i] : []);

    // Starts a job and waits until its command runs. `reply` is what the model does when it gets `text`.
    async function start(text, reply) {
      before = requests.length;
      script(request => {
        if (!request.turn) return;
        if (request.text.includes(text)) return reply();
        return request.result ? { text: 'command-done' } : { run: 'echo started > busy; while [ -e busy ]; do sleep 0.1; done' };
      });
      const sent = await send({ task: firstPrompt, model });
      await until(() => existsSync(marker));
      return sent;
    }
    async function message({ thread, job_id }, mode, task) {
      const ack = await send({ thread, task, mode });
      assert.ok(ack.ok && ack.status === 'intervened' && ack.mode === mode && ack.job_id === job_id, `the running job did not take a ${mode} message: ` + JSON.stringify(ack));
    }
    function told({ result }, expected) {
      const said = result.meta.interventions?.map(({ from, mode, state, first_line }) => [from, mode, state, first_line]) ?? [];
      assert.deepEqual(said, expected.map(message => ['caller', ...message]), 'the result does not tell what became of each message: ' + JSON.stringify(said));
    }

    const steered = await start(steer, () => ({ text: 'steer-done' }));
    const { interventions: modes } = await status({ job_id: steered.job_id });
    assert.deepEqual([modes.steer, modes.queue], [tool !== 'grok', true], 'companion_status offers other modes on the running job: ' + JSON.stringify(modes));
    if (modes.steer) {
      await message(steered, 'steer', steer);
      // A steer moves Copilot's command to the background and the model is asked at once. The others ask when it has ended.
      if (tool === 'copilot') await until(() => brought(steer).length);
    } else {
      const { ok, status, reason, supported_modes } = await send({ thread: steered.thread, task: steer, mode: 'steer' });
      assert.deepEqual({ ok, status, reason, supported_modes }, { ok: false, status: 'intervention_unavailable', reason: 'capability', supported_modes: ['queue', 'interrupt'] },
        'a steer that companion_status does not offer was not refused, or the refusal does not name what is offered');
    }
    release();
    // Copilot's model is asked again when the command in the background has ended.
    told(await end(steered, { status: 'completed', text: { copilot: 'steer-done\n\ncommand-done', grok: 'command-done' }[tool] ?? 'steer-done' }),
      modes.steer ? [['steer', 'answered', steer]] : []);
    assert.deepEqual(brought(steer), modes.steer ? [1] : [], 'the steer must reach the model once, in the call after its command, and a refused one never');

    if (receipt) {
      // The model says nothing until the send has returned. A send that waits for its first word gets that after 12 s.
      const returned = Promise.withResolvers();
      let spoke = false;
      script(request => request.turn ? { text: finalText, after: Promise.race([returned.promise, slow()]).then(() => { spoke = true; }) } : undefined);
      const sent = await send({ task: firstPrompt, model });
      assert.equal(spoke, false, 'companion_send came back only after the first word of the model, so the receipt did not tell that the prompt was read');
      returned.resolve();
      await end(sent, { status: 'completed', text: finalText });
    }

    // The bridge gives up on a later prompt after 10 s without a receipt. The first one has 60 s.
    const behind = await start(queued, () => ({ text: 'queue-done', after: receipt ? slow() : undefined }));
    // Claude answers two messages of its own queue in one turn (2.1.358). The bridge holds them and gives each its turn.
    const line = tool === 'claude' ? [queued, queued + ' And the next.'] : [queued];
    for (const text of line) await message(behind, 'queue', text);
    release();
    const done = await end(behind, { status: 'completed', text: ['Task\n\ncommand-done', ...line.map(text => `Caller's message (queued): ${text}\n\nqueue-done`)].join('\n\n') });
    told(done, line.map(text => ['queue', 'answered', text]));
    assert.deepEqual(brought(queued), line.map((_, i) => 2 + i), 'each queued message must reach the model once, in a turn of its own after the first answer');
    const calls = turns().length, { usage } = done.result.meta;
    assert.equal(usage.total_tokens, 18 * calls, `the model answered ${calls} calls of 18 tokens each, and the job's usage is ` + JSON.stringify(usage));

    const mode = modes.steer ? 'steer' : 'queue';
    const cut = await start(steer, () => ({ hold: true }));
    await message(cut, mode, steer);
    await message(cut, 'queue', waiting);
    // In Copilot's background the command could end before the cancel or after it. So it runs until the cancel stops it.
    if (tool !== 'copilot') release();
    await until(() => brought(steer).length);
    told(await end(cut, { status: 'cancelled', answer: await cancel({ job_id: cut.job_id }) }), [[mode, 'unanswered', steer], ['queue', 'not_delivered', waiting]]);
    assert.deepEqual(brought(waiting), [], 'the message behind the one that was cut off reached the model');
  },
};
