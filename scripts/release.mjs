#!/usr/bin/env node
// The one command that releases. It runs every required gate on the commit, in order, and only when all of them pass
// creates the annotated tag, with the record of the run as its message. It pushes nothing.
//
//   node scripts/release.mjs [--dry-run] [--manual "<optional gate>=<note>"]...
//   node scripts/release.mjs --verify <tag>      what CI runs on a pushed tag; it needs no CLI
//
// --dry-run runs the same gates and prints the record without a tag. It also runs on a changed work tree and on a
// version that has a tag. The record then says so. No dry run verifies.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdtempSync, openSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { probeCommand } from '../lib/command-probe.mjs';

const ROOT = join(import.meta.dirname, '..');

// What the record keeps of a gate's output: the number behind each word the pattern finds, or how often the word came.
const tally = pattern => output => {
  const found = {};
  for (const [, word, value = 1] of output.matchAll(pattern)) found[word] = (found[word] ?? 0) + Number(value);
  return found;
};

// CI's steps, read from its workflow, so that the list exists once. The install is no gate, because a checkout's
// packages can be a link into plugin data. Nor is a step with a condition: that one checks a pushed tag. A gate's
// command stands on one line.
export function ciGates(repo) {
  const [, ...steps] = readFileSync(join(repo, '.github/workflows/ci.yml'), 'utf8').split(/^ {6}- /m);
  return steps.map(step => {
    const key = name => new RegExp(`^(?: {8})?${name}: (.+)$`, 'm').exec(step)?.[1];
    return { name: key('name'), command: key('run'), folder: key('working-directory'), condition: key('if') };
  }).filter(({ command, condition }) => command && !condition && !command.startsWith('npm ci'))
    .map(({ condition, ...gate }) => ({ ...gate, read: gate.name === 'Tests' ? tally(/^ℹ (tests|pass|fail|skipped) (\d+)$/gm) : undefined }));
}

// `read` takes from the output what the record keeps. A gate that has one and prints nothing for it has not run.
export const requiredGates = repo => [
  ...ciGates(repo),
  { name: 'Codex package', command: 'node scripts/validate-codex-release.mjs' },
  { name: 'Claude plugin', command: 'claude plugin validate .' },
  { name: 'Pane tests', command: 'claude plugin test .', read: tally(/^\((pass|fail)\) /gm) },
  { name: 'Front door', command: 'node probes/smoke/front-door.mjs', read: output => Object.fromEntries(output.matchAll(/^(\S+) (.+): ready$/gm).map(([, id, version]) => [id, version])) },
  { name: 'Static pins', command: 'node probes/upgrade-check/run.mjs', read: tally(/^\S+ .+ (same|partial|changed|failed) \d+ms$/gm) },
  { name: 'Live pass', command: 'node probes/upgrade-check/run.mjs --live', read: tally(/^\S+ \S+ (pass|fail) \d+ms/gm) },
  { name: 'Undo proofs', command: 'node probes/upgrade-check/run.mjs --undo', read: tally(/^\S+ (red|fail) \d+ms/gm) },
  { name: 'Real model job', read: tally(/^\S+ job (completed): /gm),
    command: "node probes/smoke/front-door.mjs opencode 'Reply with exactly this one word and nothing else: quillofern' quillofern opencode/deepseek-v4.1-flash-free" },
];

