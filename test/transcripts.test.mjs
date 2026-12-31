import './sandbox-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync, appendFileSync, renameSync, truncateSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { USAGE_COUNTERS } from '../lib/usage.mjs';
import { patchFiles } from '../lib/transcripts/common.mjs';
import { selectTurnItems } from '../lib/work-summary.mjs';
import { sweep } from './copilot-follow-up.mjs';
import { saveConversation, saveSubagents } from './antigravity-store.mjs';
import { failedEdits, recordings } from './failed-edits.mjs';
import { jobs, savedSubagents } from './subagents.mjs';

// Captured 2026-11-15: codex/claude runtime homes; Copilot/OpenCode turn-3
// snapshots. Antigravity uses synthetic agy 1.5.13 steps. JSONL strings
// over 2000 characters are trimmed and run roots become /tmp/fixture. Ordered
// parts preserve every record while keeping each fixture file below 40 KB.
const root = new URL('./fixtures/transcripts/', import.meta.url);
const companions = ['codex', 'claude', 'copilot', 'opencode', 'antigravity'];
const sessions = { opencode: 'ses_e229ce437ffeBST2EZW9xCg9Wa', antigravity: 'native-history' };
const api = () => import('../lib/transcripts.mjs');
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'transcripts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function jsonl(companion, failure = false) {
  const dir = new URL(`${companion}/`, root);
  return readdirSync(dir).filter(n => n.startsWith(failure ? 'failure' : 'transcript')).sort()
    .map(n => readFileSync(new URL(n, dir))).reduce((a, b) => Buffer.concat([a, b]), Buffer.alloc(0));
}
function fixture(t, companion, { failure = false } = {}) {
  const path = join(temp(t), 'transcript');
  const kind = ['opencode', 'antigravity'].includes(companion) ? 'sqlite' : 'jsonl';
  if (kind === 'jsonl') writeFileSync(path, jsonl(companion, failure));
  else {
    const db = new DatabaseSync(path);
    db.exec(readFileSync(companion === 'antigravity' ? new URL('./controller/antigravity.sql', import.meta.url) : new URL('opencode/opencode.sql', root), 'utf8'));
    db.close();
  }
  return { companion, kind, path, sessionId: sessions[companion] ?? companion };
}

for (const companion of companions) {
  test(`${companion}: captured commands, edits, replies, usage and native turns`, async t => {
    const { readTranscript } = await api();
    const loc = fixture(t, companion);
    const result = readTranscript(loc);
    assert.equal(result.format.recognized, true, result.format.detail);
    assert.notEqual(result.format.version, null);
    assert.equal(result.counts.unrecognized, 0);
    const { items } = result;
    assert.equal(new Set(items.map(i => i.id)).size, items.length);
    for (const [command, code] of [['echo FIXTURE-OK', 0], ['ls /nonexistent-fixture-path', 1]]) {
      assert.ok(items.some(i => i.kind === 'command' && (Array.isArray(i.command) ? i.command.includes(command) : i.command === command) && i.exitCode === code), `${command}: exit ${code}`);
    }
    for (const change of ['add', 'update']) assert.ok(items.some(i => i.kind === 'edit' && i.paths.some(p => p.path.endsWith('notes.txt') && p.change === change)), change);
    assert.ok(items.some(i => i.kind === 'assistant' && /DONE/.test(i.text)));
    const user = items.find(i => i.kind === 'user' && /echo FIXTURE-OK/.test(i.text));
    assert.ok(user);
    if (['codex', 'claude', 'opencode'].includes(companion)) {
      assert.ok(user.turnId);
      assert.ok(items.some(i => i.kind === 'command' && i.turnId === user.turnId));
      if (companion === 'claude') assert.equal(user.turnId, '45a9a594-62ac-435f-9ebb-f34f6d395802');
      if (companion === 'opencode') assert.equal(user.turnId, 'msg_1dd631d06001TjpGP77MX3LCPs');
    } else if (companion === 'antigravity') assert.ok(items.every(i => i.turnId === null));
    const usage = items.filter(i => i.kind === 'usage');
    if (companion === 'antigravity') assert.equal(usage.length, 0);
    else {
      assert.ok(usage.length);
      for (const i of usage) for (const key of USAGE_COUNTERS) assert.ok(Object.hasOwn(i.usage, key), key);
      assert.ok(usage.some(i => i.usage.input_tokens > 0 && i.usage.output_tokens > 0));
    }
    assert.deepEqual(readTranscript(loc, { after: result.cursor }).items, []);
  });
  test(`${companion}: unknown native type is visible and counted`, async t => {
    const { readTranscript } = await api();
    const loc = fixture(t, companion);
    const before = readTranscript(loc);
    if (loc.kind === 'jsonl') appendFileSync(loc.path, JSON.stringify({ type: 'future.record', id: 'unknown', data: {}, payload: {} }) + '\n');
    else {
      const db = new DatabaseSync(loc.path);
      if (companion === 'opencode') db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?,?)').run('unknown', loc.sessionId, 'future.record', 999, 1, 1, '{}');
      else db.exec('INSERT INTO steps(idx,step_type,status,step_payload) VALUES(999,999,3,X\'\')');
      db.close();
    }
    const result = readTranscript(loc, { after: before.cursor });
    assert.equal(result.counts.unrecognized, 1);
    assert.equal(result.items.filter(i => i.kind === 'unrecognized').length, 1);
  });
}
for (const companion of ['codex', 'claude', 'copilot', 'opencode']) {
  test(`${companion}: captured provider failure`, async t => {
    const { readTranscript } = await api();
    const result = readTranscript(fixture(t, companion, { failure: companion === 'copilot' }));
    assert.equal(result.counts.unrecognized, 0);
    const error = result.items.find(i => i.kind === 'error');
    assert.ok(error);
    assert.equal(error.status, 'failed');
    assert.equal(error.terminal === true, companion === 'copilot');
    assert.ok(error.error.type);
    assert.match(error.error.message, companion === 'opencode' ? /Model unavailable/ : /429/);
    if (companion === 'claude' || companion === 'copilot') assert.equal(error.error.type, 'rate_limit');
    if (companion === 'opencode') assert.equal(error.error.type, 'provider.no-route');
  });
}
for (const companion of ['codex', 'claude', 'copilot']) {
  test(`${companion}: byte cursor ignores partial lines and preserves cross-read context`, async t => {
    const { readTranscript } = await api();
    const loc = fixture(t, companion);
    const bytes = readFileSync(loc.path);
    const expected = readTranscript(loc);
    const split = Math.floor(bytes.length / 2);
    writeFileSync(loc.path, bytes.subarray(0, split));
    const first = readTranscript(loc);
    assert.deepEqual(first.cursor, { files: { [loc.path]: bytes.lastIndexOf(10, split - 1) + 1 } });
    appendFileSync(loc.path, bytes.subarray(split));
    const second = readTranscript(loc, { after: first.cursor });
    const merged = new Map([...first.items, ...second.items].map(i => [i.id, i]));
    assert.deepEqual([...merged.values()], expected.items);
    assert.deepEqual(second.cursor, { files: { [loc.path]: bytes.length } });
    assert.deepEqual(readTranscript(loc, { after: second.cursor }).items, []);
  });
}
for (const companion of ['codex', 'claude', 'copilot']) {
  test(`${companion}: follow keeps the parse state and matches cursor reads at every append`, async t => {
    const { readTranscript, followTranscript } = await api();
    const dir = new URL(`${companion}/`, root);
    const bytes = Buffer.concat(readdirSync(dir).sort().map(n => readFileSync(new URL(n, dir))));
    const loc = { companion, kind: 'jsonl', path: join(temp(t), 'transcript'), sessionId: companion };
    writeFileSync(loc.path, '');
    const follow = followTranscript(loc);
    const merged = new Map();
    let cursor;
    // Uneven chunks split lines mid-record, as a live writer does.
    for (let at = 0, step = 1; at < bytes.length; at += step, step = step * 3 % 997 + 1) {
      appendFileSync(loc.path, bytes.subarray(at, at + step));
      const expected = readTranscript(loc, { after: cursor });
      const got = follow.read();
      assert.equal(got.reset, false);
      assert.deepEqual(got.cursor, expected.cursor);
      assert.deepEqual(got.items, expected.items);
      assert.deepEqual(got.format, expected.format);
      cursor = got.cursor;
      for (const item of got.items) merged.set(item.id, item);
    }
    assert.deepEqual([...merged.values()], readTranscript(loc).items);
  });
}
test('follow reads only appended bytes and restarts on a replaced or shrunk file', async t => {
  const { readTranscript, followTranscript } = await api();
  const loc = { companion: 'codex', kind: 'jsonl', path: join(temp(t), 'transcript'), sessionId: 'codex' };
  const bytes = jsonl('codex');
  const half = bytes.lastIndexOf(10, bytes.length / 2) + 1;
  writeFileSync(loc.path, bytes.subarray(0, half));
  const follow = followTranscript(loc);
  assert.ok(follow.read().items.length);
  const intact = { ...loc, path: loc.path + '.intact' };
  writeFileSync(intact.path, bytes);
  const expected = readTranscript(intact, { after: { files: { [intact.path]: half } } }).items;
  // Blank the bytes already read, in place, then append: a replaying read loses
  // the session and turn context; follow never reads those bytes again.
  const damaged = Buffer.concat([Buffer.alloc(half, ' '), bytes.subarray(half)]);
  damaged[half - 1] = 10;
  writeFileSync(loc.path, damaged, { flag: 'r+' });
  assert.notDeepEqual(readTranscript(loc, { after: { files: { [loc.path]: half } } }).items, expected);
  assert.deepEqual(follow.read().items, expected);
  renameSync(intact.path, loc.path);
  const replaced = follow.read();
  assert.equal(replaced.reset, true);
  assert.deepEqual(replaced.items, readTranscript(loc).items);
  truncateSync(loc.path, half);
  assert.equal(follow.read().reset, true);
});
test('antigravity: streaming step 9 is upserted when finalized', async t => {
  const { readTranscript } = await api();
  const loc = fixture(t, 'antigravity');
  const db = new DatabaseSync(loc.path);
  db.exec('UPDATE steps SET status=8 WHERE idx=9');
  const first = readTranscript(loc);
  assert.equal(first.format.recognized, true, first.format.detail);
  const streaming = first.items.find(i => i.kind === 'assistant' && i.status === 'streaming');
  assert.match(streaming.id, /9$/);
  db.exec('UPDATE steps SET status=3 WHERE idx=9');
  db.close();
  const next = readTranscript(loc, { after: first.cursor });
  const final = next.items.find(i => i.id === streaming.id);
  assert.equal(final.status, 'completed');
  assert.match(final.text, /DONE/);
});
test('opencode: same-timestamp in-place update and session isolation', async t => {
  const { readTranscript } = await api();
  const loc = fixture(t, 'opencode');
  const first = readTranscript(loc);
  const db = new DatabaseSync(loc.path);
  const row = db.prepare("SELECT * FROM session_message WHERE type='assistant' ORDER BY seq LIMIT 1").get();
  const data = JSON.parse(row.data); data.content[0].text = 'changed in place';
  db.prepare('UPDATE session_message SET data=? WHERE id=?').run(JSON.stringify(data), row.id);
  db.close();
  const next = readTranscript(loc, { after: first.cursor });
  const item = next.items.find(i => i.text === 'changed in place');
  assert.ok(item);
  assert.ok(first.items.some(i => i.id === item.id));
  assert.deepEqual(readTranscript({ ...loc, sessionId: 'missing' }).items, []);
});
test('locators: defaults, overrides, Codex preference, Claude project scan, missing', async t => {
  const { locateTranscript } = await api();
  const home = temp(t);
  const defaults = { codex: '.codex/sessions/2026/11/15/rollout-date-session.jsonl', claude: '.claude/projects/project/session.jsonl', copilot: '.copilot/session-state/session/events.jsonl', opencode: '.local/share/opencode/opencode.db', antigravity: '.gemini/antigravity-cli/conversations/session.db' };
  const keys = { codex: 'CODEX_HOME', claude: 'CLAUDE_CONFIG_DIR', copilot: 'COPILOT_HOME', opencode: 'XDG_DATA_HOME', antigravity: 'GEMINI_HOME' };
  for (const companion of companions) {
    assert.equal(locateTranscript({ companion, historyId: 'session', env: { HOME: home } }), null);
    const path = join(home, defaults[companion]); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, '');
    assert.deepEqual(locateTranscript({ companion, historyId: 'session', env: { HOME: home } }), { companion, kind: ['opencode', 'antigravity'].includes(companion) ? 'sqlite' : 'jsonl', path, sessionId: 'session' });
    const relative = defaults[companion].replace(companion === 'opencode' ? '.local/share/' : /^[^/]+\//, '');
    const override = join(home, companion, relative); mkdirSync(dirname(override), { recursive: true }); writeFileSync(override, '');
    assert.equal(locateTranscript({ companion, historyId: 'session', env: { HOME: home, [keys[companion]]: join(home, companion) } }).path, override);
  }
  const explicit = join(home, 'explicit'); writeFileSync(explicit, '');
  assert.equal(locateTranscript({ companion: 'codex', historyId: 'session', nativeRefs: { transcriptPath: explicit }, env: { HOME: home } }).path, explicit);
  assert.equal(locateTranscript({ companion: 'opencode', historyId: 'session', env: { HOME: home, OPENCODE_DB: explicit } }).path, explicit);
});
test('unreadable or malformed stores return a visible format reason', async t => {
  const { readTranscript } = await api();
  for (const companion of companions) {
    const loc = fixture(t, companion); rmSync(loc.path);
    const result = readTranscript(loc);
    assert.equal(result.format.recognized, false); assert.ok(result.format.detail);
    writeFileSync(loc.path, 'not a transcript\n');
    assert.equal(readTranscript(loc).format.recognized, false);
  }
});

