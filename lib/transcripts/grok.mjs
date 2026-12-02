import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { usageFromGrok } from '../usage.mjs';
import { isFile, output, exitCode, status } from './common.mjs';

export const grokHome = env => env.GROK_HOME || join(env.HOME || homedir(), '.grok');

export function locate({ historyId, env }) {
  if (!historyId || basename(historyId) !== historyId || historyId === '..' || historyId === '.') return null;
  const sessions = join(grokHome(env), 'sessions');
  let folders;
  try { folders = readdirSync(sessions, { withFileTypes: true }); } catch { return null; }
  for (const folder of folders) {
    if (!folder.isDirectory()) continue;
    const path = join(sessions, folder.name, historyId, 'updates.jsonl');
    if (isFile(path)) return path;
  }
  return null;
}

export function parse(r, c) {
  const { sessionId, update: u, _meta } = r.params ?? {};
  if (!u || !sessionId || !['session/update', '_x.ai/session/update'].includes(r.method)) return c.unknown(r);
  c.nativeType = u.sessionUpdate;
  c.at = r.timestamp_us / 1000;
  c.turnId = _meta?.promptId ?? u.prompt_id ?? null;
  // The log carries a wire-format fingerprint, but no CLI version.
  c.format.version = 'updates.jsonl';
  const calls = c.state.calls ??= new Map();
  const tasks = c.state.tasks ??= new Map();
  if (r.method === 'session/update') {
    if (['user_message_chunk', 'agent_message_chunk'].includes(u.sessionUpdate) && u.content?.type === 'text') {
      // Grok saves the prompt of its own wake turn as a user chunk.
      return c.emit(u.sessionUpdate === 'agent_message_chunk' ? 'assistant' : u._meta?.syntheticPrompt ? 'preamble' : 'user', { text: u.content.text });
    }
    if (u.sessionUpdate === 'agent_thought_chunk' && u.content?.type === 'text') return c.emit('reasoning', { text: u.content.text });
    if (u.sessionUpdate === 'tool_call') {
      const fields = { id: `grok:${sessionId}:call:${u.toolCallId}`, name: u.title, input: u.rawInput, status: 'running' };
      const item = u.title === 'run_terminal_command'
        ? c.emit('command', { ...fields, command: u.rawInput.command, cwd: null, exitCode: null, output: '' })
        : c.emit('tool', fields);
      calls.set(u.toolCallId, { ...item });
      return;
    }
    if (u.sessionUpdate === 'tool_call_update') {
      const item = calls.get(u.toolCallId);
      if (!item) return c.unknown(r);
      const raw = u.rawOutput;
      if (raw?.type === 'Bash') Object.assign(item, { cwd: raw.current_dir ?? null, exitCode: exitCode(raw.exit_code),
        ...output(Buffer.from(raw.output).toString(), raw.truncated) });
      else if (raw?.type === 'BackgroundTaskStarted') tasks.set(raw.task_id, item);
      else if (u.content) Object.assign(item, output(u.content.flatMap(part => part.content?.type === 'text' ? [part.content.text] : [])));
      item.status = raw?.type === 'BackgroundTaskStarted' ? 'running' : status(u.status) ?? item.status;
      return c.emit(item.kind, { ...item, nativeType: c.nativeType });
    }
  } else {
    switch (u.sessionUpdate) {
      case 'task_backgrounded': {
        const item = calls.get(u.tool_call_id);
        if (!item) return c.unknown(r);
        tasks.set(u.task_id, item);
        item.cwd = u.cwd;
        return c.emit(item.kind, { ...item, nativeType: c.nativeType });
      }
      case 'task_completed': {
        const task = u.task_snapshot, item = tasks.get(task.task_id);
        if (!item) return c.unknown(r);
        Object.assign(item, { status: task.exit_code === 0 ? 'completed' : 'failed',
          exitCode: exitCode(task.exit_code), ...output(task.output, task.truncated) });
        return c.emit(item.kind, { ...item, nativeType: c.nativeType });
      }
      case 'retry_state':
        // Measured as `retrying` on a 429: Grok sends the model call again and the turn carries on.
        if (u.type !== 'retrying') break;
        return c.emit('error', { status: 'failed', error: { type: u.error_type, message: u.reason }, terminal: false });
      case 'background_tasks': // Snapshot of the task transitions above.
      case 'scheduled_task_created': return; // Its tool call already says so; each fire is a subagent.
      case 'subagent_spawned':
      case 'subagent_finished':
        return c.emit('tool', { id: `grok:${sessionId}:subagent:${u.subagent_id}`, name: 'subagent',
          status: u.sessionUpdate === 'subagent_spawned' ? 'running' : status(u.status), ...output(u.output) });
      case 'turn_completed': {
        const usage = usageFromGrok(u.usage, 'grok-transcript');
        if (usage) c.emit('usage', { scope: 'turn', usage }, ':usage');
        return c.emit('turn_end', { reason: u.stop_reason, status: u.stop_reason === 'end_turn' ? 'completed' : u.stop_reason === 'cancelled' ? 'failed' : null });
      }
    }
  }
  c.unknown(r);
}
