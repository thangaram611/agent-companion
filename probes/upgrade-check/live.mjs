// Hand-run only. Every scenario plays a lead against one real bridge and a scripted model.
//
// THE SCENARIO INTERFACE
//
// A scenario is one file, scenarios/<name>.mjs. It imports nothing from bridge-server/ or lib/; it may
// import the texts in ../provider.mjs and node: modules. The runner finds the file by itself.
//
//   export default { tools: ['claude', 'grok'], prepare(home) { ... }, async play(lead) { ... } };
//
// `tools` names the CLIs it applies to, out of claude, codex, copilot, opencode and grok. `play` runs once
// per CLI (three times under --accept), each time with a new home, model, bridge and inbox. Throwing fails it.
//
// `prepare` is optional. It runs before each `play`, when the home and the work folder are ready and nothing has been
// started. `home` is { tool, bin, env, root, cwd, url }, as described for `lead`. Every bridge of the run starts with
// `env`, so a change to it is how to slow or gate a program: a wrapper script as env.CODEX_BIN (<CLI>_BIN), or a
// folder with a `git` or `ps` of its own first in env.PATH. What it returns is not used. A wrapper must not wait for
// ever: one that still runs at the end fails the scenario. A wrapper of Codex passes `--version` on at once, because
// the bridge gives that call 5 s, and has an executable file codex-code-mode-host beside it, no link: a script that
// runs the one beside the real path of `bin`.
//
// `lead` has:
//
//   send({ task, ... })     companion_send. A new thread gets this CLI and the work folder. With `thread` it is a
//                           follow-up or an intervention and gets neither. model, effort, mode and title pass
//                           through. Resolves to the acknowledgement: { ok, status, thread, job_id, delivery, ... }.
//                           An intervention's job_id is the running job's: it starts no job and needs no ending.
//   wait({ job_id }), status({ job_id }), cancel({ job_id })
//                           companion_wait, companion_status and companion_cancel with exactly these arguments.
//                           Resolves to the answer's metadata. A finished job's wait or cancel also has the
//                           text the lead reads in `content`, and the details in `meta`.
//   read({ thread })        companion_read. Resolves to the page's text, or to the refusal's fields.
//   notice(job_id)          Waits until the bridge has told the lead about this job. Resolves to the notice's text.
//   prompt()                What the lead's next prompt brings it: runs the hook of `repo` for the lead's session, as
//                           Claude runs it. Resolves to the text, which has every job's end that the lead has not had
//                           from a hook, a wait or a cancel. Without one it is ''.
//   script(next)            Sets what the model does from now on, until the next script(). Without one it runs
//                           `echo fixture-ok` and then answers `fixture-done`. `next` is one of two:
//                           [reply, ...]      One reply for each of the turns' own requests, in order. A retry, a
//                                             subagent and a wake ask too, and each takes the next one. When none
//                                             is left, the call is refused with HTTP 400 and "the scenario
//                                             scripted no further reply". Other requests get the default answer.
//                           request => reply  Called with every request, as described under `requests`. Returning
//                                             nothing gives the default answer. What it throws fails the scenario.
//                           A reply is a mode of ../provider.mjs, or an object with one of:
//                             { text }        The model says this. Without a call it ends the turn.
//                             { call: { name, args } }
//                                             The model calls this tool, with `text` too if given, the text first.
//                                             `args` is an object, or a string that goes out as it is: the patch
//                                             for a custom tool (apply_patch of Codex and Copilot, exec of Codex's
//                                             newest models), or arguments that are not JSON. The name is not
//                                             checked: a tool the CLI does not have is the CLI's to refuse. With
//                                             `namespace` beside the name, a function call on the Responses wire
//                                             carries it: Codex's subagent tools have one.
//                             { run }         The model runs this command with whatever shell tool the CLI has, again
//                                             with `text` first if given. For more arguments (a background command)
//                                             use `call` with request.shell.
//                             { status, message, headers, body }
//                                             The call is refused with this HTTP status, in the wire's own error
//                                             shape, or with `body` (an object, or a string) as it is. Most CLIs
//                                             retry some of them. No header says whether to, unless `headers`
//                                             does: { 'x-should-retry': 'false' }.
//                             { hold: true }  The answer is opened and stays empty until the CLI goes away. (The
//                                             mode 'hold' sends one event and drops the connection after 20 s.)
//                           and with any of them, or alone for the default answer:
//                             { after }       A promise. The model is silent until it resolves. If it rejects, the
//                                             scenario fails.
//   requests                The requests the model has received, oldest first. Of each, only this is kept:
//                             turn            True for a turn's own request, which offers the model several tools.
//                                             Titles and the like offer none, or one (Grok's session_title).
//                             text            What users wrote since the model's last answer: the prompt, a steer,
//                                             a wake (Copilot sends a wake as a `result`), with what the CLI puts
//                                             around it. The last 2000 characters.
//                             result          The tool result that came since then, or null: { error, text }. `text`
//                                             is its first 2000 characters, as the CLI sends it. `error` is true or
//                                             false on Claude and null elsewhere, where only the text can tell.
//                                             A steer during a command brings both `result` and `text`.
//                             began           What users wrote before the model's first answer in this conversation,
//                                             the last 2000 characters. It stays the same in every later request, so
//                                             it tells a subagent's requests (its prompt) from the parent's.
//                             role            Who wrote the last message: user or tool. Claude sends results as user.
//                             shell           The name of the shell tool offered. Undefined when there is none, as on
//                                             Codex's newest models, which have exec: `run` is then refused.
//                             tools, model, path
//                                             The names of all tools offered, the model asked for, and the wire.
//                             call, output, replayed, backgroundResult
//                                             For the default answer and the modes: the shell tool it may call, that
//                                             the request brought `fixture-ok` back, that it holds the first prompt,
//                                             its answer and the follow-up, that it answers the mode's background call.
//   end(sent, { status, text, answer, notices })
//                           The standard ending. Every job the scenario starts must go through it once, before or
//                           after the job ends. `sent` is the acknowledgement of the send that started the job,
//                           `status` is completed, failed or cancelled, and `text` the exact answer (required for
//                           a completed job, optional otherwise). It waits for the notice, fetches the result and
//                           the status, applies the fixed rules and adds all four to the record. Resolves to
//                           { acknowledgement, notice, result, status }.
//                           Pass `answer` when a tool call already returned the job's end: what cancel() returned,
//                           a send that came back finished (it has `meta`), or a wait() that was open when the job
//                           ended. The bridge sends no notice of such a job, so end() expects none.
//                           A wait() called after the end is not covered: leave its answer out.
//                           One job at a time: a second one still running counts as left under the bridge.
//                           Pass `notices` for a job that lost its bridge, and for no other: how often the inbox
//                           hears of its end, 0 or 1 (see `lose`). Its cause must be bridge_loss. With 0, end() first
//                           waits until the end is saved. Until then the job's status is job_not_controlled.
//   lose(how, { orphans })  Ends this bridge and resolves when its process is gone. `how` is 'close' (its stdin
//                           closes, as when a host's session ends), 'SIGTERM' or 'SIGKILL'. Open calls are rejected
//                           with "bridge closed", later ones with "bridge stopped".
//                           After 'close' and 'SIGTERM' the cleanup watcher stops the job's CLI and saves the end,
//                           within about 3 s: `notices: 0`. Do not send on the thread before that.
//                           After 'SIGKILL' nobody stops the CLI. Under a silent model Claude and OpenCode live on.
//                           The kill never lands inside a record's write, which would leave the thread locked.
//                           The others leave within 3 s, but a helper can stay longer. If all are gone
//                           when the next bridge starts, that bridge saves the end: `notices: 0`. If not, the job
//                           stays job_not_controlled, and a send on its thread gets previous_job_unverified until
//                           one finds them gone. That send saves the end, tells the inbox (`notices: 1`) and
//                           starts its own job.
//                           When the inbox hears nothing, prompt() tells it: the next bridge makes the file
//                           runtime/news/live-lead in `root`, within about 1 s of the saved end. It is there until
//                           prompt(), a wait or a cancel has returned the end.
//                           `orphans: true` says that what a SIGKILL leaves running is left on purpose. The runner
//                           stops it after `play`, also when that throws. Whatever else is left fails the scenario
//                           and is not stopped.
//   reap()                  Stops now what `orphans: true` is about. Resolves when it is gone, to the command lines
//                           of what still ran.
//   bridge()                Starts one more bridge with the same environment, state, inbox and session: after `lose`
//                           the reconnected one, before it a second one beside the first. Resolves when it answers,
//                           which is after its startup check of saved jobs, to { send, wait, status, cancel, read,
//                           end, lose } of its own. Those of `lead` stay with the first bridge.
//                           `end` asks the bridge it belongs to, which must live. It need not be the one that ran
//                           the job: the rules are the same, and no living bridge may have a child left.
//                           The runner stops every bridge after `play`.
//   tool, bin, env, repo, root, cwd, url, signal
//                           The CLI's name, its real executable, the environment the bridge runs with, the checkout
//                           whose bridge runs, the throwaway root, the work folder (a Git repository with one
//                           commit), the scripted model's address without /v1, and a signal that aborts at the
//                           scenario's deadline (90 s) or on Ctrl-C.
//
// The fixed rules, for every job, whatever the expected file says: the named status and the exact answer; its
// processes gone, by its own evidence and by an outside ps, and no child of the bridge left; the bystander
// (a process that belongs to no job) alive; the lead told exactly once; and for a completed job usage above
// zero and a saved transcript with nothing unrecognized. A worktree snapshot that timed out fails the job too, because
// no expected file can match it. A job that lost its bridge has the evidence of the cleanup
// watcher or of the bridge that saved its end, `notices` in place of once, and no work summary, so no transcript
// rule. What ran under a lost bridge must be gone, also when the job's record does not name it. Then the record of
// all jobs, in the order they went through end(), must equal expected/<tool>/<scenario>.json outside the fields in
// `masks`.
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, promisify } from 'node:util';
import { HOSTS } from '../../lib/hosts/index.mjs';
import { startBridge } from '../smoke/bridge-client.mjs';
import { configureGrokFixture, scriptedProvider } from './provider.mjs';
import { canonical } from './surface.mjs';