for (const companion of companions) {
  test(`${companion}: newer fingerprint is reported without gating and reads write nothing`, async t => {
    const { readTranscript } = await api();
    const loc = fixture(t, companion);
    if (loc.kind === 'jsonl') {
      const records = readFileSync(loc.path, 'utf8').trimEnd().split('\n').map(JSON.parse);
      for (const r of records) {
        if (companion === 'codex' && r.type === 'session_meta') r.payload.cli_version = '999.0';
        if (companion === 'claude' && r.version) r.version = '999.0';
        if (companion === 'copilot' && r.type === 'session.start') { r.data.version = 999; r.data.copilotVersion = '999.0'; }
      }
      writeFileSync(loc.path, records.map(r => JSON.stringify(r) + '\n').join(''));
    } else {
      const db = new DatabaseSync(loc.path);
      db.exec(companion === 'opencode' ? "INSERT INTO migration VALUES('999_future',1)" : 'UPDATE steps SET step_format=999'); db.close();
    }
    const bytes = readFileSync(loc.path), files = readdirSync(dirname(loc.path));
    const result = readTranscript(loc);
    assert.equal(result.format.recognized, true, result.format.detail);
    assert.match(JSON.stringify(result.format.version), /999/);
    assert.deepEqual(readFileSync(loc.path), bytes);
    assert.deepEqual(readdirSync(dirname(loc.path)), files);
  });
}
test('command output cap is bytes, preserves UTF-8, and marks truncation', async t => {
  const { readTranscript } = await api();
  const loc = fixture(t, 'codex');
  const output = '😀'.repeat(20000);
  appendFileSync(loc.path, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'cap-turn', item: { type: 'CommandExecution', id: 'cap', command: ['echo', 'large'], status: 'completed', aggregated_output: output } } }) + '\n');
  const command = readTranscript(loc).items.find(i => i.id.endsWith(':cap'));
  assert.equal(Buffer.byteLength(command.output), 65536);
  assert.equal(command.truncated, true);
  assert.ok(!command.output.includes('�'));
  assert.equal(command.exitCode, null);
});
test('Claude command exit code stays unknown without native success or a failure code', async t => {
  const { readTranscript } = await api();
  const loc = fixture(t, 'claude');
  const base = { sessionId: 'fixture', version: '999', cwd: '/tmp/fixture' };
  const records = [
    { ...base, type: 'user', uuid: 'prompt', message: { content: 'run command' } },
    ...[undefined, false, true, true].flatMap((is_error, n) => [
      { ...base, type: 'assistant', uuid: `call-${n}`, message: { content: [{ type: 'tool_use', id: `tool-${n}`, name: 'Bash', input: { command: 'something' } }] } },
      { ...base, type: 'user', uuid: `result-${n}`, message: { content: [{ type: 'tool_result', tool_use_id: `tool-${n}`, content: n === 3 ? 'Exit code 7\nfailure' : 'interrupted', is_error }] } },
    ]),
  ];
  writeFileSync(loc.path, records.map(r => JSON.stringify(r) + '\n').join(''));
  const commands = readTranscript(loc).items.filter(i => i.kind === 'command');
  assert.deepEqual(commands.map(i => i.exitCode), [null, 0, null, 7]);
  assert.ok(commands.every(i => i.turnId === 'prompt'));
});
test('unknown nested content is not silently dropped', async t => {
  const { readTranscript } = await api();
  for (const companion of ['codex', 'claude', 'opencode']) {
    const loc = fixture(t, companion), first = readTranscript(loc);
    if (companion === 'opencode') {
      const db = new DatabaseSync(loc.path);
      db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?,?)').run('future', loc.sessionId, 'assistant', 1000, 1, 1, JSON.stringify({ content: [{ type: 'future.part' }] })); db.close();
    } else appendFileSync(loc.path, JSON.stringify(companion === 'codex'
      ? { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'FutureItem' } } }
      : { type: 'assistant', message: { content: [{ type: 'future.part' }] } }) + '\n');
    assert.equal(readTranscript(loc, { after: first.cursor }).counts.unrecognized, 1);
  }
});
test('protobuf decoder preserves repeated fields and rejects truncated wire data', async () => {
  const { decode, field } = await import('../lib/transcripts/protobuf.mjs');
  assert.deepEqual(decode(Buffer.from([8, 1, 8, 2])).get(1).map(f => f.value), [1n, 2n]);
  assert.equal(field(Buffer.from([18, 2, 8, 7]), 2, 1), 7n);
  for (const bytes of [[8, 128], [18, 3, 1], [0], [11]]) assert.throws(() => decode(Buffer.from(bytes)));
});

test('every item timestamp is an ISO string or null, whatever the native clock format', async t => {
  const { readTranscript } = await api();
  for (const loc of companions.map(companion => fixture(t, companion))) {
    for (const item of readTranscript(loc).items) {
      assert.ok(item.at === null || (typeof item.at === 'string' && !Number.isNaN(Date.parse(item.at)) && item.at.endsWith('Z')), `${loc.companion} ${item.nativeType}: ${item.at}`);
    }
  }
});

