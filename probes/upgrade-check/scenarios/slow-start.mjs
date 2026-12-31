// A machine under load: the CLI needs 20 s to start, and in the next job every second listing of the processes stalls.
// Both jobs must complete, and the bridge must have seen the second one's processes go.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { finalText, firstPrompt, followUp } from '../provider.mjs';

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  prepare({ tool, bin, env, root }) {
    const dir = join(root, 'bin'), write = (name, lines) => writeFileSync(join(dir, name), `#!/bin/sh\n${lines}\n`, { mode: 0o755 });
    mkdirSync(dir);
    writeFileSync(join(root, 'slow'), '');
    // The first start alone is slow. The bridge asks Codex for two more things, with limits of their own: its version (5 s,
    // or the send is refused) and its schema (30 s, for the doctor). It calls the other CLIs for nothing but the job.
    write(tool, `case "$*" in --version|*generate-json-schema*) ;; *) mv '${root}/slow' '${root}/slept' 2>/dev/null && sleep 20 ;; esac
exec '${bin}' "$@"`);
    if (tool === 'codex') write('codex-code-mode-host', `exec '${join(dirname(realpathSync(bin)), 'codex-code-mode-host')}' "$@"`);
    env[tool.toUpperCase() + '_BIN'] = join(dir, tool);
    // While `stalls` exists, every second listing the bridge asks for takes 3 s, and the bridge gives it 1 s. So one stalls
    // at the job's start and one at its close, however many come between, and asking again is enough each time.
    write('ps', `if [ -e '${root}/stalls' ] && [ "$*" = '-axo pid=,ppid=,pgid=,lstart=,stat=' ]; then
  if mkdir '${root}/stalled' 2>/dev/null; then sleep 3 >/dev/null 2>&1; else rmdir '${root}/stalled'; fi
fi
PATH='${env.PATH}'; exec ps "$@"`);
    env.PATH = `${dir}:${env.PATH}`;
  },
  async play({ tool, env, root, send, script, end }) {
    const model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    const first = await send({ task: firstPrompt, model });
    // Not `ok`: a first message that Claude never confirmed comes back with ok true and status failed.
    assert.equal(first.status, 'still_running', 'the CLI needs 20 s to start, and the job failed: ' + JSON.stringify(first));
    assert.ok(existsSync(join(root, 'slept')), 'the CLI did not start through the slow wrapper, so this proves nothing');
    await end(first, { status: 'completed', text: finalText });

    writeFileSync(join(root, 'stalls'), '');
    script([{ run: 'echo second-ok' }, { text: finalText }]);
    const second = await send({ task: followUp, thread: first.thread });
    assert.equal(second.status, 'still_running', 'a process listing stalled as the job started, and the job failed: ' + JSON.stringify(second));
    await end(second, { status: 'completed', text: finalText });
    rmSync(join(root, 'stalls'));
  },
};
