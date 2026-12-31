// The companion's model starts a subagent, which runs a command and answers. The lead must hear the parent alone: its
// answer, its refusal after the subagent's answer, and the answer it gives once a background subagent has reported.
// The work summary is the exception: it lists what the subagent did as the job's work.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { finalText, firstPrompt } from '../provider.mjs';

const childPrompt = 'Run the child fixture.', childText = 'child-said', childRun = 'echo child-ok', interim = 'interim-answer', reason = 'the fixture refuses the parent';
const child = { description: 'fixture child', prompt: childPrompt };
const agents = {
  // No background: the bridge turns it off for Claude, whose call then waits for the subagent even when asked not to.
  claude: { name: 'Agent', args: { ...child, subagent_type: 'general-purpose' } },
  copilot: { name: 'task', args: { ...child, agent_type: 'general-purpose', name: 'kid', mode: 'sync' }, background: { mode: 'background' } },
  grok: { name: 'Task', args: { ...child, subagent_type: 'generalPurpose', run_in_background: false }, background: { run_in_background: true } },
};

export default {
  tools: ['claude', 'copilot', 'grok'],
  async play({ tool, env, send, script, status, end, signal }) {
    const model = { copilot: env.COPILOT_MODEL }[tool], { name, args, background } = agents[tool];
    // The parent gives its replies in order, and the last one to every later request: a CLI can retry a refusal.
    const run = async (parent, expected, seen) => {
      let answered = 0;
      script(request => {
        if (!request.turn) return;
        const reply = !request.began.includes(childPrompt) ? parent.length > 1 ? parent.shift() : parent[0]
          : request.result ? { text: childText, after: seen?.promise } : { run: childRun };
        if (!reply.status) answered++;
        return reply;
      });
      const sent = await send({ task: firstPrompt, model }), { job_id } = sent;
      if (seen) {
        // The subagent answers only after the lead can see the parent's interim answer. A job that ended early stops this too.
        for (let now; now = await status({ job_id }), now.status === 'running' && now.partial_text !== interim;) await delay(20, undefined, { signal });
        seen.resolve();
      }
      const { notice, result, status: ended } = await end(sent, expected);
      const heard = JSON.stringify([notice, result.content, ended]);
      for (const text of [childPrompt, childText]) assert.ok(!heard.includes(text), `the lead was told "${text}", which is between the companion and its subagent: ${heard}`);
      // Each answered call reports 18 tokens. A CLI that leaves the subagent's out must say so.
      const { usage, work_summary: { commands = [], ...summary } } = result.meta;
      assert.ok(usage?.partial || usage?.total_tokens === 18 * answered,
        `the model answered ${answered} calls, ${18 * answered} tokens. The usage counts ${usage?.total_tokens} and does not say that it is incomplete: ${JSON.stringify(usage)}`);
      assert.deepEqual(commands, [{ command: childRun, exitCode: 0, status: 'completed' }],
        `the subagent ran "${childRun}" and nothing else ran. The job's work summary must list that command once. It lists ${JSON.stringify(commands)} and says ${JSON.stringify(summary.transcript)}`);
      return result;
    };
    const call = { name, args };
    await run([{ call }, { text: finalText }], { status: 'completed', text: finalText });

    const refused = await run([{ call }, { status: 400, message: reason }], { status: 'failed' });
    assert.ok(refused.content.includes(reason), "the lead did not get the model's reason for the failure: " + JSON.stringify(refused.content));

    if (background) await run([{ call: { name, args: { ...args, ...background } } }, { text: interim }, { text: finalText }],
      { status: 'completed', text: interim + '\n\n' + finalText }, Promise.withResolvers());
  },
};
