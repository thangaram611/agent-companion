// install-deps.sh integration tests via shell-out.
//
// Two bugs are pinned here.
//
// 1. The lock wait budget (60s) exceeded this hook's own timeout in hooks.json
//    (55s). The host killed the hook mid-sleep, so the clean "someone else is
//    installing, let them finish" bail-out was unreachable dead code and a
//    contended SessionStart surfaced as a hard hook kill instead.
//
// 2. The lock recorded the SHELL's pid. npm outlives this shell — the hook has
//    a hard timeout and when the host kills it npm is orphaned and keeps
//    installing — so that kill made the lock instantly look stale and the next
//    session started a second `npm ci` on top of a live one, corrupting exactly
//    the node_modules the lock exists to protect. The lock must track the npm
//    child, not its parent.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, rmSync, chmodSync, lstatSync, readdirSync, symlinkSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = resolve(fileURLToPath(import.meta.url), '..');
const SCRIPT = join(__dirname, 'install-deps.sh');

// A fake plugin root: just enough for install-deps.sh to consider it real.
function makeRoot({ npmBody }) {
  const dir = mkdtempSync(join(tmpdir(), 'install-deps-'));
  const root = join(dir, 'root');
  mkdirSync(join(root, 'bridge-server'), { recursive: true });
  mkdirSync(join(root, 'hooks'), { recursive: true });
  writeFileSync(join(root, 'bridge-server', 'package.json'), JSON.stringify({ name: 'fake', version: '1.0.0' }));
  for (const file of ['node-tools.sh', 'host-paths.sh']) writeFileSync(join(root, 'hooks', file), readFileSync(join(__dirname, file)));
  const npm = join(dir, 'fake-npm');
  writeFileSync(npm, npmBody);
  chmodSync(npm, 0o755);
  const data = join(dir, 'data');
  mkdirSync(data, { recursive: true });
  return { dir, root, npm, data, persist: join(data, 'bridge-server'), lock: join(data, 'bridge-server', '.install.lock.d') };
}

function envFor(ctx, extra = {}) {
  return {
    ...process.env,
    CLAUDE_PLUGIN_ROOT: ctx.root,
    CLAUDE_PLUGIN_DATA: ctx.data,
    AGENT_COMPANION_NPM: ctx.npm,
    ...extra,
  };
}

