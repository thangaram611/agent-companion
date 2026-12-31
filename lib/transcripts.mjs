import { readFileSync, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { COMPANIONS } from './companion-registry.mjs';
import { byTime, isFile } from './transcripts/common.mjs';
import { locate as locateClaude } from './transcripts/claude.mjs';

const readerFor = id => COMPANIONS[id]?.runtime?.reader;

export function locateTranscript({ companion, historyId, nativeRefs = {}, env = process.env }) {
  const reader = readerFor(companion);
  const path = reader?.locate({ historyId, nativeRefs, env });
  return path && isFile(path) ? { companion, kind: reader.rows ? 'sqlite' : 'jsonl', path, sessionId: historyId ?? null } : null;
}

// A job keeps the locator found when it ended; before that, look it up.
export const locateJobTranscript = (job, result, env) => job.transcript ?? locateTranscript({ companion: job.companion,
  historyId: job.historyId, nativeRefs: { ...job.nativeRefs, ...result?.nativeRefs }, env });

// The adapter needs a synchronous existence check before resuming.
export function claudeTranscriptExists(historyId, env = process.env) {
  return !!locateClaude({ historyId, env });
}

// Natives record epoch milliseconds (OpenCode) or ISO strings; items carry ISO or null.
function isoTime(value) {
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

// What a subagent did is the job's work. Its prompt, its text and its tokens are not the companion's.
const CHILD_WORK = new Set(['command', 'edit', 'tool', 'error', 'unrecognized']);

// One parse state per transcript. readTranscript replays it from the start on
// every read; followTranscript keeps it, so a JSONL read costs only new bytes.
function parser(locator) {
  const companion = locator?.companion ?? null;
  const reader = readerFor(companion);
  const format = { recognized: false, version: null, detail: null };
  const issues = [];
  let items = new Map(), selected = true;
  const context = {
    state: {}, format, turnId: null, id: null, at: null, nativeType: null, child: false,
    emit(kind, fields = {}, suffix = '') {
      const item = { id: `${companion}:${locator.sessionId ?? ''}:${this.id}${suffix}`, turnId: this.turnId, at: isoTime(this.at), kind, status: null, nativeType: this.nativeType, ...fields };
      if (selected && (!this.child || CHILD_WORK.has(kind))) items.set(item.id, item);
      return item;
    },
    unknown(record, nativeType = this.nativeType, suffix = '') {
      return this.emit('unrecognized', { nativeType, record }, suffix);
    },
  };
  const p = {
    companion, reader, context, issues,
    select(value) { selected = value; },
    parse(record, id, at, nativeType) {
      Object.assign(context, { id, at, nativeType });
      try { reader.parse(record, context); }
      catch (error) { issues.push(`${nativeType}: ${error.message}`); context.unknown(record); }
    },
    // Each part is a file's bytes from offset `base`, the session's own file first. Its lines that end after
    // `after` are selected. Returns the offset where each file's complete lines end.
    jsonl(parts, after = {}) {
      const ends = {};
      function* lines({ path, bytes, base }, index) {
        const end = bytes.lastIndexOf(10) + 1, from = after[path] <= base + end ? after[path] : base;
        ends[path] = base + end;
        let start = 0;
        while (start < end) {
          const next = bytes.indexOf(10, start) + 1;
          const line = bytes.subarray(start, next - 1).toString('utf8');
          if (line.trim()) {
            let record;
            try { record = JSON.parse(line); }
            catch { record = { type: 'invalid_json', line }; issues.push(`invalid JSON at byte ${base + start}`); }
            yield { record, id: (index ? basename(path) + ':' : '') + (base + start), select: base + next > from };
          }
          start = next;
        }
      }
      for (const { record, id, select } of byTime(parts.map(lines), entry => Date.parse(entry.record?.timestamp))) {
        selected = select;
        p.parse(record, id, record?.timestamp ?? null, record?.type ?? 'unknown');
      }
      return { files: ends };
    },
    result(cursor) {
      const values = [...items.values()];
      items = new Map();
      const unrecognized = values.filter(item => item.kind === 'unrecognized').length;
      format.recognized = format.version !== null && !issues.length && !unrecognized;
      format.detail = issues.length ? issues.join('; ') : unrecognized ? `${unrecognized} unrecognized native record(s)` : format.version === null ? 'native fingerprint not found' : 'native transcript';
      return { companion, format: { ...format }, items: values, cursor, counts: { unrecognized } };
    },
  };
  return p;
}

// The session's own file, then those of its subagents where the CLI gives each a file.
const filesOf = (reader, path) => [path, ...reader.children?.(path) ?? []];

// JSONL cursors are byte offsets by file. SQLite cursors are opaque row-id -> digest maps.
// Replaying context on each read keeps cursors free of transcript text and lets
// results arriving later update the original tool id. No on-disk cache is made.
export function readTranscript(locator, { after } = {}) {
  const p = parser(locator);
  let cursor = after ?? (locator?.kind === 'sqlite' ? { rows: {} } : { files: {} });
  let db;
  try {
    if (!p.reader) throw new Error('unsupported companion');
    if (locator.kind === 'jsonl') {
      cursor = p.jsonl(filesOf(p.reader, locator.path).map(path => ({ path, bytes: readFileSync(path), base: 0 })), after?.files);
    } else if (locator.kind === 'sqlite') {
      db = new DatabaseSync(locator.path, { readOnly: true });
      db.exec('BEGIN');
      const rows = p.reader.rows(db, locator.sessionId, p.context);
      cursor = { rows: {} };
      for (const row of rows) {
        const id = String(row.id ?? row.idx);
        const digest = createHash('sha256').update(JSON.stringify(row)).digest('hex');
        cursor.rows[id] = digest;
        p.select(after?.rows?.[id] !== digest);
        p.parse(row, id, row.time_created ?? null, row.type ?? String(row.step_type));
      }
    } else throw new Error('unsupported transcript kind');
  } catch (error) { p.issues.push(error.message); }
  finally { db?.close(); }
  return p.result(cursor);
}

// Live follow for one locator. Each read() returns what readTranscript(locator,
// { after: previous cursor }) would, but a JSONL read keeps the parse state and
// reads only the appended bytes (a 140 MB transcript replayed in about 170 ms).
// A shrunk or replaced file restarts the parse and returns `reset: true`, so the
// caller drops what it holds. SQLite stores update rows in place: each read
// replays the session's rows and compares them with the row cursor.
export function followTranscript(locator) {
  const reader = readerFor(locator?.companion);
  let p = null, cursor, inos = {};
  // The bytes a file gained, or null when it is not the file read before.
  const gained = path => {
    const fd = openSync(path, 'r');
    try {
      const { ino, size } = fstatSync(fd), base = cursor?.files[path] ?? 0;
      if (size < base || ino !== (inos[path] ??= ino)) return null;
      const bytes = Buffer.alloc(size - base);
      let read = 0;
      for (let n = 1; n && read < bytes.length; read += n) n = readSync(fd, bytes, read, bytes.length - read, base + read);
      return { path, bytes: bytes.subarray(0, read), base };
    } finally { closeSync(fd); }
  };
  return {
    read() {
      if (locator?.kind !== 'jsonl' || !reader) {
        const result = readTranscript(locator, { after: cursor });
        cursor = result.cursor;
        return result;
      }
      let reset = false;
      try {
        const files = filesOf(reader, locator.path);
        let parts = files.map(gained);
        if (parts.includes(null)) { p = null; cursor = undefined; inos = {}; reset = true; parts = files.map(gained); }
        p ??= parser(locator);
        cursor = p.jsonl(parts);
      } catch (error) {
        p ??= parser(locator);
        p.issues.push(error.message);
      }
      return { ...p.result(cursor), reset };
    },
  };
}
