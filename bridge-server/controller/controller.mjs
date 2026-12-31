import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Records, buildResult, discardInterventions, isClosed } from './records.mjs';
import { getCompanionById } from '../../lib/companion-registry.mjs';
import { probePermission } from '../../lib/companion-diagnostics.mjs';
import { ProcessSupervisor } from './process-supervisor.mjs';
import { systemClock, bounded, DeadlineExceeded } from './clock.mjs';
import { spawnCleanupWatcher, runCleanup } from './watcher.mjs';
import { appendProviderError } from '../provider-error.mjs';
import { locateJobTranscript, readTranscript } from '../../lib/transcripts.mjs';
import { snapshotWorktree, diffWorktrees } from '../../lib/worktree-snapshot.mjs';
import { selectTurnItems, summarizeWork } from '../../lib/work-summary.mjs';

const TICK_MS = 1000;
// Bounds each step up to the first acknowledgement. A healthy CLI on a loaded
// machine needed more than 10 s (measured 2026-12-23, Negative Results).
const START_MS = 60_000;
const PROTOCOL_MS = 10_000;
const startSteps = {
  runtime_unavailable: 'Runtime startup',
  history_create_failed: 'Session creation',
  history_unavailable: 'Session loading',
  delivery_unknown: 'Message delivery',
};
const phaseErrors = ['RuntimeUnavailable', 'HistoryUnavailable', 'DeliveryUnknown', 'ProviderLost'];
const error = (code) => Object.assign(new Error(code), { code });
const interventionUnavailable = (a, mode) => !a || a.record.state !== 'running' || a.record.terminal || a.stopping || a.closed || a.handedOff
  ? 'state' : a.record.interventionModes?.[mode] ? null : 'capability';
const deferred = () => {
  let resolve;
  const promise = new Promise((yes) => { resolve = yes; });
  return { promise, resolve };
};