// Placeholder-only records modeled on real-shapes/shapes.json. Never open the
// operator's native stores: the reviewed shapes are the entire evidence here.
function shapeFixture(t, companion, file = 'additional-shapes.jsonl') {
  const path = join(temp(t), 'shapes.jsonl');
  writeFileSync(path, readFileSync(new URL(`${companion}/${file}`, root)));
  return { companion, kind: 'jsonl', path, sessionId: 'shapes' };
}
for (const companion of ['codex', 'claude', 'copilot']) {
  test(`${companion}: additional observed shapes have deliberate mappings`, async t => {
    const { readTranscript } = await api();
    const loc = shapeFixture(t, companion);
    const result = readTranscript(loc);
    assert.equal(result.counts.unrecognized, 0, JSON.stringify(result.items.filter(i => i.kind === 'unrecognized').map(i => i.nativeType)));
    assert.equal(result.format.recognized, true, result.format.detail);
    if (companion === 'codex') {
      assert.deepEqual(result.items.map(i => i.kind), ['tool', 'tool', 'tool', 'tool', 'tool', 'preamble', 'preamble', 'tool']);
      // Extension is a generic container: kind names the extension tool.
      const sleep = result.items.find(i => i.name === 'clock.sleep');
      assert.equal(sleep.durationMs, 45000); assert.equal(sleep.status, 'completed');
      const custom = result.items[0];
      assert.equal(custom.name, 'exec'); assert.equal(custom.input, 'text("fixture result")');
      assert.equal(custom.output, 'fixture result'); assert.equal(custom.turnId, 'shape-turn');
      assert.equal(custom.status, 'completed');
      const searches = result.items.filter(i => i.name === 'web.search');
      assert.deepEqual(searches.map(i => i.query), ['fixture query 0', 'fixture query 1', 'fixture query 2']);
      assert.deepEqual(searches.map(i => i.action.type), ['search', 'openPage', 'search']);
      assert.ok(searches.every(i => i.results.length));
      assert.equal(result.items.find(i => i.name === 'ImageView').path, '/tmp/fixture/image.png');
      const compacted = result.items.find(i => i.nativeType === 'compacted');
      assert.equal(compacted.replacementHistory[0].content[0].text, 'replacement context');
      assert.match(compacted.text, /replacement context/);
      assert.ok(result.items.some(i => i.nativeType.endsWith('/ContextCompaction')));
    } else if (companion === 'claude') {
      assert.deepEqual(result.items, [], 'sampled system subtypes are timing and recap bookkeeping');
    } else {
      assert.deepEqual(result.items.map(i => i.kind), ['preamble', 'preamble', 'preamble', 'assistant', 'tool', 'user', 'tool', 'tool']);
      assert.equal(result.items.filter(i => i.kind === 'assistant').length, 1, 'model response updates its matching model message');
      assert.equal(result.items.find(i => i.kind === 'assistant').text, 'model-only assistant text');
      assert.equal(result.items.find(i => i.nativeType === 'session.compaction_complete').text, 'compacted context');
      assert.equal(result.items.find(i => i.nativeType === 'subagent.completed').status, 'completed');
      assert.equal(result.items.find(i => i.kind === 'user').text, 'fixture human response');
      assert.equal(result.items.find(i => i.name === 'shell_completed').status, 'completed');
      assert.equal(result.items.find(i => i.name === 'agent_idle').status, null, 'idle does not prove completion');
      assert.ok(result.items.every(i => i.turnId === null), 'model-call numbers are not prompt turn IDs');
    }
    assert.deepEqual(readTranscript(loc, { after: result.cursor }).items, []);
  });
}
test('Codex custom tool output upserts the call across reads without replaying commands', async t => {
  const { readTranscript } = await api();
  const loc = shapeFixture(t, 'codex');
  const lines = readFileSync(loc.path, 'utf8').trimEnd().split('\n');
  const outputIndex = lines.findIndex(l => JSON.parse(l).payload?.type === 'custom_tool_call_output');
  writeFileSync(loc.path, lines.slice(0, outputIndex).join('\n') + '\n');
  const first = readTranscript(loc);
  const call = first.items.find(i => i.kind === 'tool');
  assert.ok(call);
  appendFileSync(loc.path, lines[outputIndex] + '\n');
  const next = readTranscript(loc, { after: first.cursor });
  assert.equal(next.counts.unrecognized, 0);
  assert.equal(next.items.length, 1); assert.equal(next.items[0].id, call.id);
  assert.equal(next.items[0].input, call.input); assert.equal(next.items[0].output, 'fixture result');
  const nativeCommand = { type: 'event_msg', payload: { type: 'item_completed', turn_id: 'shape-turn', item: { type: 'CommandExecution', id: 'inner-command', command: ['echo', 'fixture'], exit_code: 0, aggregated_output: 'fixture' } } };
  appendFileSync(loc.path, JSON.stringify(nativeCommand) + '\n');
  const end = readTranscript(loc, { after: next.cursor });
  assert.deepEqual(end.items.map(i => i.kind), ['command']);
});
test('Copilot model text is retained without assuming duplication with assistant.message', async t => {
  const { readTranscript } = await api();
  const loc = shapeFixture(t, 'copilot');
  const first = readTranscript(loc), model = first.items.find(i => i.kind === 'assistant');
  appendFileSync(loc.path, JSON.stringify({ type: 'assistant.message', id: 'assistant-native', data: { content: 'separate assistant message' } }) + '\n');
  const next = readTranscript(loc, { after: first.cursor });
  assert.equal(next.items.length, 1); assert.equal(next.items[0].text, 'separate assistant message');
  assert.notEqual(next.items[0].id, model.id);
});
test('Copilot: every record of an ordinary job is known, a follow-up included, and says what happened', async t => {
  const { readTranscript } = await api();
  const path = join(temp(t), 'events.jsonl'), loc = { companion: 'copilot', kind: 'jsonl', path, sessionId: 'saved' };
  writeFileSync(path, sweep.saved);
  const { items, format } = readTranscript(loc);
  assert.deepEqual(format, { recognized: true, version: '1.0.129', detail: 'native transcript' });
  const of = (kind, ...fields) => items.filter(i => i.kind === kind).map(i => fields.length === 1 ? i[fields[0]] : fields.map(f => i[f]));
  assert.deepEqual(of('user', 'text'), ['SWEEP one', 'plain two'], "a subagent's prompt is not a message to the companion");
  assert.deepEqual(of('assistant', 'text'), ['I will start.', 'Waiting for it.', 'It ended.', 'It ended.', 'plain answer'], 'a step without text is no answer');
  assert.deepEqual(of('reasoning', 'text'), ['I should look first.']);
  assert.deepEqual(items.filter(i => i.name === 'agent_message').map(i => i.text), ['Child is working.', 'child answer']);
  assert.deepEqual(items.filter(i => i.name === 'subagent').map(i => i.status), ['completed', 'failed']);
  assert.deepEqual(items.filter(i => i.kind === 'error').map(i => [i.error.message, i.terminal]), [['400 child refusal', false]], "a subagent's error does not end the job");
  assert.deepEqual(of('command', 'command', 'status', 'exitCode'), [
    ['echo oops >&2; exit 3', 'completed', 3], ['echo child-shell', 'completed', 0],
    ['sleep 60', 'cancelled', null], // stop_bash
    ['sleep 1; exit 5', 'completed', 5], // read_bash
    ['sleep 1; exit 6', 'completed', 6], // detached, read after its notice
    ['sleep 8; exit 7', 'completed', 7], // the notice itself
    ['sleep 60', 'running', null]]); // left behind
  const work = '/tmp/fixture/work/', change = (change, name) => ({ path: work + name, change });
  assert.deepEqual(of('edit', 'name', 'paths'), [
    ['apply_patch', [change('add', 'kept.txt'), change('add', 'moved.txt'), change('add', 'gone.txt')]],
    ['apply_patch', [change('update', 'kept.txt'), change('add', 'renamed.txt'), change('delete', 'moved.txt'), change('delete', 'gone.txt')]],
    ['apply_patch', [change('add', 'half.txt')]]]);
  const failed = items.filter(i => i.kind === 'tool' && i.status === 'failed' && i.output).map(i => [i.name, i.output.slice(0, 27)]);
  assert.deepEqual(failed, [['create', "Tool 'create' does not exis"], ['apply_patch', 'Patch partially applied bef'], ['fix-boom', "MCP server 'fix': boom-resu"],
    ['agent_completed', '<system_notification>\nAgent'], ['read_agent', 'Agent failed. agent_id: id-']], 'a failure gives its reason');
  assert.ok(!JSON.stringify(items).includes('iVBORw0KGgo'), "an image's bytes stay in the transcript");
  appendFileSync(path, JSON.stringify({ type: 'session.future_event', data: {} }) + '\n');
  const next = readTranscript(loc);
  assert.equal(next.format.recognized, false);
  assert.deepEqual(next.items.filter(i => i.kind === 'unrecognized').map(i => i.nativeType), ['session.future_event']);
});
// Recorded on 1.0.129 (2026-12-31): the lead cancelled the job while a subagent's command ran, then sent another.
test('Copilot: a cancel ends the turn of a subagent too, and its record is known', async t => {
  const { items, format } = (await api()).readTranscript(shapeFixture(t, 'copilot', 'cancelled-subagent.jsonl'));
  assert.equal(format.recognized, true, JSON.stringify(items.filter(i => i.kind === 'unrecognized')));
  assert.deepEqual(items.filter(i => i.kind === 'turn_end' && i.reason).map(i => [i.status, i.reason]), [['failed', 'user_abort'], ['failed', 'remote_command']]);
  assert.deepEqual(items.filter(i => ['user', 'command', 'assistant'].includes(i.kind)).map(i => i.text ?? `${i.command} ${i.status}`),
    ['JOB-CANCEL', 'echo started > marker; sleep 60 running', 'JOB-NEXT', 'after']);
  // Copilot ends the subagent with the record of one that finished, marked `cancelled: true`.
  assert.deepEqual(items.filter(i => i.name === 'subagent').map(i => [i.nativeType, i.status]), [['subagent.completed', 'cancelled']]);
});
for (const [name, { edits, failed, work }] of Object.entries(recordings)) test(`${name}: an edit that failed is a failed tool call with its reason, not an edit`, async t => {
  const { items, format } = (await api()).readTranscript(failedEdits(name, temp(t)).transcript);
  assert.equal(format.recognized, true, format.detail);
  assert.deepEqual(items.filter(i => i.kind === 'edit').map(i => i.paths.map(p => `${p.change} ${p.path.replace(work, '')}`)), edits);
  const calls = items.filter(i => i.kind === 'tool' && i.status === 'failed');
  assert.deepEqual(calls.map(i => [i.name, 'paths' in i]), failed.map(([tool]) => [tool, false]));
  for (const [i, [, input, reason]] of failed.entries()) { assert.match(JSON.stringify(calls[i].input), input); assert.match(calls[i].output, reason); }
});
// Codex's schema has the status, but under the bridge's fixed approval policy no record carried it.
test('Codex: a declined patch or command reads as failed', async t => {
  const { readTranscript } = await api(), read = change => readTranscript(failedEdits('codex script', temp(t), change).transcript).items;
  assert.deepEqual(read(text => text.replaceAll('"status":"failed"', '"status":"declined"')), read());
  const [command] = read(text => text.replace(/"item":\{"type":"FileChange".*?"stderr":".*?"\}/, '"item":{"type":"CommandExecution","id":"c","command":["ls"],"status":"declined"}')).filter(i => i.kind === 'command');
  assert.equal(command.status, 'failed');
});
// A patch can edit a file that is itself about patches.
test('a patch names a file only where one of its own lines starts, in each form a call carries it', () => {
  const patch = ['*** Begin Patch', '*** Update File: a.txt', '*** Move to: b.txt', '@@', ' *** Delete File: content.txt', '-*** Add File: content.txt',
    '+*** Add File: content.txt', String.raw`+const p = '*** Begin Patch\n*** Add File: content.txt\n';`, '*** Delete File: c.txt', '*** Add File: "d".txt', '+x', '*** End Patch', ''].join('\n');
  for (const [form, call] of Object.entries({ 'the patch itself': patch, 'a script': 'const p = `' + patch.replaceAll('\\', '\\\\') + '`;\ntext(await tools.apply_patch(p));',
    "a script's string": `text(await tools.apply_patch(${JSON.stringify(patch)}));`, 'a shell command': JSON.stringify({ cmd: `apply_patch <<'P'\n${patch}P` }) }))
    assert.deepEqual(patchFiles(call).map(f => [f.change, f.path, f.to]), [['update', 'a.txt', 'b.txt'], ['delete', 'c.txt', undefined], ['add', '"d".txt', undefined]], form);
});
test('a script names the files of each patch, however each is spelled and whatever its line ends', () => {
  const one = '*** Begin Patch\n*** Add File: one.txt\n+x\n*** End Patch\n', two = '*** Begin Patch\r\n*** Update File: two.txt\r\n*** Move to: three.txt\r\n@@\r\n*** End Patch\r\n';
  const files = script => patchFiles(script).map(f => [f.change, f.path, f.to]), both = [['add', 'one.txt', undefined], ['update', 'two.txt', 'three.txt']];
  assert.deepEqual(files('await tools.apply_patch(`' + one + '`);\ntext(await tools.apply_patch(' + JSON.stringify(two) + '));'), both, 'the second as a string');
  assert.deepEqual(files('await tools.apply_patch(' + JSON.stringify(one) + ');\ntext(await tools.apply_patch(`' + two + '`));'), both, 'the first as a string');
});
test("Codex: a failed patch's own content is not listed as a file it changed", async t => {
  const { readTranscript } = await api();
  const { items } = readTranscript(failedEdits('codex', temp(t), text => text.replace('-alpha\\n+beta\\n', '-alpha\\n+*** Add File: after.txt\\n')).transcript);
  assert.deepEqual(items.filter(i => i.kind === 'edit').map(i => i.paths.map(p => `${p.change} ${p.path.replace(recordings.codex.work, '')}`)), recordings.codex.edits);
});
test('unsettled abort and unseen subtypes remain visible instead of being guessed', async t => {
  const { readTranscript } = await api();
  const loc = shapeFixture(t, 'copilot', 'unsettled-shapes.jsonl');
  const result = readTranscript(loc);
  assert.equal(result.counts.unrecognized, 1);
  assert.equal(result.items[0].nativeType, 'abort');
  for (const [companion, record] of [
    ['codex', { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'FutureItem', id: 'future' } } }],
    ['claude', { type: 'system', subtype: 'future.system', content: 'unknown' }],
    ['copilot', { type: 'system.notification', data: { kind: { type: 'future.notification' } } }],
    ['copilot', { type: 'model.future_lifecycle', data: {} }],
    // An error that says nothing cannot fail the job.
    ['copilot', { type: 'session.error', data: {} }],
    ['copilot', { type: 'session.error', data: { errorType: 'query', message: { text: 'refused' } } }],
  ]) {
    const other = shapeFixture(t, companion); const first = readTranscript(other);
    appendFileSync(other.path, JSON.stringify(record) + '\n');
    assert.equal(readTranscript(other, { after: first.cursor }).counts.unrecognized, 1);
  }
});

