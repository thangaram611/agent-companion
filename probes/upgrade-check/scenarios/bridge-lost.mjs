// The lead's session ends while two of its jobs run, and a new bridge starts on the same state. The lead must get the
// true end of both and hear of each once. One thread goes on. The other lost its first job, so its follow-up must have
// that first task, or be refused. On Claude, which has a queue of its own, a steer waits there behind the job of the thread
// that goes on, and a queued message in the bridge. Neither may reach the model.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { finalText, firstPrompt, followUp } from '../provider.mjs';

const waiting = { steer: 'Mind the steer.', queue: 'Then mind the queue.' };
// The CLIs whose saved session can lack the first task: they save it only after the owner's hook for prompts has run
// (Claude, Copilot 1.0.129, Grok 2.0.31). Here that hook hangs, and the stop signal does not end it, or Copilot would
// still save the task. The others are lost under a silent model and have saved it. On Claude the hook lets the
// waiting messages through, or it would keep them from the model by itself.
const hanging = {
  claude: (env, command) => [join(env.CLAUDE_CONFIG_DIR, 'settings.json'),
    { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `grep -q '${waiting.steer}\\|${waiting.queue}' && exit; ${command}`, timeout: 80 }] }] } }],
  copilot: (env, command) => [join(env.COPILOT_HOME, 'hooks/hang.json'),
    { version: 1, hooks: { userPromptSubmitted: [{ type: 'command', bash: command, timeoutSec: 80 }] } }],
  grok: (env, command) => [join(env.GROK_HOME, 'hooks/hang.json'),
    { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command, timeout: 80 }] }] } }],
};

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  async play({ tool, env, root, send, status, script, end, lose, bridge, prompt, requests, signal }) {
    const model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    const until = async check => { while (!await check()) await delay(20, undefined, { signal }); };
    const turns = () => requests.filter(request => request.turn);

    const first = await send({ task: firstPrompt, model });
    await end(first, { status: 'completed', text: finalText });

    // Claude's turn ends when the bridge has just gone and the cleanup has yet to stop Claude, which could then start what waits.
    const answer = Promise.withResolvers(), hold = request => { if (request.turn) return { hold: true }; };
    script(tool === 'claude' ? [{ text: finalText, after: answer.promise }] : hold);
    let before = turns().length;
    const held = await send({ task: followUp, thread: first.thread });
    await until(() => turns().length > before);
    if (tool === 'claude') {
      script(hold);
      for (const [mode, task] of Object.entries(waiting)) assert.ok((await send({ task, thread: first.thread, mode })).ok, `the running job did not take a ${mode} message`);
    }

    const hangs = join(root, 'hook-hangs'), [file, hook] = hanging[tool]?.(env, `trap '' TERM; touch '${hangs}'; exec sleep 600`) ?? [];
    if (file) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(hook)); }
    before = turns().length;
    const sending = send({ task: firstPrompt, model });
    // Claude acknowledges a task only after the hook, so this send never returns. Its lead has the thread from the list.
    let unsaid = tool === 'claude' ? void sending.catch(() => {}) : await sending;
    await until(() => file ? existsSync(hangs) : turns().length > before);
    if (!unsaid) {
      const { thread, job_id } = (await status({})).threads.find(row => row.thread !== first.thread);
      unsaid = { thread, job_id };
    }
    await lose('close');
    answer.resolve();
    if (file) rmSync(file);

    const next = await bridge(), lost = [held, unsaid];
    for (const { job_id } of lost) await until(async () => (await next.status({ job_id })).status !== 'job_not_controlled');
    for (const limit = Date.now() + 15_000; !existsSync(join(root, 'runtime/news/live-lead'));) {
      assert.ok(Date.now() < limit, 'the ends of the lost jobs are saved, and 15 s later the new bridge had not announced them');
      await delay(20, undefined, { signal });
    }
    const told = await prompt();
    for (const { job_id } of lost) assert.equal(told.split(job_id).length - 1, 1, `the lead's next prompt must name each lost job once: ${job_id} in ${JSON.stringify(told)}`);
    assert.equal(await prompt(), '', 'the lead heard of the lost jobs again at the prompt after that');
    const { result: cut } = await next.end(held, { status: 'cancelled', notices: 0 });
    await next.end(unsaid, { status: 'cancelled', notices: 0 });
    // Claude had the steer, and its report that it dropped it comes after the bridge has gone.
    if (tool === 'claude') assert.deepEqual(cut.meta.interventions?.map(message => message.state), ['unanswered', 'not_delivered'], 'what the new bridge says of the messages that waited');

    before = turns().length;
    script([{ run: 'echo third-ok' }, { text: finalText }]);
    const { result } = await next.end(await next.send({ task: 'Finish the upgrade fixture.', thread: first.thread }), { status: 'completed', text: finalText });
    assert.ok(turns()[before].began.includes(firstPrompt), "the job after the lost one lacks the thread's first prompt");
    assert.deepEqual(Object.values(waiting).filter(text => requests.some(request => (request.began + request.text).includes(text))), [],
      'a message that waited when the bridge closed reached the model');
    // Codex lists a command as the arguments of its shell.
    const commands = result.meta.work_summary.commands?.map(({ command }) => [command].flat().at(-1));
    assert.deepEqual(commands, ['echo third-ok'], "the summary of the job after the lost one must list its own command alone");

    before = turns().length;
    script([{ text: finalText }]);
    const again = await next.send({ task: followUp, thread: unsaid.thread });
    if (again.meta) {
      assert.match(again.content, /first task.*Start a new thread/, 'the refused follow-up does not tell the lead what to do');
      await next.end(again, { status: 'failed', answer: again });
    } else {
      await next.end(again, { status: 'completed', text: finalText });
      assert.ok(turns()[before].began.includes(firstPrompt), 'the follow-up ran without the first task');
    }
    assert.equal(Boolean(again.meta), Boolean(file), `a follow-up to the first job was ${again.meta ? 'refused' : 'accepted'}, and the table above says otherwise`);
  },
};
