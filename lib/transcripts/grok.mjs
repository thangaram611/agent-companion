import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { makeUsage } from '../usage.mjs';
import { byTime, output } from './common.mjs';
import { decode, field } from './protobuf.mjs';

export const grokHome = env => env.GROK_HOME || join(env.HOME || homedir(), '.grok');

export function locate({ historyId, env }) {
  if (!historyId || basename(historyId) !== historyId || historyId === '..' || historyId === '.') return null;
  return join(grokHome(env), 'agent-host', 'sessions', historyId, 'session.sqlite');
}

const first = (fields, n) => fields.get(n)?.[0].value;
const str = (bytes, n) => field(bytes, n)?.toString();
const number = (bytes, n) => {
  const value = field(bytes, n);
  return typeof value === 'bigint' ? Number(value) : null;
};

// Grok Build 2.0.25 stores tool arguments and results in model messages. Only
// the replay events have the eventual exit or child answer for background work.
function toolCalls(db, messages, blob) {
  const calls = new Map();
  for (const { value } of messages) {
    const message = JSON.parse(blob(value));
    if (!Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === 'tool-call') calls.set(part.toolCallId, { name: part.toolName, input: part.args });
      if (part.type === 'tool-result') Object.assign(calls.get(part.toolCallId), {
        result: part.result, structured: message.providerOptions?.cursor?.highLevelToolCallResult,
      });
    }
  }
  for (const { value } of db.prepare("SELECT value FROM cursorDiskKV WHERE key GLOB 'backgroundReplay:event:*' ORDER BY key").iterate()) {
    const task = field(value, 12, 1);
    if (field(task, 8) !== 1n) continue; // A monitor match is progress, not completion.
    const call = calls.get(str(task, 10));
    if (call) call.finished = { status: number(task, 3), detail: str(task, 5), exitCode: number(task, 1001) };
  }
  return calls;
}

const names = dir => { try { return readdirSync(dir); } catch { return []; } };
// Each subagent has a session of its own (2.0.31). Grok lists them by their parent, also one that was cancelled or still runs.
const listed = (home, sessionId) => names(join(home, 'projects')).flatMap(project =>
  names(join(home, 'projects', project, 'agent-transcripts', sessionId, 'subagents')).flatMap(name => /^(.+)\.jsonl$/.exec(name)?.[1] ?? []));
function childRows(home, id, calledAt) {
  let db;
  try {
    db = new DatabaseSync(join(home, 'sessions', id, 'session.sqlite'), { readOnly: true });
    db.exec('BEGIN');
    return rows(db, id, { format: {} }).map(row => ({ ...row, id: `${id}:${row.id}`, child: true }));
  } catch { return [{ id, type: 'subagent_history', child: true, time_created: calledAt }]; }
  finally { db?.close(); }
}

