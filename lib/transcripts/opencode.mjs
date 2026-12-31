import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { usageFromOpenCodeInfo } from '../usage.mjs';
import { byTime, text, output, status, exitCode, patchFiles } from './common.mjs';

export function locate({ env }) {
  return env.OPENCODE_DB || join(String(env.XDG_DATA_HOME || '').trim() || join(env.HOME || homedir(), '.local/share'), 'opencode', 'opencode.db');
}

const BOOKKEEPING = new Set(['model-switched', 'agent-switched']);
export function rows(db, sessionId, c) {
  c.format.version = db.prepare('SELECT id FROM migration ORDER BY id DESC LIMIT 1').get()?.id ?? null;
  c.state.cwd = db.prepare('SELECT directory FROM session_v2 WHERE id=?').get(sessionId)?.directory ?? null;
  c.state.histories = new Set([sessionId]);
  // Each subagent has a session of its own, which names its parent (2.5.1).
  const children = db.prepare('SELECT id FROM session_v2 WHERE parent_id=?');
  for (const id of c.state.histories) for (const child of children.all(id)) c.state.histories.add(child.id);
  return [...byTime([...c.state.histories].map(id => sessionRows(db, id).map(row => id === sessionId ? row : { ...row, child: true })), row => row.time_created)];
}
function sessionRows(db, sessionId) {
  const messages = db.prepare('SELECT * FROM session_message WHERE session_id=? ORDER BY seq').all(sessionId);
  // 2.4.0 stores a message's parts in session_part and leaves `content` empty.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_part'").get()) return messages;
  const parts = Map.groupBy(db.prepare('SELECT message_id, data FROM session_part WHERE session_id=? ORDER BY message_id, ordinal').all(sessionId), p => p.message_id);
  return messages.map(m => parts.has(m.id) ? { ...m, parts: parts.get(m.id).map(p => p.data) } : m);
}
export function parse(r, c) {
  const d = JSON.parse(r.data);
  c.child = r.child === true;
  if (BOOKKEEPING.has(r.type)) return;
  // What a subagent does belongs to the turn that its parent is in.
  if (r.type === 'user') { if (!c.child) c.turnId = r.id; c.emit('user', { text: d.text }); return; }
  if (r.type === 'idle') {
    if (d.error) c.emit('error', { error: { type: d.error.type, message: d.error.message }, status: 'failed' });
    c.emit('turn_end', { id: `opencode:${r.session_id}:${r.id}:end`, status: d.outcome === 'succeeded' ? 'completed' : d.outcome === 'failed' ? 'failed' : null }); return;
  }
  if (r.type === 'synthetic' && d.metadata?.source === 'shell') {
    const meta = d.metadata;
    const command = c.state.shells?.get(meta.shellID);
    const body = d.text?.match(/^<background-result\b(?:[^">]|"[^"]*")*>\n([\s\S]*)\n<\/background-result>$/);
    if (command && body && ['completed', 'failed', 'cancelled'].includes(meta.state)) {
      const final = { ...command, status: meta.state, exitCode: exitCode(meta.exit) };
      delete final.truncated;
      c.emit('command', { ...final, ...output(body[1], meta.truncated) });
      return;
    }
  }
  // A subagent's report: OpenCode's own prompt to the parent, which works on.
  if (r.type === 'synthetic' && d.metadata?.source === 'subagent') { c.emit('preamble', { text: d.text }); return; }
  if (r.type !== 'assistant') { c.unknown(r); return; }
  for (const [index, part] of (r.parts?.map(p => JSON.parse(p)) ?? d.content ?? []).entries()) {
    c.nativeType = `assistant/${part.type}`;
    const base = { id: `opencode:${r.session_id}:${r.id}:${part.id ?? index}`, status: d.time?.completed ? 'completed' : null };
    if (part.type === 'text' || part.type === 'reasoning') c.emit(part.type === 'text' ? 'assistant' : 'reasoning', { ...base, text: part.text });
    else if (part.type === 'tool') {
      const s = part.state;
      if (part.name === 'subagent' && s.metadata?.sessionID && !c.state.histories.has(s.metadata.sessionID)) c.unknown(part, 'subagent_history', `:${index}:history`);
      const fields = { ...base, status: status(s.status), name: part.name, input: s.input, ...output([...(s.content ?? []), ...(s.error ? [s.error.message] : [])], s.metadata?.truncated) };
      // No exit (measured on 2.3.0): a command its timeout killed has the
      // signal and failed; one a cancel or interrupt stopped is `interrupted`,
      // unfinished as the summary calls a command its job's end cut off. A
      // subagent's, stopped with OpenCode itself, has only the error (2.5.1).
      const killed = s.metadata?.exit != null ? {} : s.metadata?.interrupted || s.error?.type === 'aborted' ? { status: 'unfinished' }
        : s.metadata?.signal ? { status: 'failed', signal: s.metadata.signal } : {};
      // OpenCode names a moved file by its new path. The patch text has the old one, for a failed patch too.
      const files = part.name === 'patch' ? patchFiles(s.input.patchText ?? '') : [], here = path => relative(c.state.cwd, resolve(c.state.cwd, path));
      const edited = (path, change) => {
        const file = files.find(f => here(f.to ?? f.path) === here(path));
        return file?.to && here(file.to) !== here(file.path) ? [{ path, change: 'add' }, { path: here(file.path), change: 'delete' }] : [{ path, change: change ?? file?.change ?? 'update' }];
      };
      // A shell call that never started has no metadata, such as one with bad arguments or a missing folder.
      if (part.name === 'shell' && (s.metadata || !s.error)) {
        if (s.metadata?.status === 'running') fields.status = 'running';
        const command = c.emit('command', { ...fields, command: s.input.command, cwd: s.input.workdir ?? c.state.cwd, exitCode: exitCode(s.metadata?.exit), ...killed });
        if (fields.status === 'running' && s.metadata?.shellID) (c.state.shells ??= new Map()).set(s.metadata.shellID, command);
      } else if (fields.status === 'failed') {
        c.emit('tool', fields);
        // A patch that failed partway names the files it had finished.
        const reason = part.name === 'patch' ? fields.output : '', moved = reason.match(/^Wrote (.+) but failed to remove /)?.[1];
        const paths = (reason.match(/\. Completed before failure: (.+)$/)?.[1].split(', ') ?? []).flatMap(path => edited(path));
        if (moved) paths.push({ path: moved, change: 'add' });
        if (paths.length) c.emit('edit', { ...base, id: `${base.id}:edits`, status: 'completed', paths });
      } else if (['write', 'edit'].includes(part.name) || (part.name === 'patch' && s.metadata?.files)) {
        const changes = { added: 'add', modified: 'update', deleted: 'delete' };
        // The write result explicitly distinguishes creating from overwriting.
        const change = part.name === 'edit' || text(s.content).startsWith('Wrote file successfully:') ? 'update' : 'add';
        if (s.metadata?.files?.some(f => !changes[f.status])) { c.unknown(part, c.nativeType, `:${index}`); continue; }
        c.emit('edit', { ...fields, paths: s.metadata?.files?.flatMap(f => edited(f.file, changes[f.status])) ?? [{ path: s.input.path, change }], files: s.metadata?.files });
      } else c.emit('tool', fields);
    } else c.unknown(part, c.nativeType, `:${index}`);
  }
  if (d.tokens) c.emit('usage', { id: `opencode:${r.session_id}:${r.id}:usage`, nativeType: 'assistant', scope: 'message', usage: usageFromOpenCodeInfo({ ...d, modelID: d.model?.id }, 'opencode-transcript') });
}
