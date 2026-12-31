// Shared normalization only; companion-specific meanings stay in their readers.
import { statSync } from 'node:fs';

export const isFile = path => { try { return statSync(path).isFile(); } catch { return false; } };

export function text(content) {
  if (typeof content === 'string') return content;
  return (content ?? []).map(part => typeof part === 'string' ? part : part.text ?? '').join('\n');
}
export function output(value = '', nativeTruncated = false) {
  const bytes = Buffer.from(text(value));
  let end = Math.min(bytes.length, 64 * 1024);
  // Do not split a UTF-8 code point or let a replacement character exceed the cap.
  if (end < bytes.length) while ((bytes[end] & 0xc0) === 0x80) end--;
  return { output: bytes.subarray(0, end).toString(), ...(end < bytes.length || nativeTruncated ? { truncated: true } : {}) };
}
export function status(value) {
  return ({ running: 'running', streaming: 'streaming', completed: 'completed', failed: 'failed', error: 'failed', declined: 'failed' })[value] ?? null;
}
// The files an apply_patch text names, in its order; `to` is a move's new path. A script or JSON can keep a patch's
// line ends as \n; each patch's first line says so. Only a line's start names a file: anywhere else the words are file content.
const ESCAPED = { n: '\n', r: '\r' };
export function patchFiles(text) {
  return (text.match(/\*\*\* Begin Patch[^]*?(?:\*\*\* End Patch|$)/g) ?? [text]).flatMap(patch => {
    const lines = /^\*\*\* Begin Patch *\\[nr]/.test(patch) ? patch.replace(/\\(.)/g, (_, char) => ESCAPED[char] ?? char) : patch;
    return [...lines.matchAll(/^\*\*\* (Add|Update|Delete) File: (.+)(?:\r?\n\*\*\* Move to: (.+))?/gm)].map(([, change, path, to]) => ({ path, change: change.toLowerCase(), to }));
  });
}
export function exitCode(value) { return typeof value === 'number' && Number.isFinite(value) ? value : null; }
// Several histories as one, by time. Each keeps its own order, so an entry without a time stays behind the one before it.
// The first history goes first when times are equal.
export function* byTime(histories, timeOf) {
  const next = head => {
    const { value, done } = head.rest.next();
    if (!done) Object.assign(head, { value, at: timeOf(value) || head.at });
    return !done;
  };
  let heads = histories.map(history => ({ rest: history[Symbol.iterator](), at: 0 })).filter(next);
  while (heads.length) {
    const first = heads.reduce((a, b) => b.at < a.at ? b : a);
    yield first.value;
    if (!next(first)) heads = heads.filter(head => head !== first);
  }
}
