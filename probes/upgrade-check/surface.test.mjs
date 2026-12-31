import '../../test/sandbox-home.mjs';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { probe, run } from './run.mjs';
import { acpSurface, claudeSurface, compare, openapiSurface } from './surface.mjs';
import { usedEvents, usedOperations } from './used.mjs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

// The replay fixtures and the pin are recorded separately; both must describe the same Copilot.
// Its first updates come before or after its answer to session/new, whichever is ready first.
test('the recorded Copilot handshake and turn are what the pin accepts in either order, and an update the adapter reads is missed', async t => {
  const frames = read('../../test/fixtures/acp/copilot/turn-command.jsonl').trim().split('\n').map(line => JSON.parse(line).frame).filter(Boolean);
  const at = (id, key) => frames.findIndex(f => f.id === id && f[key]), prompt = frames.findIndex(f => f.method === 'session/prompt');
  const updates = (from, to) => frames.slice(from, to).filter(f => f.method === 'session/update');
  const init = frames[at(1, 'result')], session = frames[at(2, 'result')], early = updates(0, at(2, 'result'));
  const turn = [...updates(prompt, at(frames[prompt].id, 'result')), { id: 3, result: { stopReason: 'end_turn' } }];
  assert.ok(early.length);
  const dir = mkdtempSync(join(tmpdir(), 'copilot-static-')), bin = join(dir, 'fake.mjs');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = process.env;
  process.env = { ...env, COPILOT_BIN: bin };
  const same = { removed: [], changed: [], added: [] };
  try {
    for (const [answers, expected] of [
      [[[init], [...early, session], turn], same],
      [[[init], [session, ...early], turn], same],
      [[[init], [session], turn.filter(f => f.params?.update.sessionUpdate !== 'tool_call')], { ...same, removed: ['updates "tool_call"'] }],
    ]) {
      writeFileSync(bin, `#!${process.execPath}
import { createInterface } from 'node:readline';
const answers = ${JSON.stringify(answers)};
for await (const _ of createInterface({ input: process.stdin })) for (const frame of answers.shift() ?? []) console.log(JSON.stringify(frame));
`, { mode: 0o700 });
      const { surface } = await probe('copilot');
      assert.deepEqual(compare(JSON.parse(read('./pins/copilot.json')).surface, surface), expected);
      assert.equal(surface.configOptions.model.values, undefined);
    }
  } finally { process.env = env; }
  assert.match(acpSurface(init.result, null).sessionOptions, /unprobed/);
});

test('Claude pins observed key sets per event and stable result fields', () => {
  const init = { type: 'system', subtype: 'init', claude_code_version: '1', capabilities: ['interrupt_receipt_v1', 'interrupt_cancel_queued_v1'] };
  const result = { type: 'result', is_error: false, result: 'done', num_turns: 2, usage: { output_tokens: 24 } };
  const { surface } = claudeSurface([init, { type: 'user', message: {} }, { type: 'user', uuid: 'volatile' }, result], ['/v1/messages']);
  assert.deepEqual(surface.events.user, ['message', 'type', 'uuid']);
  assert.deepEqual(surface.events['system/init'], Object.keys(init).sort());
  assert.deepEqual(surface.usage, ['output_tokens']);
  assert.deepEqual(surface.capabilities, ['interrupt_cancel_queued_v1', 'interrupt_receipt_v1']);
  assert.equal(surface.text, 'done');
  assert.throws(() => claudeSurface([init], []));
});

