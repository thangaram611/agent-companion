import { fork } from 'node:child_process';
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { COMPANIONS } from '../../lib/companion-registry.mjs';
import { codexAppServerContract, compareContracts, REGENERATE_COMMAND } from '../../lib/codex-app-server-contract.mjs';
import { companionEnv, isolatedEnv } from '../free-backends/run.mjs';
import { canonical, compare } from './surface.mjs';

const tools = ['codex', 'claude', 'opencode', 'copilot', 'antigravity', 'grok'];
const groups = new Set();
function kill(pid) {
  try { process.kill(-pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
}
async function inHome(tool, proxyUrl, exercise) {
  const root = mkdtempSync(join(tmpdir(), 'ac-upgrade-'));
  try {
    const env = tool === 'antigravity'
      ? { PATH: process.env.PATH, HOME: join(root, 'home'), TMPDIR: join(root, 'tmp'), LANG: 'en_US.UTF-8' }
      : tool === 'grok' ? isolatedEnv({ root, companion: tool }) : companionEnv({ root, companion: tool, proxyUrl });
    const cwd = join(root, 'work');
    for (const dir of [cwd, env.HOME, env.TMPDIR]) mkdirSync(dir, { recursive: true });
    const { binaryEnv, binaryNames } = COMPANIONS[tool];
    const override = process.env[binaryEnv]?.trim();
    const candidates = (override ? [override] : binaryNames).flatMap(name =>
      name.includes('/') ? [resolve(name)] : env.PATH.split(':').filter(Boolean).map(d => resolve(d, name)));
    const bin = candidates.find(file => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } });
    if (!bin) throw new Error('Executable unavailable');
    env[binaryEnv] = bin;
    return await exercise({ tool, bin, env, cwd, root });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export function probe(tool) {
  return inHome(tool, 'http://127.0.0.1:9', async ({ bin, env, cwd }) => {
    const worker = fork(new URL('./worker.mjs', import.meta.url), [tool, bin], { env: { ...env, PWD: cwd }, cwd,
      detached: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [] });
    if (worker.pid) groups.add(worker.pid);
    return await new Promise((done, fail) => {
      let result;
      let stopped = false;
      const stop = () => {
        if (!worker.pid || stopped) return;
        try { kill(worker.pid); stopped = true; }
        catch (error) { result = { error: 'Could not stop process group ' + worker.pid + ': ' + error.code }; }
      };
      const timer = setTimeout(() => { result = { error: 'Probe deadline exceeded (30 s)' }; stop(); }, 30_000);
      worker.on('error', error => { result = { error: error.message }; });
      worker.once('message', message => { result = message; stop(); });
      worker.once('close', (code, signal) => {
        clearTimeout(timer);
        stop();
        groups.delete(worker.pid);
        if (result?.version) done(result);
        else fail(new Error(result?.error || 'Worker exited ' + (signal || code)));
      });
    });
  });
}

export async function run(selected, accept, live = probe, pins = join(import.meta.dirname, 'pins'), print = console.log) {
  const results = await Promise.all(selected.map(async tool => {
    const start = performance.now();
    let pin, current;
    try {
      if (tool === 'codex') {
        const surface = codexAppServerContract();
        pin = { version: surface.codexVersion, surface };
      } else {
        try { pin = JSON.parse(readFileSync(join(pins, tool + '.json'), 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      current = await live(tool);
      const diff = tool === 'codex' ? compareContracts(pin.surface, current.surface) : compare(pin?.surface, current.surface);
      const changes = ['routing', 'removed', 'changed', 'added'].flatMap(kind => (diff[kind] || []).map(s => kind + ' ' + (s || 'surface')));
      const verdict = changes.length ? 'changed' : tool === 'antigravity' ? 'partial' : 'same';
      return { tool, pin, current, verdict, changes, ms: Math.round(performance.now() - start) };
    } catch (e) { return { tool, pin, current, verdict: 'failed', changes: [e.message], ms: Math.round(performance.now() - start) }; }
  }));
  const failed = results.some(r => r.verdict === 'failed');
  for (const { tool, pin, current, verdict, changes, ms } of results) {
    print([tool, pin?.version || '-', current?.version || '-', verdict, ms + 'ms'].join(' '));
    for (const change of changes) print('  ' + change);
    if (accept && !failed) {
      if (tool === 'codex') { print('  Codex pin generator: ' + REGENERATE_COMMAND); continue; }
      const path = join(pins, tool + '.json');
      const temp = path + '.' + process.pid;
      try { writeFileSync(temp, canonical({ tool, ...current }) + '\n'); renameSync(temp, path); }
      finally { rmSync(temp, { force: true }); }
    }
  }
  return Number(failed || results.some(r => r.verdict === 'changed'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const usage = 'Usage: run.mjs [' + tools.join('|') + ' ...] [--accept], or --live [tool ...] [--only <scenario>] [--accept], or --undo [name ...]. No live pass for antigravity.';
  let args;
  try { args = parseArgs({ allowPositionals: true, options: { live: { type: 'boolean' }, only: { type: 'string' }, accept: { type: 'boolean', default: false }, undo: { type: 'boolean' } } }); }
  catch (cause) { throw new Error(usage, { cause }); }
  const { values: { live, only, accept, undo }, positionals } = args;
  const available = live ? ['claude', 'codex', 'copilot', 'opencode', 'grok'] : tools;
  const selected = [...new Set(positionals)];
  if (undo ? live || accept || only !== undefined : selected.some(x => !available.includes(x)) || (only !== undefined && !live)) throw new Error(usage);
  const stop = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
    stop.abort();
    for (const pid of groups) kill(pid);
  });
  const names = selected.length ? selected : available;
  process.exitCode = undo ? await (await import('./undo.mjs')).runUndo(selected, stop.signal)
    : live ? await (await import('./live.mjs')).runLive(names, inHome, stop.signal, { only, accept })
    : await run(names, accept) || Number(stop.signal.aborted);
}
