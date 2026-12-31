// The model refuses the first job's calls. The second job on the thread must have the first task, and none of its error.
// On Claude, which has a queue of its own, a queued message waits behind the first job and must never reach the model.
import assert from 'node:assert/strict';
import { finalText, firstPrompt, followUp } from '../provider.mjs';

const reason = 'the fixture refuses the first job', waiting = 'Then mind the queue.';

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  async play({ tool, env, send, script, notice, wait, end, requests }) {
    const model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    // Every CLI ends the job on a 400 in seconds. Claude first asks each of three models, 12 times in all (2.1.358).
    const sent = tool === 'claude' ? Promise.withResolvers() : undefined;
    script(request => { if (request.turn) return { status: 400, message: reason, after: sent?.promise }; });
    const first = await send({ task: firstPrompt, model });
    if (sent) {
      assert.ok((await send({ task: waiting, thread: first.thread, mode: 'queue' })).ok, 'the running job did not take a queued message');
      sent.resolve();
    }
    const refused = (await end(first, { status: 'failed' })).result;
    assert.ok(refused.content.includes(reason), "the lead did not get the model's reason for the first job's failure: " + JSON.stringify(refused.content));

    const before = requests.length;
    script([{ run: 'echo second-ok' }, { text: finalText }]);
    const second = await send({ task: followUp, thread: first.thread });
    // A refusal is right when the CLI did not save the first task. All five save it.
    assert.ok(!second.meta, 'the bridge refused the follow-up: ' + second.content);
    // Looked at before end(), which would call the job failed and not say whose error it was.
    await notice(second.job_id);
    const { status, content, meta: { work_summary: work } } = await wait({ job_id: second.job_id });
    assert.ok(requests.slice(before).find(request => request.turn)?.began.includes(firstPrompt), 'the follow-up ran without the first task');
    assert.ok(!JSON.stringify([content, work.errors]).includes(reason),
      `the second job has the first job's error: ${status}, answer ${JSON.stringify(content)}, errors ${JSON.stringify(work.errors)}`);
    // Codex lists a command as the arguments of its shell.
    const commands = work.commands?.map(({ command }) => [command].flat().at(-1));
    assert.deepEqual(commands, ['echo second-ok'], "the second job's summary must list its own command alone");
    assert.equal(work.errors, undefined, "the second job's summary lists an error, and nothing failed in it");
    await end(second, { status: 'completed', text: finalText });
    if (sent) {
      assert.ok(!requests.some(request => (request.began + request.text).includes(waiting)), 'the message that waited behind the failed turn reached the model');
      assert.equal(refused.meta.interventions[0].state, 'not_delivered', 'what the failed job says of the message that waited');
    }
  },
};
