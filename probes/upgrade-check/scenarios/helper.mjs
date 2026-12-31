// An ordinary command returns and leaves a helper behind, such as a server that it started. It must be gone after the job.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { finalText, firstPrompt } from '../provider.mjs';

const leave = (helper, file) => `${helper} > /dev/null 2>&1 & echo $! > ${file}`;
// The process whose pid is in this file, as ps shows it, or nothing when it is gone.
function running(file) {
  const { error, stdout } = spawnSync('ps', ['-o', 'pid=,ppid=,pgid=,command=', '-p', readFileSync(file, 'utf8').trim()], { encoding: 'utf8' });
  if (error) throw error;
  return stdout.trim();
}

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  async play({ tool, env, cwd, send, script, end, signal }) {
    const model = { copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    // The bridge lists the job's processes every 2 s. The first shell stays through a listing and then leaves its helper,
    // which only the shell's process group ties to the job. The second shell is gone before a listing can show it. Codex
    // stops that helper itself and OpenCode reports the shell's pid. The other three do neither, a limit in
    // docs/MVP_TRACKER.md. Each helper sleeps for a time of its own, which tells in a red row whose it is.
    for (const [helper, before] of [['sleep 320', 'sleep 5; '], ...(['codex', 'opencode'].includes(tool) ? [['sleep 300', '']] : [])]) {
      const helpers = [[join(cwd, 'command.pid'), helper]];
      if (tool === 'copilot') {
        // Copilot starts an MCP server in its own process group and exits by itself. What the server left behind is then
        // found through that group.
        helpers.push([join(cwd, 'server.pid'), 'sleep 400']);
        mkdirSync(env.COPILOT_HOME, { recursive: true });
        writeFileSync(join(env.COPILOT_HOME, 'mcp-config.json'),
          JSON.stringify({ mcpServers: { fixture: { type: 'local', command: 'sh', args: ['-c', leave('sleep 400', helpers[1][0])], tools: ['*'] } } }));
      }
      const started = async () => { while (!helpers.every(([file]) => existsSync(file))) await delay(20, undefined, { signal }); };
      const left = () => helpers.filter(([file, helper]) => existsSync(file) && running(file).endsWith(helper));
      script([{ run: before + leave(helper, 'command.pid') }, { text: finalText, after: started() }]);
      try {
        await end(await send({ task: firstPrompt, model }), { status: 'completed', text: finalText });
        assert.ok(!left().length, 'the job has ended, and a helper that it left behind still runs (pid, parent, group, command): ' + left().map(([file]) => running(file)).join('; '));
      } finally { for (const [file] of left()) process.kill(Number(readFileSync(file, 'utf8')), 'SIGKILL'); }
    }
  },
};
