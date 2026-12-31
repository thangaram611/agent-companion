// No test here runs a real gate or tags this repository: the gates are one-line fakes, and the tags go into throwaway
// repositories. The sandbox home comes first so that Git reads nothing from the owner's configuration.
import '../test/sandbox-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ciGates, optionalGates, release, requiredGates, verify } from './release.mjs';

const ROOT = join(import.meta.dirname, '..'), TMP = tmpdir();
const FILES = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.github/plugin/plugin.json', 'bridge-server/package.json'];
const count = output => Object.fromEntries(output.matchAll(/^(tests) (\d+)$/gm).map(([, word, n]) => [word, Number(n)]));
// The first gate leaves a file beside the repository, which shows whether any gate ran.
const fakes = [{ name: 'One', command: 'echo tests 3; touch ../../ran', folder: 'bridge-server', read: count }, { name: 'Two', command: 'test -f setup.sh' }];

function git(cwd, ...args) {
  const { status, stdout, stderr } = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  return stdout.trim();
}

function checkout(t) {
  const root = mkdtempSync(join(TMP, 'ac-release-test-')), repo = join(root, 'repo'), lines = [];
  t.after(() => rmSync(root, { recursive: true, force: true }));
  process.env.TMPDIR = root; // for the logs of the gates
  const write = (file, text) => { mkdirSync(dirname(join(repo, file)), { recursive: true }); writeFileSync(join(repo, file), text); };
  for (const file of FILES) write(file, '{"version":"1.5.0"}');
  write('bridge-server/package-lock.json', '{"version":"1.5.0","packages":{"":{"version":"1.5.0"}}}');
  write('setup.sh', '');
  for (const file of ['.github/workflows/ci.yml', 'scripts/release.mjs', 'lib/command-probe.mjs']) cpSync(join(ROOT, file), join(repo, file));
  git(root, 'init', '--quiet', '--bare', 'origin');
  git(root, 'init', '--quiet', 'repo');
  git(repo, 'config', 'user.name', 'test');
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'remote', 'add', 'origin', join(root, 'origin'));
  const commit = () => { git(repo, 'add', '--all'); git(repo, 'commit', '--quiet', '--allow-empty', '--message', 'x'); };
  commit();
  const options = { repo, required: fakes, print: line => lines.push(line) };
  return {
    root, repo, lines, write, commit, git: (...args) => git(repo, ...args), ran: () => existsSync(join(root, 'ran')),
    release: more => release({ ...options, ...more }), verify: () => verify('v1.5.0', options),
    tag: (record, title = 'Agent Companion v1.5.0: release record') => git(repo, 'tag', '--annotate', '--message', `${title}\n\n${JSON.stringify(record)}`, 'v1.5.0'),
    record: () => ({ version: '1.5.0', commit: git(repo, 'rev-parse', 'HEAD'), gates: fakes.map(({ name }) => ({ name, result: 'passed' })) }),
  };
}

for (const [title, change, said] of [
  ['a changed file', at => at.write('setup.sh', 'x'), /no gate ran:\nthe work tree has changes:\nM setup\.sh$/],
  ['a file Git does not know', at => at.write('new/file', ''), /the work tree has changes:\n\?\? new\/file$/],
  ['versions that disagree', at => { at.write(FILES[2], '{"version":"1.4.9"}'); at.commit(); }, /The versions disagree:\n[^]*1\.4\.9 \.github\/plugin\/plugin\.json/],
  ['a lockfile left behind', at => { at.write('bridge-server/package-lock.json', '{"version":"1.5.0","packages":{"":{"version":"1.4.9"}}}'); at.commit(); }, /1\.4\.9 bridge-server\/package-lock\.json, packages/],
  ['a tag that exists here', at => at.git('tag', 'v1.5.0'), /the tag v1\.5\.0 exists in this repository$/],
  ['a tag that exists on origin alone', at => { at.git('tag', 'v1.5.0'); at.git('push', '--quiet', 'origin', 'v1.5.0'); at.git('tag', '--delete', 'v1.5.0'); }, /the tag v1\.5\.0 exists on origin$/],
]) test(`refused before any gate: ${title}`, async t => {
  const at = checkout(t);
  change(at);
  const tags = at.git('tag');
  await assert.rejects(at.release(), said);
  assert.equal(at.ran(), false);
  assert.equal(at.git('tag'), tags);
});