// providers[id] = { enabled, ready, modelAllowed(model), create() }.
// create() supplies the adapter for one job.
export class Controller {
  constructor({ providers, records = new Records(), clock = systemClock, env = process.env, createSupervisor = (opts) => new ProcessSupervisor(opts), launchWatcher = spawnCleanupWatcher, snapshot = snapshotWorktree, onProgress = () => {}, onResult = () => {} } = {}) {
    this.providers = providers;
    this.records = records;
    this.clock = clock;
    this.env = env;
    this.createSupervisor = createSupervisor;
    this.launchWatcher = launchWatcher;
    this.snapshot = snapshot;
    this.onProgress = onProgress;
    this.onResult = onResult;
    this.live = new Map();
  }
  _requireThread(thread) { if (!thread) throw error('NATIVE_OWNER_REQUIRED'); }
  _persist(a) {
    if (!a.handedOff && !this.records.writeJob(a.record)) throw error('writer_fenced');
  }
  _eventWrite(a) {
    try { this._persist(a); return true; }
    catch (err) { void Promise.resolve().then(() => this._abandon(a, err)); }
  }
  async send({ thread, lead, title, companion, cwd, text, model, effort, savedEffortHint, hostSessionId }) {
    this._requireThread(thread);
    // The last job may have been left unverified and be gone by now.
    const last = this.status({ thread });
    if (last && last.state !== 'closed') {
      const { job, result } = await this.recover({ thread });
      // An owner that finished during the check has published its own result.
      if (result?.cause === 'bridge_loss' && !last.result) this.onResult(job, result);
    }
    if (this.lost) throw error('bridge_loss');
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw error('INVALID_CWD');
    try { cwd = realpathSync(cwd); if (!statSync(cwd).isDirectory()) throw error('INVALID_CWD'); }
    catch { throw error('INVALID_CWD'); }
    if (typeof text !== 'string' || !text.length) throw error('INVALID_TEXT');
    const threadRecord = this.records.readThread(thread);
    if (threadRecord && threadRecord.companion !== companion) throw error('companion_mismatch');
    if (threadRecord && threadRecord.cwd !== cwd) throw error('cwd_mismatch');
    const existing = threadRecord && this.live.get(threadRecord.jobId);
    const selection = existing && !existing.closed ? existing.record : threadRecord;
    const modelOverride = model === undefined ? selection?.modelOverride : model;
    const effortOverride = effort === undefined ? selection?.effortOverride : effort;
    if (existing && !existing.closed) {
      if (existing.record.text !== text || existing.record.modelOverride !== modelOverride || existing.record.effortOverride !== effortOverride) throw error('thread_busy');
      return existing.ready.promise;
    }
    const selected = this.providers?.[companion];
    if (!selected?.enabled) throw error('COMPANION_UNSUPPORTED');
    if (!selected.ready) throw Object.assign(error('CAPABILITY_UNAVAILABLE'), { companion });
    if (modelOverride !== undefined && (typeof modelOverride !== 'string' || !selected.modelAllowed?.(modelOverride))) throw error('MODEL_NOT_ALLOWED');
    const historyId = threadRecord?.historyId ?? null;
    const adapter = selected.create();
    if (historyId && (!adapter.capabilities.loadsHistory || !adapter.capabilities.followUp)) throw error('FOLLOWUP_UNSUPPORTED');
    const jobId = randomUUID();
    const permissionMode = probePermission(getCompanionById(companion), this.env)?.mode ?? null;
    const record = this.records.begin({ thread, lead, title, companion, cwd, modelOverride, effortOverride, permissionMode, interventionModes: adapter.capabilities.interventions,
      historyId, jobId, text, hostSessionId, now: this.clock.now() }, threadRecord?.generation ?? 0);
    const a = { record, adapter, savedEffortHint, held: [], waiters: new Set(), inboxRequests: new Set(), ready: deferred(), done: deferred() };
    a.supervisor = this.createSupervisor({ clock: this.clock, onRecord: (processes) => { a.record.processes = processes; this._eventWrite(a); } });
    a.done.promise.then(result => {
      for (const finish of a.waiters) finish(result);
    });
    this.live.set(jobId, a);
    this._schedule(a);
    void this._run(a).catch((err) => this._abandon(a, err));
    return a.ready.promise;
  }
  async _run(a) {
    const selection = {
      ...(a.record.modelOverride === undefined ? {} : { model: a.record.modelOverride }),
      ...(a.record.effortOverride === undefined ? {} : { effort: a.record.effortOverride }),
    };
    let phase = 'runtime_unavailable';
    try {
      if (a.stopping) return;
      a.startSnapshot = this._snapshot(a);
      a.started = true;
      await bounded(this.clock, () => a.adapter.start({ cwd: a.record.cwd, env: { ...this.env, AGENT_COMPANION_JOB: a.record.jobId }, ...selection, supervisor: a.supervisor, historyId: this.records.readThread(a.record.thread).historyId }), START_MS, 'runtime_unavailable');
      if (a.stopping) return;
      // What the runtime advertised at its start can rule a mode out.
      Object.assign(a.record.interventionModes, a.adapter.capabilities.interventions);
      const threadRecord = this.records.readThread(a.record.thread);
      // A follow-up opens saved history; a new thread creates it. The lead needs to know which one failed.
      phase = threadRecord.historyId ? 'history_unavailable' : 'history_create_failed';
      const history = await bounded(this.clock, () => a.adapter.openHistory({ historyId: threadRecord.historyId, ...selection }), START_MS, phase);
      if (a.stopping) return;
      if (!history?.historyId || (threadRecord.historyId && history.historyId !== threadRecord.historyId)) throw error(phase);
      a.record.historyId = history.historyId;
      a.record.effectiveModel = history.effectiveModel;
      a.record.effectiveEffort = history.effectiveEffort;
      this.records.writeThread({ ...threadRecord, historyId: history.historyId, modelOverride: a.record.modelOverride, effortOverride: a.record.effortOverride });
      a.record.nativeRefs = history.nativeRefs ?? {};
      a.record.startSnapshot = await a.startSnapshot;
      if (a.stopping) return;
      a.record.state = 'delivering'; this._persist(a); this.onProgress(a.record);
      phase = 'delivery_unknown'; a.nativeActive = true;
      const ack = await this._deliver(a, { id: a.record.jobId, text: a.record.text });
      if (a.stopping) return;
      a.record.nativeTurnId = ack.nativeTurnId ?? null;
      a.record.nativeRefs = { ...a.record.nativeRefs, ...ack.nativeRefs };
      this._locate(a);
      a.record.effectiveModel = ack.effectiveModel ?? a.record.effectiveModel;
      a.record.effectiveEffort = ack.effectiveEffort ?? a.record.effectiveEffort;
      a.record.state = 'running'; a.record.deliveredAt = this.clock.now(); this._persist(a);
      a.ready.resolve({ jobId: a.record.jobId, generation: a.record.generation, state: 'running', acknowledged: true,
        companion: a.record.companion, selectedModel: a.record.modelOverride ?? null, selectedEffort: a.record.effortOverride ?? null,
        effectiveModel: a.record.effectiveModel ?? null, effectiveEffort: a.record.effectiveEffort ?? null, permissionMode: a.record.permissionMode });
      phase = 'companion_error';
      let next = false;
      for (;;) {
        const terminal = await a.adapter.observe({ next, onProgress: (progress) => {
          if (!a.closed && !a.handedOff && !a.record.terminal) { a.record.progress = { ...a.record.progress, ...progress }; if (this._eventWrite(a)) this.onProgress(a.record); }
        }, onInput: ({ id, state, nativeTurnId }) => {
          if (a.closed || a.handedOff) return;
          const input = a.record.interventions.find(input => input.id === id);
          // The companion started a message that the stop had counted as withdrawn.
          if (a.stopping) { if (input && state === 'joined') input.state = 'unanswered'; return; }
          if (input && !['answered', 'not_delivered'].includes(input.state)) {
            input.state = state;
            if (state === 'joined') {
              this._turnIds(a, [nativeTurnId]);
              if (a.turn?.nativeTurnId === nativeTurnId && !a.turn.messages.includes(id)) a.turn.messages.push(id);
            }
            this._eventWrite(a);
          }
        } });
        if (a.closed || a.handedOff) return;
        if (!['completed', 'failed', 'interrupted'].includes(terminal?.outcome)) throw error('invalid_native_outcome');
        a.nativeActive = false;
        // An acknowledgement may follow the native result. Account for every
        // accepted write before deciding that this job has no more work.
        if (!a.stopping && terminal.outcome !== 'failed') await this._settleInputs(a);
        if (a.closed || a.handedOff) return;
        this._recordTurn(a, terminal);
        if (terminal.outcome !== 'failed' && !a.stopping) {
          let pending, tail;
          do {
            tail = a.inputTail;
            pending = await a.adapter.hasPendingInput?.();
            await this._settleInputs(a);
          } while (tail !== a.inputTail && !a.stopping);
          if (a.closed || a.handedOff) return;
          if (!a.stopping && pending) { a.nativeActive = true; next = true; continue; }
          if (!a.stopping && a.held.length) {
            // Interrupt input goes first, then a steer the ended turn did not take,
            // then the ordinary queue, each in acceptance order.
            const [input] = ['interrupt', 'steer', 'queue'].flatMap(mode => a.held.filter(held => held.mode === mode));
            a.held.splice(a.held.indexOf(input), 1);
            phase = 'delivery_unknown';
            await this._deliver(a, input);
            if (a.stopping) return;
            phase = 'companion_error'; next = false; continue;
          }
        }
        this._terminal(a, { ...terminal, cause: a.stopCause === 'user_cancel' ? 'user_cancel'
          : terminal.outcome === 'completed' ? 'native_complete' : (a.stopCause || terminal.cause || 'companion_error') });
        await this._close(a, a.record.terminal.cause);
        break;
      }
    } catch (err) {
      if (a.stopping || a.handedOff || a.closed) return;
      this._pendingTurn(a);
      const detail = typeof err.code === 'string' && !phaseErrors.includes(err.code) ? err.code : phase;
      let explanation = err;
      if (a.record.deliveredAt == null) {
        const message = appendProviderError('', err);
        if (err instanceof DeadlineExceeded) {
          explanation = `${startSteps[phase]} timed out after ${err.timeoutMs / 1000} seconds: the companion's CLI did not answer. Start that CLI in a terminal to see what it is waiting for.`;
        } else if (!message || message === phase || phaseErrors.includes(message)) {
          explanation = `${startSteps[phase]} failed for an unknown reason. Check the companion CLI for details.`;
        }
      }
      this._terminal(a, { outcome: phase === 'delivery_unknown' ? 'delivery_unknown' : 'failed', cause: 'companion_error', detail, error: err.code || err.name }, explanation);
      if (a.turn) this._recordTurn(a, { ...a.record.terminal, error: undefined });
      await this._close(a, 'companion_error');
    }
  }
  async _deliver(a, input) {
    a.nativeActive = true;
    a.turn = { nativeTurnId: null, messages: [input.id] };
    if (input.state) input.state = 'unanswered';
    a.record.progress = {}; a.record.state = 'delivering'; this._persist(a);
    // Claude loads its servers and hooks only after the first message, so the first delivery is still the start.
    const ms = a.record.deliveredAt == null ? START_MS : PROTOCOL_MS;
    const ack = await bounded(this.clock, () => a.adapter.deliver({ text: input.text, messageId: input.id }), ms, 'DeliveryUnknown');
    if (!ack?.nativeTurnId && ack?.acknowledged !== true) throw error('DeliveryUnknown');
    if (a.stopping) return ack;
    a.turn.nativeTurnId = ack.nativeTurnId ?? null;
    a.record.state = 'running';
    a.record.effectiveModel = ack.effectiveModel ?? a.record.effectiveModel;
    a.record.effectiveEffort = ack.effectiveEffort ?? a.record.effectiveEffort;
    if (ack.nativeTurnId) this._turnIds(a, [ack.nativeTurnId]);
    if (input.state) input.state = 'delivered';
    this._persist(a);
    return ack;
  }
  _turnIds(a, ids) {
    for (const id of ids) if (id && !a.record.nativeTurnIds.includes(id)) a.record.nativeTurnIds.push(id);
  }
  _recordTurn(a, terminal) {
    const nativeTurnId = terminal.nativeTurnId ?? a.turn?.nativeTurnId ?? a.record.nativeTurnId ?? null;
    const answered = terminal.messages ?? a.turn?.messages;
    // ACP has no native turn id. The initiating message distinguishes its
    // turns; a post-close correction without a new turn updates the last one.
    const existing = nativeTurnId == null
      ? answered ? a.record.turns.find(turn => turn.messages[0] === answered[0]) : a.record.turns.at(-1)
      : a.record.turns.find(turn => turn.nativeTurnId === nativeTurnId);
    const messages = answered ?? existing?.messages ?? [];
    this._turnIds(a, [nativeTurnId]);
    const text = terminal.outcome === 'interrupted' ? 'interrupted before answering'
      : terminal.outcome === 'failed' ? appendProviderError(terminal.text ?? a.record.progress?.partialText, terminal.error) : terminal.text ?? '';
    const turn = { nativeTurnId, messages, outcome: terminal.outcome, text, usage: terminal.usage };
    if (existing) Object.assign(existing, turn);
    else a.record.turns.push(turn);
    for (const input of a.record.interventions) if (messages.includes(input.id)) input.state = terminal.outcome === 'completed' ? 'answered' : 'unanswered';
    a.turn = null;
    this._persist(a);
  }
  async _settleInputs(a) {
    let tail;
    do { tail = a.inputTail; await tail; } while (tail !== a.inputTail && !a.stopping);
  }
  _terminal(a, terminal, explanation = terminal.error) {
    // Persist the native outcome before any close operation. Final result
    // publication waits for cleanup evidence; once published it is immutable.
    if (!a.record.terminal) {
      if (terminal.cause === 'companion_error' && ['failed', 'delivery_unknown'].includes(terminal.outcome)) {
        terminal = { ...terminal, text: appendProviderError(terminal.text ?? a.record.progress?.partialText, explanation) };
        if (a.savedEffortHint && ['EFFORT_NOT_ALLOWED', 'CAPABILITY_UNAVAILABLE'].includes(terminal.detail)) {
          terminal.text += ' ' + a.savedEffortHint;
        }
      }
      a.record.terminal = { ...terminal, at: this.clock.now() }; this._persist(a);
    }
  }
  _schedule(a) {
    a.timer = this.clock.setTimeout(() => {
      try { this._tick(a); }
      catch (err) { a.record.monitorError = err.code || err.message; void this._close(a, 'companion_error'); }
      if (!a.stopping && !a.closed && !a.handedOff) this._schedule(a);
    }, TICK_MS);
    a.timer?.unref?.();
  }
  _tick(a) {
    if (a.stopping || a.closed || a.handedOff) return;
    const jobId = a.record.jobId;
    for (const { requestId, request, reason } of this.records.readInbox(jobId)) {
      if (a.inboxRequests.has(requestId)) continue;
      const finish = outcome => this.records.finishInbox(jobId, requestId, outcome);
      if (reason || request.jobId !== jobId || !this.live.has(request.jobId) || a.stopping) {
        finish({ ok: false, status: 'intervention_unavailable', reason: reason ?? 'state' });
        continue;
      }
      if (request.mode === 'cancel') {
        finish({ ok: true, status: 'cancelling' });
        void this._close(a, 'user_cancel');
        continue;
      }
      a.inboxRequests.add(requestId);
      void this.intervene({ jobId, from: 'user', mode: request.mode, text: request.text }).then(response => {
        finish(response.ok ? { ok: true, status: 'accepted', interventionId: response.id } : response);
      }, err => finish({ ok: false, status: 'intervention_unavailable', reason: err.code || 'delivery_failed' }))
        .catch(err => { a.record.monitorError = err.code || err.message; void this._close(a, 'companion_error'); })
        .finally(() => a.inboxRequests.delete(requestId));
    }
  }
  _close(a, cause) {
    if (a.closing) return a.closing;
    a.stopping = true; a.stopCause = cause;
    a.retry = a.record.progress?.retry; // The stop ends it, and the adapter then reports none.
    this._pendingTurn(a);
    discardInterventions(a.record, { running: a.turn?.messages ?? [] }); a.held.length = 0;
    this.clock.clearTimeout(a.timer);
    a.record.state = 'stopping'; a.record.stopCause = cause; a.record.stopDecidedAt = this.clock.now();
    a.stopDecidedMono = this.clock.monotonic();
    a.closing = Promise.resolve().then(() => { this._persist(a); return this._finish(a, cause); }).catch((err) => this._abandon(a, err));
    return a.closing;
  }
  _pendingTurn(a) {
    // Native input may have started before the previous observe continuation
    // ran. Its lifecycle still identifies the unfinished turn during cleanup.
    if (!a.turn) {
      const messages = a.record.interventions.filter(input => input.state === 'joined').map(input => input.id);
      if (messages.length) {
        a.turn = { nativeTurnId: messages[0], messages };
        a.nativeActive = true;
      }
    }
  }
  async _abandon(a, err) {
    // Storage/authority failure cannot strand the companion or leave a caller
    // awaiting an unhandled rejection. Do not write through a failed fence.
    a.stopping = true; a.handedOff = true;
    this.clock.clearTimeout(a.timer);
    const cleanup = await a.supervisor.terminate();
    a.closed = true;
    this.records.removeInbox(a.record.jobId);
    this.live.delete(a.record.jobId);
    const response = { jobId: a.record.jobId, state: 'unknown', error: err.code || err.message, stopEvidence: cleanup };
    a.ready.resolve(response); a.done.resolve(response);
    return response;
  }
  async _snapshot(a) {
    try { return await this.snapshot(a.record.cwd, { env: this.env }); }
    catch { return { available: false, reason: 'snapshot_failed' }; }
  }
  _locate(a) {
    if (!a.record.transcript) {
      try { a.record.transcript = locateJobTranscript(a.record, null, this.env); }
      catch { a.record.transcript = null; }
    }
  }
  async _workSummary(a, cleanup) {
    a.record.startSnapshot ??= await a.startSnapshot;
    a.record.endSnapshot = cleanup.gone ? await this._snapshot(a) : { available: false, reason: 'cleanup_unverified' };
    a.record.nativeRefs = { ...a.record.nativeRefs, ...a.record.terminal?.nativeRefs };
    this._locate(a);
    let transcript;
    try { if (a.record.transcript) transcript = readTranscript(a.record.transcript); }
    catch { transcript = { format: { detail: 'transcript_read_failed' }, items: [] }; }
    const items = selectTurnItems(transcript?.items ?? [], { companion: a.record.companion,
      nativeTurnId: a.record.nativeTurnId, nativeTurnIds: a.record.nativeTurnIds, interventions: a.record.interventions,
      startedAt: a.record.startedAt, finishedAt: a.record.stopDecidedAt });
    const worktree = await diffWorktrees(a.record.cwd, a.record.startSnapshot, a.record.endSnapshot, { env: this.env });
    // The adapter hands over an error that ended the job but is missing from the saved history.
    // It also hands over what the bridge denied. Only a saved command shows its own refusal.
    const { unsavedError, denied = [] } = a.record.terminal ?? {};
    const errors = denied.filter(call => !items.some(item => item.kind === 'command' && item.denied && item.toolCallId === call.toolCallId))
      .map(({ policy, kind, title }) => ({ type: 'permission_denied', message: `The "${policy}" permission policy denied ${kind}: ${title}` }));
    if (unsavedError) errors.push(unsavedError);
    // The saved history has no error for a call that the companion was still asking again at the stop. Claude names only
    // the class of the refusal, and Codex's message only counts the attempts.
    if (a.retry && ['interrupted', undefined].includes(a.record.terminal?.outcome)) {
      const { error, additionalDetails, message } = a.retry;
      errors.push({ type: 'retrying', message: [error?.message, error?.type, error, additionalDetails, message].find(said => typeof said === 'string') });
    }
    const listed = [...items, ...errors.map(error => ({ kind: 'error', error }))];
    return { summary: summarizeWork({ locator: a.record.transcript, transcript, items: listed, worktree, ended: true }),
      nativeError: items.find(item => item.kind === 'error' && item.terminal === true)?.error };
  }
  async _finish(a, cause) {
    const protocol = [];
    // After a failed turn no turn is active, but Claude would start a message it still holds.
    for (const method of [a.started && (a.nativeActive !== false || a.adapter.holdsInput?.()) ? 'interrupt' : null, 'close'].filter(Boolean)) {
      try { await bounded(this.clock, () => a.adapter[method](), 500, `${method}_timeout`); protocol.push({ method, acknowledged: true }); }
      catch (err) { protocol.push({ method, acknowledged: false, error: err.code || err.name }); }
    }
    const cleanup = await a.supervisor.terminate();
    if (a.handedOff) return a.done.promise;
    if (a.turn && a.record.interventions.length) this._recordTurn(a, { outcome: 'interrupted' });
    discardInterventions(a.record);
    a.record.cleanup = { ...cleanup, protocol, cleanupMs: this.clock.monotonic() - a.stopDecidedMono };
    const { summary: workSummary, nativeError } = await this._workSummary(a, cleanup);
    if (a.handedOff) return a.done.promise;
    let terminal = a.record.terminal;
    if (terminal?.outcome === 'completed' && nativeError) {
      terminal = a.record.terminal = { ...terminal, outcome: 'failed', cause: 'companion_error', detail: nativeError.type,
        text: appendProviderError(terminal.text, nativeError.message) };
      this._recordTurn(a, terminal);
    }
    const result = buildResult(a.record, {
      workSummary,
      outcome: terminal?.outcome || (cleanup.gone ? 'stopped' : 'failed'), cause: terminal?.cause || cause,
      detail: cleanup.gone ? terminal?.detail : 'cleanup_unverified',
      stopEvidence: a.record.cleanup, finishedAt: this.clock.now(),
    });
    if (!this.records.writeResult(result)) throw error('writer_fenced');
    a.record.state = cleanup.gone ? 'closed' : 'unknown'; this._persist(a);
    a.closed = true;
    const saved = this.records.readResult(a.record.jobId);
    this.onResult(a.record, saved);
    this.live.delete(a.record.jobId);
    a.ready.resolve(saved); a.done.resolve(saved);
    return saved;
  }
  async wait({ thread, jobId, signal, timeoutMs = 30_000 }) {
    this._requireThread(thread);
    const job = this.records.readJob(jobId);
    if (!job || job.thread !== thread) throw error('job_unknown');
    if (signal?.aborted) return this.status({ jobId });
    const result = this.records.readResult(jobId);
    if (result) return this._userNotice(thread, jobId) ?? result;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 1_200_000) throw error('invalid_wait');
    const a = this.live.get(jobId);
    if (!a || a.handedOff) return this.status({ jobId });
    const notice = this._userNotice(thread, jobId);
    if (notice) return notice;
    return new Promise(resolve => {
      const finish = value => {
        a.waiters.delete(finish);
        this.clock.clearTimeout(timer);
        signal?.removeEventListener('abort', returnStatus);
        resolve(value);
      };
      const returnStatus = () => finish(this.status({ jobId }));
      const timer = this.clock.setTimeout(returnStatus, timeoutMs);
      a.waiters.add(finish);
      signal?.addEventListener('abort', returnStatus, { once: true });
    });
  }
  _userNotice(thread, jobId) {
    const intervention = this.records.takeUserIntervention(jobId, thread);
    return intervention ? { status: 'user_intervened', jobId, intervention } : null;
  }
  _notifyUser(a) {
    for (const finish of a.waiters) {
      const notice = this._userNotice(a.record.thread, a.record.jobId);
      if (!notice) break;
      finish(notice);
    }
  }
  async intervene({ jobId, from, thread, mode, text, signal }) {
    if (!['caller', 'user'].includes(from)) throw error('INVALID_SENDER');
    if (from === 'caller') {
      this._requireThread(thread);
      const job = this.records.readJob(jobId);
      if (!job || job.thread !== thread) throw error('job_unknown');
    }
    if (typeof text !== 'string' || !text.length) throw error('INVALID_TEXT');
    const a = this.live.get(jobId);
    if (mode === undefined) mode = a?.record.interventionModes.default;
    const unavailable = reason => ({ ok: false, status: 'intervention_unavailable', reason });
    const reason = interventionUnavailable(a, mode);
    if (reason || !['steer', 'queue', 'interrupt'].includes(mode)) return unavailable(reason || 'capability');
    if (signal?.aborted) return unavailable('state');
    const input = { id: randomUUID(), from, mode, text, at: this.clock.now(), state: 'accepted' };
    a.record.interventions.push(input); this._persist(a);
    if (from === 'user') this._notifyUser(a);
    const operation = (a.inputTail ?? Promise.resolve()).then(async () => {
      if (a.stopping || a.handedOff || a.closed) return unavailable('state');
      // Claude takes a steer and an interrupt itself and reports when the message joins a turn.
      const native = mode !== 'queue' && a.adapter.intervene;
      const live = () => !a.stopping && !a.handedOff && !a.closed;
      try {
        let ack;
        if (native || mode === 'steer') { input.state = 'unanswered'; this._persist(a); }
        if (native) {
          ack = await bounded(this.clock, () => a.adapter.intervene(input), PROTOCOL_MS, 'DeliveryUnknown');
          if (live() && input.state === 'unanswered') input.state = 'delivered';
        } else if (mode === 'steer') {
          ack = await a.adapter.steer({ text, id: input.id });
          if (ack.nextPrompt) {
            if (!live()) return unavailable('state');
            input.state = 'accepted'; a.held.push(input);
          } else if (live()) { a.turn?.messages.push(input.id); input.state = 'joined'; }
        } else {
          a.held.push(input);
          if (mode === 'interrupt') await bounded(this.clock, () => a.adapter.interrupt({ drain: true }), PROTOCOL_MS, 'interrupt_timeout');
        }
        if (!a.closed && !a.handedOff) this._persist(a);
        return { ok: true, ...ack, id: input.id };
      } catch (err) {
        if (err.notTaken || input.state === 'accepted') input.state = 'not_delivered';
        a.held = a.held.filter(held => held !== input);
        if (!a.closed && !a.handedOff) this._persist(a);
        throw err;
      }
    });
    a.inputTail = operation.catch(() => {});
    return operation;
  }
  async cancel({ thread, jobId }) {
    this._requireThread(thread);
    const job = this.records.readJob(jobId);
    if (!job || job.thread !== thread) throw error('job_unknown');
    const result = this.records.readResult(jobId);
    if (result) return result;
    const a = this.live.get(jobId);
    if (!a || a.handedOff || a.closed) throw error('job_not_controlled');
    return this._close(a, 'owner_stop');
  }
  status({ jobId, thread } = {}) {
    if (!jobId && thread) jobId = this.records.readThread(thread)?.jobId;
    if (!jobId) return null;
    const job = this.records.readJob(jobId);
    if (!job) return null;
    const result = this.records.readResult(jobId);
    const live = this.live.get(jobId);
    const interventions = { default: job.interventionModes?.default ?? null,
      ...Object.fromEntries(['steer', 'queue', 'interrupt'].map(mode => [mode, !result && interventionUnavailable(live, mode) === null])) };
    return { job, result, interventions,
      state: isClosed(job, result) ? 'closed' : live && !live.handedOff ? job.state : result ? 'unknown' : 'job_not_controlled' };
  }
  // Reconciles a thread's last job at bridge start and before a follow-up, never for
  // an observer. It never signals or takes over an old runtime: only positive absence
  // permits recovery, and a helper left in a group of the job counts as present. A job
  // without a saved result belongs to the bridge or watcher that runs it while that lives.
  async recover({ thread }) {
    this._requireThread(thread);
    const jobId = this.records.readThread(thread)?.jobId;
    let checked, stopEvidence;
    for (let checks = 0; ; checks++) {
      const job = jobId && this.records.readJob(jobId);
      if (!job) return null;
      const saved = this.records.readResult(jobId);
      // Without a pid only a cleanup that ran proves that nothing was started.
      if (this.live.has(jobId) || isClosed(job, saved) || !(job.processes?.pid || job.cleanup?.gone)) return this.status({ thread });
      // The owner or the watcher can write during a listing, which then proves nothing about the
      // processes they added. Close the job only on a check of the record as it is now.
      if (stopEvidence && isDeepStrictEqual(job.processes, checked)) {
        const terminal = job.terminal;
        discardInterventions(job);
        if (!saved) this.records.writeResult(buildResult(job, {
          outcome: terminal?.outcome || 'stopped', cause: 'bridge_loss', detail: terminal?.detail,
          stopEvidence, finishedAt: this.clock.now(),
        }), job.writer);
        this.records.writeJob({ ...job, state: 'closed', cleanup: stopEvidence }, job.writer);
        return this.status({ thread });
      }
      if (checks === 3) return this.status({ thread });
      checked = job.processes;
      const supervisor = this.createSupervisor({ record: checked, clock: this.clock });
      // This runs once per start or send, so ask again when the listing itself failed.
      stopEvidence = await supervisor.verifyGone();
      for (let n = 1; stopEvidence.error && n < 5; n++) stopEvidence = await supervisor.verifyGone();
      if (!stopEvidence.gone || (stopEvidence.owner && !saved)) return this.status({ thread });
    }
  }
  async bridgeLost() {
    this.lost = true;
    const handoffs = [];
    const active = [...this.live.values()].filter((a) => !a.closed && !a.handedOff);
    for (const a of active) {
      // Claude starts a message that it still holds as soon as its turn is over, which can be before the watcher stops it.
      // The handoff does not wait for the answer.
      if (a.adapter.holdsInput?.()) a.adapter.interrupt().catch(() => {});
      this._pendingTurn(a);
      if (a.turn && a.record.interventions.length) this._recordTurn(a, { outcome: 'interrupted' });
      discardInterventions(a.record); a.held.length = 0;
      a.stopping = true; a.handedOff = true;
      this.clock.clearTimeout(a.timer); a.supervisor.stopCensus();
    }
    for (const a of active) {
      try {
        await a.supervisor.quiesce();
        try { await a.supervisor.census(); } catch {}
        a.record.processes = a.supervisor.serialize();
        if (!this.records.handoff(a.record)) throw error('writer_fenced');
        let watcher;
        try { watcher = await this.launchWatcher({ stateDir: this.records.dir, jobId: a.record.jobId }); }
        catch {
          const handedOff = this.records.readJob(a.record.jobId);
          this.records.writeJob({ ...handedOff, watcherFailure: 'watcher_spawn_failed' }, 'watcher');
          watcher = { result: await runCleanup({ records: this.records, job: a.record, clock: this.clock, createSupervisor: this.createSupervisor }) };
        }
        a.supervisor.detach();
        const response = { jobId: a.record.jobId, state: 'cleanup_pending', watcher };
        a.ready.resolve(response); a.done.resolve(response); handoffs.push(response);
      } catch (err) { handoffs.push(await this._abandon(a, err)); }
    }
    return handoffs;
  }
}