function runSync(ctx, extra = {}) {
  try {
    const stdout = execFileSync('bash', [SCRIPT], { env: envFor(ctx, extra), encoding: 'utf8' });
    return { code: 0, stdout };
  } catch (err) {
    return { code: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
  }
}

function alive(pid) {
  try { process.kill(Number(pid), 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 8_000, everyMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(everyMs);
  }
  return false;
}

// --- the budget invariant ---------------------------------------------------

test('lock wait budget stays under this hook\'s timeout in every hooks manifest', () => {
  const src = readFileSync(SCRIPT, 'utf8');
  const declared = Number(src.match(/^HOOK_TIMEOUT_SEC=(\d+)$/m)?.[1]);
  const wait = Number(src.match(/^LOCK_WAIT_SEC=(\d+)$/m)?.[1]);
  assert.ok(Number.isInteger(declared) && Number.isInteger(wait), 'both budgets must be declared');

  // The script is registered by BOTH hosts (hooks.json for Claude Code,
  // hooks-codex.json for Codex). A budget that only clears one host's timeout
  // still leaves the bail-out unreachable on the other.
  const manifests = readdirSync(__dirname).filter((f) => /^hooks.*\.json$/.test(f));
  assert.ok(manifests.length >= 2, `expected both host manifests, found ${manifests.join(', ')}`);

  let registrations = 0;
  for (const file of manifests) {
    const hooks = JSON.parse(readFileSync(join(__dirname, file), 'utf8')).hooks || {};
    for (const groups of Object.values(hooks)) {
      for (const entry of groups.flatMap((g) => g.hooks || [])) {
        if (!entry.command.includes('install-deps.sh')) continue;
        registrations += 1;
        assert.equal(declared, entry.timeout, `${file}: the script's copy of the hook timeout has drifted`);
        assert.ok(
          wait < entry.timeout,
          `${file}: lock wait (${wait}s) must be under the hook timeout (${entry.timeout}s) or the bail-out below it is unreachable`,
        );
      }
    }
  }
  assert.ok(registrations >= 2, `install-deps.sh should be registered by both hosts, found ${registrations}`);
});

// --- lock ownership ---------------------------------------------------------

test('the lock names the npm process, and survives the hook shell being killed', async () => {
  // npm records its own pid, then stays busy long enough for us to inspect.
  const ctx = makeRoot({ npmBody: `#!/bin/bash\necho $$ > "$NPM_PID_FILE"\nsleep 20\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n` });
  const pidFile = join(ctx.dir, 'npm.pid');
  const child = spawn('bash', [SCRIPT], { env: envFor(ctx, { NPM_PID_FILE: pidFile }), stdio: 'ignore' });
  try {
    assert.ok(await waitFor(() => existsSync(pidFile)), 'fake npm should have started');
    const npmPid = readFileSync(pidFile, 'utf8').trim();

    assert.ok(await waitFor(() => {
      try { return readFileSync(join(ctx.lock, 'pid'), 'utf8').trim() === npmPid; } catch { return false; }
    }), 'the lock must record npm\'s pid, not the shell\'s');

    // Simulate the host enforcing the hook timeout. SIGKILL: no trap can run.
    child.kill('SIGKILL');
    await new Promise((r) => child.on('close', r));

    assert.ok(existsSync(ctx.lock), 'the lock must outlive the killed shell — npm is still writing node_modules');
    const holder = readFileSync(join(ctx.lock, 'pid'), 'utf8').trim();
    assert.equal(holder, npmPid);
    assert.ok(alive(holder), 'the recorded holder must be the live npm process');

    // A session starting now must see a HELD lock and stand down, rather than
    // reading a dead shell pid, calling the lock stale, and racing npm. The
    // budget is shrunk here only so this assertion doesn't cost 45s of wall
    // clock; the real budget is pinned by the invariant test above.
    const second = runSync(ctx, {
      NPM_PID_FILE: join(ctx.dir, 'npm2.pid'),
      AGENT_COMPANION_LOCK_WAIT_SEC: '2',
    });
    assert.equal(second.code, 0, 'the contended path must bail out cleanly, keeping the hook banner green');
    assert.equal(existsSync(join(ctx.dir, 'npm2.pid')), false, 'a second npm must not run against the same target');

    process.kill(Number(npmPid), 'SIGKILL');
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('SIGTERM leaves the lock with the live npm, not released', async () => {
  // SIGKILL (above) runs no trap at all, so it cannot exercise release_lock's
  // ownership guard — the actual core of this fix. SIGTERM does run the trap,
  // and the pre-fix trap (`rm -rf "$LOCK_DIR"` unconditionally) released a lock
  // that npm was still holding while it wrote node_modules.
  const ctx = makeRoot({ npmBody: `#!/bin/bash\necho $$ > "$NPM_PID_FILE"\nsleep 20\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n` });
  const pidFile = join(ctx.dir, 'npm.pid');
  const child = spawn('bash', [SCRIPT], { env: envFor(ctx, { NPM_PID_FILE: pidFile }), stdio: 'ignore' });
  try {
    assert.ok(await waitFor(() => existsSync(pidFile)), 'fake npm should have started');
    const npmPid = readFileSync(pidFile, 'utf8').trim();
    assert.ok(await waitFor(() => {
      try { return readFileSync(join(ctx.lock, 'pid'), 'utf8').trim() === npmPid; } catch { return false; }
    }));

    child.kill('SIGTERM');
    await new Promise((r) => child.on('close', r));

    assert.ok(alive(npmPid), 'npm outlives the shell — it is orphaned, not killed');
    assert.ok(existsSync(ctx.lock), 'the trap must NOT release a lock npm still holds');
    assert.equal(readFileSync(join(ctx.lock, 'pid'), 'utf8').trim(), npmPid);

    process.kill(Number(npmPid), 'SIGKILL');
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a killed waiter never disturbs the lock it was waiting on', async () => {
  // A waiter has not armed the trap yet — it acquires the lock and the trap in
  // the same branch — so it owns nothing and must leave the holder's lock
  // exactly as it found it, however it dies.
  const ctx = makeRoot({ npmBody: '#!/bin/bash\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n' });
  try {
    mkdirSync(ctx.lock, { recursive: true });
    writeFileSync(join(ctx.lock, 'pid'), String(process.pid));
    const child = spawn('bash', [SCRIPT], { env: envFor(ctx, { AGENT_COMPANION_LOCK_WAIT_SEC: '40' }), stdio: 'ignore' });
    await sleep(400);
    child.kill('SIGTERM');
    await new Promise((r) => child.on('close', r));

    assert.ok(existsSync(ctx.lock), 'the holder\'s lock must survive a waiter being killed');
    assert.equal(readFileSync(join(ctx.lock, 'pid'), 'utf8').trim(), String(process.pid));
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a lock with no recorded holder is reclaimed once it is clearly orphaned', async () => {
  // The shell died between `mkdir` and the pid write. Pre-fix, HOLDER was empty
  // so the stale branch never fired and this lock was immortal: deps silently
  // never install, on every future session, forever.
  const ctx = makeRoot({ npmBody: '#!/bin/bash\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n' });
  try {
    mkdirSync(ctx.lock, { recursive: true });
    // Age it past LOCK_ORPHAN_MIN (1 min) without waiting a real minute.
    execFileSync('bash', ['-c', `touch -t 200101010000 "${ctx.lock}"`]);

    const r = runSync(ctx, { AGENT_COMPANION_LOCK_WAIT_SEC: '3' });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /deps ready/, 'an orphaned pid-less lock must not wedge installation forever');
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a fresh pid-less lock is respected, not stolen', async () => {
  // The counterpart: within the mkdir→pid-write window the lock is legitimate
  // and must be left alone, or the reclaim would itself become a race.
  const ctx = makeRoot({ npmBody: '#!/bin/bash\necho ran >> "$NPM_RUNS"\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n' });
  const runs = join(ctx.dir, 'runs');
  try {
    mkdirSync(ctx.lock, { recursive: true });
    const r = runSync(ctx, { NPM_RUNS: runs, AGENT_COMPANION_LOCK_WAIT_SEC: '2' });
    assert.equal(r.code, 0);
    assert.equal(existsSync(runs), false, 'a freshly created lock must be waited on, not reclaimed');
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('strict callers receive EX_TEMPFAIL while another installer owns the lock', () => {
  const ctx = makeRoot({ npmBody: '#!/bin/bash\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n' });
  try {
    mkdirSync(ctx.lock, { recursive: true });
    writeFileSync(join(ctx.lock, 'pid'), String(process.pid));

    const hook = runSync(ctx, { AGENT_COMPANION_LOCK_WAIT_SEC: '1' });
    assert.equal(hook.code, 0, 'normal SessionStart callers keep the quiet contention contract');

    const launcher = runSync(ctx, {
      AGENT_COMPANION_LOCK_WAIT_SEC: '1',
      AGENT_COMPANION_REQUIRE_DEPS: '1',
    });
    assert.equal(launcher.code, 75);
    assert.match(launcher.stderr, /dependency install is still held/);
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a malformed lock-wait override is ignored without erroring', () => {
  const ctx = makeRoot({ npmBody: '#!/bin/bash\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n' });
  try {
    for (const bad of ['abc', '0', '-5', '999']) {
      const r = runSync(ctx, { AGENT_COMPANION_LOCK_WAIT_SEC: bad });
      assert.equal(r.code, 0, `override "${bad}" should not break the hook`);
      assert.doesNotMatch(r.stderr || '', /integer expression expected/, `override "${bad}" leaked a bash error`);
    }
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a lock whose holder died is reclaimed', async () => {
  const ctx = makeRoot({ npmBody: '#!/bin/bash\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n' });
  try {
    // A provably-dead pid: spawn, await the exit (which also reaps it, so it is
    // not left a zombie that `kill -0` still reports alive), then reuse the number.
    const probe = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore' });
    const deadPid = probe.pid;
    await new Promise((r) => probe.on('close', r));

    mkdirSync(ctx.lock, { recursive: true });
    writeFileSync(join(ctx.lock, 'pid'), String(deadPid));

    const r = runSync(ctx);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /deps ready/, 'a stale lock must not block the install');
    assert.equal(existsSync(ctx.lock), false, 'the lock must be released on success');
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

// --- who waits ----------------------------------------------------------------
//
// Claude Code runs the SessionStart hook and the MCP launcher at the same moment.
// Both asked their question under the lock, so one of the two slept 1 s in 24
// starts of 24 (measured 2026-12-31 on 2.1.358), with nothing to install.

// Stand-ins on PATH: `sleep` leaves a line for each wait, and no real second passes.
function countWaits(ctx) {
  const bin = join(ctx.dir, 'bin'), waits = join(ctx.dir, 'waits');
  mkdirSync(bin);
  writeFileSync(join(bin, 'sleep'), `#!/bin/bash\necho "$1" >> '${waits}'\nexec /bin/sleep 0.05\n`, { mode: 0o755 });
  return { env: { PATH: `${bin}:${process.env.PATH}` }, waits: () => existsSync(waits) ? readFileSync(waits, 'utf8').trim().split('\n').length : 0 };
}

test('a caller that finds the dependencies current waits for nobody and leaves the lock alone', () => {
  const ctx = makeRoot({ npmBody: '#!/bin/bash\nexit 1\n' });
  try {
    symlinkSync(seedInstalled(ctx), slotOf(ctx));
    mkdirSync(ctx.lock);
    writeFileSync(join(ctx.lock, 'pid'), String(process.pid));
    const { env, waits } = countWaits(ctx);
    const r = runSync(ctx, { ...env, AGENT_COMPANION_REQUIRE_DEPS: '1', AGENT_COMPANION_LOCK_WAIT_SEC: '3' });
    assert.deepEqual([r.code, r.stdout, waits()], [0, '', 0]);
    assert.equal(readFileSync(join(ctx.lock, 'pid'), 'utf8'), String(process.pid));
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

// The install must not end when the second caller's one-second wait does: for an instant the lock then names the npm
// that has gone, and a caller that wakes in it takes the lock before the first has it back (GitHub's runner, 2027-01-01).
test('two callers that both find the dependencies missing install once, one after the other', async () => {
  const ctx = makeRoot({ npmBody: '#!/bin/bash\necho start >> "$NPM_RUNS"\n/bin/sleep 0.3\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\necho end >> "$NPM_RUNS"\n' });
  const runs = join(ctx.dir, 'runs');
  try {
    const codes = await Promise.all([0, 1].map(() => new Promise(done =>
      spawn('bash', [SCRIPT], { env: envFor(ctx, { NPM_RUNS: runs, AGENT_COMPANION_REQUIRE_DEPS: '1' }), stdio: 'ignore' }).on('close', done))));
    assert.deepEqual(codes, [0, 0]);
    assert.equal(readFileSync(runs, 'utf8'), 'start\nend\n');
    assert.ok(slotReachesManaged(ctx));
    assert.equal(existsSync(ctx.lock), false);
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

// While npm writes, the SDK's file can be there and the rest of the tree not. The stamp of the last
// good install must be gone by then, or a caller of that manifest would start on the half-written tree.
for (const [name, prepare] of [
  ['the stamp matched an empty tree', ctx => { rmSync(join(ctx.persist, 'node_modules'), { recursive: true }); return ctx; }],
  ['a newer plugin version installs into the same data folder', ctx => {
    const root = join(ctx.dir, 'newer');
    cpSync(ctx.root, root, { recursive: true, verbatimSymlinks: true });
    writeFileSync(join(root, 'bridge-server/package.json'), JSON.stringify({ name: 'fake', version: '1.0.1' }));
    return { ...ctx, root };
  }],
]) test(`a caller never takes a half-written install for a current one: ${name}`, async () => {
  const ctx = makeRoot({ npmBody: `#!/bin/bash
echo ran >> "$NPM_RUNS"
rm -rf node_modules
mkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json
until [ -e "$NPM_MAY_END" ]; do /bin/sleep 0.05; done
mkdir node_modules/zod
` });
  const runs = join(ctx.dir, 'runs'), mayEnd = join(ctx.dir, 'may-end');
  symlinkSync(seedInstalled(ctx), slotOf(ctx));
  const installer = prepare(ctx);
  const first = spawn('bash', [SCRIPT], { env: envFor(installer, { NPM_RUNS: runs, NPM_MAY_END: mayEnd }), stdio: 'ignore' });
  const ended = new Promise(done => first.on('close', done));
  try {
    assert.ok(await waitFor(() => existsSync(runs) && existsSync(join(ctx.persist, SDK_MARKER))), 'npm should be writing');
    const { env, waits } = countWaits(ctx);
    const second = runSync(ctx, { ...env, NPM_RUNS: runs, AGENT_COMPANION_REQUIRE_DEPS: '1', AGENT_COMPANION_LOCK_WAIT_SEC: '2' });
    assert.deepEqual([second.code, waits()], [75, 2], 'it waits for the installer and then tells the launcher to try again');
    assert.equal(readFileSync(runs, 'utf8'), 'ran\n', 'and it starts no npm of its own');
    writeFileSync(mayEnd, '');
    assert.equal(await ended, 0);
    assert.equal(runSync(installer, { NPM_RUNS: runs }).code, 0);
    assert.equal(readFileSync(runs, 'utf8'), 'ran\n', 'the finished install is current again');
  } finally {
    writeFileSync(mayEnd, '');
    await ended;
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

// --- happy path -------------------------------------------------------------

test('installs once, links node_modules, then no-ops on an unchanged manifest', () => {
  const ctx = makeRoot({ npmBody: '#!/bin/bash\necho run >> "$NPM_RUNS"\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n' });
  const runs = join(ctx.dir, 'runs');
  try {
    const first = runSync(ctx, { NPM_RUNS: runs });
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /deps ready/);
    assert.equal(readFileSync(runs, 'utf8').trim().split('\n').length, 1);

    const link = join(ctx.root, 'bridge-server', 'node_modules');
    assert.ok(lstatSync(link).isSymbolicLink(), 'node_modules must be symlinked into the plugin root');
    assert.equal(existsSync(ctx.lock), false, 'the lock must be released on success');

    const second = runSync(ctx, { NPM_RUNS: runs });
    assert.equal(second.code, 0);
    assert.equal(second.stdout.trim(), '', 'the unchanged fast path is silent');
    assert.equal(readFileSync(runs, 'utf8').trim().split('\n').length, 1, 'npm must not re-run');
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('Codex installs dependencies outside the trusted plugin bundle and leaves its contents unchanged', () => {
  const ctx = makeRoot({ npmBody: '#!/bin/bash\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n' });
  const snapshot = () => readdirSync(ctx.root, { recursive: true }).sort().map((name) => {
    const file = join(ctx.root, name);
    // Codex 0.164.0 plugin_fingerprint.rs rejects symlinks before running ANY hook.
    assert.equal(lstatSync(file).isSymbolicLink(), false, `unsupported plugin entry type: ${file}`);
    return [name, lstatSync(file).isFile() ? readFileSync(file, 'utf8') : null];
  });
  try {
    const before = snapshot();
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = runSync(ctx, { AGENT_COMPANION_HOST: 'codex', PLUGIN_DATA: ctx.data });
      assert.equal(result.code, 0, result.stderr);
      assert.ok(existsSync(join(ctx.persist, SDK_MARKER)));
      assert.deepEqual(snapshot(), before, 'installing or reusing deps must not invalidate hook trust');
    }
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a failing npm reports the failure, clears the hash, and releases the lock', () => {
  const ctx = makeRoot({ npmBody: '#!/bin/bash\necho boom >&2\nexit 1\n' });
  try {
    const r = runSync(ctx);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /npm install --no-audit --no-fund failed/);
    assert.ok(r.stderr.includes(join(ctx.persist, 'install.log')));
    assert.match(readFileSync(join(ctx.persist, 'install.log'), 'utf8'), /boom/);
    assert.equal(existsSync(join(ctx.persist, '.manifest.sha256')), false);
    assert.equal(existsSync(ctx.lock), false, 'a failed install must not leave the lock behind');
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

// --- the node_modules link ---------------------------------------------------
//
// The fast path used to ask `[ -L "$SYMLINK" ]` — "is something symlink-shaped
// here" — and never whether it RESOLVED or pointed at the install we manage. So
// a dangling link, or one aimed at an unrelated directory, exited 0 as "healthy"
// and every later session skipped over it identically. The bridge could not
// resolve a single bare ESM import, and nothing ever repaired it.
//
// The second half of the fix is that a broken link no longer costs a full
// `npm ci`: deps-current and link-correct are now separate questions.

// The one file that means "installed": the launcher (launch-agent-bridge.sh)
// refuses to start the bridge without it, and the hook now asks the same
// question — a `node_modules` directory alone proves nothing (see below).
const SDK_MARKER = join('node_modules', '@modelcontextprotocol', 'sdk', 'package.json');

// Seed a completed, manifest-current managed install so DEPS_OK is 1 and only
// the link is in question.
function seedInstalled(ctx) {
  mkdirSync(join(ctx.persist, 'node_modules', '@modelcontextprotocol', 'sdk'), { recursive: true });
  writeFileSync(join(ctx.persist, SDK_MARKER), '{}');
  const pkg = readFileSync(join(ctx.root, 'bridge-server', 'package.json'));
  writeFileSync(join(ctx.persist, 'package.json'), pkg);
  const hash = execFileSync('bash', ['-c',
    `cat "${join(ctx.root, 'bridge-server', 'package.json')}" | shasum -a 256 | cut -d' ' -f1`,
  ], { encoding: 'utf8' }).trim();
  writeFileSync(join(ctx.persist, '.manifest.sha256'), hash + '\n');
  return join(ctx.persist, 'node_modules');
}

function slotOf(ctx) { return join(ctx.root, 'bridge-server', 'node_modules'); }

// Does the slot actually reach the managed install? Same question the hook asks.
function slotReachesManaged(ctx) {
  try {
    return realpathSync(slotOf(ctx)) === realpathSync(join(ctx.persist, 'node_modules'));
  } catch { return false; }
}

const BROKEN_SLOTS = [
  {
    name: 'a dangling symlink',
    make: (ctx) => symlinkSync('/nonexistent/node_modules', slotOf(ctx)),
  },
  {
    name: 'a symlink to an unrelated node_modules',
    make: (ctx) => {
      const other = join(ctx.dir, 'elsewhere', 'node_modules');
      mkdirSync(other, { recursive: true });
      symlinkSync(other, slotOf(ctx));
    },
  },
  {
    name: 'a symlink to an empty directory',
    make: (ctx) => {
      const empty = join(ctx.dir, 'empty');
      mkdirSync(empty, { recursive: true });
      symlinkSync(empty, slotOf(ctx));
    },
  },
  {
    name: 'a symlink to a regular file',
    make: (ctx) => {
      const f = join(ctx.dir, 'afile');
      writeFileSync(f, 'x');
      symlinkSync(f, slotOf(ctx));
    },
  },
  {
    name: 'a self-referential symlink loop',
    make: (ctx) => symlinkSync(slotOf(ctx), slotOf(ctx)),
  },
  {
    name: 'a stray regular file',
    make: (ctx) => writeFileSync(slotOf(ctx), 'not a directory'),
  },
  {
    name: 'an empty real directory',
    make: (ctx) => mkdirSync(slotOf(ctx), { recursive: true }),
  },
  {
    name: 'nothing at all',
    make: () => {},
  },
];

for (const slot of BROKEN_SLOTS) {
  test(`link repair: ${slot.name} is repaired without reinstalling`, () => {
    const ctx = makeRoot({ npmBody: '#!/bin/bash\necho ran >> "$NPM_RUNS"\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n' });
    const runs = join(ctx.dir, 'runs');
    try {
      seedInstalled(ctx);
      slot.make(ctx);

      const r = runSync(ctx, { NPM_RUNS: runs });
      assert.equal(r.code, 0, r.stderr);
      assert.ok(slotReachesManaged(ctx), `${slot.name} must end up reaching the managed install`);
      // The whole point of splitting deps-current from link-correct: a link
      // fault must not drag a full npm ci behind it.
      assert.equal(existsSync(runs), false, 'a link-only fault must not trigger npm');

      // ...and the next session must then take the silent fast path.
      const again = runSync(ctx, { NPM_RUNS: runs });
      assert.equal(again.code, 0);
      assert.equal(again.stdout.trim(), '', 'a repaired link must fast-path silently');
    } finally {
      rmSync(ctx.dir, { recursive: true, force: true });
    }
  });
}

test('link repair: a populated real directory is converged to the managed link', () => {
  // setup.sh:164 does an in-tree `npm ci` at exactly this path, and the slot is
  // gitignored and regenerable, so converging it is correct — and it is what
  // this hook has done since v0.0.1. It must be announced, not silent.
  const ctx = makeRoot({ npmBody: '#!/bin/bash\necho ran >> "$NPM_RUNS"\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n' });
  const runs = join(ctx.dir, 'runs');
  try {
    seedInstalled(ctx);
    mkdirSync(join(slotOf(ctx), 'left-over-pkg'), { recursive: true });

    const r = runSync(ctx, { NPM_RUNS: runs });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(slotReachesManaged(ctx));
    assert.match(r.stdout, /replaced bridge-server\/node_modules/);
    assert.equal(existsSync(runs), false, 'converging the slot must not reinstall');
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('link repair: a correct link is left completely alone', () => {
  const ctx = makeRoot({ npmBody: '#!/bin/bash\necho ran >> "$NPM_RUNS"\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n' });
  const runs = join(ctx.dir, 'runs');
  try {
    const managed = seedInstalled(ctx);
    symlinkSync(managed, slotOf(ctx));
    const before = lstatSync(slotOf(ctx)).ino;

    const r = runSync(ctx, { NPM_RUNS: runs });
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), '', 'the healthy path must stay silent');
    assert.equal(lstatSync(slotOf(ctx)).ino, before, 'the link must not be recreated');
    assert.equal(existsSync(runs), false);
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('link repair: a relative link that resolves correctly is accepted', () => {
  // `-ef` compares inodes after resolution, so link shape is irrelevant. A
  // readlink string compare would have rejected this and churned the link.
  const ctx = makeRoot({ npmBody: '#!/bin/bash\necho ran >> "$NPM_RUNS"\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n' });
  const runs = join(ctx.dir, 'runs');
  try {
    seedInstalled(ctx);
    const rel = relative(join(ctx.root, 'bridge-server'), join(ctx.persist, 'node_modules'));
    symlinkSync(rel, slotOf(ctx));

    const r = runSync(ctx, { NPM_RUNS: runs });
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), '', 'a correctly-resolving relative link is healthy');
    assert.equal(readFileSync(join(ctx.persist, '.manifest.sha256'), 'utf8').trim().length, 64);
    assert.equal(existsSync(runs), false);
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('link repair: an unlinkable slot fails loudly instead of claiming success', () => {
  // The old code discarded ln's exit status and printed "deps ready" over a
  // bridge that could not resolve a single import.
  const ctx = makeRoot({ npmBody: '#!/bin/bash\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n' });
  const bridgeDir = join(ctx.root, 'bridge-server');
  try {
    seedInstalled(ctx);
    chmodSync(bridgeDir, 0o500); // read+execute: cannot create entries
    const r = runSync(ctx);
    assert.equal(r.code, 1, 'an unlinkable slot must be a hard failure');
    assert.match(r.stderr, /could not link/);
    assert.doesNotMatch(r.stdout, /deps ready/);
  } finally {
    chmodSync(bridgeDir, 0o755);
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('a stale manifest still reinstalls, and the link is made after', () => {
  const ctx = makeRoot({ npmBody: '#!/bin/bash\necho ran >> "$NPM_RUNS"\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n' });
  const runs = join(ctx.dir, 'runs');
  try {
    seedInstalled(ctx);
    writeFileSync(join(ctx.persist, '.manifest.sha256'), 'stale-hash\n');
    const r = runSync(ctx, { NPM_RUNS: runs });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /deps ready/);
    assert.equal(readFileSync(runs, 'utf8').trim().split('\n').length, 1, 'a manifest change must reinstall');
    assert.ok(slotReachesManaged(ctx));
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

// --- what "installed" means ---------------------------------------------------
//
// Measured 2026-09-10 on the operator's machine: the managed dir held an EMPTY
// `node_modules` (0 entries, empty install.log) beside a manifest hash that
// matched the current package files. `DEPS_OK` was `-d node_modules && hash
// matches`, so every SessionStart took the silent fast path, re-pointed the
// plugin root's link at the empty tree and exited 0 — while the bridge could
// not resolve a single bare import. Three repairs by hand in one day, each
// undone by the next session start. "Installed" is now the launcher's own
// question: is the SDK's package.json there.

test('an empty managed node_modules with a current manifest hash is reinstalled, never linked as ready', () => {
  const ctx = makeRoot({ npmBody: '#!/bin/bash\necho ran >> "$NPM_RUNS"\nmkdir -p node_modules/@modelcontextprotocol/sdk && : > node_modules/@modelcontextprotocol/sdk/package.json\n' });
  const runs = join(ctx.dir, 'runs');
  try {
    seedInstalled(ctx);
    rmSync(join(ctx.persist, 'node_modules'), { recursive: true, force: true });
    mkdirSync(join(ctx.persist, 'node_modules'), { recursive: true }); // exists, empty, hash current

    const r = runSync(ctx, { NPM_RUNS: runs });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /deps ready/);
    assert.equal(readFileSync(runs, 'utf8').trim().split('\n').length, 1, 'the empty tree must be reinstalled');
    assert.ok(existsSync(join(ctx.persist, SDK_MARKER)), 'the reinstall leaves a real install behind');
    assert.ok(slotReachesManaged(ctx));

    const again = runSync(ctx, { NPM_RUNS: runs });
    assert.equal(again.code, 0);
    assert.equal(again.stdout.trim(), '', 'a real install then takes the silent fast path');
    assert.equal(readFileSync(runs, 'utf8').trim().split('\n').length, 1);
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('an npm that exits 0 but leaves no usable install is a hard failure, and the hash is not recorded', () => {
  // A killed or hollow install that reports success used to be written down
  // as current — which is exactly the state the previous test finds.
  const ctx = makeRoot({ npmBody: '#!/bin/bash\nmkdir -p node_modules\n' });
  try {
    const r = runSync(ctx);
    assert.equal(r.code, 1, 'success with nothing installed must not read as success');
    assert.match(r.stderr, /no usable install/);
    assert.match(r.stderr, /@modelcontextprotocol\/sdk\/package\.json/);
    assert.doesNotMatch(r.stdout, /deps ready/);
    assert.equal(existsSync(join(ctx.persist, '.manifest.sha256')), false, 'nothing current was installed, so nothing is recorded as current');
    assert.equal(existsSync(ctx.lock), false);
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});
