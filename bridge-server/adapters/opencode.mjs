import { Agent, request } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { delay } from '../controller/clock.mjs';
import { createTurnAccumulator, parseOpenCodeModel } from './opencode-protocol.mjs';
import { automationsGuard, openCodeCliMajor } from '../../lib/opencode-cli.mjs';
import { getCompanionById } from '../../lib/companion-registry.mjs';
import { companionReady } from '../../lib/companion-diagnostics.mjs';
import { isModelAllowedFor } from '../../lib/state.mjs';
import { launcherCommand } from '../../lib/ui-launcher.mjs';
import { usageFromOpenCodeInfo, sumUsage } from '../../lib/usage.mjs';

const capabilities = Object.freeze({ followUp: true, modelSelection: true, loadsHistory: true,
  interventions: getCompanionById('opencode').capabilities.interventions });
const failure = (code, cause) => Object.assign(new Error(code, { cause }), { name: code, code });
const outcomes = { succeeded: 'completed', interrupted: 'interrupted', failed: 'failed' };

// Read once at startup: an upgrade can delete this install under a live bridge.
const guard = automationsGuard();

// The catalog accepts both a variant id and its reasoningEffort name.
export function openCodeEffortVariant(entry, name, effort, preferred) {
  const variants = entry?.variants || [];
  const matches = v => v.settings?.reasoningEffort === effort || v.id === effort;
  const variant = variants.find(v => v.id === preferred && matches(v)) || variants.find(matches);
  if (variant) return variant.id;
  const levels = [...new Set(variants.map(v => v.settings?.reasoningEffort ?? v.id))];
  throw Object.assign(new Error(levels.length
    ? `effort "${effort}" is not valid for OpenCode model "${name}". Use one of: ${levels.join(', ')}, or omit it to inherit configuration.`
    : `OpenCode advertises no effort levels for model "${name}". Omit effort to inherit configuration.`), { code: 'EFFORT_NOT_ALLOWED' });
}

// Registry diagnostics own readiness. Reading their last evidence never runs
// an auth/version probe or starts a provider. start checks the private runtime.
export function opencodeProvider({ env = process.env } = {}) {
  const companion = getCompanionById('opencode', env);
  return {
    enabled: companion.implemented,
    get ready() { return companionReady('opencode', env); },
    modelAllowed: model => isModelAllowedFor('opencode', model),
    create: () => new OpenCodeAdapter(env, companion),
  };
}

class OpenCodeAdapter {
  capabilities = capabilities;
  #authorization;
  constructor(env, companion) {
    this.env = env;
    this.companion = companion;
    this.channel = new AbortController();
    this.http = new Agent({ keepAlive: true });
  }