// Second review: placeholder records from shapes-2.json only.
for (const companion of ['codex', 'claude', 'copilot']) {
  test(`${companion}: wider observed tail has deliberate mappings`, async t => {
    const { readTranscript } = await api();
    const loc = shapeFixture(t, companion, 'tail-shapes.jsonl');
    const result = readTranscript(loc);
    assert.equal(result.counts.unrecognized, 0, JSON.stringify(result.items.filter(i => i.kind === 'unrecognized').map(i => i.nativeType)));
    assert.equal(result.format.recognized, true, result.format.detail);
    if (companion === 'codex') {
      assert.deepEqual(result.items.map(i => i.kind), ['turn_end', 'tool', 'tool', 'tool', 'tool', 'tool', 'tool']);
      assert.equal(result.items[0].status, 'failed'); assert.equal(result.items[0].reason, 'interrupted');
      assert.equal(result.items[0].turnId, 'shape-turn');
      const message = result.items.find(i => i.nativeType === 'response_item/agent_message');
      assert.equal(message.name, 'agent_message'); assert.equal(message.text, 'agent communication');
      assert.equal(message.author, 'fixture-agent'); assert.equal(message.recipient, 'fixture-recipient');
      assert.ok(!JSON.stringify(result).includes('opaque-fixture-ciphertext'));
      const mcp = result.items.filter(i => i.nativeType.endsWith('/McpToolCall'));
      assert.deepEqual(mcp.map(i => i.name), ['send', 'wait', 'wait'].map(action => 'agent_' + action));
      assert.ok(mcp.every(i => i.server === 'agent-bridge' && i.status === 'completed'));
      assert.equal(mcp[0].input.task, 'fixture'); assert.equal(mcp[1].output, 'MCP result 1\n');
      assert.equal(mcp[1].result.content[1].type, 'resource_link');
      assert.equal(mcp[0].result.structuredContent.status, 'still_running', 'tool completion is separate from its reported job status');
      assert.equal(result.items.find(i => i.nativeType.endsWith('/SubAgentActivity')).name, 'interacted');
      assert.equal(result.items.find(i => i.nativeType.endsWith('/CollabAgentToolCall')).name, 'wait');
    } else if (companion === 'claude') {
      assert.deepEqual(result.items.map(i => i.kind), ['preamble', 'preamble', 'tool', 'tool', 'tool', 'user', 'user', 'user', 'user']);
      const boundary = result.items.find(i => i.nativeType === 'system/compact_boundary');
      assert.equal(boundary.text, 'Context compacted'); assert.equal(boundary.compactMetadata.preTokens, 1);
      assert.equal(result.items.find(i => i.nativeType === 'system/informational').text, 'Fixture notice');
      const commands = result.items.filter(i => i.nativeType === 'system/local_command');
      assert.ok(commands.every(i => i.name === 'local_command' && i.status === null && i.output === 'Fixture local command output'));
      assert.deepEqual(commands[1].commandRun, { command: 'fixture', args: '' });
      const images = result.items.filter(i => i.nativeType === 'user/image');
      assert.deepEqual(images.map(i => i.turnId), ['image-prompt-0', 'image-prompt-1', 'image-prompt-2']);
      assert.deepEqual(images.map(i => i.image), [{ sourceType: 'base64', mediaType: 'image/png' }, { sourceType: 'base64', mediaType: 'image/png' }, { sourceType: 'base64', mediaType: 'image/jpeg' }]);
      assert.ok(!JSON.stringify(result).includes('IMAGE_BYTES_MUST_NOT_SURVIVE'));
    } else {
      assert.deepEqual(result.items.map(i => i.kind), ['turn_end', 'turn_end', 'turn_end', 'turn_end']);
      assert.deepEqual(result.items.map(i => i.status), ['failed', 'failed', 'failed', 'completed']);
      assert.deepEqual(result.items.slice(0, 3).map(i => i.reason), ['user_abort', 'user_abort', 'user_initiated']);
      assert.equal(result.items.at(-1).text, 'Fixture task summary');
      assert.ok(result.items.every(i => i.turnId === null));
    }
    assert.deepEqual(readTranscript(loc, { after: result.cursor }).items, []);
  });
}
test('Claude image-only prompt establishes the native turn across reads without retaining bytes', async t => {
  const { readTranscript } = await api();
  const loc = shapeFixture(t, 'claude', 'tail-shapes.jsonl');
  const first = readTranscript(loc);
  appendFileSync(loc.path, JSON.stringify({ type: 'assistant', uuid: 'image-reply', sessionId: 'shapes', version: 'fixture', message: { content: [{ type: 'text', text: 'Image reply' }] } }) + '\n');
  const next = readTranscript(loc, { after: first.cursor });
  assert.equal(next.items.length, 1); assert.equal(next.items[0].turnId, 'image-prompt-2');
  assert.equal(next.items[0].text, 'Image reply');
  assert.ok(!JSON.stringify([...first.items, ...next.items]).includes('IMAGE_BYTES_MUST_NOT_SURVIVE'));
});
test('Codex interrupted terminal upserts by native turn; Copilot failed task stays failed', async t => {
  const { readTranscript } = await api();
  const codex = shapeFixture(t, 'codex', 'tail-shapes.jsonl');
  const first = readTranscript(codex);
  const record = { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'shape-turn', reason: 'interrupted', completed_at: 2 } };
  appendFileSync(codex.path, JSON.stringify(record) + '\n');
  const next = readTranscript(codex, { after: first.cursor });
  assert.deepEqual(next.items.map(i => i.nativeType), ['subagent_history', 'event_msg/turn_aborted'], 'the shapes hold only the parent thread');
  assert.equal(next.items[1].id, first.items.find(i => i.kind === 'turn_end').id);
  assert.equal(next.items[1].status, 'failed');
  const copilot = shapeFixture(t, 'copilot', 'tail-shapes.jsonl');
  const before = readTranscript(copilot);
  appendFileSync(copilot.path, JSON.stringify({ type: 'session.task_complete', id: 'task-failed', data: { summary: 'Fixture task failed', success: false } }) + '\n');
  const failed = readTranscript(copilot, { after: before.cursor });
  assert.equal(failed.items.length, 1); assert.equal(failed.items[0].kind, 'turn_end');
  assert.equal(failed.items[0].status, 'failed'); assert.equal(failed.items[0].text, 'Fixture task failed');
});

test('antigravity: the ACP session id matches cascade_id while trajectory_id identifies a different object', async t => {
  const { readTranscript } = await api();
  const loc = fixture(t, 'antigravity');
  assert.ok(readTranscript(loc).items.length);
  const mismatch = readTranscript({ ...loc, sessionId: 'trajectory' });
  assert.deepEqual(mismatch.items, []);
  assert.equal(mismatch.format.recognized, false);
});

test('antigravity: planner text, thinking, parallel calls, tool results and system messages', async t => {
  const { readTranscript } = await api();
  const { items } = readTranscript(fixture(t, 'antigravity'));
  const calls = items.find(i => i.toolCalls?.length)?.toolCalls;
  assert.deepEqual(calls.map(c => [c.id, c.name]), [['call-1', 'run_command'], ['call-2', 'write_file']]);
  assert.equal(JSON.parse(calls[0].arguments).CommandLine, 'echo FIXTURE-OK');
  assert.ok(items.some(i => i.kind === 'reasoning' && i.text === 'Checked notes.'));
  assert.ok(items.some(i => i.kind === 'system' && i.text === 'Task finished.'));
  const [ok, nonzero] = items.filter(i => i.kind === 'command');
  assert.deepEqual([ok.command, ok.cwd, ok.exitCode, ok.status], ['echo FIXTURE-OK', '/tmp/fixture', 0, 'completed']);
  assert.match(ok.output, /FIXTURE-OK/);
  assert.deepEqual([nonzero.exitCode, nonzero.status], [1, 'completed']);
  assert.match(nonzero.output, /No such file/);
  const [launch, question] = items.filter(i => i.kind === 'tool');
  assert.equal(launch.name, 'invoke_subagent');
  assert.deepEqual(launch.input, { Model: 'fixture', Prompt: 'Read notes', Role: 'reader', TypeName: 'self', Workspace: '/tmp/fixture' });
  assert.match(launch.output, /fixture-child/);
  assert.equal(question.name, 'ask_question'); assert.deepEqual(question.input.questions, [{ question: 'Continue?' }]);
});

test('antigravity: denied, waiting for approval, cancelled and running commands retain their native evidence', async t => {
  const { readTranscript } = await api();
  const loc = fixture(t, 'antigravity'), db = new DatabaseSync(loc.path);
  const command = () => readTranscript(loc).items.find(i => i.command === 'sleep 30');
  const denied = readTranscript(loc).items.find(i => i.command === 'echo refused');
  assert.deepEqual([denied.status, denied.exitCode, denied.cwd], ['failed', null, null]);
  assert.match(denied.denied, /user denied permission/);
  assert.equal(command().status, 'cancelled');
  db.exec('UPDATE steps SET status=9 WHERE idx=11');
  assert.equal(command().status, 'waiting_for_approval');
  db.exec('UPDATE steps SET status=2 WHERE idx=11');
  assert.equal(command().status, 'running');
  db.close();
});

test('antigravity: a command execution error without a permission denial is reported as failed', async t => {
  const { readTranscript } = await api();
  const loc = fixture(t, 'antigravity'), db = new DatabaseSync(loc.path);
  db.prepare('UPDATE steps SET error_details=? WHERE idx=10').run(Buffer.from([0x12, 6, ...Buffer.from('failed')]));
  db.close();
  const cmd = readTranscript(loc).items.find(i => i.command === 'echo refused');
  assert.equal(cmd.status, 'failed');
  assert.equal(cmd.denied, undefined);
  assert.equal(cmd.output, 'failed');
});

test('antigravity: background handoff stays running until the same row gains an exit code', async t => {
  const { followTranscript } = await api();
  const loc = fixture(t, 'antigravity'), follower = followTranscript(loc);
  const pending = follower.read().items.find(i => i.command === 'sleep 5');
  assert.deepEqual([pending.status, pending.exitCode], ['running', null]);
  const db = new DatabaseSync(loc.path);
  db.exec(readFileSync(new URL('./controller/antigravity-background-done.sql', import.meta.url), 'utf8'));
  db.close();
  const [done] = follower.read().items;
  assert.deepEqual([done.id, done.at, done.command, done.toolCallId], [pending.id, pending.at, pending.command, pending.toolCallId]);
  assert.deepEqual([done.status, done.exitCode], ['completed', 0]);
});