for (const [title, command] of [['fails', 'echo tests 3; echo the reason >&2; exit 1'], ['exits 0 without a result', 'echo the reason']]) {
  test(`a gate that ${title} is named, stops the run and leaves no tag`, async t => {
    const at = checkout(t);
    let log;
    await assert.rejects(at.release({ required: [{ name: 'Bad gate', command, read: count }, ...fakes] }), ({ message }) => {
      [, log] = /^The gate "Bad gate" failed, so there is no tag .* Its output: (.+)$/.exec(message);
      return true;
    });
    assert.match(readFileSync(log, 'utf8'), /^the reason$/m);
    assert.equal(at.ran(), false);
    assert.equal(at.git('tag'), '');
  });
}

test('when every gate passes, HEAD gets an annotated tag whose record verifies, and nothing is pushed', async t => {
  const at = checkout(t);
  await at.release({ manual: ['Grok smoke=grok 2.0.31, low effort = fine'] });
  assert.equal(at.git('cat-file', '-t', 'v1.5.0'), 'tag');
  assert.equal(at.git('rev-parse', 'v1.5.0^{commit}'), at.git('rev-parse', 'HEAD'));
  const [title, blank, ...body] = at.git('for-each-ref', '--format=%(contents)', 'refs/tags/v1.5.0').split('\n');
  assert.deepEqual([title, blank], ['Agent Companion v1.5.0: release record', '']);
  const { date, macos, gates, ...record } = JSON.parse(body.join('\n'));
  assert.deepEqual(record, { version: '1.5.0', commit: at.git('rev-parse', 'HEAD'), node: process.version });
  assert.deepEqual(gates.slice(0, 2).map(({ seconds, ...gate }) => gate), [{ name: 'One', result: 'passed', printed: { tests: 3 } }, { name: 'Two', result: 'passed' }]);
  assert.deepEqual(gates.slice(2), optionalGates.map(({ name }) => name === 'Grok smoke' ? { name, result: 'by hand', note: 'grok 2.0.31, low effort = fine' } : { name, result: 'not run' }));
  at.verify();
  assert.match(at.lines.at(-1), /^v1\.5\.0: all 2 required gates passed on [0-9a-f]{40}$/);
  assert.equal(at.git('ls-remote', 'origin'), '');
});

for (const [title, command, said] of [
  ['the work tree', 'echo x > setup.sh', /there is no tag:\nthe work tree has changes/],
  ['HEAD', 'git commit --quiet --allow-empty --message y', /there is no tag:\nHEAD moved from/],
]) test(`no tag when ${title} changed while the gates ran`, async t => {
  const at = checkout(t);
  await assert.rejects(at.release({ required: [{ name: 'Slow', command }] }), said);
  assert.equal(at.git('tag'), '');
});

test('a dry run also takes a changed work tree and a released version, says so and creates no tag', async t => {
  const at = checkout(t);
  at.git('tag', 'v1.5.0');
  at.write('setup.sh', 'x');
  await at.release({ dryRun: true });
  assert.equal(at.git('cat-file', '-t', 'v1.5.0'), 'commit');
  const { dryRun, problems, gates } = JSON.parse(at.lines.find(line => line.startsWith('Agent Companion v1.5.0')).split('\n\n')[1]);
  assert.deepEqual([dryRun, problems, gates[1].result], [true, ['the work tree has changes:\nM setup.sh', 'the tag v1.5.0 exists in this repository'], 'passed']);
});