const repo = resolve(process.env.AGENT_COMPANION_REPO || join(import.meta.dirname, '../..'));
const session = 'live-lead';

function configure(tool, env, url) {
  if (tool === 'grok') configureGrokFixture(env, url);
  if (tool === 'codex') {
    mkdirSync(env.CODEX_HOME, { recursive: true });
    // With plugins on, every start of Codex 0.180.0 asks github.com for its curated ones, and that git outlives a killed bridge.
    writeFileSync(join(env.CODEX_HOME, 'config.toml'),
      `model = "fixture"\nmodel_provider = "fixture"\n[features]\nplugins = false\n[model_providers.fixture]\nname = "Fixture"\nbase_url = "${url}/v1"\nwire_api = "responses"\n`);
  }
  if (tool === 'opencode') {
    mkdirSync(dirname(env.OPENCODE_DB), { recursive: true });
    const config = join(env.XDG_CONFIG_HOME, 'opencode');
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'opencode.json'), JSON.stringify({
      enabled_providers: ['fixture'], model: 'fixture/fixture', small_model: 'fixture/fixture',
      provider: { fixture: { npm: '@ai-sdk/openai-compatible', name: 'Fixture', options: { baseURL: url + '/v1', apiKey: 'fixture' },
        models: { fixture: { name: 'Fixture' } } } },
    }));
  }
}