// Claude reports the course of a message only when the message has a uuid, and the adapter's queue and steer rely on it.
test('the Claude probe sends its prompt with a uuid, and the pin has the fields that Claude then adds and the adapter reads', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-static-')), bin = join(dir, 'fake.mjs');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(bin, `#!${process.execPath}
import { once } from 'node:events';
const { uuid } = JSON.parse(String(await once(process.stdin, 'data')));
const frames = [{ type: 'system', subtype: 'init', claude_code_version: '1', capabilities: [] },
  uuid && { type: 'command_lifecycle', command_uuid: uuid, state: 'started', session_id: 'fixture' },
  { type: 'result', subtype: 'success', is_error: false, usage: {}, ...(uuid && { user_message_uuids: [uuid] }) }];
for (const frame of frames.filter(Boolean)) console.log(JSON.stringify(frame));
`, { mode: 0o700 });
  const env = process.env;
  process.env = { ...env, CLAUDE_BIN: bin };
  try {
    for (const { events } of [(await probe('claude')).surface, JSON.parse(read('./pins/claude.json')).surface]) {
      const lacks = (event, ...fields) => fields.filter(field => !events[event]?.includes(field));
      assert.deepEqual([lacks('command_lifecycle', 'command_uuid', 'session_id', 'state'), lacks('result/success', 'user_message_uuids')], [[], []]);
    }
  } finally { process.env = env; }
});

test('operation and event digests follow nested and cyclic refs, ignore prose and split by use', () => {
  const ref = name => ({ $ref: '#/components/schemas/' + name });
  const child = { properties: { title: { type: 'string' }, parent: ref('Parent') } };
  const event = type => ({ properties: { type: { enum: [type] }, data: ref('Parent') } });
  const spec = { paths: { '/one': { post: { requestBody: ref('Parent') } }, '/two': { get: { responses: {} } } },
    components: { schemas: { Parent: { properties: { child: ref('Child') } }, Child: child,
      Read: event('session.idle'), Unread: { properties: { type: { enum: ['session.viewed'] } } }, V2Event: { anyOf: [ref('Read'), ref('Unread')] } } } };
  const surface = () => openapiSurface(spec, { operations: ['POST /one'], events: usedEvents });
  const orig = surface();
  assert.deepEqual([Object.keys(orig.used.operations), Object.keys(orig.other.operations)], [['POST /one'], ['GET /two']]);
  assert.deepEqual([Object.keys(orig.used.events), Object.keys(orig.other.events)], [['session.idle'], ['session.viewed']]);
  spec.components.schemas.Renamed = child;
  spec.components.schemas.Parent.properties.child = ref('Renamed');
  child.description = 'Edited prose';
  assert.deepEqual(surface(), orig);
  child.properties.title.type = 'number';
  // The nested change is named on the operation and the event that carry it, and nowhere else.
  assert.deepEqual(compare(orig, surface()).changed.map(line => line.split(' "')[0]), ['used.events.session.idle', 'used.operations.POST /one']);
  assert.throws(() => openapiSurface({ paths: {}, components: { schemas: {} } }, { operations: [], events: usedEvents }), /V2Event/);
});

test('tampered pin reports removed, changed, added and exits nonzero; failed acceptance preserves pins', async t => {
  const pins = mkdtempSync(join(tmpdir(), 'upgrade-unit-'));
  t.after(() => rmSync(pins, { recursive: true, force: true }));
  const pin = JSON.stringify({ tool: 'claude', version: '1', surface: { obsolete: true, text: 'old' } });
  writeFileSync(join(pins, 'claude.json'), pin);
  const live = async tool => {
    if (tool !== 'claude') throw Error('unavailable');
    return { version: '2', surface: { text: 'new', additional: true } };
  };
  const lines = [];
  assert.equal(await run(['claude'], false, live, pins, line => lines.push(line)), 1);
  assert.match(lines[0], /^claude 1 2 changed /);
  assert.deepEqual(lines.slice(1), ['  removed obsolete', '  changed text "old" → "new"', '  added additional']);
  assert.equal(await run(['claude', 'copilot'], true, live, pins, () => {}), 1);
  assert.equal(readFileSync(join(pins, 'claude.json'), 'utf8'), pin);
});

test('CLI returns exit 1 for wire drift with only a fixture executable installed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'upgrade-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'fixture');
  writeFileSync(bin, `#!${process.execPath}
process.stdin.once('data', () => console.log(JSON.stringify({ id: 1, result: {
  protocolVersion: 9, agentCapabilities: {}, agentInfo: { version: 'fixture' }, authMethods: [] } })));
`, { mode: 0o700 });
  const result = spawnSync(process.execPath, [join(import.meta.dirname, 'run.mjs'), 'antigravity'], {
    env: { ...process.env, ANTIGRAVITY_BIN: bin, PATH: dir }, encoding: 'utf8', timeout: 25_000, killSignal: 'SIGKILL' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /^antigravity [\d.]+ fixture changed /);
  assert.match(result.stdout, /changed protocolVersion 1 → 9/);
});

// Translate the adapter's small path vocabulary. An unfamiliar expression
// remains in the extracted path and fails the equality check.
test('used operations match every adapter request path and method', () => {
  const source = read('../../bridge-server/adapters/opencode.mjs');
  const session = source.match(/get sessionPath\(\) { return (.*?);/)[1];
  const interrupt = source.match(/const path = (.*?);\n\s*const ack = \(await this\._request\(path/)[1];
  const operations = new Set();
  for (const line of source.split('\n').filter(s => s.includes('this._request('))) {
    let expr = line.split('this._request(')[1].split(/, \{|\)\)\.data|\);$/)[0];
    if (expr === 'path') expr = interrupt;
    expr = expr.replace('this.sessionPath', session)
      .replaceAll(/encodeURIComponent\((this\.sessionId|sessionId|historyId)\)/g, "'{sessionID}'")
      .replaceAll(/encodeURIComponent\((id|shellID)\)/g, "'{id}'")
      .replace(/ \+ (query|this\.locationQuery|\(resume \?.*)$/, '')
      .replace(/\?directory=.*$/, "'").replaceAll("' + '", '').replaceAll("'", '');
    operations.add((line.match(/method: '([A-Z]+)'/)?.[1] || 'GET') + ' /api' + expr);
  }
  assert.deepEqual([...operations].sort(), [...usedOperations].sort());
});

// A name the adapter starts to read must move from `other` to `used`, or its
// next payload change would be filed with the events nobody reads.
test('used events are exactly the pinned events the adapter matches by name, family or pattern', () => {
  const source = read('../../bridge-server/adapters/opencode.mjs') + read('../../bridge-server/adapters/opencode-protocol.mjs');
  const names = [...new Set(Array.from(source.matchAll(/(['"`])(session\.[\w.-]+)\1/g), m => m[2]))];
  const pattern = new RegExp(source.match(/\/(\^session\\\.\(text\|reasoning\)[^/]+)\//)[1]);
  const matched = type => names.some(n => n.endsWith('.') ? type.startsWith(n) : type === n) || pattern.test(type);
  const { used, other } = JSON.parse(read('./pins/opencode.json')).surface;
  const pinned = new Set([...Object.keys(used.events), ...Object.keys(other.events)]);
  assert.deepEqual(names.filter(name => !name.endsWith('.') && !pinned.has(name)), []);
  assert.deepEqual(Object.keys(other.events).filter(matched), []);
  assert.deepEqual(Object.keys(used.events).filter(type => !matched(type)), []);
});

