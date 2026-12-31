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
  // Codex's call returns at once, and a second one waits. No background: nothing wakes a parent that has ended its turn.
  codex: { name: 'spawn_agent', namespace: 'multi_agent_v1', args: { message: childPrompt },
    wait: ({ result }) => ({ call: { name: 'wait_agent', namespace: 'multi_agent_v1', args: { targets: [JSON.parse(result.text).agent_id] } } }) },
  opencode: { name: 'subagent', args: { ...child, agent: 'general' } },
};
// Codex's newest models have other agent tools, whose subagent can start one of its own. It begins with a copy of its
// parent's history, in which the call that started it reads "aborted". What a request brings back says whose it is.
function nested() {
  const call = (name, args, namespace = 'collaboration') => ({ call: { name, namespace, args } }), spawn = task_name => call('spawn_agent', { task_name, message: childPrompt });
  const started = [spawn('grandkid'), call('exec', `text((await tools.exec_command({ cmd: ${JSON.stringify(childRun)} })).output)`, undefined)], ended = [{ text: childText }, { text: finalText }];
  return ({ result }) => !result ? spawn('kid') : result.text === 'aborted' ? started.shift() : result.text.includes('task_name') ? call('wait_agent', {})
    : result.text.includes('Wait completed.') ? ended.shift() : { text: childText };
}

export default {
  tools: ['claude', 'codex', 'copilot', 'grok', 'opencode'],
  async play({ tool, env, send, script, status, end, signal }) {
    const model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool], { name, args, background, namespace, wait } = agents[tool];
    // The parent gives its replies in order, and the last one to every later request: a CLI can retry a refusal. One that is
    // a function depends on the request.
    const run = async (parent, expected, seen, more) => {
      let answered = 0;
      const next = (reply, request) => typeof reply === 'function' ? reply(request) : reply;
      script(request => {
        if (!request.turn) return;
        const reply = !request.began.includes(childPrompt) ? next(parent.length > 1 ? parent.shift() : parent[0], request)
          : request.result ? { text: childText, after: seen?.promise } : { run: childRun };
        if (!reply.status) answered++;
        return reply;
      });
      const sent = await send({ task: firstPrompt, model, ...more }), { job_id } = sent;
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
      // Codex lists a command as an argv, whose last word is the script.
      assert.deepEqual(commands.map(entry => ({ ...entry, command: [entry.command].flat().at(-1) })), [{ command: childRun, exitCode: 0, status: 'completed' }],
        `the subagent ran "${childRun}" and nothing else ran. The job's work summary must list that command once. It lists ${JSON.stringify(commands)} and says ${JSON.stringify(summary.transcript)}`);
      return result;
    };
    const call = { name, namespace, args }, start = [{ call }, ...(wait ? [wait] : [])];
    // OpenCode has no call that waits: each returns at once, the turn ends, and the subagent's report starts the next one.
    if (tool === 'opencode') {
      await run([{ call }, { text: interim }, { text: finalText }], { status: 'completed', text: finalText }, Promise.withResolvers());
      const { content } = await run([{ call }, { text: interim }, { status: 400, message: reason }], { status: 'failed' }, Promise.withResolvers());
      assert.ok(content.includes(reason), "the lead did not get the model's reason for the failure: " + JSON.stringify(content));
      return;
    }

    await run([...start, { text: finalText }], { status: 'completed', text: finalText });

    const refused = await run([...start, { status: 400, message: reason }], { status: 'failed' });
    assert.ok(refused.content.includes(reason), "the lead did not get the model's reason for the failure: " + JSON.stringify(refused.content));

    if (background) await run([{ call: { name, args: { ...args, ...background } } }, { text: interim }, { text: finalText }],
      { status: 'completed', text: interim + '\n\n' + finalText }, Promise.withResolvers());

    if (tool === 'codex') await run([nested()], { status: 'completed', text: finalText }, undefined, { model: 'gpt-5.6-sol' });

    if (tool === 'grok') {
      // Grok gives no tokens for a subagent that another one started, nor for one that is continued, here by the thread's next job.
      const ask = (prompt, more) => ({ call: { name, args: { ...args, prompt, ...more } } });
      let kid;
      const { thread } = await run([ask('Start another.'), { call }, { text: childText }, ({ result }) => { kid = /Agent ID: ([\w-]+)/.exec(result.text)[1]; return { text: finalText }; }],
        { status: 'completed', text: finalText });
      await run([() => ask('Go on.', { resume: kid }), { run: childRun }, { text: childText }, { text: finalText }], { status: 'completed', text: finalText }, undefined, { thread });
    }
  },
};
