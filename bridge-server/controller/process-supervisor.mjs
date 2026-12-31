import { spawn as spawnChild, execFile } from 'node:child_process';
import { once } from 'node:events';
import { systemClock, delay } from './clock.mjs';

// POSIX ps supplies birth identity as well as ancestry. Never select by name.
export function readProcessTable(clock = systemClock) {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const child = execFile('ps', ['-axo', 'pid=,ppid=,pgid=,lstart=,stat='], { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      clock.clearTimeout(timer);
      // Say which failure it was: the kill below also reaches here as an error.
      if (timedOut) return reject(new Error('ps timed out after 1000 ms'));
      if (err) {
        const how = err.signal ? `signal ${err.signal}` : typeof err.code === 'number' ? `exit ${err.code}` : err.code;
        const detail = String(stderr || '').trim().split('\n')[0];
        return reject(new Error(`ps failed (${how})${detail ? `: ${detail}` : ''}`, { cause: err }));
      }
      const rows = new Map();
      for (const line of stdout.split('\n').filter((line) => line.trim())) {
        const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(\S+)\s*$/);
        if (!match) return reject(new Error('unrecognized ps row'));
        const [, pid, ppid, pgid, birthTime, state] = match;
        rows.set(Number(pid), { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), birthTime: birthTime.replace(/\s+/g, ' '), state });
      }
      resolve(rows);
    });
    const timer = clock.setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, 1000);
  });
}
const identity = ({ pid, pgid, birthTime }) => ({ pid, pgid, birthTime });
// A zombie has exited: only its parent has not asked for its status yet. Linux also prints Z, with
// an l, for a process whose first thread has exited while others run.
const running = (row) => row && !/^Z(?!.*l)/.test(row.state ?? '');
const matches = (record, row) => Boolean(running(row) && record.birthTime && record.birthTime === row.birthTime);
// ps prints lstart in UTC (TZ above) to the second. Unparseable fixture values never compare.
const bornAt = (birthTime) => Date.parse(`${birthTime} UTC`);

// A process launch can stall past the cap while the next one is fast (measured
// 2026-12-23, Negative Results). Where the job cannot go on without a listing,
// ask five times.
async function insist(operation, wanted = () => true) {
  for (let left = 5; ; left--) {
    try { return await operation(); }
    catch (err) { if (left === 1 || !wanted()) throw err; }
  }
}

