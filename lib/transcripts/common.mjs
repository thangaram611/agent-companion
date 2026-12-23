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
// The files an apply_patch text names, in its order; `to` is a move's new path. A script or JSON keeps the line ends as \n.
export function patchFiles(patch) {
  return [...patch.matchAll(/\*\*\* (Add|Update|Delete) File: (.+?)(?:\\n|\n|$)(?:\*\*\* Move to: (.+?)(?:\\n|\n|$))?/g)].map(([, change, path, to]) => ({ path, change: change.toLowerCase(), to }));
}
export function exitCode(value) { return typeof value === 'number' && Number.isFinite(value) ? value : null; }
