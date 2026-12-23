// Writes what agy 1.6.2 saves for a conversation and the subagents it starts, using the
// field numbers decoded from its files on 2026-12-23. Every value is synthetic.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const varint = value => {
  const bytes = [];
  for (; value > 127; value = Math.floor(value / 128)) bytes.push(value % 128 + 128);
  return Buffer.from([...bytes, value]);
};
// Field number to value: a number is a varint, a string or a nested object is length-delimited.
const encode = fields => Buffer.concat(Object.entries(fields).filter(([, value]) => value !== undefined).flatMap(([number, value]) => {
  if (typeof value === 'number') return [varint(number * 8), varint(value)];
  const bytes = typeof value === 'string' ? Buffer.from(value) : encode(value);
  return [varint(number * 8 + 2), varint(bytes.length), bytes];
}));

// `call` is [id, tool, input]. `refusal` fails the call, `error` is an upstream error, `text` the planner's.
export function saveConversation(root, id, steps) {
  mkdirSync(join(root, 'conversations'), { recursive: true });
  const db = new DatabaseSync(join(root, 'conversations', `${id}.db`));
  db.exec(`CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, step_payload BLOB, step_format INTEGER DEFAULT 0)`);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(`trajectory-${id}`, id);
  for (const [idx, { at = Date.now(), call, result, refusal, error, text }] of steps.entries()) {
    db.prepare('INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)').run(idx,
      call ? 132 : error ? 17 : 15, refusal ? 7 : 3, refusal ? encode({ 2: refusal }) : null, encode({
        5: { 1: { 1: Math.floor(at / 1000), 2: at % 1000 * 1e6 }, 4: call && { 1: call[0], 2: call[1], 3: JSON.stringify(call[2]) } },
        20: text && { 1: text }, 24: error && { 3: { 2: error } }, 140: result && { 2: { 1: result } } }));
  }
  db.close();
}

// Returns the parent's messages folder, where a child's report lands.
export function saveSubagents(root, parent, children, { state = 'SUBAGENT_STATE_ALIVE', spawnStepIndex } = {}) {
  const dir = join(root, 'brain', parent, '.system_generated');
  mkdirSync(join(dir, 'subagents'), { recursive: true });
  mkdirSync(join(dir, 'messages', 'undelivered'), { recursive: true });
  for (const child of children) writeFileSync(join(dir, 'subagents', `${child}.json`), JSON.stringify({ conversationId: child, state, spawnStepIndex }));
  return join(dir, 'messages');
}
