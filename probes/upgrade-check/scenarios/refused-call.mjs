// The provider refuses a call in the middle of a job. The jobs: refused for good after a command; refused once; refused for
// as long as the CLI asks, until the lead cancels; refused, then answered, then cancelled. The lead must get the reason, what
// was done before it, and the news that a CLI is retrying. A job cancelled during a retry names it, and one cancelled later does not.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { finalText, firstPrompt } from '../provider.mjs';

const reason = 'the fixture refuses this call';
// xAI's own answer once a free allowance is used up. Grok's error message for it says only "Rate limited".
const code = 'subscription:free-usage-exhausted', usedUp = "You've used all the included free usage for model fixture for now. Usage resets over a "
  + 'rolling 24-hour window — tokens (actual/limit): 641435/600000. Upgrade to a Grok subscription for higher limits: https://grok.com/supergrok';
// What ends a turn at once, or after one more call on Grok. OpenCode retries a 500 that does not say otherwise.
const final = { grok: { status: 429, body: { code, error: usedUp } }, opencode: { status: 500, message: reason, headers: { 'x-should-retry': 'false' } } };
// All five ask again after a 503, and Codex, which has its own words for a 500 and a 429, passes this reason on.
const passing = { status: 503, message: reason };
// The CLIs that say so in a form the bridge can read. Copilot says it only in an English line of text.
const reportsRetry = ['claude', 'codex', 'opencode', 'grok'];

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  async play({ tool, env, cwd, send, status, cancel, script, end, signal }) {
    const model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    let answered, refused;
    // `refuses` says which of the job's model calls are refused, counted from 0. The others run a command, then answer.
    const start = (refusal, refuses, run = 'echo work-done') => {
      let calls = 0;
      answered = refused = 0;
      script(request => {
        if (!request.turn) return;
        if (refuses(calls++)) { refused++; return refusal; }
        answered++;
        return request.result ? { text: finalText } : { run };
      });
      return send({ task: firstPrompt, model });
    };
    const counted = ({ usage }) => assert.equal(usage?.total_tokens, 18 * answered,
      `the model answered ${answered} calls of 18 tokens each, and the job's usage is ` + JSON.stringify(usage));

    const said = tool === 'grok' ? `${code}: ${usedUp}` : reason;
    const { content, meta } = (await end(await start(final[tool] ?? { status: 400, message: reason }, call => call > 0),
      { status: 'failed', text: tool === 'opencode' ? reason : undefined })).result;
    assert.ok(content.includes(said), "the lead did not get the provider's reason for the failure: " + JSON.stringify(content));
    const { commands, errors } = meta.work_summary;
    // Codex lists a command as the arguments of its shell.
    assert.deepEqual(commands?.map(({ command, status, exitCode }) => [[command].flat().at(-1), status, exitCode]), [['echo work-done', 'completed', 0]],
      'the summary must list the command that ran before the refusal, once');
    assert.ok(errors?.length === 1 && errors[0].message.includes(said), "the summary does not list the provider's reason once: " + JSON.stringify(errors));
    counted(meta);
    if (tool === 'opencode') assert.equal(refused, 1, 'OpenCode asked again after an answer that said not to');

    counted((await end(await start(passing, call => call === 0), { status: 'completed', text: finalText })).result.meta);

    // Codex speaks of a retry only after every fifth call. The others wait longer after each one, so the third call is late enough.
    const enough = tool === 'codex' ? 10 : 3;
    const retrying = async ({ job_id }) => {
      let now;
      do { await delay(20, undefined, { signal }); now = await status({ job_id }); }
      while (now.status === 'running' && refused < enough && !(now.retry && refused > 1));
      const { activity, active_command, retry } = now;
      if (reportsRetry.includes(tool)) assert.ok(retry, `the provider refused ${refused} calls, and companion_status shows no retry on the ${now.status} job: ` + JSON.stringify({ activity, active_command, retry }));
      else assert.equal(now.status, 'running', `the job ended after ${refused} refused calls, while the CLI should still ask`);
    };
    const cancelled = async (sent, { job_id } = sent) => (await end(sent, { status: 'cancelled', answer: await cancel({ job_id }) })).result.meta.work_summary.errors;

    // Codex gives up after 30 calls in 26 s. Copilot does after 6, but says how many seconds it waited, which is never the same.
    if (tool === 'codex') {
      const sent = await start(passing, () => true);
      await retrying(sent);
      const gone = (await end(sent, { status: 'failed' })).result;
      assert.ok(gone.content.includes(reason), "the lead did not get the provider's reason for the failure: " + JSON.stringify(gone.content));
    }

    const hung = await start(passing, () => true);
    await retrying(hung);
    const named = await cancelled(hung);
    // Claude reports only the class of a refusal. An entry of its own type says that this one did not end the job.
    if (reportsRetry.includes(tool)) assert.ok(named?.length === 1 && named[0].type === 'retrying' && named[0].message.includes(tool === 'claude' ? 'server_error' : reason),
      'the job was cancelled while its CLI asked a refused call again, and its summary does not name that refusal once: ' + JSON.stringify(named));
    else assert.equal(named, undefined, 'the summary has an error from a CLI that reports no retry: ' + JSON.stringify(named));

    let refusing = true;
    const passed = await start(passing, () => refusing, 'echo started > started; sleep 30');
    await retrying(passed);
    refusing = false;
    // Codex says nothing of the answered call before its command. The command can run some milliseconds before the bridge hears
    // of it, and the retry is over only then. The other way round, a cancel can come before the usage of the call.
    while (!existsSync(join(cwd, 'started')) || !(await status({ job_id: passed.job_id })).active_command) await delay(20, undefined, { signal });
    assert.equal(await cancelled(passed), undefined, 'the retry had succeeded before the job was cancelled, and its summary still names an error');
  },
};
