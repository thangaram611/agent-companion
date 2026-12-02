import '../../test/sandbox-home.mjs';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { run } from './run.mjs';
import { acpSurface, claudeSurface, compare, openapiSurface } from './surface.mjs';
import { usedEvents, usedOperations } from './used.mjs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');

test('recorded Copilot replies gain exactly allow_all=auto; setup notifications also differ', () => {
  const frames = read('../../test/fixtures/acp/copilot/turn-command.jsonl').trim().split('\n').map(line => JSON.parse(line).frame).filter(Boolean);
  const init = frames.find(f => f.id === 1 && f.result).result;
  const end = frames.findIndex(f => f.id === 2 && f.result);
  const before = acpSurface(init, frames[end].result, frames.slice(0, end).filter(f => f.method === 'session/update').map(f => f.params.update.sessionUpdate));
  const { initialize, sessionNew, unsolicited } = JSON.parse(read('./fixtures/copilot-1.0.118.json'));
  const after = acpSurface(initialize, sessionNew, unsolicited.map(u => u.update));
  assert.deepEqual(compare(before, after), { changed: [], removed: ['updates "available_commands_update"'],
    added: ['configOptions.allow_all.values "auto"', 'updates "config_option_update"'] });
  assert.equal(after.configOptions.model.values, undefined);
  assert.match(acpSurface(init, null).sessionOptions, /unprobed/);
});

test('Claude pins observed key sets per event and stable result fields', () => {
  const init = { type: 'system', subtype: 'init', claude_code_version: '1' };
  const result = { type: 'result', is_error: false, result: 'done', num_turns: 2, usage: { output_tokens: 24 } };
  const { surface } = claudeSurface([init, { type: 'user', message: {} }, { type: 'user', uuid: 'volatile' }, result], ['/v1/messages']);
  assert.deepEqual(surface.events.user, ['message', 'type', 'uuid']);
  assert.deepEqual(surface.events['system/init'], Object.keys(init).sort());
  assert.deepEqual(surface.usage, ['output_tokens']);
  assert.equal(surface.text, 'done');
  assert.throws(() => claudeSurface([init], []));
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
      .replaceAll(/encodeURIComponent\((this\.sessionId|historyId)\)/g, "'{sessionID}'")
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
  const names = source.match(/'session\.[a-z.-]+'/g).map(s => s.slice(1, -1)).filter(s => s !== 'session.');
  const pattern = new RegExp(source.match(/\/(\^session\\\.\(text\|reasoning\)[^/]+)\//)[1]);
  const matched = type => names.some(n => n.endsWith('.') ? type.startsWith(n) : type === n) || pattern.test(type);
  const { used, other } = JSON.parse(read('./pins/opencode.json')).surface;
  assert.deepEqual(Object.keys(other.events).filter(matched), []);
  assert.deepEqual(Object.keys(used.events).filter(type => !matched(type)), []);
});