  async start({ cwd, env = this.env, model, supervisor }) {
    this.cwd = cwd;
    this.env = { ...this.env, ...env };
    this.model = model;
    this.supervisor = supervisor;
    this.clock = supervisor.clock;
    try {
      if (this.channel.signal.aborted) throw failure('ProviderLost');
      const bin = String(this.env[this.companion.binaryEnv] || this.companion.binaryNames[0]).trim();
      // The guard knows its server by these arguments: change them in both files.
      this.child = await supervisor.spawn([bin, 'serve', '--hostname', '127.0.0.1', '--port', '0'], {
        cwd, env: { ...this.env, PWD: cwd, ...guard }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.child.once('exit', () => this.channel.abort(failure('ProviderLost')));
      this.child.once('error', () => this.channel.abort(failure('ProviderLost')));
      await this._bootstrap();
      const info = (await this._request('/info')).data;
      if (openCodeCliMajor(info?.version) !== 2 || info.pid !== this.child.pid) throw failure('OpenCode2Required');
      return { runtime: this.child };
    } catch (cause) { throw failure('runtime_unavailable', cause); }
  }

  _bootstrap() {
    return new Promise((resolve, reject) => {
      let output = '';
      const { signal } = this.channel;
      const done = (error) => {
        signal.removeEventListener('abort', abort);
        for (const stream of [this.child.stdout, this.child.stderr]) { stream.off('data', read); stream.resume(); }
        output = ''; // bootstrap credentials never enter durable records/logs
        error ? reject(error) : resolve();
      };
      const abort = () => done(failure('ProviderLost'));
      const read = chunk => {
        output += chunk.toString('utf8');
        if (output.length > 64 * 1024) return done(failure('InvalidBootstrap'));
        // Wait for complete lines: a password can span multiple pipe chunks.
        const url = output.match(/(?:^|\n)server listening on (http:\/\/127\.0\.0\.1:\d+)\r?\n/);
        const password = output.match(/(?:^|\n)server password ([^\r\n]+)\r?\n/);
        if (/opencode server listening on/.test(output)) return done(failure('OpenCode2Required'));
        if (url && password) {
          this.baseUrl = url[1];
          this.#authorization = 'Basic ' + Buffer.from('opencode:' + password[1]).toString('base64');
          done();
        }
      };
      for (const stream of [this.child.stdout, this.child.stderr]) stream.on('data', read);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted || this.child.exitCode !== null || this.child.signalCode !== null) abort();
    });
  }

  async _request(path, { method = 'GET', body, stream = false } = {}) {
    let req, timer;
    try {
      const response = await new Promise((resolve, reject) => {
        req = request(this.baseUrl + '/api' + path, {
          method, agent: this.http, signal: this.channel.signal,
          headers: { authorization: this.#authorization, ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(stream ? { accept: 'text/event-stream' } : {}) },
        }, resolve);
        req.on('error', reject);
        // The controller bounds the start and each delivery. Requests about a running turn have only this bound.
        if (this.nativeTurnId) timer = this.clock.setTimeout(() => req.destroy(failure('RequestTimeout')), 10_000);
        req.end(body === undefined ? undefined : JSON.stringify(body));
      });
      // A subscribed response may fail before observe starts consuming it.
      response.on('error', () => {});
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.resume(); throw Object.assign(failure(`HTTP_${response.statusCode}`), { notTaken: response.statusCode < 500 });
      }
      if (stream) return response;
      let text = '';
      for await (const chunk of response) text += chunk;
      return { status: response.statusCode, data: text ? JSON.parse(text) : null };
    } finally { this.clock.clearTimeout(timer); }
  }

  get sessionPath() { return '/session/' + encodeURIComponent(this.sessionId); }
  get locationQuery() { return '?location[directory]=' + encodeURIComponent(this.cwd); }

  // After a cold start OpenCode fills its catalog one provider at a time and
  // answers with what it has so far. On 2.4.3, five cold starts went from
  // empty to 28, 38 and then 40 models with gaps of at most 70 ms, and the
  // default model changed on the way. So an answer counts once it is non-empty
  // and has not changed for 250 ms; after 10 seconds the last answer is used
  // (3 until 2026-12-23, with no margin for a loaded machine).
  // Later reads on this adapter ask once. `model.updated` on the event stream
  // followed the full list in all five runs and could replace the quiet
  // period if it proves too weak.
  async _readCatalog(read, nonEmpty) {
    this.catalogDeadline ??= this.clock.monotonic() + 10_000;
    let data = await read(), stableSince = this.clock.monotonic();
    for (;;) {
      const now = this.clock.monotonic();
      if (now >= this.catalogDeadline) return data;
      if (nonEmpty(data) && now - stableSince >= 250) {
        this.catalogDeadline = now;
        return data;
      }
      await delay(this.clock, 25);
      const next = await read();
      if (!isDeepStrictEqual(next, data)) {
        data = next;
        stableSince = this.clock.monotonic();
      }
    }
  }

  async defaultModel(query = '?directory=' + encodeURIComponent(this.cwd)) {
    return this._readCatalog(async () => (await this._request('/model/default' + query)).data?.data, model => model?.providerID && model.id);
  }

  async listModels() {
    return this._readCatalog(async () => (await this._request('/model?directory=' + encodeURIComponent(this.cwd))).data?.data, list => Array.isArray(list) && list.length);
  }

  async openHistory({ historyId, model = this.model, effort }) {
    try {
      const response = historyId == null
        ? await this._request('/session', { method: 'POST', body: { location: { directory: this.cwd } } })
        : await this._request('/session/' + encodeURIComponent(historyId));
      let session = response.data?.data;
      if (!session?.id || (historyId != null && session.id !== historyId)) throw failure('InvalidSession');
      this.sessionId = session.id;
      this.effectiveModel = { source: model === undefined ? 'inherited' : 'selected' };
      let resolved;
      if (model !== undefined) {
        const parsed = parseOpenCodeModel(model);
        if (!parsed) throw failure('ModelNotAllowed');
        const [id, variant] = parsed.modelID.split('#');
        resolved = { providerID: parsed.providerID, id, ...(variant ? { variant } : {}) };
      } else {
        resolved = session.model || await this.defaultModel(this.locationQuery);
        if (resolved == null) throw new Error(`OpenCode has no default model. Pass model on the send or save a default with ${launcherCommand('defaults opencode model=provider/model', this.env)}.`);
      }
      if (effort !== undefined) {
        this.models = await this.listModels();
        const name = `${resolved?.providerID}/${resolved?.id}`;
        const entry = this.models.find(m => m.providerID === resolved?.providerID && m.id === resolved?.id);
        resolved = { ...resolved, variant: openCodeEffortVariant(entry, name, effort, resolved?.variant) };
      }
      // Treat session model writes as persistent even without a prompt.
      // Validate first so a refused level cannot alter existing history.
      if (model !== undefined || effort !== undefined) {
        this.selection = resolved;
        const ack = await this._request(this.sessionPath + '/model', { method: 'POST', body: { model: this.selection } });
        if (ack.status !== 204) throw failure('ModelSelectionUnacknowledged');
        session = (await this._request(this.sessionPath)).data?.data;
        resolved = session?.model;
      }
      this._model(resolved);
      return { historyId: this.sessionId, effectiveModel: this.effectiveModel, effectiveEffort: this.effectiveEffort };
    } catch (cause) {
      if (cause.code === 'EFFORT_NOT_ALLOWED') throw cause;
      if (effort !== undefined && ['ModelSelectionUnacknowledged', 'ModelSelectionMismatch'].includes(cause.code)) {
        throw Object.assign(new Error(`OpenCode did not confirm effort "${effort}" (${cause.code ?? cause.message}). Omit effort to inherit configuration.`), { code: 'CAPABILITY_UNAVAILABLE' });
      }
      throw failure('HistoryUnavailable', cause);
    }
  }

  _model(model) {
    if (!model?.providerID || !model?.id) throw failure('ModelSelectionUnverified');
    // The controller retains this object from openHistory. Update it with the
    // actual assistant metadata before its next progress/terminal snapshot.
    Object.assign(this.effectiveModel, { providerID: model.providerID, id: model.id, variant: model.variant ?? null });
    this.effectiveEffort = this.models?.find(m => m.providerID === model.providerID && m.id === model.id)
      ?.variants?.find(v => v.id === model.variant)?.settings?.reasoningEffort ?? null;
    if (this.selection && (model.providerID !== this.selection.providerID || model.id !== this.selection.id ||
        (this.selection.variant !== undefined && model.variant !== this.selection.variant))) throw failure('ModelSelectionMismatch');
  }

  async deliver({ text }) {
    try {
      if (this.delivered && !this.terminal) throw failure('AlreadyDelivered');
      this.delivered = true;
      // An interrupted turn is published on its acknowledgement; let its own
      // events finish before the next turn replaces the accumulator and stream.
      await this.native?.catch(() => {});
      this.terminal = null; this.observation = null; this.native = null; this.steering = null;
      this.interrupted = new Promise(resolve => { this.resolveInterrupt = resolve; });
      this.nativeTurnId = null; this.messageId = null; this.steerIds = new Set();
      // Work that outlives the call which started it holds the job until its result reaches the model: a command by its
      // shellID, a subagent by its session id and without a command.
      this.backgroundShells = new Map();
      this.shellResults = new Map(); // the same id -> inboxID, possibly enqueued before tool success
      this.drainBackground = false; this.cancelling = false;
      this.progress = { lastActivityAt: null, activeCommand: null, retry: null, partialText: '' };
      // This session and those of its subagents, whose events arrive on the same stream.
      this.sessions = new Map([this.sessionId, ...this.sessions?.keys() ?? []].map(id => [id, createTurnAccumulator(id)]));
      this.acc = this.sessions.get(this.sessionId);
      // Subscribe first; fast terminal events can precede the admission reply.
      this.stream = await this._request('/event', { stream: true });
      const ack = (await this._request(this.sessionPath + '/prompt', { method: 'POST', body: { text } })).data?.data;
      if (!ack?.id || (ack.sessionID && ack.sessionID !== this.sessionId)) throw failure('MissingAdmission');
      this.nativeTurnId = ack.id;
      return { nativeTurnId: ack.id };
    } catch (cause) { throw failure('DeliveryUnknown', cause); }
  }

  observe({ onProgress, onInput } = {}) {
    if (onProgress) this.onProgress = onProgress;
    if (onInput) this.onInput = onInput;
    this.native ??= this._observe();
    this.observation ??= Promise.race([this.native, this.interrupted]).then(terminal => (this.terminal = terminal));
    return this.observation;
  }

  async steer({ text, id }) {
    if (!this.nativeTurnId || this.acc.terminal || this.terminal) throw Object.assign(failure('TurnEnded'), { notTaken: true });
    this.steering = this._request(this.sessionPath + '/prompt', { method: 'POST', body: { text } }).then(response => {
      const ack = response.data?.data;
      if (!ack?.id || ack.sessionID !== this.sessionId || ack.delivery !== 'steer') throw failure('DeliveryUnknown');
      this.steerIds.add(ack.id);
      // 2.3.0 stores the admission id as a separate user row when consumed.
      // The transcript reader uses that row's id for all following items.
      this.onInput?.({ id, state: 'joined', nativeTurnId: ack.id });
      return { accepted: true, confirmed: true, nativeTurnId: ack.id };
    });
    return this.steering;
  }

  async _observe() {
    let pending = '', execution = 0;
    let interruptSent = false;
    const progress = this.progress;
    try {
      this.stream.setEncoding('utf8');
      for await (const chunk of this.stream) {
        pending += chunk;
        let separator;
        while ((separator = /\r?\n\r?\n/.exec(pending))) {
          const frame = pending.slice(0, separator.index);
          pending = pending.slice(separator.index + separator[0].length);
          const json = frame.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n');
          if (!json) continue;
          const event = JSON.parse(json);
          const data = event.data, acc = this.sessions.get(data?.sessionID);
          if (!acc) continue;
          const own = acc === this.acc;
          if (event.type === 'session.inbox.enqueued' && data.item?.type === 'synthetic') {
            const meta = data.item.payload?.metadata, id = { shell: meta?.shellID, subagent: meta?.childID }[meta?.source];
            if (id) this.shellResults.set(id, data.inboxID);
          }
          if (event.type === 'session.execution.started' && own) {
            interruptSent = false;
            this.messageId = null;
            progress.retry = null;
            progress.activeCommand = null;
          } else if (event.type === 'session.execution.started') {
            // A subagent works again, for a follow-up or because its own background work ended, and will report again.
            this.backgroundShells.set(data.sessionID, null);
            this.shellResults.delete(data.sessionID);
            if (this.drainBackground) await this._stop(data.sessionID);
          } else if (event.type === 'session.inbox.delivered') {
            const resumed = [...this.backgroundShells.keys()].find(id => this.shellResults.get(id) === data.inboxID);
            if (resumed) {
              if (progress.activeCommand === this.backgroundShells.get(resumed)) progress.activeCommand = null;
              this.backgroundShells.delete(resumed);
              this.shellResults.delete(resumed);
              if (own && this.drainBackground && !interruptSent) {
                interruptSent = true;
                await this._interruptExecution({ resume: this.backgroundShells.size > 0 });
              }
            }
          }
          const priorTerminal = this.acc.terminal;
          acc.push(`data: ${JSON.stringify(event)}\n\n`);
          if (own && event.type === 'session.step.started') { this._model(data.model); this.messageId = data.assistantMessageID; progress.retry = null; }
          if (own && event.type === 'session.retry.scheduled') progress.retry = { attempt: data.attempt, at: data.at, error: data.error };
          if (event.type.startsWith('session.tool.') || event.type === 'session.shell.started' || event.type === 'session.shell.ended') {
            await this._shellActivity(event.type, data, acc);
          }
          progress.activeCommand ||= [...this.backgroundShells.values()].find(Boolean) ?? null;
          Object.assign(progress, { lastActivityAt: this.clock.now(), partialText: this.acc.snapshot().message, effectiveEffort: this.effectiveEffort });
          this.onProgress?.({ ...progress });
          if ((own && event.type === 'session.idle') || (this.acc.terminal && this.acc.terminal !== priorTerminal)) {
            const status = this.acc.terminal?.status;
            if (this.cancelling && status === 'cancelled') return this._cancelled();
            if (this.backgroundShells.size && (status === 'completed' || (this.drainBackground && status === 'cancelled'))) execution++;
            else return await this._terminal(execution);
          }
        }
      }
      throw failure('ProviderLost');
    } catch (cause) {
      if (this.cancelling) return this._cancelled();
      if (cause.code?.startsWith('ModelSelection')) throw cause;
      throw failure('ProviderLost', cause);
    }
  }

  async _shellActivity(type, data, acc) {
    const meta = data.metadata;
    const shellID = data.shellID || meta?.shellID;
    const call = acc.toolCall(data.assistantMessageID, data.id);
    let shell = data;
    // The call names its subagent before that one's first event (2.5.1, 2026-12-31).
    if (call?.name === 'subagent' && meta?.sessionID) {
      if (!this.sessions.has(meta.sessionID)) this.sessions.set(meta.sessionID, createTurnAccumulator(meta.sessionID));
      if (type === 'session.tool.success' && meta.status === 'running') this.backgroundShells.set(meta.sessionID, null);
    }
    if (type === 'session.tool.success' && call?.name === 'shell' && meta?.status === 'running' && meta.shellID) {
      // Optional in OpenCode's schema: a model that leaves it out waits for the command (2.5.1, 2026-12-31).
      if (call.input.background !== true) this.backgroundShells.set(meta.shellID, call.input.command);
      shell = meta;
    }
    if (shellID && !Number.isInteger(shell.pid) && type !== 'session.shell.ended') {
      shell = (await this._request('/shell/' + encodeURIComponent(shellID) + this.locationQuery)).data?.data;
    }
    if (Number.isInteger(shell?.pid) && shell.pid > 1) await this.supervisor.recordDescendant(shell.pid);
    if (acc === this.acc) this.progress.activeCommand = ['session.tool.success', 'session.tool.failed', 'session.shell.ended'].includes(type)
      ? null : shell?.command || data.input?.command || data.command || this.progress.activeCommand;
  }

  async _terminal(execution = 0) {
    // A fast final event can beat a steer's HTTP receipt. Learn all admitted
    // user ids before walking back through the store to this turn's first one.
    await this.steering?.catch(() => {});
    // Same projection/paging as the legacy transcript reader, but anchored to
    // THIS admission id. Neither session.outcome nor an older idle is evidence.
    const messages = [];
    const cursors = new Set();
    let query = '?order=desc&limit=100', found = false;
    while (query) {
      const page = (await this._request(this.sessionPath + '/message' + query)).data;
      if (!Array.isArray(page?.data)) throw failure('ProviderLost');
      for (const message of page.data) {
        if (message.type === 'user') {
          if (message.id === this.nativeTurnId) { found = true; break; }
          if (!this.steerIds.has(message.id)) throw failure('ProviderLost');
          continue;
        }
        messages.push(message);
      }
      if (found) break;
      const cursor = page.cursor?.next;
      if (cursor && cursors.has(cursor)) throw failure('ProviderLost');
      if (cursor) cursors.add(cursor);
      query = cursor ? '?cursor=' + encodeURIComponent(cursor) : null;
    }
    if (!found) throw failure('ProviderLost');
    // A fast explicit background result can advance the store ahead of SSE.
    // Count idle rows from admission and use only this execution's assistant steps.
    const ends = messages.filter(m => m.type === 'idle').reverse();
    const idle = ends[execution];
    const outcome = outcomes[idle?.outcome];
    if (!outcome) throw failure('ProviderLost');
    // The answer is the last execution's; usage covers every execution since admission.
    const olderEnd = execution ? messages.indexOf(ends[execution - 1]) : messages.length;
    const spent = messages.slice(messages.indexOf(idle) + 1).filter(m => m.type === 'assistant');
    const assistants = messages.slice(messages.indexOf(idle) + 1, olderEnd).filter(m => m.type === 'assistant');
    if (outcome === 'completed' && !assistants.length) throw failure('ModelSelectionUnverified');
    for (const assistant of assistants.toReversed()) this._model(assistant.model);
    const texts = assistants.map(m => (m.content || []).filter(p => p.type === 'text').map(p => p.text).join(''));
    return {
      outcome, nativeTurnId: this.nativeTurnId, effectiveEffort: this.effectiveEffort, text: (outcome === 'failed' ? texts.find(Boolean) : texts[0]) || '',
      error: outcome === 'failed' ? [idle, ...assistants].map(m => m?.error?.message).find(m => typeof m === 'string' && m.trim()) : undefined,
      usage: this._usage(sumUsage(spent.map(m => usageFromOpenCodeInfo({ ...m, modelID: m.model?.id }, 'opencode-server')))),
      nativeRefs: { sessionId: this.sessionId, messageId: assistants[0]?.id || this.messageId || this.nativeTurnId },
      cause: outcome === 'completed' ? 'native_complete' : 'companion_error',
    };
  }

  // What a cancelled job reports, from the events alone: the close that follows would tear down a read of the store.
  _cancelled() {
    const { message, usage } = this.acc.snapshot();
    return { outcome: 'interrupted', nativeTurnId: this.nativeTurnId, text: message, cause: 'companion_error',
      usage: this._usage(usage, !this.acc.terminal || this.acc.uncounted),
      nativeRefs: { sessionId: this.sessionId, messageId: this.messageId || this.nativeTurnId } };
  }

  // Adds what the subagents spent. Only the events say it here: the session's own messages do not name it.
  _usage(own, partial) {
    const subagents = [...this.sessions.values()].filter(acc => acc !== this.acc && acc.sawEvent);
    const usage = subagents.length ? sumUsage([own, ...subagents.map(acc => acc.snapshot().usage)]) : own;
    return partial || subagents.some(acc => !acc.terminal || acc.uncounted) ? { source: 'opencode-server', ...usage, partial: true } : usage;
  }

  async _interruptExecution({ resume = false, sessionId = this.sessionId } = {}) {
    // With more cancelled results coming, OpenCode must resume pending steering
    // after interrupt. Its default parks the next synthetic result in the inbox.
    const path = '/session/' + encodeURIComponent(sessionId) + '/interrupt' + (resume ? '?resume=true' : '');
    const ack = (await this._request(path, { method: 'POST' })).data;
    if (typeof ack?.interrupted !== 'boolean') throw failure('InterruptUnacknowledged');
    return ack.interrupted;
  }

  // A subagent that has reported once and works again has no job to cancel, only a session (2.5.1, 2026-12-31).
  _stop(id) {
    return this.sessions.has(id) ? this._interruptExecution({ sessionId: id })
      : this._request('/experimental/job/' + encodeURIComponent(id) + '/cancel', { method: 'POST' });
  }

  // `drain`: interrupt & send waits for the turn's own terminal (its stored usage,
  // no stale events); a cancel gives it 400 ms.
  async interrupt({ drain = false } = {}) {
    if (!this.sessionId || this.terminal) return;
    if (this.channel.signal.aborted) throw failure('ProviderLost');
    if (!drain) return this._cancel();
    // The server can already be idle while its execution end is still in flight.
    const betweenTurns = this.backgroundShells?.size && this.acc.terminal;
    const interrupted = betweenTurns ? false : await this._interruptExecution();
    if (!interrupted && this.backgroundShells?.size) {
      // Idle execution interrupts are no-ops. Cancelling a job enqueues its
      // result and wakes a turn. Observe interrupts that turn and drains its end.
      this.drainBackground = true;
      try {
        await Promise.all([...this.backgroundShells.keys()].filter(id => !this.shellResults.has(id)).map(id => this._stop(id)));
      } catch (error) { this.drainBackground = false; throw error; }
    }
  }

  // OpenCode says what the cut-off step spent only as the turn ends. In a git repository it takes a snapshot first:
  // 5 ms after the interrupt became 175 to 440 ms (2.5.1, 2026-12-31). The controller gives all of this 500 ms.
  async _cancel() {
    this.cancelling = true;
    const publish = () => this.resolveInterrupt?.(this._cancelled());
    const timer = this.clock.setTimeout(publish, 400);
    try {
      if (await this._interruptExecution()) await this.observation;
      else publish(); // No turn runs that could still end, as while a held command does.
    } finally { this.clock.clearTimeout(timer); }
  }

  async close() {
    this.channel.abort();
    this.http.destroy();
    this.#authorization = undefined;
  }
}