// Asks ps itself: the bridge's own listing is what this checks. A zombie has already exited.
export async function processes() {
  const { stdout } = await promisify(execFile)('ps', ['-axo', 'pid=,ppid=,pgid=,lstart=,stat=,command='],
    { env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 16 * 1024 * 1024 });
  return stdout.split('\n').filter(Boolean).map(line => {
    const [, pid, ppid, pgid, born, stat, command] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(\S+)\s*(.*)$/.exec(line);
    return { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), born, stat, command };
  }).filter(row => !row.stat.startsWith('Z'));
}
const named = rows => rows.map(row => `${row.pid} ${row.command.slice(0, 120)}`).join(', ');

export function below(pid, table) {
  const children = table.filter(row => row.ppid === pid);
  return children.flatMap(row => [row, ...below(row.pid, table)]);
}

function saved(state, kind) {
  let files = [];
  try { files = readdirSync(join(state, kind)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return files.filter(file => file.endsWith('.json')).map(file => JSON.parse(readFileSync(join(state, kind, file), 'utf8')));
}
// The group each process of the job was in when the bridge last saw it.
function inGroups(job, table) {
  const groups = new Set([job.processes?.pgid, ...(job.processes?.processes ?? []).map(row => row.pgid)]);
  return table.filter(row => groups.has(row.pgid));
}

// Stands in for the socket of the lead's Claude session. Claude starts a turn for these two lines only.
export async function openInbox(path, token) {
  const notices = [];
  const server = createServer(socket => {
    let raw = '';
    socket.setEncoding('utf8').on('data', part => { raw += part; }).on('end', () => {
      let text = null;
      try {
        const [auth, message, ...rest] = raw.split('\n').filter(Boolean).map(line => JSON.parse(line));
        const { content } = message.message;
        if (isDeepStrictEqual([auth, message, rest], [{ type: 'auth', token }, { type: 'user', message: { role: 'user', content } }, []])) text = content;
      } catch { /* The count of notices at the end finds it. */ }
      notices.push({ raw, text });
    });
  });
  server.listen(path);
  await once(server, 'listening');
  // A follow-up's notice also quotes the job before it, as the place to read from.
  return { notices, about: id => notices.filter(notice => notice.text?.includes('job ' + id)), close: () => new Promise(done => server.close(done)) };
}

export async function startBystander(cwd) {
  const child = spawn('sleep', ['600'], { cwd, detached: true, stdio: 'ignore' });
  await once(child, 'spawn');
  return { pid: child.pid, async stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGKILL');
    await once(child, 'exit');
  } };
}

const codexStart = /\d{4}\/\d\d\/\d\d\/rollout-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-/;
// Every field that differs between two runs of the same code, and what stands in for it. A path starts at the
// list of jobs; * is any key. Nothing else is masked, and null stays null.
const masks = [
  // Ids get a number each, here and in every text that quotes them, so equal ids stay equal.
  ['*.*.thread', { id: 'thread' }],
  ['*.*.job_id', { id: 'job' }],
  ['*.status.transcript.session_id', { id: 'session' }],
  // The clock.
  ['*.status.started_at', '<time>'],
  ['*.status.terminal_at', '<time>'],
  ['*.status.last_native_activity', '<time>'],
  ['*.*.meta.stop_evidence.cleanup_ms', '<ms>'],
  // None when the CLI exits by itself before the first signal. The fixed rules check `gone` and `survivors`.
  ['*.*.meta.stop_evidence.signals', '<count>'],
  // Codex names a session's file after the moment it began.
  ['*.*.meta.work_summary.transcript.path', { cut: codexStart, as: '<date>/rollout-<time>-' }],
  ['*.status.transcript.path', { cut: codexStart, as: '<date>/rollout-<time>-' }],
  // The CLI's version, or OpenCode's last migration: an upgrade that changes nothing else stays green, as with the pins.
  ['*.*.meta.work_summary.transcript.version', '<version>'],
];
function visit(value, [key, ...rest], change) {
  if (!value || typeof value !== 'object') return;
  for (const name of key === '*' ? Object.keys(value) : [key]) {
    if (rest.length) visit(value[name], rest, change);
    else if (value[name] != null) value[name] = change(value[name]);
  }
}
export function mask(record, root, url) {
  // macOS has the root under two names, and Claude spells a folder with dashes. Claude also quotes the
  // model's address, with this run's port, in the text of a failed call.
  const roots = [realpathSync(root), root], count = {};
  const names = new Map([...roots, ...roots.map(path => path.replace(/[^a-zA-Z0-9]/g, '-'))].map(path => [path, '<root>']));
  names.set(new URL(url).host, '<model>');
  const each = (value, change) => {
    for (const [path, how] of masks) visit(value, path.split('.'), field => change(field, how));
    return value;
  };
  each(record, (field, { id }) => {
    if (id && !names.has(field)) names.set(field, `<${id} ${count[id] = (count[id] ?? 0) + 1}>`);
    return field;
  });
  const text = [...names].reduce((all, [value, name]) => all.replaceAll(value, name), JSON.stringify(record));
  return each(JSON.parse(text), (field, how) => how.id ? field : how.cut ? field.replace(how.cut, how.as) : how);
}

export function differences(expected, got, path = '') {
  if (isDeepStrictEqual(expected, got)) return [];
  if (expected && got && typeof expected === 'object' && typeof got === 'object' && Array.isArray(expected) === Array.isArray(got)) {
    return [...new Set([...Object.keys(expected), ...Object.keys(got)])].sort()
      .flatMap(key => differences(expected[key], got[key], path ? path + '.' + key : key));
  }
  return [`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`];
}

const tail = file => { try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-15); } catch { return []; } };