for (const manual of ['Grok smoke', 'Grok smoke=', '=note', 'Live pass=I watched it']) test(`--manual refuses "${manual}"`, async t => {
  const at = checkout(t);
  await assert.rejects(at.release({ manual: [manual] }), /^Error: --manual takes "<gate>=<note>", with one of these gates: Setup, /);
  assert.equal(at.ran(), false);
});

test('a record with an optional gate that did not run verifies', t => {
  const at = checkout(t), record = at.record();
  at.tag({ ...record, gates: [...record.gates, { name: 'Linux', result: 'not run' }] });
  at.verify();
});

for (const [title, tag, said] of [
  ['a lightweight tag', at => at.git('tag', 'v1.5.0'), /v1\.5\.0 is a lightweight tag/],
  ['an annotated tag without a record', at => at.git('tag', '--annotate', '--message', 'v1.5.0', 'v1.5.0'), /v1\.5\.0 has no release record/],
  ['a record for another commit', at => { const record = at.record(); at.commit(); at.tag(record); }, /it is for the commit [0-9a-f]{40}, and the tag is on/],
  ['a record for another version', at => at.tag({ ...at.record(), version: '1.4.2' }), /it is for version 1\.4\.2/],
  ['a dry run', at => at.tag({ ...at.record(), dryRun: true }), /it is the record of a dry run/],
  ['a record without gates', at => at.tag({ ...at.record(), gates: undefined }), /"One" is missing\n[^]*"Two" is missing/],
  ['a record with a gate missing', at => at.tag({ ...at.record(), gates: at.record().gates.slice(1) }), /the required gate "One" is missing$/],
  ...['failed', 'not run', 'by hand'].map(result => [`a required gate that is "${result}"`,
    at => { const record = at.record(); record.gates[1].result = result; at.tag(record); }, new RegExp(`the required gate "Two" is ${result}$`)]),
]) test(`--verify refuses ${title}`, t => {
  const at = checkout(t);
  tag(at);
  assert.throws(at.verify, said);
});

// CI has nothing but the exit code to go by.
test('the command exits 0 for a record of the real gates and 1 for one that lacks a gate', t => {
  const at = checkout(t), gates = requiredGates(ROOT).map(({ name }) => ({ name, result: 'passed' }));
  const run = () => {
    const { status, stderr } = spawnSync(process.execPath, ['scripts/release.mjs', '--verify', 'v1.5.0'], { cwd: at.repo, encoding: 'utf8' });
    return { status, stderr };
  };
  at.tag({ ...at.record(), gates });
  assert.deepEqual(run(), { status: 0, stderr: '' });
  at.git('tag', '--delete', 'v1.5.0');
  at.tag({ ...at.record(), gates: gates.slice(0, -1) });
  assert.deepEqual(run(), { status: 1, stderr: 'The record of v1.5.0 does not hold:\n  the required gate "Real model job" is missing\n' });
});

test('the first gates are the steps of CI: each one but the install and the check of the tag', () => {
  const workflow = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8'), gates = ciGates(ROOT);
  assert.deepEqual(gates.map(gate => gate.name), ['Shell syntax', 'JavaScript syntax', 'Tests', 'Production dependency audit']);
  // A step written in a form that ciGates does not read would be missing from the release without a word.
  assert.equal(workflow.match(/\brun:/g).length, gates.length + 2);
  for (const { command } of gates) assert.doesNotMatch(command, /^[|>]/, 'ciGates reads a command that stands on one line');
  assert.equal(gates[3].folder, 'bridge-server');
});

test('the release documentation has a row for every gate and for no other', () => {
  const section = readFileSync(join(ROOT, 'docs/RELEASE_READINESS.md'), 'utf8').split(/^## /m).find(text => text.startsWith('Release Gates'));
  const table = title => [...section.split(`### ${title}\n`)[1].split('\n### ')[0].matchAll(/^\| \*\*(.+?)\*\* \|/gm)].map(([, name]) => name);
  assert.deepEqual(table('Required gates'), requiredGates(ROOT).map(gate => gate.name));
  assert.deepEqual(table('Optional gates'), optionalGates.map(gate => gate.name));
});