// Done by hand, because they need a sign-in, money, a person at a terminal or another machine.
export const optionalGates = [
  { name: 'Setup', proves: 'setup.sh installs this commit on each host from a source checkout, and a rerun keeps the shared defaults' },
  { name: 'Claude install', proves: 'a Claude session on the installed plugin is identified as the lead by its hooks' },
  { name: 'Codex send', proves: 'onboarding with Codex as the default and one real job with a network step in its sandbox' },
  { name: 'OpenCode send', proves: 'onboarding with OpenCode as the default and one real job from a host' },
  { name: 'Copilot send', proves: 'onboarding with Copilot as the default, one real job with its usage, a cold follow-up and a steer' },
  { name: 'Codex smokes', proves: 'smoke.mjs and orphan.mjs: a signed-in Codex turn, and its cleanup after bridge loss' },
  { name: 'Claude smoke', proves: 'claude.mjs: a signed-in Claude job with usage, cost and a cold follow-up' },
  { name: 'Antigravity smoke', proves: 'acp-antigravity.mjs: seven signed-in jobs, which no scripted model can stand in for' },
  { name: 'Grok smoke', proves: 'acp-grok.mjs: signed-in Grok jobs with a cold memory, a background wake and a cancel' },
  { name: 'OpenCode threads', proves: 'a symlinked folder, a model changed on a follow-up, and two jobs at once of which one stops' },
  { name: 'Host wakes', proves: 'on each of the four hosts a real lead calls the bridge and is woken with the result' },
  { name: 'Host matrix', proves: 'two parents, siblings, every way to stop or lose a job and sleep, in the terminals and in Codex desktop' },
  { name: 'Linux', proves: 'the bridge runs jobs on Linux with the real CLIs' },
];

function git(repo, ...args) {
  const { ok, output } = probeCommand('git', ['-C', repo, ...args]);
  if (!ok) throw new Error(`git ${args.join(' ')}: ${output}`);
  return output;
}

function versionOf(repo) {
  const read = file => JSON.parse(readFileSync(join(repo, file), 'utf8'));
  const lock = read('bridge-server/package-lock.json');
  const fields = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.github/plugin/plugin.json', 'bridge-server/package.json']
    .map(file => [file, read(file).version]);
  fields.push(['bridge-server/package-lock.json', lock.version], ['bridge-server/package-lock.json, packages[""]', lock.packages[''].version]);
  if (new Set(fields.map(([, version]) => version)).size > 1) {
    throw new Error('The versions disagree:\n' + fields.map(([file, version]) => `  ${version} ${file}`).join('\n'));
  }
  return fields[0][1];
}

// Why this commit cannot get the tag now.
function obstacles(repo, tag, commit) {
  const changes = git(repo, 'status', '--porcelain', '--untracked-files'), head = git(repo, 'rev-parse', 'HEAD');
  return [
    changes && 'the work tree has changes:\n' + changes,
    head !== commit && `HEAD moved from ${commit} to ${head}`,
    git(repo, 'tag', '--list', tag) && `the tag ${tag} exists in this repository`,
    git(repo, 'ls-remote', '--tags', 'origin', 'refs/tags/' + tag) && `the tag ${tag} exists on origin`,
  ].filter(Boolean);
}

async function run({ command, folder = '.', read }, repo, log) {
  const began = performance.now(), out = openSync(log, 'w');
  // The gates use the Node that the record names, and this checkout.
  const { AGENT_COMPANION_REPO, ...env } = process.env;
  env.PATH = dirname(process.execPath) + delimiter + env.PATH;
  const child = spawn('bash', ['-ec', command], { cwd: join(repo, folder), env, stdio: ['ignore', out, out] });
  closeSync(out);
  const [code] = await once(child, 'close');
  const printed = read?.(readFileSync(log, 'utf8'));
  const passed = code === 0 && (!printed || Object.keys(printed).length > 0);
  return { result: passed ? 'passed' : 'failed', seconds: Math.round((performance.now() - began) / 1000), printed };
}

// One line per gate, so that `git show` on the tag stays readable.
const message = ({ gates, ...record }) => `Agent Companion v${record.version}: release record\n\n` +
  JSON.stringify(record, null, 2).replace(/\n}$/, () => ',\n  "gates": [\n' + gates.map(gate => '    ' + JSON.stringify(gate)).join(',\n') + '\n  ]\n}');