test('antigravity: legacy command, edit and refused-call shapes cannot produce a terminal error', async t => {
  const { readTranscript } = await api();
  for (const [file, types] of [['fixture.sql', ['21', '5']], ['fixture-denied.sql', ['17']]]) {
    const path = join(temp(t), 'legacy.db'), db = new DatabaseSync(path);
    db.exec(readFileSync(new URL(`antigravity/${file}`, root), 'utf8'));
    const { cascade_id: sessionId } = db.prepare('SELECT cascade_id FROM trajectory_meta').get();
    db.close();
    const read = readTranscript({ companion: 'antigravity', path, kind: 'sqlite', sessionId });
    assert.deepEqual([...new Set(read.items.filter(i => i.kind === 'unrecognized').map(i => i.nativeType))], types);
    assert.ok(read.items.every(i => !i.terminal));
  }
});

test('antigravity: only a reply retracts the error that ended the job, including across cursor reads', async t => {
  const { followTranscript } = await api();
  const loc = fixture(t, 'antigravity'), db = new DatabaseSync(loc.path), follower = followTranscript(loc), items = new Map();
  const errors = () => {
    for (const item of follower.read().items) items.set(item.id, item);
    return selectTurnItems([...items.values()], { companion: 'antigravity', startedAt: 0 }).filter(i => i.kind === 'error');
  };
  const ended = () => errors().map(i => [i.error.type, i.terminal]), first = errors();
  assert.deepEqual(ended(), [['UNAVAILABLE', false], ['UNAVAILABLE', false], ['INVALID_ARGUMENT', true]]);
  assert.equal(first[0].at, new Date(1800000014123).toISOString());
  assert.match(first[0].error.message, /attempt 1/);
  assert.match(first[2].error.message, /Unable to process input image/);
  assert.doesNotMatch(JSON.stringify(first), /PRIVATE/);
  const append = (idx, from) => db.exec(`INSERT INTO steps SELECT ${idx}, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format FROM steps WHERE idx=${from}`);
  append(19, 8); // A task's notice.
  assert.deepEqual(ended().at(-1), ['INVALID_ARGUMENT', true]);
  append(20, 16);
  db.close();
  assert.deepEqual(ended().at(-1), ['INVALID_ARGUMENT', false]);
});

function saved(t, conversations, children) {
  const dir = temp(t);
  for (const [id, steps] of Object.entries(conversations)) saveConversation(dir, id, steps);
  if (children) saveSubagents(dir, 'parent', children, { spawnStepIndex: 0 });
  return { companion: 'antigravity', kind: 'sqlite', path: join(dir, 'conversations', 'parent.db'), sessionId: 'parent' };
}
const run = (id, line, rest) => ({ call: [id, 'run_command', { CommandLine: line }], ...rest });

// agy 1.6.2 saves a child under its own id and lists it in the parent's folder (2026-12-23).
test("antigravity: a subagent's calls and errors join its parent's transcript, and its text does not", async t => {
  const { followTranscript } = await api();
  const launch = { call: ['call_1', 'invoke_subagent', { Role: 'runner' }], result: 'Created the following subagent' };
  const loc = saved(t, {
    parent: [launch, { text: 'Waiting.' }, run('call_1b', 'echo parent', { result: 'Command exited with code 0.\n' }), { error: 'UNAVAILABLE (code 503): parent' }],
    child: [{ text: 'Running it.' }, { error: 'UNAVAILABLE (code 503): child' }, run('call_2', 'echo child', { result: 'Command exited with code 3.\n' }), run('call_3', 'echo no', { refusal: 'user denied permission to run command' })],
  }, ['child']);
  const follower = followTranscript(loc), { items, format } = follower.read();
  assert.equal(format.recognized, true, format.detail);
  assert.equal(new Set(items.map(i => i.id)).size, items.length);
  assert.deepEqual(items.filter(i => i.kind === 'command').map(i => [i.toolCallId, i.command, i.exitCode, i.status]),
    [['child:call_2', 'echo child', 3, 'completed'], ['child:call_3', 'echo no', null, 'failed'], ['call_1b', 'echo parent', 0, 'completed']]);
  assert.match(items.find(i => i.toolCallId === 'child:call_3').denied, /user denied/);
  assert.deepEqual(items.filter(i => i.kind === 'assistant').map(i => i.text), ['Waiting.']);
  assert.deepEqual(items.filter(i => i.kind === 'error').map(i => !!i.terminal), [false, true], "a child's error does not end the job");
  assert.deepEqual(follower.read().items, [], 'unchanged rows are not read twice');
});

test('antigravity: a subagent whose history is missing or cannot be read is reported in the job that started it', async t => {
  const { readTranscript } = await api(), launch = (id, at) => ({ at, call: [id, 'invoke_subagent', {}], result: 'Created.' });
  const loc = saved(t, { parent: [launch('call_1', 1000), run('call_2', 'echo parent', { at: 5000, result: 'Command exited with code 0.\n' })] }, ['gone', 'broken']);
  writeFileSync(join(dirname(loc.path), 'broken.db'), 'not a database');
  const { items, format } = readTranscript(loc), job = window => selectTurnItems(items, { companion: 'antigravity', ...window }).map(i => i.record?.agentId ?? i.command ?? i.name);
  assert.deepEqual([format.recognized, format.detail], [false, '2 unrecognized native record(s)']);
  assert.deepEqual(items.filter(i => i.kind === 'unrecognized').map(i => i.nativeType), ['subagent_history', 'subagent_history']);
  assert.deepEqual(job({ startedAt: 0, finishedAt: 2000 }), ['invoke_subagent', 'broken', 'gone']);
  assert.deepEqual(job({ startedAt: 4000 }), ['echo parent']);
});

// 1.6.2 puts the run time before the exit code of a command that outlasted its call.
test('antigravity: a finished background command keeps its exit code', async t => {
  const { readTranscript } = await api();
  const loc = saved(t, { parent: [run('call_1', 'sleep 8', { result: 'Duration: 8s\nCommand exited with code 2.\n\nNo output from the command.' })] });
  const [cmd] = readTranscript(loc).items;
  assert.deepEqual([cmd.exitCode, cmd.status], [2, 'completed']);
});

test('antigravity: only an edit that finished is reported as a change', async t => {
  const { readTranscript } = await api();
  const write = (id, rest) => ({ call: [id, 'write_file', { Path: '/tmp/fixture/note.md' }], ...rest });
  const loc = saved(t, { parent: [write('call_1', { refusal: 'user denied permission to write file' }), write('call_2', { refusal: 'disk full' }), write('call_3', { result: 'Created file.' }), write('call_4'), write('call_5'), write('call_6')] });
  const db = new DatabaseSync(loc.path);
  db.exec('UPDATE steps SET status = CASE idx WHEN 3 THEN 6 WHEN 4 THEN 9 ELSE 2 END WHERE idx > 2');
  db.close();
  assert.deepEqual(readTranscript(loc).items.map(i => [i.kind, i.toolCallId, i.status]), [['tool', 'call_1', 'failed'], ['tool', 'call_2', 'failed'], ['edit', 'call_3', 'completed'],
    ['tool', 'call_4', 'cancelled'], ['tool', 'call_5', 'waiting_for_approval'], ['tool', 'call_6', 'running']]);
});

test('antigravity: live rows, follow and digest show planner calls, system messages and only this record', async t => {
  const { JobTranscript } = await import('../bridge-server/ui/follow.mjs');
  const { itemLines } = await import('../bridge-server/ui/rows.mjs');
  const { renderDigest } = await import('../lib/digest.mjs');
  const record = { jobId: 'job', state: 'running', companion: 'antigravity', startedAt: 1800000000123, text: 'Run echo FIXTURE-OK', transcript: fixture(t, 'antigravity') };
  const result = { outcome: 'completed', finishedAt: 1800000012123, text: 'DONE' };
  const job = { record, result, companion: record.companion, status: result.outcome };
  const follow = new JobTranscript();
  const running = { ...job, result: null, status: 'running' };
  assert.ok(follow.poll(running, true));
  assert.equal(follow.select(running).list.at(-1).error.type, 'INVALID_ARGUMENT');
  assert.ok(follow.poll(job, true), 'arrival of the end time reselects the turn even without new SQLite rows');
  const { list } = follow.select(job);
  assert.equal(list[0].text, record.text);
  assert.equal(list.at(-1).command, 'sleep 5');
  const rendered = list.flatMap(i => itemLines(i)).flatMap(line => [...line.segs, ...(line.right ?? [])]).map(([text]) => text).join(' ');
  for (const fragment of ['run_command', 'write_file', 'Checked notes.', 'Task finished.', 'cancelled', 'refused', 'exit 1']) assert.ok(rendered.includes(fragment), fragment);
  assert.doesNotMatch(rendered, /unrecognized/);
  assert.deepEqual(itemLines({ kind: 'command', command: 'sleep', status: 'waiting_for_approval' })[0].right, [['waiting for approval', 'warn']]);
  const planner = list.find(i => i.toolCalls?.length);
  const withAnswer = itemLines({ ...planner, text: result.text }, { answer: result.text });
  assert.ok(withAnswer.some(line => line.segs.some(([value]) => value === 'write_file')));
  const digest = renderDigest(record, result, {});
  for (const fragment of ['run_command', 'write_file', 'Checked notes.', 'Task finished.', 'exit 1']) assert.ok(digest.includes(fragment), fragment);
  assert.doesNotMatch(digest, /Recovered|INVALID_ARGUMENT|UNAVAILABLE/);
});

test('opencode: a shell command a cancel or interrupt stopped is unfinished, not failed (measured on 2.3.0)', async t => {
  const { readTranscript } = await api();
  const loc = fixture(t, 'opencode');
  const before = readTranscript(loc);
  const db = new DatabaseSync(loc.path);
  // A user cancel: the part errors with `interrupted` and neither exit nor signal.
  const part = { id: 'prt_cancel', type: 'tool', name: 'shell', state: { status: 'error', input: { command: 'sleep 100' },
    error: { type: 'tool.execution', message: '[no output]' }, metadata: { shellID: 'sh_1', interrupted: true, truncated: false } } };
  db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?,?)').run('msg_cancel', loc.sessionId, 'assistant', 998, 1, 1,
    JSON.stringify({ content: [part], error: { type: 'aborted', message: 'Step interrupted' }, time: { completed: 2 } }));
  db.close();
  const [command] = readTranscript(loc, { after: before.cursor }).items.filter(i => i.kind === 'command');
  assert.equal(command.status, 'unfinished');
  assert.equal(command.exitCode, null);
});