test('Grok static probe opens the recorded session with only a throwaway loopback model', async t => {
  const frames = read('../../test/fixtures/acp/grok/effort.jsonl').trim().split('\n').map(JSON.parse).map(r => r.frame);
  const [init, session] = frames.filter(f => f?.result).map(f => f.result);
  const dir = mkdtempSync(join(tmpdir(), 'grok-static-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'fake.mjs');
  writeFileSync(bin, `#!${process.execPath}
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
assert.deepEqual(process.argv.slice(2), ['agent', '--always-approve', 'stdio']);
assert.ok(process.env.GROK_HOME.startsWith(process.env.HOME + '/'));
assert.equal(process.env.XAI_API_KEY, undefined);
const config = readFileSync(process.env.GROK_HOME + '/config.toml', 'utf8');
assert.match(config, /supports_reasoning_effort = true/);
const url = config.match(/base_url = "(http:\\/\\/127\\.0\\.0\\.1:\\d+)\\/v1"/)[1];
await fetch(url);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  const result = method === 'initialize' ? ${JSON.stringify(init)} : method === 'session/new' ? ${JSON.stringify(session)} : null;
  console.log(JSON.stringify({ id, result }));
}
`, { mode: 0o700 });
  const env = process.env;
  process.env = { ...env, GROK_BIN: bin, GROK_HOME: '/unused', XAI_API_KEY: 'fixture-only' };
  try {
    const { version, surface } = await probe('grok');
    assert.equal(version, init._meta.agentVersion);
    assert.deepEqual(surface.used.argv, ['agent', '--always-approve', 'stdio']);
    assert.equal(surface.used.protocolVersion, 1);
    assert.equal(surface.used.agentCapabilities.loadSession, true);
    assert.equal(surface.used.configOptions.model.category, 'model');
    assert.equal(surface.used.configOptions.reasoning_effort.category, 'thought_level');
    assert.equal(surface.used.configOptions.model.values, undefined);
    assert.deepEqual(surface.used.authMethods, init.authMethods.map(m => m.id).sort());
    assert.deepEqual(surface.other.agentCapabilities.promptCapabilities, init.agentCapabilities.promptCapabilities);
    assert.doesNotMatch(JSON.stringify(surface), /fixture|hostname/);
  } finally { process.env = env; }
});
