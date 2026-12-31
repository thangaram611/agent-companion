// Shows that each live scenario can fail: undoes a fix in a throwaway copy of this checkout, as it is on disk, and
// requires the scenario to go red against the bridge of that copy, for the reason that the undo file names.
//
// An undo file is undo/<name>.patch: four lines that `git apply` skips, then a diff of product code.
//
//   scenario: interrupt
//   tools: claude codex
//   expect: the lead got 1 notices of job
//   undoes: 9c255ec. A lead that cancelled a job was told of its end twice.
//
// Every CLI in `tools` must go red. `expect` is part of the red row's reason, or of a difference under that row.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

function readUndo(dir, name) {
  const file = join(dir, name + '.patch'), text = readFileSync(file, 'utf8');
  const [scenario, tools, expect] = ['scenario', 'tools', 'expect', 'undoes'].map(key => {
    const value = new RegExp(`^${key}: (.+)$`, 'm').exec(text)?.[1];
    if (!value) throw new Error(`${file} has no line "${key}: ..."`);
    return value;
  });
  return { name, file, scenario, tools: tools.split(' '), expect };
}

function copyCheckout(repo, copy) {
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: repo, encoding: 'utf8' });
  // Git still lists a tracked file that was deleted.
  for (const file of files.split('\0').filter(file => file && existsSync(join(repo, file)))) cpSync(join(repo, file), join(copy, file));
  symlinkSync(realpathSync(join(repo, 'bridge-server/node_modules')), join(copy, 'bridge-server/node_modules'));
}

function livePass({ scenario, tools, copy, signal }) {
  return new Promise(done => {
    // An abort sends SIGTERM. The pass then stops its bridge and reports its end like any other.
    const child = spawn(process.execPath, [join(import.meta.dirname, 'run.mjs'), '--live', ...tools, '--only', scenario],
      { env: { ...process.env, AGENT_COMPANION_REPO: copy }, stdio: ['ignore', 'pipe', 'pipe'], signal });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', part => { output += part; });
    child.on('error', () => {});
    child.on('close', code => done({ code, output }));
  });
}

// What is wrong with this end of the live pass, or undefined when every CLI went red as expected.
function wrong({ scenario, tools, expect }, { code, output }) {
  const rows = output.split(/^(?=\S+ \S+ (?:pass|fail) \d+ms)/m);
  const found = tools.map(tool => rows.find(row => row.startsWith(`${tool} ${scenario} `)));
  const green = tools.filter((tool, i) => found[i]?.startsWith(`${tool} ${scenario} pass`));
  if (found.includes(undefined) || code !== Number(green.length < tools.length)) return `the run broke, exit ${code}`;
  if (green.length) return `the scenario passed on ${green.join(', ')}: it does not notice what was undone`;
  // The reason ends at the first line under the row that is not a difference: the model's requests and the logs follow.
  if (!found.every(row => row.split(/\n  (?!\d+[.:])/)[0].includes(expect))) return `the scenario failed for another reason than "${expect}"`;
}

// `repo` and `live` are for the tests.
export async function runUndo(names, signal, { repo = join(import.meta.dirname, '../..'), live = livePass, print = console.log } = {}) {
  const probes = join(repo, 'probes/upgrade-check'), dir = join(probes, 'undo');
  const undos = (names.length ? names : readdirSync(dir).map(file => basename(file, '.patch')).sort()).map(name => readUndo(dir, name));
  const unproven = names.length ? [] : readdirSync(join(probes, 'scenarios')).map(file => basename(file, '.mjs'))
    .filter(scenario => !undos.some(undo => undo.scenario === scenario));
  for (const scenario of unproven) print(`${scenario} fail no undo file names this scenario, so nothing shows that it can fail`);
  let failed = unproven.length > 0;
  for (const undo of undos) {
    if (signal.aborted) break;
    const { name, file, scenario, tools, expect } = undo, began = performance.now();
    let copy, failure, notes = '';
    try {
      copy = mkdtempSync(join(tmpdir(), 'ac-undo-'));
      copyCheckout(repo, copy);
      const applied = spawnSync('git', ['apply', file], { cwd: copy, encoding: 'utf8' });
      if (applied.status !== 0) {
        failure = 'the patch no longer applies: the code it undoes has changed, so refresh the patch and prove it again';
        notes = applied.stderr;
      } else {
        const end = await live({ scenario, tools, copy, signal });
        failure = signal.aborted ? 'interrupted' : wrong(undo, end);
        notes = end.output;
      }
    } catch (error) { failure = 'the run broke: ' + error.message; }
    finally { if (copy) rmSync(copy, { recursive: true, force: true }); }
    print(`${name} ${failure ? 'fail' : 'red'} ${Math.round(performance.now() - began)}ms ${failure ?? `${scenario} on ${tools.join(', ')}: ${expect}`}`);
    if (failure) for (const line of notes.split('\n').filter(Boolean)) print('  ' + line);
    failed ||= Boolean(failure);
  }
  return Number(failed || signal.aborted);
}
