import { truncateChars, MAX_SUMMARY_CHARS } from '../../lib/text-utils.mjs';
import { usageFromOpenCodeInfo, sumUsage } from '../../lib/usage.mjs';

export function parseOpenCodeModel(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const slash = s.indexOf('/');
  if (slash <= 0 || slash === s.length - 1) return null;
  return { providerID: s.slice(0, slash), modelID: s.slice(slash + 1) };
}

// OpenCode 2.x session events identify their session in data.sessionID.
// A continuation is a new execution of the same prompt: its text starts again, and its steps' usage adds
// up with that of the executions before it.
export function createTurnAccumulator(sessionId) {
  let pending = '';
  // Assistant messages keep their text and reasoning parts by ordinal.
  const messages = new Map();
  let latestMessage;
  let messageError = null;
  let terminal = null; // { status }
  let sawEvent = false;

  function partText(map) {
    return map ? Array.from(map.values(), s => String(s || '')).join('') : '';
  }

  const usageByMessage = new Map(); // Latest step usage per assistant message.

  function ensureMessage(id) {
    if (!messages.has(id)) messages.set(id, { textParts: new Map(), reasoning: new Map(), tools: new Map() });
    return messages.get(id);
  }

  function onEvent(evt) {
    const data = evt?.data;
    const type = String(evt?.type || '');
    if (!data || data.sessionID !== sessionId || !type.startsWith('session.')) return;
    sawEvent = true;
    if (type.startsWith('session.execution.')) {
      const status = { succeeded: 'completed', interrupted: 'cancelled', failed: 'failed' }[type.split('.').at(-1)];
      if (status) {
        if (data.error) messageError = data.error.message;
        terminal = { status };
      }
      if (type === 'session.execution.started') terminal = latestMessage = messageError = null;
      return;
    }
    const id = data.assistantMessageID;
    if (!id) return;
    const message = ensureMessage(id);
    latestMessage = message;
    if (type === 'session.step.started') message.model = data.model?.id;
    if (type === 'session.step.ended' || type === 'session.step.failed') {
      const usage = usageFromOpenCodeInfo({ ...data, modelID: message.model }, 'opencode-server');
      if (usage) usageByMessage.set(id, usage);
      if (data.error) messageError = data.error.message;
    }
    const textKind = type.match(/^session\.(text|reasoning)\.(delta|ended)$/);
    if (textKind) {
      const parts = textKind[1] === 'text' ? message.textParts : message.reasoning;
      const key = data.ordinal;
      parts.set(key, textKind[2] === 'ended' ? data.text : (parts.get(key) || '') + data.delta);
    }
    if (type === 'session.tool.input.started' || type === 'session.tool.called') {
      const tool = message.tools.get(data.id) || { name: data.name, input: {} };
      if (data.input) tool.input = data.input;
      message.tools.set(data.id, tool);
    }
  }

  return {
    // Feed raw SSE text; parses complete `\n\n`-delimited frames.
    push(text) {
      pending += text;
      let idx;
      while ((idx = pending.indexOf('\n\n')) !== -1) {
        const frame = pending.slice(0, idx);
        pending = pending.slice(idx + 2);
        consumeFrame(frame);
      }
    },
    // Flush a trailing partial frame (used on stream close).
    flush() {
      if (pending.trim()) consumeFrame(pending);
      pending = '';
    },
    toolCall(messageId, id) { return messages.get(messageId)?.tools.get(id); },
    get terminal() { return terminal; },
    get sawEvent() { return sawEvent; },
    // The model has said something in a step that has not reported its tokens, or ended without them.
    get uncounted() { return [...messages].some(([id, m]) => !usageByMessage.has(id) && m.textParts.size + m.reasoning.size + m.tools.size > 0); },
    snapshot() {
      const out = {
        message: truncateChars(partText(latestMessage?.textParts), MAX_SUMMARY_CHARS),
        thoughts: truncateChars(partText(latestMessage?.reasoning), MAX_SUMMARY_CHARS),
        toolCalls: [...messages.values()].flatMap(m => [...m.tools.values()]).map(t => ({ name: t.name, input: t.input })),
        error: messageError,
      };
      const usage = sumUsage([...usageByMessage.values()]);
      if (usage) out.usage = usage;
      return out;
    },
  };

  function consumeFrame(frame) {
    for (const line of frame.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const json = trimmed.slice(5).trim();
      if (!json) continue;
      let evt;
      try { evt = JSON.parse(json); } catch { continue; }
      onEvent(evt);
    }
  }
}

