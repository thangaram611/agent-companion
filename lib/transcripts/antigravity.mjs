import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { field, decode } from './protobuf.mjs';
import { output } from './common.mjs';

export function locate({ historyId, env }) {
  return historyId && join(antigravityDir(env), `conversations/${historyId}.db`);
}

export function antigravityDir(env) {
  return join(String(env.GEMINI_HOME || '').trim() || join(env.HOME || homedir(), '.gemini'), 'antigravity-cli');
}

function jsonFiles(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.json') && entry.name !== 'read.json')
      .map(entry => join(dir, entry.name));
  } catch { return []; }
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

// What agy writes beside a conversation. Each file in `subagents` is one child, named by the
// id of the child's own conversation.
const generated = (root, sessionId, name) => jsonFiles(join(root, 'brain', sessionId, '.system_generated', name));
const idOf = path => basename(path, '.json');

export function subagents(sessionId, env) {
  return generated(antigravityDir(env), sessionId, 'subagents').map(idOf);
}

// An agent's id starts the ids of its calls. A refused call without one is the companion's own, and its turn is over.
const agentOf = callId => /^(.*?):/.exec(callId)?.[1];
export const deniedItself = denied => denied.some(callId => !agentOf(callId));

// A child stopped by a cancel or a denial stays ALIVE on disk and never reports (1.6.2, 2026-12-23),
// so `earlier`, the children from before this turn, cannot hold it. `denied` are the calls the bridge
// refused. A child's denial ends the wait for that child only. The companion's own denial counts
// until the next prompt, `promptDenied`. A child's child leaves its parent without a report and does
// not name it, so the wait ends for every child there was at that denial, its `children`.
export function hasUnreportedSubagent(sessionId, env, { earlier, denied, promptDenied }) {
  if (deniedItself(promptDenied)) return false;
  const files = generated(antigravityDir(env), sessionId, 'subagents');
  const pending = new Set(files.filter(path => readJson(path)?.state !== 'SUBAGENT_STATE_KILLED').map(idOf));
  const left = denied.flatMap(({ toolCallId, children }) => {
    const agent = agentOf(toolCallId);
    return !agent || files.some(path => idOf(path) === agent) ? agent : children;
  });
  for (const id of [...earlier, ...left]) pending.delete(id);
  if (!pending.size) return false;
  for (const path of generated(antigravityDir(env), sessionId, 'messages')) pending.delete(readJson(path)?.sender);
  return pending.size > 0;
}

// A child's calls and errors are the job's work. Its prompt and its text are not the companion's.
function childSteps(db, sessionId) {
  const root = dirname(dirname(db.location()));
  return generated(root, sessionId, 'subagents').flatMap(path => {
    const child = idOf(path), after = readJson(path)?.spawnStepIndex;
    let own;
    try {
      own = new DatabaseSync(join(root, `conversations/${child}.db`), { readOnly: true });
      return own.prepare('SELECT * FROM steps WHERE step_type IN (17, 132) ORDER BY idx').all()
        .map(step => ({ ...step, id: `${child}:${step.idx}`, child, after }));
    } catch { return [{ id: child, type: 'subagent_history', child, after }]; }
    finally { own?.close(); }
  });
}

export function rows(db, sessionId, c) {
  if (!db.prepare('SELECT 1 FROM trajectory_meta WHERE cascade_id=?').get(sessionId)) return [];
  const formats = db.prepare('SELECT DISTINCT step_format FROM steps ORDER BY step_format').all().map(r => r.step_format);
  c.format.version = formats.length === 1 ? formats[0] : formats.length ? formats : null;
  const steps = db.prepare('SELECT * FROM steps ORDER BY idx').all();
  // They follow the call that started the child. One whose history cannot be read has the time of that call.
  const work = childSteps(db, sessionId);
  return steps.flatMap(step => [step, ...work.filter(row => row.after === step.idx).map(row => ({ step_payload: step.step_payload, ...row }))]);
}

const statuses = { 2: 'running', 3: 'completed', 6: 'cancelled', 7: 'failed', 8: 'streaming', 9: 'waiting_for_approval' };
const str = (bytes, ...path) => field(bytes, ...path)?.toString() ?? '';
function toolCall(bytes) {
  return { id: str(bytes, 1), name: str(bytes, 2), arguments: str(bytes, 3) };
}

export function parse(r, c) {
  const payload = r.step_payload, meta = field(payload, 5);
  const seconds = field(meta, 1, 1), nanos = field(meta, 1, 2);
  c.at = seconds == null ? null : Number(seconds * 1000n + (nanos ?? 0n) / 1000000n);
  if (r.type) { c.unknown({ agentId: r.child }); return; }
  const status = statuses[r.status];
  if (!status) { c.unknown(r); return; }
  if (r.step_type === 14) c.emit('user', { status, text: str(payload, 19, 2) });
  else if (r.step_type === 15) {
    const planner = field(payload, 20);
    const thinking = str(planner, 3);
    if (thinking) c.emit('reasoning', { status, text: thinking }, ':reasoning');
    const calls = decode(planner).get(7) ?? [];
    c.emit('assistant', { status, text: str(planner, 1), ...(calls.length ? { toolCalls: calls.map(({ value }) => toolCall(value)) } : {}) });
  } else if (r.step_type === 101) c.emit('system', { status, text: str(payload, 114, 4, 4) || str(payload, 114, 1) });
  else if (r.step_type === 17 && !field(meta, 4)) {
    const message = str(payload, 24, 3, 2);
    const type = message.match(/\b([A-Z_]+) \(code \d+\):/)?.[1] ?? 'companion_error';
    c.emit('error', { status: 'failed', error: { type, message }, terminal: !r.child });
  } else if (r.step_type === 132) {
    const call = toolCall(field(meta, 4));
    const input = JSON.parse(call.arguments);
    const result = field(payload, 140, 2), text = str(result, 1);
    const failure = status === 'failed' ? str(r.error_details, 2) : '';
    const denied = /user denied permission/i.test(failure);
    // On the wire a child's call id starts with the child's id.
    const base = { status, name: call.name, toolCallId: r.child ? `${r.child}:${call.id}` : call.id, input, ...output(text || (denied ? '' : failure)), ...(denied ? { denied: failure } : {}) };
    if (call.name === 'run_command') {
      // Only the result header describes the exit; stdout can contain the same words.
      const header = text.replace(/^(?:Created At: [^\n]*\n)?(?:Completed At: [^\n]*\n)?(?:Duration: [^\n]*\n)?/, '');
      const code = header.match(/^Command exited with code (-?\d+)\.(?:\s|$)/);
      const background = header.startsWith('Tool is running as a background task with task id: ') || (!text && field(payload, 148, 1));
      c.emit('command', { ...base, command: str(result, 6, 2, 6) || input.CommandLine, cwd: str(result, 6, 2, 7) || null,
        status: status === 'completed' && background ? 'running' : status, exitCode: code ? Number(code[1]) : null });
    } else if (['write_file', 'edit_file'].includes(call.name) && status === 'completed') {
      c.emit('edit', { ...base, paths: [{ path: input.Path, change: call.name === 'write_file' ? 'add' : 'update' }] });
    } else c.emit('tool', base);
  } else c.unknown(r);
}
