import { SANDBOX_HOME } from '../test/sandbox-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { probeCommand } from './command-probe.mjs';
import { probeOpenCodeAuth } from './opencode-cli.mjs';

// OpenCode 2.5.1 as measured: Bun runs BUN_INSPECT_PRELOAD before the program, `auth list --standalone` starts a
// server of its own with exactly these arguments, and every server asks for the automations role with this insert.
const program = `
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
const sqlite = \`import { DatabaseSync } from 'node:sqlite';
  export class Database extends DatabaseSync { run(sql) { this.exec(sql); } query(sql) { return this.prepare(sql); } }\`;
registerHooks({ resolve: (name, context, next) => name === 'bun:sqlite'
  ? { url: 'data:text/javascript,' + encodeURIComponent(sqlite), shortCircuit: true } : next(name, context) });
if (process.env.BUN_INSPECT_PRELOAD) await import(process.env.BUN_INSPECT_PRELOAD);
if (process.argv[2] === 'auth') {
  process.stdout.write(spawnSync(process.execPath, [import.meta.filename, 'serve', '--stdio', '--port', '0']).stdout);
} else {
  const { Database } = await import('bun:sqlite');
  const db = new Database(process.env.FAKE_OPENCODE_DATABASE);
  for (const key of ['automation:leader', 'other']) db.query('insert into "kv" ("key") values (?)').run(key);
  writeFileSync(process.env.FAKE_OPENCODE_DATABASE + '.env', String(process.env.BUN_INSPECT_PRELOAD));
  process.stdout.write('[{"id":"fixture","connections":[{"type":"env","name":"FIXTURE_KEY"}]}]');
}`;

function standIn() {
  const dir = mkdtempSync(join(SANDBOX_HOME, 'opencode-cli-')), file = join(dir, 'opencode.mjs');
  const database = process.env.FAKE_OPENCODE_DATABASE = join(dir, 'opencode.db');
  writeFileSync(file, program);
  const db = new DatabaseSync(database);
  db.exec('CREATE TABLE kv (key text PRIMARY KEY)');
  db.close();
  return { file, run: (cmd, args, options) => probeCommand(process.execPath, [cmd, ...args], options),
    rows() { const db = new DatabaseSync(database); try { return db.prepare('SELECT key FROM kv ORDER BY key').all().map(row => row.key); } finally { db.close(); } },
    inherited: () => readFileSync(database + '.env', 'utf8') };
}

test("the doctor's sign-in check never takes the automations role in the owner's OpenCode database", () => {
  const cli = standIn();
  assert.equal(probeOpenCodeAuth({ run: cli.run, install: { binary: cli.file, version: 'opencode v2.5.1' } }).authenticated, true);
  assert.deepEqual(cli.rows(), ['other']);
  assert.equal(cli.inherited(), 'undefined', 'the server must not hand the guard on');
});

test('the guard acts for the two servers this product starts and for no other program', () => {
  const env = { BUN_INSPECT_PRELOAD: new URL('../bridge-server/adapters/opencode-guard.mjs', import.meta.url).href };
  for (const [args, rows] of [
    ['serve --hostname 127.0.0.1 --port 0', ['other']],
    ['serve --stdio --port 0', ['other']],
    ['serve', ['automation:leader', 'other']],
    ['serve --stdio', ['automation:leader', 'other']],
    ['serve --port 0', ['automation:leader', 'other']],
  ]) {
    const cli = standIn();
    assert.equal(cli.run(cli.file, args.split(' '), { env }).ok, true, args);
    assert.deepEqual(cli.rows(), rows, args);
    assert.equal(cli.inherited(), 'undefined', args);
  }
});
