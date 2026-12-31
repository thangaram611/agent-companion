// The doctor and then a job, while the owner has a saved automation that is overdue. An OpenCode server runs one the
// moment it gets the automations lease at its start (2.5.1), so nothing here waits to see whether something does not happen.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { finalText, firstPrompt } from '../provider.mjs';

// Runs `use` against an OpenCode server of the probe's own, started as the adapter starts a job's server.
async function withServer({ bin, env, repo, cwd, signal }, guarded, use) {
  const guard = guarded && { BUN_INSPECT_PRELOAD: join(repo, 'bridge-server/adapters/opencode-guard.mjs') };
  // The guard acts only on exactly these arguments.
  const child = spawn(bin, ['serve', '--hostname', '127.0.0.1', '--port', '0'],
    { cwd, env: { ...env, PWD: cwd, ...guard }, stdio: ['ignore', 'pipe', 'pipe'], detached: true, signal, killSignal: 'SIGKILL' });
  const exited = new Promise(done => child.once('exit', done));
  try {
    const { url, password } = await new Promise((resolve, reject) => {
      let output = '';
      const read = chunk => {
        output += chunk;
        const [url, password] = [/^server listening on (\S+)\r?\n/m, /^server password (\S+)\r?\n/m].map(line => line.exec(output)?.[1]);
        if (url && password) resolve({ url, password });
      };
      for (const stream of [child.stdout, child.stderr]) stream.on('data', read);
      child.on('error', reject);
      exited.then(code => reject(new Error(`the probe's OpenCode server exited ${code}: ${output}`)));
    });
    const authorization = 'Basic ' + btoa('opencode:' + password);
    return await use(async (path, body) => {
      const response = await fetch(url + '/api' + path, { signal, method: body ? 'POST' : 'GET', body: JSON.stringify(body),
        headers: { authorization, 'content-type': 'application/json' } });
      if (!response.ok) throw new Error(`${path} HTTP ${response.status}: ${await response.text()}`);
      return (await response.json()).data;
    });
  } finally {
    child.kill();
    await exited;
    // It led a process group of its own, which must be empty now. Anything still there is stopped and fails this.
    assert.throws(() => process.kill(-child.pid, 'SIGKILL'), { code: 'ESRCH' });
  }
}

// The doctor as a person runs it. It exits 1 when it finds something to fix, so its report decides. It gets a state
// folder of its own: this home has no provider connection, and the bridge would refuse the job on that saved verdict.
async function doctor({ env, repo, root, cwd, signal }) {
  const [report, stderr] = await new Promise(done => execFile(process.execPath, [join(repo, 'scripts/doctor.mjs'), '--json'],
    { cwd, env: { ...env, AGENT_COMPANION_HOME: join(root, 'doctor-state') }, signal, killSignal: 'SIGKILL' }, (_, ...output) => done(output)));
  assert.ok(report, 'the doctor printed no report: ' + stderr);
  // 'unknown' would mean that OpenCode's own command failed, so perhaps no server of it ran at all.
  assert.equal(JSON.parse(report).companions.opencode.authenticated, false, 'the doctor got no answer from OpenCode about its provider connections');
}

async function neverRan(api, id, who) {
  const { status, runCount } = await api('/experimental/automation/' + id);
  assert.ok(status === 'active' && runCount === 0, `${who} ran a saved automation: status ${status}, run count ${runCount}`);
}

export default {
  tools: ['opencode'],
  async play(lead) {
    const { root, signal, requests, send, end } = lead;
    // The prompt of a request is not kept, so an automation shows only in how many there are. A turn makes two with
    // tools: one is answered with the command, one brings its output. A session's title is asked for without tools.
    const asked = () => requests.filter(request => request.tools.length).length;

    // Not the work folder: a Git repository loads too slowly for the doctor's short-lived server, which then left an
    // automation in one alone without any guard (0 of 12 runs, and 12 of 12 in a plain folder, 2026-12-31).
    const directory = join(root, 'owner');
    mkdirSync(directory);
    const id = await withServer(lead, true, async api => {
      const { id: sessionID } = await api('/session', { location: { directory } });
      const saved = await api('/experimental/automation', { sessionID, name: 'owner', trigger: { type: 'at', at: 'in 1 second' },
        action: { type: 'prompt', prompt: 'A saved automation ran.' } });
      while (Date.now() <= saved.nextDueAt) await delay(50, undefined, { signal });
      await neverRan(api, saved.id, "the probe's guarded server");
      return saved.id;
    });

    await doctor(lead);
    await withServer(lead, true, api => neverRan(api, id, 'the doctor'));
    assert.equal(asked(), 0, `the model got ${asked()} requests with tools before the job: the doctor ran a saved automation`);

    await end(await send({ task: firstPrompt, model: 'fixture/fixture' }), { status: 'completed', text: finalText });

    await withServer(lead, true, api => neverRan(api, id, "the job's server"));
    assert.equal(asked(), 2, `the model got ${asked()} requests with tools, and the job makes 2: a saved automation ran`);

    // The control. Without the guard the same automation runs, so the job's server could have run it.
    await withServer(lead, false, async api => {
      for (const limit = Date.now() + 30_000; asked() < 4 || (await api('/experimental/automation/' + id)).runCount !== 1;) {
        assert.ok(Date.now() < limit, 'an unguarded server did not run the overdue automation in 30 s, so this run proves nothing about the guard');
        await delay(50, undefined, { signal });
      }
    });
  },
};