test('opencode: 2.4.0 parts come from session_part, with the shell directory in workdir (measured on 2.4.0)', async t => {
  const { readTranscript } = await api();
  // Captured 2026-11-24 from an isolated probe run; run root replaced by /tmp/oc-fixture.
  const path = join(temp(t), 'transcript');
  const seed = new DatabaseSync(path);
  seed.exec(readFileSync(new URL('opencode/opencode-2.4.0.sql', root), 'utf8'));
  seed.close();
  const loc = { companion: 'opencode', kind: 'sqlite', path, sessionId: 'ses_df64530ceffeIFq2vBPQYgbAiW' };
  const first = readTranscript(loc);
  assert.equal(first.format.recognized, true, first.format.detail);
  const [command] = first.items.filter(i => i.kind === 'command');
  assert.deepEqual([command.command, command.cwd, command.exitCode, command.status], ['sleep 170', '/tmp/oc-fixture/work', 0, 'completed']);
  assert.ok(first.items.some(i => i.kind === 'assistant' && i.text === 'OC-LONG'));
  const db = new DatabaseSync(path);
  db.prepare("UPDATE session_part SET data=json_set(data, '$.text', 'changed in place') WHERE type='text'").run();
  db.close();
  assert.ok(readTranscript(loc, { after: first.cursor }).items.some(i => i.text === 'changed in place'));
});

test('opencode: a shell command killed by its timeout is failed, naming the signal (measured on 2.3.0)', async t => {
  const { readTranscript } = await api();
  const loc = fixture(t, 'opencode');
  const before = readTranscript(loc);
  const db = new DatabaseSync(loc.path);
  const part = { id: 'prt_timeout', type: 'tool', name: 'shell', state: { status: 'completed', input: { command: 'sleep 150' },
    content: [{ type: 'text', text: 'Command timed out after 120 seconds.\nExit code: 143 (SIGTERM)' }],
    metadata: { status: 'completed', signal: 'SIGTERM', timeout: true } } };
  db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?,?)').run('msg_timeout', loc.sessionId, 'assistant', 998, 1, 1,
    JSON.stringify({ content: [part], time: { completed: 2 } }));
  db.close();
  const [command] = readTranscript(loc, { after: before.cursor }).items.filter(i => i.kind === 'command');
  assert.equal(command.status, 'failed');
  assert.equal(command.exitCode, null);
  assert.equal(command.signal, 'SIGTERM');
});

test('opencode: 2.4.0 synthetic shell output updates the running command across cursor reads', async t => {
  const { readTranscript } = await api();
  const { summarizeWork } = await import('../lib/work-summary.mjs');
  const path = join(temp(t), 'transcript'), db = new DatabaseSync(path);
  t.after(() => db.close());
  for (const file of ['opencode-2.4.0.sql', 'background-2.4.0.sql']) db.exec(readFileSync(new URL('opencode/' + file, root), 'utf8'));
  const loc = { companion: 'opencode', kind: 'sqlite', path, sessionId: 'ses_df4ad3db8ffe7anqFISCihICw4' };
  const closed = readTranscript(loc);
  assert.deepEqual(summarizeWork({ items: closed.items, ended: true }).commands.map(c => [c.status, c.exitCode]), [['unfinished', null]]);
  loc.sessionId = 'ses_df4ae2955ffePJ5dzouXaC3iyK';
  db.exec("CREATE TEMP TABLE result AS SELECT * FROM session_message WHERE type='synthetic'; DELETE FROM session_message WHERE type='synthetic'");
  const before = readTranscript(loc);
  const command = before.items.find(i => i.kind === 'command');
  assert.equal(command.status, 'running');
  db.exec('INSERT INTO session_message SELECT * FROM result');
  const after = readTranscript(loc, { after: before.cursor });
  assert.equal(after.items.length, 1);
  const [updated] = after.items;
  assert.deepEqual([updated.id, updated.at, updated.turnId, updated.status, updated.exitCode, updated.output],
    [command.id, command.at, command.turnId, 'completed', 0, 'BG-DONE\n']);
  assert.deepEqual(readTranscript(loc).items.filter(i => i.kind === 'command'), [updated]);
  // Replay the cancelled payload from the separate job-cancel probe against this shell.
  const capture = JSON.parse(readFileSync(new URL('../opencode-background-2.4.0.json', root)));
  const cancelled = capture.interrupt.events.find(e => e.data.item?.type === 'synthetic').data.item.payload;
  const shellID = JSON.parse(db.prepare('SELECT data FROM result').get().data).metadata.shellID;
  const payload = JSON.stringify(cancelled).replaceAll(cancelled.metadata.shellID, shellID);
  db.prepare("UPDATE session_message SET data=? WHERE type='synthetic'").run(payload);
  const [stopped] = readTranscript(loc, { after: after.cursor }).items;
  assert.deepEqual([stopped.id, stopped.status, stopped.exitCode, stopped.output], [command.id, 'cancelled', null, 'Cancelled']);
  db.exec("UPDATE session_message SET data=json_set(data,'$.metadata.source','other') WHERE type='synthetic'");
  assert.equal(readTranscript(loc).counts.unrecognized, 1);
});

test("opencode: each job holds what its subagents did, once and in order, without what they were told, said or spent", async t => {
  const { readTranscript } = await api(), { summarizeWork } = await import('../lib/work-summary.mjs');
  const path = join(temp(t), 'opencode.db'), db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(readFileSync(new URL('opencode/subagents.sql', root), 'utf8'));
  const id = title => db.prepare('SELECT id FROM session_v2 WHERE title=?').get(title).id;
  const locator = { companion: 'opencode', kind: 'sqlite', path, sessionId: id('fixture-done') };
  const read = () => {
    const transcript = readTranscript(locator), { items } = transcript;
    const jobs = items.filter(i => i.kind === 'user').map(({ turnId }) => selectTurnItems(items, { companion: 'opencode', nativeTurnIds: [turnId] }));
    return { transcript, jobs, work: jobs.map(items => summarizeWork({ locator, transcript, items, ended: true })) };
  };
  const { transcript: { items, format, cursor }, jobs, work: [one, two, three] } = read(), ok = command => ({ command, exitCode: 0, status: 'completed' });
  assert.equal(format.recognized, true, format.detail);
  assert.equal(new Set(items.map(i => i.id)).size, items.length);
  assert.ok(items.every(i => !i.terminal), "a subagent's error must not end the job");
  assert.deepEqual([one.commands, one.edits, one.errors], [[ok('echo parent-one'), ok('echo child-one'), ok('echo grand-ok'), { command: 'echo oops >&2; exit 3', exitCode: 3, status: 'completed' },
    ok('echo refused-one'), ok('echo parent-two')], [{ path: 'child.txt', change: 'add' }], [{ type: 'provider.invalid-request', message: 'the fixture refuses the child' }]]);
  assert.deepEqual([two.commands, two.edits, two.errors], [[ok('echo child-b')], [], []]);
  assert.deepEqual([three.commands, three.edits, three.errors], [[{ command: 'echo started > marker; sleep 60', exitCode: null, status: 'unfinished' }], [], []]);
  assert.deepEqual(jobs.map(items => items.filter(i => i.kind === 'assistant').map(i => i.text)),
    [['started the worker', 'the worker waits', 'started the refused', 'job one done'], ['started the second', 'job two done'], ['started the cancelled']]);
  // A subagent's report is OpenCode's own prompt to the companion, neither its answer nor the lead's words.
  assert.deepEqual(jobs.map(items => items.filter(i => i.kind === 'preamble').length), [3, 1, 0]);
  assert.ok(items.filter(i => i.kind !== 'preamble').every(i => !/You are a subagent|worker-said|second-said|nested-said/.test(i.text)));
  assert.equal(items.filter(i => i.kind === 'usage').length, db.prepare("SELECT count(*) n FROM session_message WHERE session_id=? AND type='assistant' AND data LIKE '%tokens%'").get(id('fixture-done')).n);

  db.prepare("UPDATE session_part SET data=json_set(data,'$.state.metadata.exit',4) WHERE session_id=? AND data LIKE '%grand-ok%'").run(id('nested'));
  assert.deepEqual(readTranscript(locator, { after: cursor }).items.map(i => [i.command, i.exitCode]), [['echo grand-ok', 4]], "a changed row of a subagent's subagent is read again");
  db.prepare('DELETE FROM session_message WHERE session_id=?').run(id('second'));
  db.prepare('DELETE FROM session_v2 WHERE id=?').run(id('second'));
  const { work: [first, missing] } = read();
  assert.deepEqual([first.commands.length, missing.commands, missing.transcript.recognized, missing.transcript.unrecognized], [6, [], false, 1]);
});

// Codex 0.180.0, recorded 2026-12-31 with a scripted model: a command that could not start, one that ran on past its
// call, one that Interrupt & Send stopped during its call, then the next turn. Codex writes a stopped command's record
// after the turn's end, however the turn ended. A cancel often ends Codex first, so the test also drops those records.
// The lead reads the same either way.
test('Codex lists the commands that a cancel or an interrupt stopped as unfinished', async t => {
  const { readTranscript } = await api(), path = join(temp(t), 'rollout.jsonl');
  const { summarizeWork } = await import('../lib/work-summary.mjs');
  const saved = readFileSync(new URL('codex/stopped-commands.jsonl', root), 'utf8');
  for (const [end, late] of [['turn_aborted', 2], ['turn_aborted', 1], ['turn_aborted', 0], ['task_complete', 2]]) {
    const lines = saved.replace('"turn_aborted"', `"${end}"`).trim().split('\n');
    writeFileSync(path, lines.slice(0, lines.length - 2 + late).join('\n') + '\n');
    const locator = { companion: 'codex', kind: 'jsonl', path, sessionId: 'saved' }, transcript = readTranscript(locator);
    assert.equal(transcript.format.recognized, true, transcript.format.detail);
    const { commands } = summarizeWork({ locator, transcript, items: transcript.items, ended: true });
    assert.deepEqual(commands.map(c => [c.command, c.status, c.exitCode]), [
      [['/bin/zsh', '-lc', 'echo started > marker'], 'failed', -1], ['echo started > first; sleep 60', 'unfinished', null],
      ['echo started > marker; sleep 61', 'unfinished', null], [['/bin/zsh', '-lc', 'echo fixture-ok'], 'completed', 0]], `${end}, ${late} late records`);
  }
});

// Claude Code 2.1.358, recorded 2026-12-31 with a scripted model: a command that failed, one that could not start because
// its folder was gone, one that Interrupt & Send stopped, then a turn with one that worked and one that the cancel stopped.
test('Claude lists the commands that a cancel or an interrupt stopped as unfinished', async () => {
  const path = new URL('claude/stopped-commands.jsonl', root).pathname;
  const { items, format } = (await api()).readTranscript({ companion: 'claude', kind: 'jsonl', path, sessionId: 'saved' });
  assert.equal(format.recognized, true, format.detail);
  assert.deepEqual(items.filter(i => i.kind === 'command').map(i => [i.command, i.status, i.exitCode]), [
    ['echo oops >&2; exit 1', 'failed', 1], ['echo never', 'failed', null],
    ['echo started > /tmp/fixture/work/marker; sleep 60', 'unfinished', null], ['echo fixture-ok', 'completed', 0],
    ['echo started > /tmp/fixture/work/second; sleep 61', 'unfinished', null]]);
});

