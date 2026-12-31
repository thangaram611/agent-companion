// The model edits files, and an edit fails before others work. The lead must be told of the files that changed and of no
// other, and what failed must stay visible with the CLI's own reason.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { finalText, firstPrompt } from '../provider.mjs';

// The second line looks like a line of a patch that adds never.txt. No call ever writes that file.
const content = 'one\n*** Add File: never.txt\n';
const patch = (...files) => ['*** Begin Patch', ...files, '*** End Patch', ''].join('\n');
const add = file => `*** Add File: ${file}\n` + content.trimEnd().replace(/^/gm, '+');
const update = (file, from, to) => `*** Update File: ${file}\n@@\n-${from}\n+${to}`;
// Codex's default model and OpenCode's have no patch tool; Copilot's model here has no other.
const patches = { refusal: /Failed to find expected lines/,
  replace: (...change) => ({ name: 'apply_patch', args: patch(update(...change)) }), create: () => ({ name: 'apply_patch', args: patch(add('new.txt')) }) };
const editors = {
  claude: at => ({ refusal: /String to replace not found/,
    replace: (file, old_string, new_string) => ({ name: 'Edit', args: { file_path: at(file), old_string, new_string } }),
    create: () => ({ name: 'Write', args: { file_path: at('new.txt'), content } }) }),
  codex: () => patches,
  copilot: () => patches,
  opencode: at => ({ refusal: /Could not find oldString/,
    replace: (file, oldString, newString) => ({ name: 'edit', args: { path: at(file), oldString, newString } }),
    create: () => ({ name: 'write', args: { path: at('new.txt'), content } }) }),
  grok: at => ({ refusal: /string to replace was not found/,
    replace: (file, old_string, new_string) => ({ name: 'StrReplace', args: { path: at(file), old_string, new_string } }),
    create: () => ({ name: 'Write', args: { path: at('new.txt'), contents: content } }) }),
};

export default {
  tools: ['claude', 'codex', 'copilot', 'opencode', 'grok'],
  async play({ tool, env, repo, cwd, send, script, end, requests, signal }) {
    const model = { codex: 'gpt-5.5', copilot: env.COPILOT_MODEL, opencode: 'fixture/fixture' }[tool];
    const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' });
    for (const file of ['kept.txt', 'note.txt']) writeFileSync(join(cwd, file), 'alpha\n');
    git('add', '-A');
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'files');

    const editor = editors[tool](file => join(cwd, file)), { refusal, replace, create } = editor;
    // Codex also takes a patch from a shell command, and keeps other records of it than of its patch tool.
    const inShell = ({ args }) => ({ run: `apply_patch <<'END'\n${args}END` });
    const wrong = replace('kept.txt', 'missing text', 'x'), right = replace('note.txt', 'alpha', 'beta');
    const failing = [[{ call: wrong }, refusal]];
    if (tool === 'codex') failing.push([inShell(wrong), refusal]);
    // This patch stops partway: part.txt is written, kept.txt is no folder, and never.txt is not reached.
    const partway = editor === patches;
    if (partway) failing.push([{ call: { name: 'apply_patch', args: patch(add('part.txt'), add('kept.txt/under.txt'), add('never.txt')) } }, /under\.txt/]);
    script([...failing.map(([reply]) => reply), { call: create() }, tool === 'codex' ? inShell(right) : { call: right }, { text: finalText }]);

    const sent = await send({ task: firstPrompt, model });
    const { result: { meta: { work_summary: work } } } = await end(sent, { status: 'completed', text: finalText });

    const results = requests.filter(request => request.turn).slice(1).map(request => request.result);
    for (const [i, [, reason]] of failing.entries()) {
      assert.ok(reason.test(results[i]?.text) && results[i].error !== false, `the model was not told that its edit ${i + 1} failed: ` + JSON.stringify(results[i]));
    }
    const files = Object.fromEntries(readdirSync(cwd).filter(file => file !== '.git').map(file => [file, readFileSync(join(cwd, file), 'utf8')]));
    assert.deepEqual(files, { 'kept.txt': 'alpha\n', 'new.txt': content, 'note.txt': 'beta\n', ...(partway && { 'part.txt': content }) },
      'the files on disk are not what the model wrote: ' + JSON.stringify(files));

    // A CLI may name the work folder by its other name, /private/var/...
    const edits = work.edits?.map(({ path, change }) => `${change} ${path.split(cwd + '/').at(-1)}`);
    assert.deepEqual(edits, [...(partway ? ['add part.txt'] : []), 'add new.txt', 'update note.txt'],
      "the summary's edits are not the files that changed, each once: " + JSON.stringify(edits));
    git('add', '-A');
    const changed = work.worktree.files?.map(({ status, path }) => `${status}\t${path}\n`).join('');
    assert.equal(changed, git('diff', '--cached', '--name-status'), "the summary's worktree does not show the changes that Git sees: " + JSON.stringify(changed));

    // The summary has no list of failed calls. `agent-companion follow` prints the job as Claude's pane shows it.
    const { stdout } = await promisify(execFile)(process.execPath, [join(repo, 'bridge-server/ui/follow.mjs'), env.AGENT_COMPANION_HOME, sent.job_id], { env, signal });
    const items = stdout.trim().split('\n').flatMap(line => JSON.parse(line).items ?? []);
    const failed = items.filter(({ kind, status }) => kind === 'tool' && status === 'failed').map(({ output }) => output);
    assert.ok(failed.length === failing.length && failing.every(([, reason], i) => reason.test(failed[i])),
      `${failing.length} edits failed, and the job's transcript does not show each once as a failed call with its reason: ` + JSON.stringify(failed));
  },
};
