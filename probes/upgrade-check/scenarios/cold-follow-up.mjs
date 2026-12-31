// Two jobs on one thread. The second starts a new process and must have the first in its history, not in its summary.
import assert from 'node:assert/strict';
import { finalText, firstPrompt, followUp } from '../provider.mjs';

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  async play({ tool, env, send, script, end, requests }) {
    const model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    const first = await send({ task: firstPrompt, model });
    await end(first, { status: 'completed', text: finalText });
    const before = requests.length;
    // Another command than the first job's, so that a summary shows whose it lists.
    script([{ run: 'echo second-ok' }, { text: finalText }]);
    const { result } = await end(await send({ task: followUp, thread: first.thread }), { status: 'completed', text: finalText });
    const second = requests.slice(before).filter(request => request.turn);
    assert.ok(second[0]?.replayed, "the second job's first request lacks the earlier prompt and answer");
    assert.match(second[1]?.result?.text ?? '', /second-ok/, 'the model never got second-ok back from the second command');
    // Codex lists a command as the arguments of its shell.
    const commands = result.meta.work_summary.commands?.map(({ command }) => [command].flat().at(-1));
    assert.deepEqual(commands, ['echo second-ok'], "the second job's summary must list its own command alone");
  },
};