// Claude Code 2.1.358, recorded 2026-12-31 with a scripted model. One thread: a job whose calls were all refused, one that was cancelled, and a good one.
const refusedThenCancelled = async () => (await api()).readTranscript({ companion: 'claude', kind: 'jsonl', path: new URL('claude/refused-then-cancelled.jsonl', root).pathname, sessionId: 'saved' });
test('Claude says in the words it saved that it switched to another model', async () => {
  const { items, format } = await refusedThenCancelled();
  assert.equal(format.recognized, true, format.detail);
  const refused = '(400 the fixture refuses the first job)';
  assert.deepEqual(items.filter(i => i.nativeType === 'system/model_fallback').map(i => [i.kind, i.level, i.text, i.turnId === items[0].turnId]), [
    ['preamble', 'warning', `Switched to Opus 5.5 because Opus 5.6 returned an error that could not be retried ${refused}`, true],
    ['preamble', 'warning', `Switched to Opus 5 because Opus 5.5 returned an error that could not be retried ${refused}`, true]]);
});
test('Claude reports no usage for a message that it wrote itself', async () => {
  const { items } = await refusedThenCancelled();
  assert.ok(items.some(i => i.text === 'No response requested.'));
  assert.deepEqual(items.filter(i => i.kind === 'usage' && i.scope === 'message').map(i => [i.usage.model, i.usage.total_tokens]),
    [['claude-opus-5-6', 18], ['claude-opus-5-6', 18]]);
});
// Claude Code 2.1.358, recorded 2026-12-31 with a scripted model that refused two calls after a command.
test('Claude names each call that it retried, and a job that recovered has no errors', async () => {
  const { items, format } = (await api()).readTranscript({ companion: 'claude', kind: 'jsonl', path: new URL('claude/recovered-after-retries.jsonl', root).pathname, sessionId: 'saved' });
  assert.equal(format.recognized, true, format.detail);
  assert.deepEqual(items.filter(i => i.nativeType === 'system/api_error').map(i => [i.kind, i.level, i.text, i.turnId === items[0].turnId]), [
    ['preamble', 'error', 'Retry 1 of 10: 503 the fixture refuses this call', true], ['preamble', 'error', 'Retry 2 of 10: 503 the fixture refuses this call', true]]);
  const { commands, errors } = (await import('../lib/work-summary.mjs')).summarizeWork({ items, ended: true });
  assert.deepEqual([commands.map(c => [c.command, c.status]), errors], [[['echo work-done', 'completed']], []]);
});

// Grok Build 2.0.25, recorded 2026-12-19 with a scripted model.
function grokFixture(t, name) {
  const sessionId = { session: '073d115b-e991-4b48-8345-1d239fe2f15b', background: 'c13ce7e3-7aad-4a37-b539-78e53cc76c5a',
    running: '7727d4f7-e11f-4ef2-b9b7-17a54a4de946', cancelled: 'beed0631-c87d-4ecc-a26a-dca93e9a8e65',
    'rate-limited': '1cdcb06c-5c3c-42e7-8bbf-aec60d12d320', 'stopped-command': 'c2b06200-fdc8-4868-870b-62d480ceffa9' }[name];
  const env = { GROK_HOME: join(temp(t), 'custom') };
  const path = join(env.GROK_HOME, 'agent-host', 'sessions', sessionId, 'session.sqlite');
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(readFileSync(new URL(`grok/${name}.sql`, root), 'utf8'));
  db.close();
  return { env, locator: { companion: 'grok', kind: 'sqlite', path, sessionId } };
}

test('Grok locates the agent-host SQLite session in GROK_HOME', async t => {
  const { locateTranscript } = await api();
  const { env, locator } = grokFixture(t, 'session');
  const locate = historyId => locateTranscript({ companion: 'grok', historyId, env });
  assert.deepEqual(locate(locator.sessionId), locator);
  assert.equal(locate('../sessions/' + locator.sessionId), null);
});

test('Grok reads timed steps, edits and usage across a follow-up and a cold load', async t => {
  const { readTranscript } = await api();
  const { locator } = grokFixture(t, 'session');
  const { format, counts, items, cursor } = readTranscript(locator);
  assert.equal(format.recognized, true, format.detail);
  assert.match(format.version, /session\.sqlite.*1/);
  assert.equal(counts.unrecognized, 0);
  const turns = ['5dc70e2a-0b37-4328-af0f-3c2e390c3e08', 'bb366c2e-454c-4b22-a830-90a48fe4472f', '3395e3e2-b47c-4e30-bb80-750886ccade1'];
  const by = kind => items.filter(i => i.kind === kind);
  assert.deepEqual(by('user').map(i => [i.text, Date.parse(i.at)]), [
    ['PARENT-FIXTURE run the fixture.', 1797664797248], ['Second question in the same process.', 1797664797930],
    ['Third question after a cold load.', 1797664799311]]);
  assert.deepEqual(by('assistant').map(i => i.text), ['fixture-done', 'follow-answer', 'follow-answer']);
  assert.deepEqual(by('reasoning').map(i => i.text), ['fixture-thought']);
  const cwd = '/private/tmp/grok-fixture/work';
  assert.deepEqual(by('command').map(i => [i.command, i.status, i.exitCode, i.output, i.cwd]), [
    ['echo fixture-ok', 'completed', 0, 'fixture-ok\n', cwd], ['echo oops >&2; exit 3', 'failed', 3, 'oops\n', cwd]]);
  assert.deepEqual(by('edit').map(i => [i.name, i.paths]), [
    ['Write', [{ path: 'note.txt', change: 'add' }]], ['StrReplace', [{ path: 'note.txt', change: 'update' }]],
    ['Delete', [{ path: 'note.txt', change: 'delete' }]]]);
  assert.deepEqual(by('tool').map(i => [i.name, i.input, i.status, i.output]), [['Read', { path: 'note.txt' }, 'completed', '1→one\nthree\n']]);
  assert.deepEqual(by('turn_end').map(i => [i.turnId, i.status]), turns.map(id => [id, 'completed']));
  assert.deepEqual(by('usage').map(i => [i.turnId, i.scope, i.usage.input_tokens, i.usage.output_tokens]), [
    [turns[0], 'turn', 77, 49], [turns[1], 'turn', 11, 7], [turns[2], 'turn', 11, 7]]);
  assert.deepEqual(by('usage')[0].usage, { source: 'grok-transcript', model: 'fixture', input_tokens: 77, output_tokens: 49,
    total_tokens: 126, cached_input_tokens: null, cache_write_input_tokens: null, reasoning_output_tokens: null });
  assert.deepEqual(items.map(i => i.turnId), turns.flatMap((id, i) => Array(i ? 4 : 11).fill(id)));
  assert.deepEqual(items.slice(0, 11).map(i => Date.parse(i.at)), [1797664797248, 1797664797302, 1797664797670, 1797664797740,
    1797664797810, 1797664797844, 1797664797861, 1797664797889, 1797664797889, 1797664797894, 1797664797894]);
  const { selectTurnItems } = await import('../lib/work-summary.mjs');
  assert.deepEqual(selectTurnItems(items, { companion: 'grok', startedAt: 1797664797930 }), items.slice(11));
  assert.deepEqual(readTranscript(locator, { after: cursor }).items, []);
});

test('Grok joins background exits and child answers to their calls and keeps wake prompts as preambles', async t => {
  const { readTranscript } = await api();
  const { items, format } = readTranscript(grokFixture(t, 'background').locator);
  assert.equal(format.recognized, false);
  assert.deepEqual(items.filter(i => i.kind === 'unrecognized').map(i => i.nativeType), ['subagent_history'], 'the recording holds only the parent session');
  assert.equal(items.filter(i => i.kind === 'user').length, 1);
  assert.deepEqual(items.filter(i => i.kind === 'preamble').map(i => i.text.split('\n')[0]),
    ['<system_notification>', '<system_notification>', '<system-reminder>']);
  assert.deepEqual(items.filter(i => i.kind === 'assistant').map(i => i.text), ['interim-answer', 'fixture-done', 'fixture-done', 'fixture-done']);
  assert.deepEqual(items.filter(i => i.kind === 'usage').map(i => [i.usage.input_tokens, i.usage.output_tokens]), [[33, 21]]);
  assert.deepEqual(items.filter(i => i.kind === 'command').map(i => [i.command, i.status, i.exitCode, Date.parse(i.at)]),
    [['sleep 1; echo fixture-ok; sleep 1; exit 3', 'failed', 3, 1797664843242]]);
  assert.deepEqual(items.filter(i => i.kind === 'tool').map(i => [i.name, i.status, i.output, Date.parse(i.at)]),
    [['Task', 'completed', 'child-done', 1797664843194]]);
});

test('Grok shows finished steps once and the pending command before turn end', async t => {
  const { locator } = grokFixture(t, 'running');
  const { items, format } = (await api()).readTranscript(locator);
  assert.equal(format.recognized, true, format.detail);
  assert.deepEqual(items.map(i => i.kind), ['user', 'command', 'assistant', 'command']);
  assert.ok(items.every(i => i.turnId === 'b25e1999-ef59-462c-8f77-84f3ecd33a80'));
  const [, done, text, pending] = items;
  assert.deepEqual([done.command, done.status, text.text], ['echo fixture-ok', 'completed', 'between-steps']);
  assert.equal(pending.id, `grok:${locator.sessionId}:call:call_08551146-deb2-4279-94ea-c13e2eae7ea8`);
  assert.deepEqual([pending.command, pending.status, pending.exitCode, Date.parse(pending.at)], ['sleep 6', 'running', null, 1797664887355]);
});

test('Grok reports a cancelled turn and its stopped command without inventing an exit code', async t => {
  const { items, format } = (await api()).readTranscript(grokFixture(t, 'cancelled').locator);
  assert.equal(format.recognized, true, format.detail);
  const [, command, usage, end] = items;
  assert.deepEqual([command.command, command.status, command.exitCode, command.output], ['sleep 15', 'unfinished', null, 'Aborted']);
  assert.deepEqual([usage.usage.input_tokens, usage.usage.output_tokens], [11, 7]);
  assert.deepEqual([end.kind, end.status, end.reason, Date.parse(end.at)], ['turn_end', 'failed', 'cancelled', 1797664933304]);
});

// Grok saves both as a spawn error. Only its reason tells them apart.
test('Grok tells a command that the cancel stopped from one that could not start', async t => {
  const { items, format } = (await api()).readTranscript(grokFixture(t, 'stopped-command').locator);
  assert.equal(format.recognized, true, format.detail);
  assert.deepEqual(items.filter(i => i.kind === 'command').map(i => [i.command, i.status, i.exitCode, i.output]), [
    ['echo started > marker', 'failed', null, 'working directory does not exist: /tmp/nope-missing; the command did not run'],
    ['echo started > marker; sleep 60', 'unfinished', null, 'Aborted']]);
});

