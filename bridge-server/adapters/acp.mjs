import { accessSync, constants, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { AcpConnection } from './acp-protocol.mjs';
import { appendProviderError } from '../provider-error.mjs';
import { systemClock, bounded } from '../controller/clock.mjs';
import { sumUsage } from '../../lib/usage.mjs';
import { getCompanionById } from '../../lib/companion-registry.mjs';
import { companionReady } from '../../lib/companion-diagnostics.mjs';
import { isModelAllowedFor } from '../../lib/state.mjs';

const PROTOCOL_MS = 10_000;
const failure = (code, cause) => Object.assign(new Error(code, { cause }), { code });
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const modelOption = (options) => options?.find(option => option.id === 'model');
const optionValues = (option) => (option?.options ?? []).flatMap(entry => entry.options ?? [entry]).map(entry => entry.value);
const reportedModel = (result) => modelOption(result?.configOptions)?.currentValue
  ?? result?.models?.currentModelId;
const thoughtLevel = (options) => options?.find(option => option.category === 'thought_level');
const readFile = (path) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
// The companion's own error line is the text only when the turn has no answer.
const answerText = ({ messageChunks, errorNotice = '' }) => messageChunks.join('') || errorNotice;
// A reason can span lines (Grok's 401 does). The detail is one bounded line, like the answer text.
const refused = (acp, err) => {
  const { reason = err.message, ...counters } = acp.promptError?.(err.data) ?? {};
  const detail = appendProviderError('', reason);
  return { outcome: 'failed', detail, error: detail, ...counters };
};
const logWarning = (level, ...args) => { if (['WARN', 'ERROR', 'FATAL'].includes(level)) console.error('[acp]', ...args); };

function binaryFor(descriptor, env) {
  if (env[descriptor.binaryEnv]) return env[descriptor.binaryEnv];
  for (const name of descriptor.binaryNames) {
    const candidates = isAbsolute(name) ? [name] : (env.PATH || '').split(delimiter).map((dir) => resolve(dir, name));
    for (const candidate of candidates) {
      try { accessSync(candidate, constants.X_OK); if (statSync(candidate).isFile()) return candidate; } catch {}
    }
  }
  throw failure('runtime_unavailable');
}

// The prompt has ended with open work. Poll native-only state even on a silent
// wire. Silence alone never ends the turn: the agent may be retrying upstream
// before its reply. The turn ends on evidence that the reply is over.
function waitForFollowOn(clock, hasOpenWork, replyOver, settleMs) {
  const done = deferred();
  let emptySince, lastUpdate, lastKind, receivedUsage = false;
  let timer = clock.setTimeout(check, 2000);
  function check(params) {
    const now = clock.monotonic();
    let wait = 2000;
    const kind = params?.update?.sessionUpdate;
    if (params) { lastUpdate = now; lastKind = kind; }
    if (hasOpenWork()) {
      emptySince = null;
      receivedUsage = false;
    } else if (replyOver()) {
      done.resolve('completed');
      return;
    } else {
      emptySince ??= now;
      // A model call that starts any tool is called again with its result,
      // so only usage with no tool after it ends the reply.
      if (kind === 'usage_update') receivedUsage = true;
      else if (kind === 'tool_call') receivedUsage = false;
      // A reply that failed upstream ends as text with no usage update.
      const quiet = receivedUsage ? 3000 : lastKind === 'agent_message_chunk' && lastUpdate >= emptySince ? 120_000 : null;
      if (settleMs !== undefined) wait = Math.min(wait, emptySince + settleMs - now);
      else if (quiet !== null) wait = Math.min(wait, lastUpdate + quiet - now);
      if (wait <= 0) { done.resolve('completed'); return; }
    }
    clock.clearTimeout(timer);
    timer = clock.setTimeout(check, wait);
  }
  if (settleMs !== undefined) check();
  return { ...done, check, promise: done.promise.finally(() => clock.clearTimeout(timer)) };
}

// The adapter handles ACP messages. The controller owns deadlines and process lifetime.
class ProtocolConnection extends AcpConnection {
  constructor(descriptor, env, log, activity) {
    super({ ...descriptor, acp: { ...descriptor.acp, permission: () => descriptor.acp.permission(env) } });
    this.log = log;
    this.activity = activity;
    this.work = descriptor.acp.backgroundWork?.();
  }
  _sendRequest(method, params) {
    if (!this.isAlive()) return Promise.reject(failure('ProviderLost'));
    const id = ++this.requestId;
    if (method === 'session/load') this.parentId = params.sessionId;
    if (method === 'session/load' && this.descriptor.acp.loadRequiresReplay) this.awaitingReplayFor = params.sessionId;
    return new Promise((resolve, reject) => {
      this.pendingRequests.set(id, { receiptOnly: method === this.descriptor.acp.receiptMethod, reject, resolve: (result) => {
        // Check at the response frame. A later update in the same stdout chunk is not replay.
        if (method === 'session/load' && this.awaitingReplayFor === params.sessionId) {
          return reject(new Error("The companion's saved session does not hold this thread's first task, so a follow-up would run without it. Start a new thread and include the context."));
        }
        if (['session/new', 'session/load'].includes(method)) {
          if (method === 'session/new') this.parentId = result?.sessionId;
          this.configOptions = result?.configOptions;
          this.effectiveModel = reportedModel(result);
          this.effectiveEffort = thoughtLevel(this.configOptions)?.currentValue;
        }
        // Later frames from this same read can already finish or start a tool.
        if (method === 'session/prompt') this.sessionCollectors.get(params.sessionId)?.onPromptResponse(id, result);
        resolve(result);
      } });
      const fail = (err) => { if (err) { this.pendingRequests.delete(id); reject(err); } };
      try { this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', fail); }
      catch (err) { fail(err); }
    });
  }
  _onNotification(msg) {
    super._onNotification(msg);
    if (msg.method === 'session/update') {
      // Only the user's message shows that the task was saved. Without one, Copilot still
      // replays the title, and a saved error as agent text (1.0.129, 2026-12-23).
      if (msg.params?.sessionId === this.awaitingReplayFor && msg.params.update?.sessionUpdate === 'user_message_chunk') this.awaitingReplayFor = null;
      this.work?.notify(msg);
      this.activity(msg.params);
    } else if (this.work && msg.params?.sessionId === this.parentId && this.work.notify(msg, () => {
      // A wake answers in the same job. Keep it apart from the answer before it.
      const collector = this.sessionCollectors.get(this.parentId);
      if (collector?.events.messageChunks.length) collector._messageNeedsBreak = true;
    })) {
      this.activity(msg.params);
    }
  }
  _onAgentRequest(msg) {
    super._onAgentRequest(msg);
    if (msg.method === 'session/request_permission') this.activity(msg.params);
  }
  async _applySessionModel(sessionId) {
    const model = this.model;
    let returnedOption;
    if (model && this.descriptor.acp.setModel) try {
      const [method, params] = this.descriptor.acp.setModel({ sessionId, model });
      const result = await this._sendRequest(method, params);
      returnedOption = modelOption(result?.configOptions);
      if (returnedOption?.currentValue !== model) throw failure('ModelSelectionMismatch');
      this.effectiveModel = model;
      this.configOptions = result.configOptions;
      this.effectiveEffort = thoughtLevel(this.configOptions)?.currentValue;
    } catch (err) {
      if (err.code === -32000) throw err; // Authentication is classified by openHistory.
      if (err.code === 'ModelSelectionMismatch' || typeof err.code === 'number') {
        const values = optionValues(returnedOption?.options?.length ? returnedOption : modelOption(this.configOptions));
        if (!values.length) throw failure('MODEL_NOT_ALLOWED', err);
        const reason = values.includes(model) ? 'was not applied by the session' : "is not one of this session's models";
        throw Object.assign(new Error(`model "${model}" ${reason}. Use one of: ${values.join(', ')}, or omit it to inherit configuration.`, { cause: err }), { code: 'MODEL_NOT_ALLOWED' });
      }
      throw err; // Transport errors become HistoryUnavailable in openHistory.
    }
    const option = this._validateThoughtLevel();
    if (option && this.effort !== undefined) {
      let result;
      try {
        result = await this._sendRequest('session/set_config_option', { sessionId, configId: option.id, value: this.effort });
      } catch (err) {
        if (err.code === -32602) throw failure('EFFORT_NOT_ALLOWED', err);
        throw err;
      }
      const confirmed = result?.configOptions?.find(entry => entry.id === option.id)?.currentValue;
      if (confirmed !== this.effort) throw Object.assign(new Error(`Companion did not confirm effort "${this.effort}" (reported ${JSON.stringify(confirmed) ?? 'nothing'}). Omit effort to inherit configuration.`), { code: 'CAPABILITY_UNAVAILABLE' });
      this.configOptions = result.configOptions;
      this.effectiveEffort = confirmed;
    }
  }
  _validateThoughtLevel() {
    const option = thoughtLevel(this.configOptions);
    if (this.effort !== undefined) {
      if (option) {
        const levels = optionValues(option);
        if (!levels.includes(this.effort)) throw Object.assign(new Error(`effort "${this.effort}" is not valid for this session's model. Use one of: ${levels.join(', ')}, or omit it to inherit configuration.`), { code: 'EFFORT_NOT_ALLOWED' });
      } else {
        throw Object.assign(new Error('Companion advertises no thought_level option. Omit effort to inherit configuration.'), { code: 'CAPABILITY_UNAVAILABLE' });
      }
    }
    return option;
  }
  // initialize() calls kill() on version mismatch. Fail protocol requests;
  // only ProcessSupervisor may signal the owned process.
  kill() {
    this.dead = true;
    this._failAll('ACP transport closed');
  }
}

export class AcpAdapter {
  constructor(descriptor, { env = process.env, log = logWarning, clock = systemClock } = {}) {
    if (!descriptor?.acp) throw new Error('AcpAdapter needs an ACP descriptor');
    this.descriptor = descriptor;
    this.env = env;
    this.log = log;
    this.clock = clock;
    this.denied = []; // Every request the bridge refused in this job.
    const loadsHistory = descriptor.acp.loadSession === true;
    this.capabilities = { followUp: loadsHistory, modelSelection: descriptor.capabilities.modelSelection === true, loadsHistory,
      interventions: descriptor.capabilities.interventions };
  }
  async start({ cwd, env = this.env, model, effort, supervisor }) {
    this.cwd = cwd;
    this.env = env;
    const acp = this.descriptor.acp;
    this.connection = new ProtocolConnection(this.descriptor, env, this.log, (params) => this._activity(params));
    const conn = this.connection;
    conn.model = model;
    conn.effort = effort;
    this.paths = {};
    try {
      // Copilot's legacy usage fallback gets a job-private exporter;
      // no shared provider files, rotation, leases or durable adapter state.
      if (acp.rotate?.includes('otelTraces')) {
        this.telemetryDir = mkdtempSync(join(tmpdir(), 'acp-usage-'));
        this.paths.otelTraces = join(this.telemetryDir, 'traces.jsonl');
      }
      const child = conn.child = await supervisor.spawn([binaryFor(this.descriptor, env), ...acp.args({ model: conn.model, effort, env })], {
        cwd, env: { ...env, ...acp.env({ env, paths: this.paths }) }, stdio: ['pipe', 'pipe', 'pipe'],
      });
      const lost = () => conn.kill();
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => conn._onStdoutData(chunk));
      child.stdout.on('end', lost);
      child.stdout.on('error', lost);
      child.stdin.on('error', lost);
      child.stderr.resume();
      child.on('error', lost);
      child.on('close', lost);
      if (this.closed || child.exitCode !== null || child.signalCode !== null) {
        child.stdin.end();
        throw failure('runtime_unavailable');
      }
      const { _meta } = await conn.initialize();
      // A version without the request cannot steer: a second prompt cancels the turn.
      if (acp.steeringMethod && _meta?.steering?.supported !== true) {
        this.capabilities.interventions = { ...this.capabilities.interventions, steer: false };
      }
      return { runtime: child };
    } catch (err) {
      throw failure(err.code === 'ACP_PROTOCOL_MISMATCH' ? err.code : 'runtime_unavailable', err);
    }
  }
  async openHistory({ historyId, model, effort }) {
    const conn = this.connection;
    if (model !== undefined) conn.model = model;
    conn.effort = effort;
    try {
      if (historyId != null) {
        if (!this.capabilities.loadsHistory || !conn.agentCapabilities?.loadSession) throw failure('HistoryUnavailable');
        await conn.loadSession(historyId, this.cwd);
        this.sessionId = historyId;
      } else {
        this.sessionId = await conn.createSession(this.cwd);
        if (!this.sessionId) throw failure('HistoryUnavailable');
      }
      return { historyId: this.sessionId, effectiveModel: conn.effectiveModel, effectiveEffort: conn.effectiveEffort };
    } catch (err) {
      if (err.code === -32000) {
        // The native message plus the descriptor's sign-in steps is the whole explanation.
        const native = (err.message || 'Authentication required').replace(/\.?\s*$/, '.');
        throw Object.assign(new Error([native, ...this.descriptor.auth.nextSteps].join(' ')), { code: 'AUTH_REQUIRED' });
      }
      throw ['MODEL_NOT_ALLOWED', 'EFFORT_NOT_ALLOWED', 'CAPABILITY_UNAVAILABLE'].includes(err.code) ? err : failure('HistoryUnavailable', err);
    }
  }
  deliver({ text }) {
    // Descriptors opt into another prompt after the previous response, on this
    // same live connection. The controller decides whether to continue.
    if (this.turn && (!this.turn.finished || !this.capabilities.interventions.queue)) return Promise.reject(failure('DeliveryUnknown'));
    const conn = this.connection;
    this.progress = null;
    const events = { messageChunks: [], thoughtChunks: [], toolCalls: [], plans: [] };
    const acp = this.descriptor.acp;
    const subagents = () => acp.subagents?.(this.sessionId, this.env) ?? conn.work?.uncounted ?? [], earlier = subagents(), denied = [];
    const turn = this.turn = { done: deferred(), events, wakes: [], sinceMs: Date.now(), finished: false, pending: 0, sawBackground: conn.work?.background };
    const hasOpenWork = () => conn.work?.open || acp.hasOpenWork?.({ toolCalls: events.toolCalls, sessionId: this.sessionId, env: this.env,
      earlier, denied, promptDenied: turn.promptDenied });
    conn.sessionCollectors.set(this.sessionId, {
      events,
      onEvent: event => {
        if (event.decision !== 'reject') return;
        this.denied.push(event);
        denied.push({ toolCallId: event.toolCallId, children: subagents() });
        turn.promptDenied.push(event.toolCallId);
        // No answer follows a denied call, so nothing later would end a wait it leaves empty.
        if (!hasOpenWork()) turn.followOn?.resolve('completed');
      },
      reject: err => turn.followOn?.reject(failure('ProviderLost', err)),
      onPromptResponse: (id, result) => {
        if (id !== turn.promptId || result?.stopReason !== 'end_turn') return;
        if (hasOpenWork() || turn.sawBackground) {
          turn.extended = true;
          const replyOver = () => acp.replyOver?.(turn.promptDenied);
          turn.followOn = waitForFollowOn(this.clock, hasOpenWork, replyOver, acp.settleMs);
          if (turn.cancelRequested) turn.followOn.resolve('interrupted');
        }
      },
    });
    turn.terminal = turn.done.promise.then(({ outcome, ...detail }) => {
      const { usage } = turn;
      // A prompt's counters leave out the tokens of these subagents.
      if (usage && (turn.extended && !turn.wakesCounted || subagents().some(id => !earlier.includes(id)))) usage.partial = true;
      return { outcome, text: answerText(events), usage, ...detail, denied: this.denied,
        nativeRefs: { sessionId: this.sessionId, promptRequestId: turn.promptId },
        cause: outcome === 'completed' ? 'native_complete' : 'companion_error' };
    }).finally(() => { turn.finished = true; conn.sessionCollectors.delete(this.sessionId); });
    // Observation attaches after acceptance; transport loss can race that gap.
    turn.terminal.catch(() => {});
    return this._prompt(turn, text);
  }
  // The controller sets no deadline on a steer, so each kind carries its own.
  async steer({ text, id }) {
    if (this.descriptor.acp.steeringMethod) return this._requestSteer({ text, id });
    const turn = this.turn;
    if (!turn || turn.finished || turn.outcome) throw Object.assign(failure('TurnEnded'), { notTaken: true });
    turn.followOn?.resolve();
    turn.followOn = null;
    const accepted = this._prompt(turn, text);
    await this._steered(id, accepted, () => 'joined');
    return { accepted: true, confirmed: true, nativeTurnId: null };
  }
  // The running prompt still gives the one answer. `injected` means the message is in that
  // turn, not that the model read it: a stop can still cut it off.
  async _requestSteer({ text, id }) {
    const asked = this.connection._sendRequest(this.descriptor.acp.steeringMethod, { sessionId: this.sessionId, prompt: [{ type: 'text', text }] });
    // The lead was told that delivery is unknown, so a late `promptRequired` does not send it again.
    const result = await this._steered(id, asked, late => ({ injected: 'joined', promptRequired: 'not_delivered' })[late?.outcome]);
    if (result?.outcome === 'promptRequired') return { nextPrompt: true };
    if (result?.outcome !== 'injected') throw failure('DeliveryUnknown');
    return { accepted: true, confirmed: false, nativeTurnId: null };
  }
  // Without an acknowledgement in time the companion may still have the message. A late one settles it.
  async _steered(id, acknowledged, lateState) {
    const turn = this.turn;
    try { return await bounded(this.clock, () => acknowledged, PROTOCOL_MS, 'DeliveryUnknown'); }
    catch (err) {
      acknowledged.then(late => {
        const state = lateState(late);
        if (state && this.turn === turn && !turn.finished) this.onInput?.({ id, state, nativeTurnId: null });
      }, () => {});
      throw failure('DeliveryUnknown', err);
    }
  }
  _prompt(turn, text) {
    const conn = this.connection, acp = this.descriptor.acp, sessionId = this.sessionId;
    const accepted = deferred();
    turn.pending++;
    turn.promptDenied = []; // A steer starts another reply, which an earlier denial did not end.
    const response = conn._sendRequest('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    const promptId = turn.promptId = conn.requestId;
    const acknowledge = () => accepted.resolve({
      acknowledged: true, nativeTurnId: null, nativeRefs: { promptRequestId: promptId },
    });
    // Setup and earlier work can still send updates after the prompt is written, so no update
    // shows that it was read. The answer to this request does, and so does the prompt's own.
    conn._sendRequest(acp.receiptMethod, { sessionId })
      .then(acknowledge, err => accepted.reject(failure('DeliveryUnknown', err)));
    response.then(async result => {
      acknowledge();
      const usage = acp.usage({ result, earlier: conn.counted, sessionId, sinceMs: turn.sinceMs, paths: this.paths, readFile });
      if (result?.usage) conn.counted = result.usage;
      turn.usage = turn.usage ? sumUsage([turn.usage, usage]) : usage;
      if (turn.promptId !== promptId) return;
      const outcome = turn.followOn ? await turn.followOn.promise
        : result?.stopReason === 'end_turn' ? 'completed' : result?.stopReason === 'cancelled' ? 'interrupted' : 'failed';
      if (turn.promptId === promptId) turn.outcome = outcome;
    }, err => {
      if (conn.dead || !conn.isAlive()) {
        accepted.reject(failure('DeliveryUnknown', err));
        throw failure('ProviderLost', err);
      }
      acknowledge(); // A refusal is the prompt's own answer too: the CLI read it.
      if (turn.promptId === promptId) turn.done.resolve(refused(acp, err));
    }).then(() => {
      // A superseded prompt can answer last. Drain its usage before publishing the newest outcome.
      if (--turn.pending > 0 || !turn.outcome) return;
      if (acp.wakeUsage) {
        // An interrupted wake reports only after the turn has ended.
        const spent = [turn.usage, ...turn.wakes.map(update => acp.wakeUsage(update, turn.usage?.model))];
        turn.usage = sumUsage(spent);
        turn.wakesCounted = turn.outcome !== 'interrupted' && spent.every(Boolean);
      }
      if (turn.outcome !== 'completed' || !turn.wakeError) return turn.done.resolve({ outcome: turn.outcome });
      const failed = refused(acp, turn.wakeError);
      turn.done.resolve({ ...failed, usage: turn.usage, unsavedError: { type: turn.wakeError.message, message: failed.detail } });
    }, turn.done.reject);
    return accepted.promise;
  }
  _activity(params) {
    const turn = this.turn;
    if (!turn || turn.finished || params?.sessionId !== this.sessionId) return;
    if (this.connection.work?.background) turn.sawBackground = true;
    // Follow-on work has no prompt answer to refuse. The last wake to end decides.
    const wakeError = turn.followOn ? this.descriptor.acp.wakeError?.(params.update) : undefined;
    if (wakeError !== undefined) { turn.wakeError = wakeError; turn.wakes.push(params.update); }
    turn.followOn?.check(params);
    // A title or usage can follow a retry, so only the model's own work shows that it is over.
    const retry = this.descriptor.acp.retry?.(params.update);
    if (retry !== undefined) turn.retry = retry;
    else if (['agent_message_chunk', 'agent_thought_chunk', 'tool_call'].includes(params.update?.sessionUpdate)) turn.retry = null;
    const active = turn.events.toolCalls.findLast((tool) => !['completed', 'failed', 'cancelled'].includes(tool.status));
    this.progress = { lastActivityAt: Date.now(), activeCommand: active ? active.input?.command || active.name : this.connection.work?.activeCommand ?? null,
      retry: turn.retry ?? null, partialText: answerText(turn.events) };
    this.onProgress?.(this.progress);
  }
  observe({ onProgress, onInput }) {
    this.onProgress = onProgress;
    this.onInput = onInput;
    if (this.progress) onProgress(this.progress);
    return this.turn.terminal;
  }
  async interrupt() {
    if (!this.turn || this.turn.finished) return;
    if (!this.connection.cancelSession(this.sessionId)) throw failure('ProviderLost');
    // A follow-on has no outstanding prompt to answer the cancel.
    this.turn.cancelRequested = true;
    this.turn.followOn?.resolve('interrupted');
    await this.turn.terminal;
  }
  async close() {
    this.closed = true;
    this.connection?.kill();
    this.connection?.child?.stdin.end();
    if (this.telemetryDir) rmSync(this.telemetryDir, { recursive: true, force: true });
  }
}

export function acpProvider(companion, { env = process.env } = {}) {
  const descriptor = getCompanionById(companion, env);
  if (!descriptor?.acp) throw new Error(`Not an ACP companion: ${companion}`);
  return {
    enabled: descriptor.implemented === true,
    // As with the catalog, readiness reads existing diagnostic evidence.
    // Probing/version commands or runtime startup belong to explicit actions.
    get ready() { return companionReady(descriptor.id, env); },
    modelAllowed: (model) => isModelAllowedFor(descriptor.id, model),
    create: () => new AcpAdapter(descriptor, { env }),
  };
}
