import { homedir } from 'node:os';
import { join } from 'node:path';
import { makeUsage } from '../usage.mjs';
import { exitCode, output, status } from './common.mjs';

export function locate({ historyId, env }) {
  return historyId && join(String(env.COPILOT_HOME || '').trim() || join(env.HOME || homedir(), '.copilot'), 'session-state', historyId, 'events.jsonl');
}

const BOOKKEEPING = new Set(['session.model_change', 'assistant.turn_start', 'session.permissions_changed', 'session.auto_mode_resolved',
  'session.permission_grants_recorded', 'session.tool_baseline',
  'hook.start', 'hook.end', 'session.usage_checkpoint', 'permission.requested', 'permission.completed',
  'subagent.configured', 'subagent.selected', 'session.resume',
  // A skill's text and an image's bytes; the tool call that loaded them is the work record.
  'skill.invoked', 'skill.invoked_ref', 'skill.context_delivered_ref', 'session.binary_asset',
  // Call telemetry and diagnostic snapshots, rather than new work records.
  'model.turn_started', 'model.model_call_started', 'model.captured_assignment_context',
  'model.model_call_success', 'model.turn_ended', 'model.messages_snapshot']);
// A background shell outlives its call: a later read, stop or notice says how it ended.
function endShell(c, shellId, fields) {
  const shell = c.state.shells?.get(shellId);
  if (!shell) return;
  c.state.shells.delete(shellId);
  c.emit('command', { ...shell, ...fields });
}
export function parse(r, c) {
  const d = r.data ?? {};
  const prefix = `copilot:${c.state.sessionId ?? ''}:`;
  c.id = r.id ?? c.id;
  c.turnId = d.turnId ?? null;
  if (r.type === 'session.start') {
    c.format.version = d.copilotVersion;
    c.state.cwd = d.context?.cwd; c.state.sessionId = d.sessionId; return;
  }
  if (BOOKKEEPING.has(r.type)) return;
  if (r.type === 'abort' && ['user_abort', 'user_initiated', 'remote_command'].includes(d.reason)) { c.emit('turn_end', { status: 'failed', reason: d.reason }); return; }
  if (r.type === 'session.task_complete') { c.emit('turn_end', { status: d.success === true ? 'completed' : d.success === false ? 'failed' : null, text: d.summary }); return; }
  if (['session.info', 'session.warning'].includes(r.type)) { c.emit('preamble', { text: d.message, infoType: d.infoType ?? d.warningType }); return; }
  if (r.type === 'session.compaction_start' || r.type === 'session.compaction_complete') {
    c.emit('preamble', { text: d.summaryContent ?? '', data: d, status: r.type === 'session.compaction_start' ? 'running' : d.success === true ? 'completed' : d.success === false ? 'failed' : null }); return;
  }
  if (r.type === 'model.message' || r.type === 'model.response') {
    const message = r.type === 'model.message' ? d.message : d.response;
    if (message?.role !== 'assistant') { c.unknown(r); return; }
    // The shapes contain assistant text but no assistant.message samples to
    // establish duplication. Only these two forms sharing a call id upsert.
    const fields = { id: `${prefix}model:${d.callId}`, status: status(message.responses_message_status), phase: message.phase };
    if (r.agentId) c.emit('tool', { id: fields.id, name: 'agent_message', text: message.content, agentId: r.agentId });
    else c.emit('assistant', { ...fields, text: message.content });
    if (message.reasoning_text) c.emit('reasoning', { ...fields, id: `${fields.id}:reasoning`, text: message.reasoning_text });
    return;
  }
  if (['subagent.started', 'subagent.completed', 'subagent.failed'].includes(r.type)) {
    c.emit('tool', { id: `${prefix}subagent:${d.toolCallId}`, name: 'subagent', data: d, agentId: r.agentId, status: r.type === 'subagent.started' ? 'running' : d.cancelled ? 'cancelled' : r.type.slice(9) }); return;
  }
  if (r.type === 'human_response.recorded') { c.emit(r.agentId ? 'preamble' : 'user', { text: d.response.message, response: d.response, actor: d.actor, toolCallId: d.toolCallId }); return; }
  if (r.type === 'system.notification') {
    const state = { agent_idle: null, agent_completed: status(d.kind?.status), shell_completed: 'completed', shell_detached_completed: 'completed' }[d.kind?.type];
    if (state === undefined) { c.unknown(r); return; }
    c.emit('tool', { name: d.kind.type, data: d.kind, ...output(d.content), status: state });
    if (d.kind.type === 'shell_completed') endShell(c, d.kind.shellId, { status: 'completed', exitCode: exitCode(d.kind.exitCode) });
    return;
  }
  if (['system.message', 'instruction.update'].includes(r.type)) { c.emit('preamble', { text: d.content, data: d }); return; }
  // A subagent's records share its parent's file, marked by agentId. Its prompt
  // and its text are neither the lead's message nor the companion's answer.
  if (r.type === 'user.message') { c.emit(r.agentId ? 'preamble' : 'user', { text: d.content }); return; }
  if (r.type === 'assistant.message') {
    if (d.reasoningText) c.emit('reasoning', { text: d.reasoningText }, ':reasoning');
    // A step that only calls tools has empty text; the calls have their own records.
    if (d.content && r.agentId) c.emit('tool', { name: 'agent_message', text: d.content, agentId: r.agentId });
    else if (d.content) c.emit('assistant', { text: d.content, toolRequests: d.toolRequests });
    return;
  }
  if (['assistant.turn_end', 'session.shutdown'].includes(r.type)) { c.emit('turn_end', { status: r.type === 'assistant.turn_end' ? 'completed' : null }); return; }
  // An error without a message is an unknown shape and must not fail the job.
  if (r.type === 'session.error' && d.message && typeof d.message === 'string') { c.emit('error', { error: { type: d.errorType, message: d.message }, status: 'failed', terminal: !r.agentId }); return; }
  if (r.type === 'session.usage_record') {
    const u = d.usage;
    c.emit('usage', { scope: 'response', usage: makeUsage({ source: 'copilot-transcript', input: u.inputTokens, output: u.outputTokens, cached: u.cacheReadTokens, cacheWrite: u.cacheWriteTokens, model: u.model }) }); return;
  }
  const calls = c.state.calls ??= new Map();
  if (r.type === 'tool.execution_start') {
    const base = { id: `${prefix}${d.toolCallId}`, name: d.toolName, input: d.arguments, status: 'running' };
    let item;
    if (d.toolName === 'bash') item = c.emit('command', { ...base, command: d.arguments.command, cwd: d.arguments.cwd ?? c.state.cwd ?? null, exitCode: null, output: '' });
    else item = c.emit('tool', base);
    calls.set(d.toolCallId, item); return;
  }
  if (r.type === 'tool.execution_complete') {
    const previous = calls.get(d.toolCallId);
    if (!previous) { c.unknown(r); return; }
    const fields = { ...previous, nativeType: c.nativeType, status: d.success === true ? 'completed' : d.success === false ? 'failed' : null, ...output(d.result?.content ?? d.error?.message) };
    const shellId = d.result?.structuredContent?.shellId;
    // Only the text carries the exit code when Copilot reads a detached shell.
    const exit = exitCode(d.shellExecution?.exitCode ?? Number(/completed with exit code (\d+)>$/.exec(d.result?.content)?.[1]));
    if (previous.kind === 'command') {
      fields.exitCode = exit;
      if (d.success && exit === null && shellId) { fields.status = 'running'; (c.state.shells ??= new Map()).set(shellId, fields); }
    } else if (previous.name === 'stop_bash' && d.success) endShell(c, shellId, { status: 'cancelled' });
    else if (exit !== null) endShell(c, shellId, { status: 'completed', exitCode: exit });
    // fileEdits lists what a tool changed on disk, whatever its name and even when it failed partway.
    if (d.fileEdits) {
      const changes = { create: 'add', edit: 'update', delete: 'delete' };
      if (d.fileEdits.some(f => !changes[f.kind])) { c.unknown(r); return; }
      const edit = { ...fields, kind: 'edit', paths: d.fileEdits.map(f => ({ path: f.path, change: changes[f.kind] })), patch: d.result?.detailedContent };
      if (d.success) { c.emit('edit', edit); return; }
      c.emit('edit', { ...edit, id: `${fields.id}:edits` });
    }
    c.emit(previous.kind, fields); return;
  }
  c.unknown(r);
}
