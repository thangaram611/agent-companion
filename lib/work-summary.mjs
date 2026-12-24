import { COMPANIONS } from './companion-registry.mjs';

const clip = (value, limit) => typeof value === 'string' && value.length > limit ? value.slice(0, limit - 1) + '…' : value;
const note = 'Includes changes by any writer between turn start and end; excludes ignored files.';

// A summary shows what each command ran, not what it carried: one heredoc can
// hold megabytes. An argv keeps its shape and shares the 200 characters. A
// command is a tool argument the model wrote, so any JSON value can arrive.
const text = value => typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
function clipCommand(command) {
  if (command == null) return command;
  if (!Array.isArray(command)) return clip(text(command), 200);
  const parts = [];
  let left = 200;
  for (const part of command) {
    if (left <= 0) { parts.push('…'); break; }
    parts.push(clip(text(part), left));
    left -= text(part).length || 1;
  }
  return parts;
}

export function selectTurnItems(items, { companion, nativeTurnId, nativeTurnIds, interventions = [], startedAt, finishedAt }) {
  const selection = COMPANIONS[companion]?.runtime?.turnSelection;
  if (selection === 'time-window') {
    const selected = items.filter(item => {
      const at = typeof item.at === 'number' ? item.at : Date.parse(item.at);
      return at >= startedAt && (finishedAt == null || at <= finishedAt);
    });
    // An error ends the job unless the companion itself went on: a later prompt, reply or error of its own.
    // Its shutdown, a notice and a child's work also follow an error that did end it.
    const last = selected.findLastIndex(item => item.terminal || ['user', 'assistant'].includes(item.kind));
    return selected.map((item, i) => item.terminal && i < last ? { ...item, terminal: false } : item);
  }
  const ids = new Set(nativeTurnIds?.length ? nativeTurnIds : nativeTurnId == null ? [] : [nativeTurnId]);
  // Claude's transcript switches UUID at a joined user message even when its
  // result answers both messages in one native turn.
  if (selection === 'joined-inputs') for (const input of interventions) ids.add(input.id);
  return items.filter(item => ids.has(item.turnId));
}

// A call without a result yet.
export const unfinished = item => ['running', 'streaming'].includes(item.status);

// Pure projection. The controller supplies the read result, selected turn and
// diff of the two snapshots; this module never reads a transcript or runs git.
// Once the job ends, commands still running in the native store are unfinished.
export function summarizeWork({ locator, transcript, items = [], worktree = { available: false, reason: 'snapshot_unavailable' }, ended = false }) {
  const commands = [], edits = new Map(), errors = [];
  for (const item of items) {
    if (item.kind === 'command') commands.push({ command: clipCommand(item.command), exitCode: item.exitCode ?? null,
      status: ended && unfinished(item) ? 'unfinished' : item.status ?? null,
      ...(item.denied ? { denied: clip(item.denied, 500) } : {}) });
    // Without a result nothing shows that the file changed, while the job runs or after it.
    if (item.kind === 'edit' && !unfinished(item)) for (const entry of item.paths ?? []) {
      const previous = edits.get(entry.path);
      edits.set(entry.path, { path: entry.path, change: previous?.change === 'add' && entry.change === 'update' ? 'add' : entry.change });
    }
    if (item.kind === 'error') errors.push({ type: clip(item.error?.type ?? 'companion_error', 200), message: clip(item.error?.message ?? '', 500) });
  }
  const files = worktree.files ?? [];
  return {
    transcript: locator && transcript?.format?.version != null ? { companion: locator.companion, path: locator.path,
      version: transcript.format.version, recognized: transcript.format.recognized, unrecognized: transcript.counts.unrecognized }
      : { available: false, reason: transcript?.format?.detail ?? 'transcript_not_found' },
    commands: commands.slice(0, 20), commandsOmitted: Math.max(0, commands.length - 20),
    edits: [...edits.values()].slice(0, 50), editsOmitted: Math.max(0, edits.size - 50),
    errors: errors.slice(0, 20), errorsOmitted: Math.max(0, errors.length - 20),
    worktree: { ...worktree, files: files.slice(0, 50), filesOmitted: Math.max(0, files.length - 50), note },
  };
}