// One database holds one session: its folder is named after the session id.
export function rows(db, sessionId, c) {
  const manifest = JSON.parse(db.prepare("SELECT value FROM ItemTable WHERE key='agentHost:sessionManifest'").get().value);
  c.format.version = `session.sqlite manifest v${manifest.manifestVersion}`;
  if (manifest.manifestVersion !== 1) return [{ id: 'manifest', type: 'manifest', version: manifest.manifestVersion }];
  const lookup = db.prepare('SELECT value FROM cursorDiskKV WHERE key=?');
  const blob = ref => Buffer.from(lookup.get('agentKv:blob:' + ref.toString('hex')).value);
  const root = decode(blob(manifest.latestRootBlobIdHex));
  const calls = toolCalls(db, root.get(1) ?? [], blob);
  const rows = [], home = join(dirname(db.location()), '../..');
  const children = new Map(listed(home, sessionId).map(id => [id, null]));
  let turnId;
  for (const { value } of root.get(8) ?? []) {
    const turn = decode(field(blob(value), 1));
    turnId = first(turn, 3).toString();
    const user = blob(first(turn, 1));
    rows.push({ id: turnId, type: field(user, 5) === 1n ? 'preamble' : 'user', turnId, time_created: number(user, 25), text: str(user, 1) });
    for (const [index, ref] of (turn.get(2) ?? []).entries()) {
      const id = `${turnId}:step:${index}`;
      const step = decode(blob(ref.value));
      const [kind] = step.keys();
      const part = first(step, kind);
      if (kind === 2) {
        const callId = str(part, 57), call = calls.get(callId), at = number(part, 59);
        rows.push({ id: 'call:' + callId, type: 'tool', turnId, time_created: at, ...call });
        if (call?.name === 'Task') {
          const { success, error } = call.structured?.outputDigest ?? {}, child = (success ?? error)?.agentId;
          if (child) children.set(child, at);
          // Only the call says why a subagent failed: its own session just stops. A cancel leaves no id there.
          const reason = call.finished?.status === 2 ? call.finished.detail : child && error?.error;
          if (reason) rows.push({ id: `call:${callId}:error`, type: 'error', turnId, time_created: number(part, 60), error: { message: reason.split('\n\nAgent ID: ')[0] } });
        }
      } else if (kind === 1 || kind === 3) {
        rows.push({ id, type: kind === 1 ? 'assistant' : 'reasoning', turnId, text: str(part, 1), time_created: number(part, kind === 1 ? 2 : 3) });
      } else rows.push({ id, type: 'unknown_step', turnId, kind });
    }
    if (turn.has(17)) {
      const end = first(turn, 17), meta = first(turn, 1000), tokens = field(meta, 3);
      rows.push({ id: turnId + ':end', type: 'turn_end', turnId, time_created: number(end, 4), status: number(end, 2),
        ...(meta ? { usage: { model: str(meta, 2), input: number(tokens, 1), output: number(tokens, 2) } } : {}) });
    }
    // A failed turn has no end. Its metadata says how the run closed: 1 done, 2 cancelled, 3 failed.
    const run = field(first(turn, 1000), 5);
    if (field(run, 2) === 3n) rows.push({ id: turnId + ':error', type: 'error', turnId, time_created: number(run, 9),
      error: { type: str(field(run, 4), 1), message: str(run, 3) } });
  }
  // Only the pending calls are new. Text in this inline message is already a step.
  if (root.has(4)) {
    const pending = JSON.parse(first(root, 4));
    for (const part of pending.content) if (part.type === 'tool-call') {
      rows.push({ id: 'call:' + part.toolCallId, type: 'tool', turnId, pending: true,
        time_created: pending.providerOptions.cursor.pendingToolCallStartedAtMs, name: part.toolName, input: part.args });
    }
  }
  return [...byTime([rows, ...[...children].map(([id, at]) => childRows(home, id, at))], row => row.time_created)];
}

export function parse(r, c) {
  c.turnId = r.turnId;
  c.child = r.child === true;
  if (['user', 'preamble', 'assistant', 'reasoning'].includes(r.type)) return c.emit(r.type, { text: r.text });
  if (r.type === 'turn_end') {
    if (r.usage) c.emit('usage', { scope: 'turn', usage: makeUsage({ source: 'grok-transcript', ...r.usage }) }, ':usage');
    if (r.status === 4) return c.emit('turn_end', { status: 'failed', reason: 'cancelled' });
    if (r.status !== 2) c.unknown(r, r.type, ':status');
    return c.emit('turn_end', { status: r.status === 2 ? 'completed' : null });
  }
  if (r.type === 'error') return c.emit('error', { status: 'failed', error: r.error });
  if (r.type !== 'tool' || !r.name) return c.unknown(r);
  const { name, input, finished, structured } = r;
  const digest = structured?.outputDigest;
  const background = name === 'Shell' ? digest?.isBackground : name === 'Task' && input.run_in_background;
  let status = structured?.isError ? 'failed' : 'completed';
  if (r.pending || background) status = 'running';
  if (finished) status = finished.status === 1 ? 'completed' : 'failed';
  if (name === 'Shell') {
    const shell = digest?.success ?? digest?.failure ?? digest?.spawnError;
    if (!shell && !r.pending) return c.unknown(r);
    // A command that a cancel stopped is saved as a spawn error too, with this one word as its reason.
    if (digest?.failure || digest?.spawnError) status = digest.spawnError?.error === 'Aborted' ? 'unfinished' : 'failed';
    const exitCode = finished?.exitCode ?? shell?.exitCode ?? (status === 'completed' ? 0 : null);
    return c.emit('command', { name, input, status, command: input.command, cwd: shell?.workingDirectory ?? null,
      exitCode, ...output(shell?.interleavedOutput ?? shell?.error, shell?.outputTruncated) });
  }
  const base = { name, input, status, ...output(finished?.detail ?? r.result) };
  // An edit that failed changed nothing. It is a failed tool call with its reason.
  if (['Write', 'StrReplace', 'Delete'].includes(name) && status !== 'failed') {
    const change = name === 'Delete' ? 'delete' : name === 'Write' && digest?.success?.beforeFullFileContent === undefined ? 'add' : 'update';
    return c.emit('edit', { ...base, paths: [{ path: input.path, change }] });
  }
  c.emit('tool', base);
}