// Recorded 2026-12-23. A failed turn has no end; its reason is in the turn's metadata.
test('Grok ends a turn that used up its allowance with the rate-limit error', async t => {
  const { locator } = grokFixture(t, 'rate-limited');
  const transcript = (await api()).readTranscript(locator);
  const { items, format } = transcript;
  assert.equal(format.recognized, true, format.detail);
  assert.deepEqual(items.map(i => i.kind), ['user', 'assistant', 'command', 'error']);
  const { status, error, at } = items.at(-1);
  assert.deepEqual([status, error.type, Date.parse(at)], ['failed', 'NonRetriableError', 1798013419777]);
  assert.match(error.message, /^API error \(status 429 Too Many Requests\): .*used all the included free usage.* Usage resets over a rolling 24-hour window/);
  const { summarizeWork } = await import('../lib/work-summary.mjs');
  assert.deepEqual(summarizeWork({ locator, transcript, items }).errors, [error]);
});

test('Grok follow ignores monitor progress and re-emits only the two calls when their tasks finish', async t => {
  const { locator } = grokFixture(t, 'background');
  const db = new DatabaseSync(locator.path);
  t.after(() => db.close());
  const events = db.prepare("DELETE FROM cursorDiskKV WHERE key GLOB 'backgroundReplay:event:*[23]' RETURNING *").all();
  const follower = (await api()).followTranscript(locator);
  const pending = follower.read().items.filter(i => i.kind === 'command' || i.kind === 'tool');
  assert.deepEqual(pending.map(i => [i.name, i.status]), [['Task', 'running'], ['Shell', 'running']]);
  assert.equal(pending[1].exitCode, null);
  assert.deepEqual(follower.read().items, []);
  for (const { key, value } of events) db.prepare('INSERT INTO cursorDiskKV VALUES(?, ?)').run(key, value);
  const done = follower.read().items;
  assert.deepEqual(done.map(i => i.id), pending.map(i => i.id));
  assert.deepEqual(done.map(i => i.status), ['completed', 'failed']);
  assert.equal(done[1].exitCode, 3);
  assert.equal(pending[1].status, 'running');
});

test('Grok reports an unknown step and refuses an unfamiliar manifest version', async t => {
  const { locator } = grokFixture(t, 'session');
  const { readTranscript } = await api();
  const db = new DatabaseSync(locator.path);
  t.after(() => db.close());
  // Replace just the thinking step with an unknown length-delimited field.
  db.exec("UPDATE cursorDiskKV SET value=X'2200' WHERE substr(value,1,1)=X'1A' AND instr(value,CAST('fixture-thought' AS BLOB))");
  const changed = readTranscript(locator);
  assert.equal(changed.counts.unrecognized, 1);
  assert.equal(changed.items.filter(i => i.kind === 'turn_end').length, 3);
  db.exec("UPDATE ItemTable SET value=json_set(value,'$.manifestVersion',2) WHERE key='agentHost:sessionManifest'");
  const future = readTranscript(locator);
  assert.equal(future.format.recognized, false);
  assert.deepEqual(future.items.map(i => i.kind), ['unrecognized']);
});

test('Grok reports an unfamiliar turn status and keeps the end time and usage', async t => {
  const { locator } = grokFixture(t, 'cancelled');
  const db = new DatabaseSync(locator.path);
  t.after(() => db.close());
  const { field } = await import('../lib/transcripts/protobuf.mjs');
  const manifest = JSON.parse(db.prepare("SELECT value FROM ItemTable WHERE key='agentHost:sessionManifest'").get().value);
  const blob = db.prepare('SELECT * FROM cursorDiskKV WHERE key=?');
  const root = blob.get('agentKv:blob:' + manifest.latestRootBlobIdHex);
  const { key, value } = blob.get('agentKv:blob:' + field(root.value, 8).toString('hex'));
  const endMessage = field(value, 1, 17);
  const offset = Buffer.from(value).indexOf(endMessage);
  // Status 4 is the single byte immediately after field 2's tag.
  value[offset + endMessage.indexOf(Buffer.from([0x10, 4])) + 1] = 9;
  const save = db.prepare('UPDATE cursorDiskKV SET value=? WHERE key=?');
  save.run(value, key);
  const { items, counts } = (await api()).readTranscript(locator);
  assert.equal(counts.unrecognized, 1);
  assert.ok(items.some(i => i.kind === 'usage'));
  const end = items.find(i => i.kind === 'turn_end');
  assert.deepEqual([end.status, Date.parse(end.at)], [null, 1797664933304]);
});

// What an item says, in Claude's names for the tools.
const said = i => [i.kind, { command: 'Bash', edit: 'Write' }[i.kind] ?? { Task: 'Agent', started: 'Agent', StrReplace: 'Edit', exec: 'Edit' }[i.name] ?? i.name,
  [i.command].flat().at(-1) ?? i.paths?.map(p => `${p.change} ${p.path.split('/').at(-1)}`).join() ?? i.error?.message.match(/the fixture [\w ]+/)[0] ?? i.text, i.text ? null : i.status].filter(Boolean).join(' ');
// Codex says more: the script around each command or edit, its waits for a subagent and what that reported.
const more = i => i.name === 'exec' && i.status === 'completed' || ['wait', 'completed', 'agent_message'].includes(i.name);
for (const companion of ['claude', 'grok', 'codex']) {
  test(`${companion}: each job holds what its subagents did, once and in order, without what they were told or said`, async t => {
    const { items, format } = (await api()).readTranscript(savedSubagents(companion, temp(t)).locator);
    assert.equal(format.recognized, true, format.detail);
    assert.equal(new Set(items.map(i => i.id)).size, items.length);
    assert.ok(items.every(i => !i.terminal), "a subagent's error must not end the job");
    const [one, two, three, four] = jobs[companion].map(job => selectTurnItems(items, { companion, ...job }).filter(i => !['preamble', 'usage', 'turn_end'].includes(i.kind)
      && !(companion === 'codex' && more(i))).map(said));
    assert.deepEqual(one, ['user Job one.', 'command Bash echo parent-one completed',
      'tool Agent completed', 'command Bash echo child-one completed', 'edit Write add child.txt completed', 'tool Edit failed',
      'tool Agent completed', 'command Bash echo grand-ok completed', 'command Bash echo oops >&2; exit 3 failed',
      `tool Agent ${companion === 'codex' ? 'completed' : 'failed'}`, 'command Bash echo refused-one completed', 'error the fixture refuses the child failed',
      ...companion === 'claude' ? ['tool Agent completed', 'command Bash echo fork-ok completed'] : [],
      'command Bash echo parent-two completed', 'assistant one done']);
    assert.deepEqual(two, ['user Job two.', 'tool Agent completed', 'command Bash echo child-b completed', 'assistant two done']);
    assert.deepEqual(three.slice(0, 3), ['user Job three.', `tool Agent ${{ claude: 'unfinished', grok: 'failed', codex: 'completed' }[companion]}`, 'command Bash echo started > marker; sleep 60 unfinished']);
    if (four) assert.deepEqual(four, ['user Job four.', 'tool interacted completed', 'command Bash echo child-again completed', 'assistant four done']);
  });
}

for (const [companion, unknown] of [['claude', { type: 'future.record', isSidechain: true }], ['codex', { type: 'future.record' }]])
  test(`${companion}: a subagent whose file is missing or holds an unknown record is reported`, async t => {
    const { readTranscript } = await api(), { locator, second } = savedSubagents(companion, temp(t));
    const unrecognized = () => { const { items, format } = readTranscript(locator); return [format.recognized, items.filter(i => i.kind === 'unrecognized').map(i => i.nativeType)]; };
    appendFileSync(second, JSON.stringify(unknown) + '\n');
    assert.deepEqual(unrecognized(), [false, ['future.record']]);
    rmSync(second);
    assert.deepEqual(unrecognized(), [false, ['subagent_history']]);
  });
test("codex: a thread's subagents are those of its own, from any later day, with the older agent tools too", async t => {
  const { readTranscript } = await api(), { flat: [parent, child], locator } = savedSubagents('codex', temp(t));
  const read = path => { const { items, format } = readTranscript({ ...locator, path }); return [items.filter(i => i.kind === 'command').map(i => i.command.at(-1)), format.recognized]; };
  assert.deepEqual(read(parent), [['echo child-ok'], true]);
  const later = child.replace('2026/12/31', '2027/02/01');
  mkdirSync(dirname(later), { recursive: true });
  renameSync(child, later);
  assert.deepEqual(read(parent), [['echo child-ok'], true]);
  rmSync(later);
  assert.deepEqual(read(parent), [[], false]);
});
test('grok: a subagent whose session is missing or has an unfamiliar version is reported, and a call finds one that the folder does not list', async t => {
  const { readTranscript } = await api(), { locator, sessions, home } = savedSubagents('grok', temp(t));
  const session = name => join(home, 'sessions', sessions[name]);
  const read = () => { const { items, format } = readTranscript(locator); return [format.recognized, items.filter(i => i.kind === 'unrecognized').map(i => i.nativeType), items.filter(i => i.kind === 'command').length]; };
  assert.deepEqual(read(), [true, [], 8]);
  const db = new DatabaseSync(join(session('second'), 'session.sqlite'));
  db.exec("UPDATE ItemTable SET value=json_set(value,'$.manifestVersion',2) WHERE key='agentHost:sessionManifest'");
  db.close();
  assert.deepEqual(read(), [false, ['manifest'], 7]);
  for (const name of ['second', 'cancelled']) rmSync(session(name), { recursive: true });
  assert.deepEqual(read(), [false, ['subagent_history', 'subagent_history'], 6]);
  // The call of a cancelled subagent does not name it, so without the folder's list it is not known.
  rmSync(join(home, 'projects'), { recursive: true });
  assert.deepEqual(read(), [false, ['subagent_history'], 6]);
});
for (const companion of ['claude', 'codex']) test(`${companion}: follow reads a subagent's file as it grows and restarts when it is replaced`, async t => {
  const { readTranscript, followTranscript } = await api(), from = temp(t), to = temp(t), { locator: saved, second } = savedSubagents(companion, from);
  const loc = { ...saved, path: saved.path.replace(from, to) }, files = readdirSync(from, { recursive: true }).filter(name => name.endsWith('.jsonl'));
  files.sort((a, b) => (from + '/' + b === saved.path) - (from + '/' + a === saved.path));
  mkdirSync(dirname(second.replace(from, to)), { recursive: true });
  writeFileSync(loc.path, '');
  // As a live job writes them. A record without a time follows the one before it.
  const lines = files.flatMap(file => { let at; return readFileSync(join(from, file), 'utf8').trim().split('\n').map(line => ({ file, line, at: at = JSON.parse(line).timestamp ?? at ?? '' })); });
  const follow = followTranscript(loc), merged = new Map();
  let cursor;
  for (const { file, line } of lines.sort((a, b) => a.at.localeCompare(b.at))) {
    appendFileSync(join(to, file), line + '\n');
    const expected = readTranscript(loc, { after: cursor }), got = follow.read();
    assert.deepEqual([got.items, got.format, got.reset], [expected.items, expected.format, false]);
    ({ cursor } = got);
    for (const item of got.items) merged.set(item.id, item);
  }
  assert.deepEqual([...merged.values()], readTranscript(saved).items);
  const child = second.replace(from, to);
  writeFileSync(child + '.new', readFileSync(child));
  renameSync(child + '.new', child);
  const replaced = follow.read();
  assert.equal(replaced.reset, true);
  assert.deepEqual(replaced.items, readTranscript(loc).items);
});
