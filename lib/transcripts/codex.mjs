import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { codex } from '../hosts/codex.mjs';
import { makeUsage } from '../usage.mjs';
import { isFile, text, output, status, exitCode, patchFiles } from './common.mjs';

function findFile(dir, matches) {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isFile() && matches(entry.name)) return path;
      if (entry.isDirectory()) {
        const found = findFile(path, matches);
        if (found) return found;
      }
    }
  } catch { /* A missing or inaccessible home has no located transcript. */ }
  return null;
}

export function locate({ historyId, nativeRefs, env }) {
  if (nativeRefs.transcriptPath && isFile(nativeRefs.transcriptPath)) return nativeRefs.transcriptPath;
  return historyId && findFile(join(codex.configDir(env), 'sessions'),
    name => name.startsWith('rollout-') && name.endsWith(`-${historyId}.jsonl`));
}

// Transport mirrors have a richer item_completed record; context has no item.
const BOOKKEEPING = new Set(['world_state', 'turn_context', 'inter_agent_communication_metadata']);
const EVENTS = new Set(['task_started', 'thread_settings_applied']);
const RESPONSE_BOOKKEEPING = new Set(['additional_tools', 'configuration_update']); // Definitions/settings, not executions.
// Codex's own words for a call it refused. No other record says that it failed.
const REFUSED = /^(?:apply_patch verification failed|patch rejected|failed to parse function arguments|unsupported call: |write_stdin failed: |unable to locate image at )/;
// The output of a call that ended before its command did: stopped with the turn, or left running.
const OPEN = /^(?:Chunk ID: .*\n)?Wall time: .*\n(?:(aborted by user)|Process running with session ID )/;
// A move is recorded as an update of the old path.
const edited = ([path, { type, move_path: to }]) => to ? [{ path: to, change: 'add' }, { path, change: 'delete' }] : [{ path, change: type }];
// A failed patch's record lists every file it named, in no order, and says only where it stopped. Codex
// applies files in the patch's order (measured on 0.180.0), so those before that one did change.
// Null when no recorded call spells the names, as in a script that builds them.
function changedPaths({ changes, stderr }, calls) {
  const paths = Object.keys(changes), named = path => stderr?.trimEnd().endsWith(` ${path}`);
  const stopped = paths.find(path => named(path) || named(changes[path].move_path));
  // A patch can name a file from its own folder: the shortest path that ends that way is the one it means.
  const match = file => paths.filter(path => `/${path}`.endsWith(`/${file.path.replace(/^(?:\.\.?\/)+/, '')}`)).sort((a, b) => a.length - b.length)[0];
  const order = paths.length === 1 ? paths : calls.map(call => patchFiles(call.input).map(match)).findLast(files => paths.every(path => files.includes(path)));
  if (!stopped || !order) return null;
  const changed = [...new Set(order.slice(0, order.indexOf(stopped)))].filter(Boolean).flatMap(path => edited([path, changes[path]]));
  // A move writes the new file before it removes the old one.
  return stderr.startsWith('Failed to remove original') ? [...changed, { path: changes[stopped].move_path, change: 'add' }] : changed;
}
function usage(u, c, scope) {
  if (!u) return;
  c.emit('usage', { usage: makeUsage({ source: 'codex-transcript', input: u.input_tokens, output: u.output_tokens, cached: u.cached_input_tokens, cacheWrite: u.cache_write_input_tokens, reasoning: u.reasoning_output_tokens, total: u.total_tokens }), scope });
}
export function parse(r, c) {
  const p = r.payload ?? {};
  c.turnId = p.turn_id ?? p.internal_chat_message_metadata_passthrough?.turn_id ?? c.turnId;
  if (r.type === 'session_meta') {
    c.format.version = p.cli_version ?? null;
    if (p.base_instructions?.text) c.emit('preamble', { text: p.base_instructions.text });
  } else if (BOOKKEEPING.has(r.type)) return;
  else if (r.type === 'compacted') c.emit('preamble', {
    text: p.message || (p.replacement_history ?? []).filter(item => item.type === 'message').map(item => text(item.content)).join('\n'),
    replacementHistory: p.replacement_history, retainedContext: p.retained_context,
  });
  else if (r.type === 'token_usage_record') usage(p.usage, c, 'response');
  else if (r.type === 'response_item') {
    c.nativeType = `response_item/${p.type}`;
    if (RESPONSE_BOOKKEEPING.has(p.type)) return;
    const calls = c.state.calls ??= new Map();
    if (p.type === 'function_call') calls.set(p.call_id, { name: p.name, input: p.arguments });
    else if (p.type === 'function_call_output') {
      const call = calls.get(p.call_id), id = `codex:${c.state.sessionId}:${c.turnId}:${p.call_id}`, open = OPEN.exec(text(p.output));
      if (call && REFUSED.test(text(p.output))) c.emit('tool', { ...call, ...(call.input.includes('*** Begin Patch') ? { name: 'apply_patch' } : {}), id, status: 'failed', ...output(p.output) });
      // The command's own record has the same id and comes later. A job's end often stops Codex before it writes one.
      else if (open && call?.name === 'exec_command') {
        const { cmd, workdir } = JSON.parse(call.input);
        call.cmd = cmd;
        c.emit('command', { id, status: open[1] ? 'unfinished' : 'running', command: cmd, cwd: workdir ?? null, exitCode: null, output: '' });
      }
    } else if (p.type === 'custom_tool_call') {
      calls.set(p.call_id, c.emit('tool', { id: `codex:${c.state.sessionId}:custom:${p.call_id}`, name: p.name, input: p.input, status: status(p.status) }));
    } else if (p.type === 'custom_tool_call_output') {
      const previous = calls.get(p.call_id);
      if (!previous) { c.unknown(r); return; }
      c.emit('tool', { ...previous, nativeType: c.nativeType, ...output(p.output), ...(REFUSED.test(text(p.output)) || /^(?:Exit code: [1-9]|Script failed)/.test(text(p.output)) ? { status: 'failed' } : {}) });
    } else if (p.type === 'agent_message') {
      // Inter-agent communication is not a reply to the person. Show plaintext,
      // keeping opaque encrypted content out of the normalized item.
      c.emit('tool', { id: `codex:${c.state.sessionId}:${c.turnId}:${p.id}`, name: p.type, author: p.author, recipient: p.recipient, text: text(p.content.filter(part => part.type === 'input_text')) });
    } else if (p.type === 'message') {
      const kinds = p.internal_chat_message_metadata_passthrough?.content_item_kinds ?? [];
      // User/assistant messages are duplicated by UserMessage/AgentMessage.
      if (p.role === 'assistant' || (p.role === 'user' && kinds.includes('user.text'))) return;
      if (['system', 'developer', 'user'].includes(p.role)) c.emit('preamble', { text: text(p.content), role: p.role });
      else c.unknown(r);
    } else if (p.type === 'reasoning') c.emit('reasoning', { id: `codex:${c.state.sessionId}:${c.turnId}:${p.id}`, text: text(p.summary) || text(p.content) });
    else c.unknown(r);
  } else if (r.type === 'event_msg') {
    c.nativeType = `event_msg/${p.type}`;
    if (EVENTS.has(p.type)) return;
    if (['turn_aborted', 'task_complete'].includes(p.type)) (c.state.ended ??= new Set()).add(c.turnId);
    if (p.type === 'token_count') usage(p.info?.total_token_usage, c, 'thread');
    else if (p.type === 'turn_aborted') c.emit('turn_end', { id: `codex:${c.state.sessionId}:${c.turnId}:end`, status: 'failed', reason: p.reason });
    else if (p.type === 'task_complete') {
      if (p.error) c.emit('error', { error: { type: typeof p.error.codex_error_info === 'string' ? p.error.codex_error_info : Object.keys(p.error.codex_error_info ?? {})[0] ?? 'task_complete', message: p.error.message }, status: 'failed' });
      c.emit('turn_end', { id: `codex:${c.state.sessionId}:${c.turnId}:end`, status: p.error ? 'failed' : 'completed', text: p.last_agent_message });
    } else if (p.type === 'item_completed') {
      const i = p.item;
      c.nativeType += `/${i.type}`;
      const fields = { id: `codex:${c.state.sessionId}:${c.turnId}:${i.id}`, status: status(i.status) ?? 'completed' };
      if (i.type === 'UserMessage' || i.type === 'AgentMessage') c.emit(i.type === 'UserMessage' ? 'user' : 'assistant', { ...fields, text: text(i.content), ...(i.phase ? { phase: i.phase } : {}) });
      else if (i.type === 'Reasoning') c.emit('reasoning', { ...fields, text: text(i.summary_text) || text(i.raw_content) });
      else if (i.type === 'CommandExecution') {
        // Codex stops a command that outlives its turn, and records that as a failure with exit code -1. As that record
        // can be missing, the command keeps the words of its call.
        const stopped = i.exit_code === -1 && c.state.ended?.has(c.turnId);
        c.emit('command', { ...fields, ...(stopped ? { status: 'unfinished' } : {}), command: (stopped && c.state.calls?.get(i.id)?.cmd) || i.command, cwd: i.cwd ?? null, exitCode: stopped ? null : exitCode(i.exit_code), ...output(i.aggregated_output) });
      }
      else if (['McpToolCall', 'SubAgentActivity', 'CollabAgentToolCall'].includes(i.type)) {
        const { type, id, kind, ...rest } = i;
        c.emit('tool', { ...rest, ...fields, name: i.tool ?? kind, ...(i.type === 'McpToolCall' ? { input: i.arguments, ...output(i.result?.content) } : {}) });
      }
      // Extension is a generic container (web.search, clock.sleep, ...): kind names the tool.
      else if (i.type === 'Extension') { const { type, id, kind, ...rest } = i; c.emit('tool', { ...rest, ...fields, name: kind }); }
      else if (i.type === 'ImageView') c.emit('tool', { ...fields, name: i.type, path: i.path });
      else if (i.type === 'ContextCompaction') c.emit('preamble', { ...fields, text: 'Context compacted' });
      else if (i.type === 'FileChange') {
        if (Object.values(i.changes).some(change => !['add', 'update', 'delete'].includes(change.type))) { c.unknown(r); return; }
        if (fields.status !== 'failed') { c.emit('edit', { ...fields, paths: Object.entries(i.changes).flatMap(edited), changes: i.changes }); return; }
        const calls = c.state.calls ?? new Map(), paths = changedPaths(i, [...calls.values()]);
        // The patch tool's own call already is an item, and its output record gives the reason.
        if (calls.get(i.id)?.kind !== 'tool') c.emit('tool', { ...fields, name: 'apply_patch', input: i.changes, ...output((i.stderr || i.stdout || '') + (paths ? '' : 'The record does not say which of its files changed.')) });
        if (paths?.length) c.emit('edit', { ...fields, id: `${fields.id}:edits`, status: 'completed', paths });
      } else c.unknown(r);
    } else c.unknown(r);
  } else c.unknown(r);
  if (r.type === 'session_meta') c.state.sessionId = p.id ?? p.session_id;
}