export class ProcessSupervisor {
  constructor({ record = null, clock = systemClock, onRecord = () => {}, processTable = () => readProcessTable(clock), signal = (pid, sig) => process.kill(pid, sig) } = {}) {
    this.clock = clock;
    this.onRecord = onRecord;
    this.processTable = processTable;
    this.signal = signal;
    this.record = { groups: [], ...structuredClone(record || { pid: null, pgid: null, birthTime: null, processes: [] }) };
    this.lastSignals = [];
    this.sealed = false;
    this.pending = new Set();
  }
  serialize() { return structuredClone(this.record); }
  _publish() { this.onRecord(this.serialize()); }
  async spawn(argv, opts = {}) {
    if (this.sealed || this.record.pid) throw new Error('runtime_already_started_or_closed');
    if (!Array.isArray(argv) || !argv.length) throw new Error('invalid argv');
    // The second before the spawn: Linux ps can print a birth one second early.
    this.spawnedAt = Math.floor(this.clock.now() / 1000) * 1000 - 1000;
    const child = this.child = spawnChild(argv[0], argv.slice(1), { ...opts, detached: true, shell: false });
    this.record.pid = child.pid ?? null;
    this.record.pgid = child.pid ?? null;
    this._publish();
    child.on('error', () => {}); // The spawn promise reports startup errors.
    child.once('exit', () => { this.exited = true; });
    this.starting = (async () => {
      await once(child, 'spawn');
      await insist(() => this.census(), () => !this.sealed);
      if (!this.record.birthTime) throw new Error('runtime_unavailable');
      if (!this.sealed) this._schedule();
      return child;
    })();
    return this.starting;
  }
  _schedule() {
    this.timer = this.clock.setTimeout(async () => {
      try { await this.census(); }
      catch (err) { this.record.censusError = err.message; this._publish(); }
      if (!this.sealed) this._schedule();
    }, 2000);
    this.timer?.unref?.();
  }
  _track(operation) {
    const promise = operation();
    this.pending.add(promise);
    const finished = () => this.pending.delete(promise);
    promise.then(finished, finished);
    return promise;
  }
  recordDescendant(pid) {
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || this.sealed) throw new Error('invalid descendant');
    return this._track(async () => {
      // A reported pid says when to look, and which group a command's shell led that can have
      // exited already. The number can belong to anyone (Negative Results, "Provider-reported
      // pids"): the listing drops it when a process that ancestry does not find has it.
      // It is cleanup evidence, not the provider's health: a census that fails here is
      // noted, as the two-second census notes its own.
      this.record.groups = [...this.record.groups, pid];
      try { return (await this._census()).has(pid); }
      catch (err) { this.record.censusError = err.message; this._publish(); return false; }
    });
  }
  // Ancestry cannot find a helper whose parent has exited, but it is still in the group
  // that the root led, or the shell of its command. A group keeps its number until its last
  // member is gone, so the members are ours unless one is older than the root.
  // The cleanup watcher and recovery did not see the exit, but a named root missing
  // from their listing has exited.
  _orphaned(table) { return (this.exited || this.record.birthTime) && !running(table.get(this.record.pid)); }
  async _list() {
    const { exited, record: { groups: before } } = this, table = await this.processTable();
    const { pid, pgid, birthTime, processes: { length: known } } = this.record, holder = table.get(pid);
    // Drop a command's group for good once it is empty, or another process has its number. A group
    // that was added while this listing ran can be missing from it.
    const ours = (group) => [...table.values()].some((row) => row.pgid === group) && (!table.has(group) || this._known(table.get(group)));
    this.record.groups = this.record.groups.filter((group) => !before.includes(group) || ours(group));
    const groups = new Set(this.record.groups);
    // Another process has the root's pid: the group died and its number was reused. It is not
    // ours again when that process exits. An unnamed root can still be this row until its exit is seen.
    if (holder && (exited || birthTime) && holder.birthTime !== birthTime) this.record.pgid = null;
    else if (this._orphaned(table)) groups.add(pgid);
    const since = birthTime ? bornAt(birthTime) : this.spawnedAt;
    for (const row of table.values()) if (groups.has(row.pgid) && !(bornAt(row.birthTime) < since)) this._remember(row);
    if (this.record.pgid !== pgid || this.record.processes.length > known) this._publish(); // Recovery has only the saved record.
    return table;
  }
  _known(row) { return this.record.processes.some((p) => p.pid === row.pid && p.birthTime === row.birthTime); }
  _remember(row) {
    if (!this._known(row)) this.record.processes.push(identity(row));
  }
  census() { return this._track(() => this._census()); }
  async _census() {
    const table = await this._list();
    // Whoever takes the census runs the job and writes its result: the bridge, then the watcher.
    // The listing that names the root sets this too, so recovery never meets one without the other.
    const self = table.get(process.pid);
    if (self) this.record.owner = identity(self);
    // Until Node observes the exit, the pid is still our own child's: this row is the root.
    const root = !this.record.birthTime && !this.exited && table.get(this.child?.pid);
    if (root) { this.record.birthTime = root.birthTime; this._remember(root); }
    const owned = new Set(this.record.processes.filter((p) => matches(p, table.get(p.pid))).map((p) => p.pid));
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of table.values()) {
        if (!owned.has(row.pid) && owned.has(row.ppid)) { owned.add(row.pid); this._remember(row); changed = true; }
      }
    }
    // The root's own group has rules of its own: a signal to all of it while the root lives.
    this.record.groups = [...new Set([...this.record.groups, ...[...owned].map((pid) => table.get(pid).pgid)])].filter((group) => group !== this.record.pgid);
    this._publish();
    return owned;
  }
  stopCensus() { this.sealed = true; this.clock.clearTimeout(this.timer); }
  async quiesce() {
    this.stopCensus();
    await this.starting?.catch(() => {});
    await Promise.allSettled([...this.pending]);
  }
  // Leave the provider stdio alone until the watcher is spawned; then let the
  // host bridge exit without being held open by its ChildProcess handles.
  detach() {
    this.stopCensus();
    this.onRecord = () => {};
    this.child?.unref();
    for (const stream of this.child?.stdio || []) stream?.unref?.();
    this.child?.channel?.unref();
  }
  async verifyGone() {
    if (!this.record.pid && !this.record.processes.length) return { gone: true, survivors: [], checkedAt: this.clock.now() };
    try {
      const unrecordedRoot = this.record.pid && !this.record.birthTime && !this.exited;
      const table = await this._list();
      const survivors = this.record.processes.filter((p) => matches(p, table.get(p.pid)));
      const { owner } = this.record, owned = owner?.pid !== process.pid && matches(owner, table.get(owner?.pid));
      return { gone: survivors.length === 0 && !unrecordedRoot, survivors, checkedAt: this.clock.now(), ...(owned && { owner }) };
    } catch (err) {
      return { gone: false, survivors: this.record.processes, checkedAt: this.clock.now(), error: err.message };
    }
  }
  async _signal(sig) {
    const table = await this._list();
    const living = this.record.processes.filter((p) => matches(p, table.get(p.pid)));
    const targets = living.map((p) => p.pid);
    // An orphaned group is signalled by pid: this listing adopted every member that is
    // ours, and a group signal would also reach one that is not.
    if (this.record.birthTime && !this._orphaned(table) && living.some((p) => table.get(p.pid).pgid === this.record.pgid)) targets.unshift(-this.record.pgid);
    for (const pid of targets) {
      try { this.signal(pid, sig); this.lastSignals.push({ pid, signal: sig, at: this.clock.now() }); }
      catch (err) { if (err.code !== 'ESRCH') this.lastSignals.push({ pid, signal: sig, error: err.code || err.message }); }
    }
  }
  terminate({ graceMs = 2000 } = {}) {
    if (!this.terminating) this.terminating = this._terminate(graceMs);
    return this.terminating;
  }
  async _terminate(graceMs) {
    this.stopCensus();
    const startedAt = this.clock.now();
    try {
      await this.quiesce();
      if (!this.record.pid && !this.record.processes.length) return { gone: true, survivors: [], startedAt, finishedAt: this.clock.now(), signals: [] };
      // After a failed start this census can still identify the root, and through
      // it the descendants. If it cannot, a directly owned child handle remains.
      // Signal that handle only while Node has not observed exit; never infer its identity.
      try { await insist(() => this.census()); }
      finally { if (this.child && !this.record.birthTime && !this.exited) this.child.kill('SIGKILL'); }
      await insist(() => this._signal('SIGTERM'));
      if (!(await this.verifyGone()).gone && graceMs > 0) await delay(this.clock, graceMs);
      await insist(() => this.census()); // Catch children created during the grace period.
      await insist(() => this._signal('SIGKILL'));
      let evidence = await this.verifyGone();
      for (let n = 0; !evidence.gone && n < 20; n++) {
        await delay(this.clock, 25);
        evidence = await this.verifyGone();
      }
      return { ...evidence, startedAt, finishedAt: this.clock.now(), signals: this.lastSignals };
    } catch (err) {
      return { gone: false, error: err.message, startedAt, finishedAt: this.clock.now(), signals: this.lastSignals };
    }
  }
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the pid exists but belongs to another user — still alive.
    return err.code === 'EPERM';
  }
}
