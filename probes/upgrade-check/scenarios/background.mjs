// The CLI's own background commands. The job lasts until the model has answered the command's result, on each CLI that
// gives the model one. On the others the job ends with the turn, and the command is stopped with it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { finalText, firstPrompt } from '../provider.mjs';

const interim = 'interim-answer', reason = 'the fixture refuses the wake', description = 'fixture';
// Runs until the marker file is removed.
const command = 'echo $$ > busy.pid; echo started > busy; while [ -e busy ]; do sleep 0.1; done; echo command-out';
// What the shell tool is called with, and what comes of it: the CLI `wakes` the model with the command's result, or the
// job ends with the turn and the command is `cut`, or the call is `refused`.
const shells = {
  // The bridge turns Claude's background off, and Claude then does not know the argument.
  claude: [[{ command, description, run_in_background: true }, 'refused']],
  codex: [[{ cmd: command, yield_time_ms: 250 }, 'cut']],
  copilot: [[{ command, description, mode: 'async' }, 'wakes']],
  // OpenCode would wake the model for both. The bridge waits only for a command that the model meant to wait for itself.
  opencode: [[{ command, background: true }, 'cut'], [{ command, timeout: 500 }, 'wakes']],
  grok: [[{ command, description, block_until_ms: 0 }, 'wakes']],
};
// OpenCode gives a result that comes before the turn has ended to that turn, and wakes nobody. Its history shows the end.
function turnEnded({ path, session_id }) {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return db.prepare("SELECT 1 FROM session_message WHERE session_id=? AND type='idle'").get(session_id); } finally { db.close(); }
}
// The process whose pid is in this file, as ps shows it, or nothing when it is gone.
function running(file) {
  const { error, stdout } = spawnSync('ps', ['-o', 'pid=,ppid=,pgid=,command=', '-p', readFileSync(file, 'utf8').trim()], { encoding: 'utf8' });
  if (error) throw error;
  return stdout.trim();
}

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  async play({ tool, env, cwd, send, status, script, end, requests, signal }) {
    const model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    const busy = join(cwd, 'busy');
    const until = async seen => { while (!seen()) await delay(20, undefined, { signal }); };

    // The model starts the command, says something while it runs, and gives `last` to every later request.
    async function run(args, fate, last) {
      const before = requests.length, turns = () => requests.slice(before).filter(request => request.turn);
      script(request => {
        if (!request.turn) return;
        const asked = turns().length;
        return asked === 1 ? { call: { name: request.shell, args } }
          : asked === 2 ? { text: interim, after: fate === 'refused' ? undefined : until(() => existsSync(busy)) } : last;
      });
      const sent = await send({ task: firstPrompt, model }), { job_id } = sent;
      if (fate === 'wakes') {
        // The command ends only after the lead can see the interim answer. A job that ended early stops this too.
        const early = ({ partial_text, transcript }) => partial_text !== interim || tool === 'opencode' && !turnEnded(transcript);
        for (let now; now = await status({ job_id }), now.status === 'running' && early(now);) await delay(20, undefined, { signal });
        rmSync(busy, { force: true });
      }
      // OpenCode's answer is that of its last turn.
      const text = fate !== 'wakes' ? interim : tool === 'opencode' ? finalText : interim + '\n\n' + finalText;
      const { result } = await end(sent, last.status ? { status: 'failed' } : { status: 'completed', text });

      const { usage, work_summary: { commands, errors } } = result.meta, [, second, wake] = turns();
      const answered = last.status ? 2 : turns().length;
      assert.equal(usage.total_tokens, 18 * answered, `the model answered ${answered} calls of 18 tokens each, and the job's usage is ` + JSON.stringify(usage));
      assert.deepEqual(commands?.map(({ command, status, exitCode }) => [command, status, exitCode]),
        [[command, ...{ wakes: ['completed', 0], cut: ['unfinished', undefined], refused: ['failed', undefined] }[fate]]],
        'the summary does not list the command once, with what became of it: ' + JSON.stringify(commands));
      if (fate === 'wakes') assert.match(wake.text + wake.result?.text, /^command-out$|Background task "\d+" completed/m, 'the model was asked again, and not told that its command ended');
      else assert.equal(wake, undefined, 'the model was asked again after its answer');
      if (fate === 'refused') {
        assert.ok(second.result.error && second.result.text.includes('run_in_background') && !existsSync(busy), 'the background call was not refused: ' + JSON.stringify(second.result));
      } else assert.equal(running(join(cwd, 'busy.pid')), '', 'the job has ended, and its command still runs');
      if (last.status) {
        for (const said of [result.content, errors?.[0].message]) assert.ok(said?.includes(reason), "the lead did not get the model's reason for the failure: " + JSON.stringify([result.content, errors]));
      }
      rmSync(busy, { force: true });
    }
    for (const [args, fate] of shells[tool]) {
      await run(args, fate, { text: finalText });
      if (fate === 'wakes') await run(args, fate, { status: 400, message: reason });
    }
  },
};