// `repo`, `required` and `print` are for the tests.
export async function release({ dryRun = false, manual = [], repo = ROOT, required = requiredGates(repo), print = console.log } = {}) {
  const notes = new Map(manual.map(text => /^([^=]+)=(.+)$/s.exec(text)?.slice(1) ?? [text]));
  const names = optionalGates.map(gate => gate.name);
  if ([...notes].some(([name, note]) => !note || !names.includes(name))) {
    throw new Error('--manual takes "<gate>=<note>", with one of these gates: ' + names.join(', '));
  }
  const version = versionOf(repo), tag = 'v' + version, commit = git(repo, 'rev-parse', 'HEAD');
  const problems = obstacles(repo, tag, commit);
  if (problems.length && !dryRun) throw new Error(`${tag} is not released, and no gate ran:\n${problems.join('\n')}`);

  const logs = mkdtempSync(join(tmpdir(), 'ac-release-')), gates = [];
  print(`${tag} on ${commit}. Each gate's output is in ${logs}`);
  for (const gate of required) {
    const { name } = gate, log = join(logs, name.replaceAll(' ', '-') + '.log');
    print(`${name}: running`);
    const { result, seconds, printed } = await run(gate, repo, log);
    print(`${name}: ${result} after ${seconds} s ${printed ? JSON.stringify(printed) : ''}`);
    if (result !== 'passed') throw new Error(`The gate "${name}" failed, so there is no tag and the later gates did not run. Its output: ${log}`);
    gates.push({ name, result, seconds, printed });
  }
  for (const { name } of optionalGates) gates.push({ name, result: notes.has(name) ? 'by hand' : 'not run', note: notes.get(name) });

  const text = message({
    version, commit, date: new Date().toISOString(), macos: probeCommand('sw_vers', ['-productVersion']).output, node: process.version,
    ...(dryRun && { dryRun, problems }), gates,
  });
  // The gates take most of an hour. Whoever changed the checkout meanwhile changed what they ran on.
  const late = dryRun ? [] : obstacles(repo, tag, commit);
  if (late.length) throw new Error(`Every gate passed, but there is no tag:\n${late.join('\n')}`);
  if (!dryRun) git(repo, 'tag', '--annotate', '--message', text, tag, commit);
  print(text);
  print('Not run:' + optionalGates.filter(({ name }) => !notes.has(name)).map(({ name, proves }) => `\n  ${name}: ${proves}`).join(''));
  print(dryRun ? 'A dry run: there is no tag.' : `The tag ${tag} is in this repository only. Next, by hand:
  1. Move main to this commit, push it and wait for CI.
  2. git push origin ${tag}, and wait for CI, which checks this record.
  3. Point the Homebrew formula at the tag and check it.
  4. Publish the GitHub release.
  5. Update the installed copy and send both front-door jobs through it.
How: docs/RELEASE_READINESS.md, "The order of a release"`);
}

// The required gates are those of this checkout, so an older tag is checked from its own commit, as CI does.
export function verify(tag, { repo = ROOT, required = requiredGates(repo), print = console.log } = {}) {
  const ref = 'refs/tags/' + tag;
  if (git(repo, 'cat-file', '-t', ref) !== 'tag') throw new Error(`${tag} is a lightweight tag, which holds no record`);
  const commit = git(repo, 'rev-parse', ref + '^{commit}');
  let record;
  try { record = JSON.parse(git(repo, 'for-each-ref', '--format=%(contents:body)', ref)); }
  catch { throw new Error(`${tag} has no release record in its message, so scripts/release.mjs did not create it`); }
  const wrong = [
    record.dryRun && 'it is the record of a dry run',
    record.commit !== commit && `it is for the commit ${record.commit}, and the tag is on ${commit}`,
    'v' + record.version !== tag && `it is for version ${record.version}`,
    ...required.map(({ name }) => [name, record.gates?.find(gate => gate.name === name)?.result ?? 'missing'])
      .map(([name, result]) => result !== 'passed' && `the required gate "${name}" is ${result}`),
  ].filter(Boolean);
  if (wrong.length) throw new Error(`The record of ${tag} does not hold:\n  ${wrong.join('\n  ')}`);
  print(`${tag}: all ${required.length} required gates passed on ${commit}`);
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, manual: { type: 'string', multiple: true }, verify: { type: 'string' } } });
    if (values.verify === undefined) await release({ dryRun: values['dry-run'], manual: values.manual });
    else verify(values.verify);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