// What was under a bridge when it went and still lives. A job's record may lack a process that had just started.
const remains = (lost, table) => table.filter(row => lost.some(({ rows }) => rows.some(({ pid, born }) => pid === row.pid && born === row.born)));

// Stops what killed bridges left running with the scenario's word that this is meant, and what that has started since.
async function reap(lost, census, kill) {
  const stopped = new Map();
  for (const end = performance.now() + 5000; ; await delay(50)) {
    const table = await census(), alive = remains(lost.filter(({ orphans }) => orphans), table);
    if (!alive.length) return [...stopped.values()];
    if (performance.now() > end) throw new Error('could not stop ' + named(alive));
    for (const { pid, command } of alive.flatMap(row => [row, ...below(row.pid, table)])) {
      stopped.set(pid, command);
      try { kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
}

// A scenario that failed midway leaves its job to the bridge's cleanup watcher, so this waits for the end to be saved.
// Nobody saves the end of a job that was orphaned on purpose until a bridge looks at it again.
async function leftBehind(state, census, settleMs, lost) {
  const orphaned = job => lost.some(({ orphans, rows }) => orphans && rows.some(row => row.pid === job.processes?.pid));
  for (const end = performance.now() + settleMs; ; await delay(250)) {
    const results = saved(state, 'results'), table = await census(), jobs = saved(state, 'jobs');
    const alive = new Set([...remains(lost, table), ...jobs.flatMap(job => inGroups(job, table))]);
    const left = alive.size ? [named([...alive])] : jobs.filter(job => !(job.cleanup?.gone || orphaned(job)
      || results.some(result => result.jobId === job.jobId && result.stopEvidence?.gone))).map(job => 'no verified end of job ' + job.jobId);
    if (!left.length || performance.now() > end) return left;
  }
}

async function playOnce({ tool, scenario, inHome, signal, start = startBridge, census = processes, bystand = startBystander, kill = process.kill, deadlineMs = 90_000, settleMs = 15_000 }) {
  const requests = [], outcome = { notes: [], unverified: false };
  const fail = message => { outcome.failure = outcome.failure ? outcome.failure + '; ' + message : message; };
  let respond;
  // What a script throws, at once or in `after`, fails the scenario. The model then says nothing more.
  const broken = Promise.withResolvers();
  const model = scriptedProvider([], request => {
    requests.push(request);
    try {
      const reply = respond?.(request);
      return reply?.after ? { ...reply, after: reply.after.catch(error => { broken.reject(error); return new Promise(() => {}); }) } : reply;
    } catch (error) { broken.reject(error); return { hold: true }; }
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const url = 'http://127.0.0.1:' + model.address().port;
  try {
    await inHome(tool, url, async home => {
      const { root, cwd, bin } = home, state = join(root, 'state'), runtime = join(root, 'runtime'), stderr = join(root, 'bridge.stderr');
      const socket = join(root, 'inbox'), token = 'fixture', log = openSync(stderr, 'a');
      const env = { ...home.env, AGENT_COMPANION_HOST: 'claude', AGENT_COMPANION_HOME: state, AGENT_RUNTIME_DIR: runtime,
        CLAUDE_CODE_MESSAGING_SOCKET: socket, CLAUDE_CODE_MESSAGING_TOKEN: token };
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
      const ended = new Map(), record = [], bridges = [], lost = [];
      let inbox, bystander, missing = '';
      try {
        configure(tool, env, url);
        for (const args of [['init', '-q'], ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'fixture']]) {
          execFileSync('git', args, { cwd, env });
        }
        await scenario.prepare?.({ tool, bin, env, root, cwd, url });
        // What the lead's SessionStart hook saves.
        const registered = HOSTS.claude.sessionFile(env);
        mkdirSync(dirname(registered), { recursive: true, mode: 0o700 });
        writeFileSync(registered, JSON.stringify({ socket, session }));
        inbox = await openInbox(socket, token);
        bystander = await bystand(cwd);
        const { born } = (await census()).find(row => row.pid === bystander.pid);
        const notice = async id => {
          missing = ' and no notice of job ' + id;
          while (!inbox.about(id).length) await delay(20, undefined, { signal: deadline });
          missing = '';
          return inbox.about(id)[0].text;
        };
        const end = async (bridge, calls, sent, { status, text, answer, notices }) => {
          const { job_id } = sent, told = notices ?? (answer ? 0 : 1);
          if (!job_id) throw new Error('no job was started: ' + JSON.stringify(sent));
          const heard = told ? await notice(job_id) : null;
          if (!answer && !told) {
            missing = ' and no saved end of job ' + job_id;
            while ((await calls.status({ job_id })).status === 'job_not_controlled') await delay(100, undefined, { signal: deadline });
            missing = '';
          }
          const result = answer ?? await calls.wait({ job_id });
          const job = { acknowledgement: sent, notice: heard, result, status: await calls.status({ job_id }) };
          const table = await census(), children = (await Promise.all(bridges)).flatMap(({ pid }) => below(pid, table));
          // The helpers of every bridge (git, ps) are in the bridge's own group and end by themselves.
          const { pgid } = table.find(row => row.pid === bridge.pid), left = remains(lost, table).filter(row => row.pgid !== pgid);
          const alive = [...new Set([...inGroups(saved(state, 'jobs').find(row => row.jobId === job_id), table), ...left])];
          const { cause, stop_evidence: stopped, usage, work_summary: work } = result.meta ?? {};
          const broken = [
            [result.status === status && job.status.status === status, `status ${result.status} (${job.status.status} in companion_status), expected ${status}`],
            [result.content === text || status !== 'completed' && text === undefined, `answer ${JSON.stringify(result.content)}, expected ${JSON.stringify(text)}`],
            [(notices === undefined) === (cause !== 'bridge_loss'), `cause ${cause}: \`notices\` goes with a job whose bridge was lost, and with no other`],
            [stopped?.gone === true && stopped.survivors === 0, 'the bridge did not see the job stop: ' + JSON.stringify(stopped)],
            [!alive.length, "left in the job's process group: " + named(alive)],
            [!children.length, 'left under the bridge: ' + named(children)],
            [table.some(row => row.pid === bystander.pid && row.born === born), 'the bystander process is gone'],
            ...(status === 'completed' ? [
              [usage?.total_tokens > 0, 'no usage: ' + JSON.stringify(usage)],
              // Only the job's own bridge writes a work summary.
              [notices !== undefined || work?.transcript?.recognized === true && work.transcript.unrecognized === 0, 'transcript not recognized: ' + JSON.stringify(work?.transcript)],
            ] : []),
            [work?.worktree?.reason !== 'timeout', 'the worktree snapshot timed out after 5 s, so this result is not comparable: run the row again, and if it repeats on a quiet machine it is a defect'],
          ].filter(([ok]) => !ok).map(([, message]) => message);
          if (broken.length) throw new Error(broken.join('; '));
          ended.set(job_id, told);
          record.push(job);
          return job;
        };
        const connect = async () => {
          const starting = start(session, { env, repo, signal: deadline, stderr: log });
          bridges.push(starting);
          const bridge = await starting, call = action => args => bridge.tool('companion_' + action, { ...args, lead: { session } });
          const calls = { wait: call('wait'), status: call('status'), cancel: call('cancel'), read: call('read'),
            send: args => call('send')({ ...(!args.thread && { companion: tool, cwd }), ...args }),
            end: (sent, expected) => end(bridge, calls, sent, expected),
            async lose(how, { orphans = false } = {}) {
              // Only SIGKILL keeps a bridge from handing its job to the cleanup watcher.
              lost.push({ orphans: orphans && how === 'SIGKILL', rows: below(bridge.pid, await census()) });
              // A bridge killed inside a record's write leaves that thread's lock, and the thread answers RECORD_BUSY from
              // then on. That is another case than the one a scenario asks for, so the kill waits for the write's end.
              await bridge.lose(how, how === 'SIGKILL' ? () => existsSync(join(state, 'locks')) && readdirSync(join(state, 'locks')).length > 0 : undefined);
            } };
          return calls;
        };
        const lead = { ...await connect(), tool, bin, env, repo, root, cwd, url, signal: deadline, requests, notice, bridge: connect,
          reap: () => reap(lost, census, kill),
          async prompt() {
            const hook = promisify(execFile)('bash', [join(repo, 'hooks/hook.sh'), 'prompt'], { cwd, env, signal: deadline });
            hook.child.stdin.end(JSON.stringify({ session_id: session, hook_event_name: 'UserPromptSubmit', prompt: 'Go on.' }));
            const { stdout } = await hook;
            return stdout && JSON.parse(stdout).hookSpecificOutput.additionalContext;
          },
          script(next) {
            if (!Array.isArray(next)) { respond = next; return; }
            const replies = [...next];
            respond = request => request.turn ? replies.shift() ?? { status: 400, message: 'the scenario scripted no further reply' } : undefined;
          } };
        await Promise.race([once(deadline, 'abort').then(() => deadline.throwIfAborted()), broken.promise, scenario.play(lead)]);
        const skipped = saved(state, 'jobs').filter(job => !ended.has(job.jobId));
        if (skipped.length) throw new Error('no standard ending for job ' + skipped.map(job => job.jobId).join(', '));
      } catch (error) { fail(signal.aborted ? 'probe interrupted' : deadline.aborted ? `not finished after ${deadlineMs / 1000} s${missing}` : error.message); }
      finally {
        try {
          // One that never started has stopped itself.
          const started = (await Promise.allSettled(bridges)).flatMap(({ value }) => value ?? []);
          const stops = await Promise.allSettled(started.map(async bridge => {
            try { lost.push({ rows: below(bridge.pid, await census()) }); } finally { await bridge.stop(); }
          }));
          await reap(lost, census, kill);
          for (const { reason } of stops) if (reason) throw reason;
          const left = await leftBehind(state, census, settleMs, lost);
          if (left.length) throw new Error('process tree cleanup unverified: ' + left.join('; '));
        } catch (error) { outcome.unverified = true; fail(error.message); }
        await bystander?.stop();
        await delay(50); // The bridge has exited. What it sent last can still be waiting at the socket.
        await inbox?.close();
        closeSync(log);
      }
      // Only now is a second notice, or one that Claude could not read, sure to have arrived.
      for (const [id, told] of ended) if (inbox.about(id).length !== told) fail(`the lead got ${inbox.about(id).length} notices of job ${id}, expected ${told}`);
      const strange = inbox?.notices.filter(notice => ![...ended.keys()].some(id => inbox.about(id).includes(notice))) ?? [];
      if (!outcome.failure && strange.length) fail('sent to the lead, and no notice of a job: ' + JSON.stringify(strange.map(notice => notice.raw)));
      if (!outcome.failure) outcome.record = mask(record, root, url);
      outcome.notes = [...requests.slice(-10).map(request => 'model request ' + JSON.stringify(request).slice(0, 400)),
        ...tail(join(runtime, 'agent-bridge.log')), ...tail(stderr)];
    });
  } catch (error) { fail(error.message); }
  finally {
    model.closeAllConnections();
    await new Promise(done => model.close(done));
  }
  return outcome;
}

async function judge(play, file, accept) {
  const runs = [];
  for (let left = accept ? 3 : 1; left; left--) {
    const run = await play();
    if (run.failure) return run;
    runs.push(run);
  }
  const [{ record, notes }, ...others] = runs;
  if (accept) {
    const moved = [...new Set(others.flatMap(run => differences(record, run.record)))];
    if (moved.length) return { failure: 'the three runs differ, nothing written', notes: moved };
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, canonical(record) + '\n');
    return {};
  }
  if (!existsSync(file)) return { failure: 'no expected file: record it with --accept', notes };
  const changed = differences(JSON.parse(readFileSync(file, 'utf8')), record);
  return changed.length ? { failure: 'the result is not the expected one', notes: [...changed, ...notes] } : {};
}

async function load(only) {
  const dir = join(import.meta.dirname, 'scenarios'), names = readdirSync(dir).map(file => basename(file, '.mjs')).sort();
  return Object.fromEntries(await Promise.all(names.filter(name => !only || name === only)
    .map(async name => [name, (await import(join(dir, name + '.mjs'))).default])));
}

// `seams` are for the runner's own tests: start, census, bystand, kill, deadlineMs and settleMs of playOnce.
export async function runLive(selected, inHome, signal, { only, accept = false, print = console.log, scenarios, expected = join(import.meta.dirname, 'expected'), ...seams } = {}) {
  scenarios ??= await load(only);
  const due = selected.flatMap(tool => Object.keys(scenarios).filter(name => scenarios[name].tools.includes(tool)).map(name => ({ tool, name })));
  if (!due.length) throw new Error(`no scenario ${only ?? ''} for ${selected.join(', ')}`);
  const unverified = new Set();
  let failed = false;
  for (const { tool, name } of due) {
    const began = performance.now();
    const { failure, notes = [], ...run } = signal.aborted ? { failure: 'probe interrupted' }
      : unverified.has(tool) ? { failure: 'previous cleanup unverified' }
      : await judge(() => playOnce({ tool, scenario: scenarios[name], inHome, signal, ...seams }), join(expected, tool, name + '.json'), accept);
    if (run.unverified) unverified.add(tool);
    print(`${tool} ${name} ${failure ? 'fail' : 'pass'} ${Math.round(performance.now() - began)}ms${failure ? ' ' + failure : accept ? ' accepted' : ''}`);
    if (failure) for (const note of notes) print('  ' + note);
    failed ||= Boolean(failure);
  }
  return Number(failed);
}
