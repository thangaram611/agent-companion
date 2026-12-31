import { createHash } from 'node:crypto';

const sorted = values => [...new Set(values)].sort();
export const canonical = value => JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v, 2);

// The updates that the adapter reads of a scripted turn: all of them come before the turn's answer. Copilot sends the
// rest (its commands, options, title) at any time, and which came in time differed from run to run.
const turnUpdates = ['agent_message_chunk', 'tool_call', 'tool_call_update'];

export function acpSurface(init, session, updates) {
  const surface = { protocolVersion: init.protocolVersion, agentCapabilities: init.agentCapabilities,
    authMethods: sorted(init.authMethods.map(m => m.id)), ...(init._meta?.steering && { steering: init._meta.steering }) };
  if (!session) return { ...surface, sessionOptions: 'unprobed (requires sign-in)' };
  return { ...surface, configOptions: Object.fromEntries(session.configOptions.map(({ id, type, category, options }) =>
    [id, { type, category, ...(id !== 'model' && options && { values: sorted(options.flatMap(o => o.options || [o]).map(o => o.value)) }) }])),
    ...(session.modes && { modes: sorted(session.modes.availableModes.map(m => m.id)) }),
    ...(updates && { updates: turnUpdates.filter(kind => updates.includes(kind)) }) };
}

export function grokSurface(init, session, argv) {
  const { protocolVersion, authMethods, agentCapabilities, configOptions } = acpSurface(init, session);
  const { loadSession, ...otherCapabilities } = agentCapabilities;
  const used = {}, other = {};
  for (const [id, option] of Object.entries(configOptions)) {
    (id === 'model' || option.category === 'thought_level' ? used : other)[id] = option;
  }
  return { used: { argv, protocolVersion, authMethods, agentCapabilities: { loadSession }, configOptions: used },
    other: { agentCapabilities: otherCapabilities, configOptions: other } };
}

export function claudeSurface(frames, paths) {
  const events = {};
  for (const f of frames) {
    const label = [f.type, f.subtype, f.event?.type].filter(Boolean).join('/');
    events[label] = sorted([...(events[label] || []), ...Object.keys(f)]);
  }
  const result = frames.find(f => f.type === 'result');
  const init = frames.find(f => f.type === 'system' && f.subtype === 'init');
  if (!init || !result || result.is_error !== false) throw new Error('Claude scripted turn did not succeed');
  return { version: init.claude_code_version, surface: { argvAccepted: true, capabilities: sorted(init.capabilities), events, paths: sorted(paths),
    usage: Object.keys(result.usage).sort(), is_error: result.is_error, num_turns: result.num_turns, text: result.result } };
}

// Hash the resolved tree bottom-up. Cache shared schemas so the event union
// stays cheap. A cycle refers back to an ancestor by depth, independent of name.
// `used` names what the adapter reads, so a diff says which side a change is on.
export function openapiSurface(spec, used) {
  const digest = value => createHash('sha256').update(canonical(value)).digest('hex').slice(0, 16);
  const cache = new Map();
  function shape(value, stack = [], map = false) {
    if (Array.isArray(value)) return value.map(v => shape(v, stack));
    if (!value || typeof value !== 'object') return value;
    if (!map && value.$ref) {
      const { $ref: ref, ...siblings } = value;
      const cycle = stack.indexOf(ref);
      if (cycle !== -1) { cycles++; return { ancestor: stack.length - cycle }; }
      let resolved = cache.get(ref);
      if (!resolved) {
        const target = ref.startsWith('#/') ? ref.slice(2).split('/').reduce((v, k) =>
          v?.[k.replaceAll('~1', '/').replaceAll('~0', '~')], spec) : undefined;
        if (target === undefined) throw new Error('Unresolved OpenAPI reference ' + ref);
        // A result with a back-reference depends on its ancestors.
        const previous = cycles;
        resolved = shape(target, [...stack, ref]);
        if (previous === cycles) cache.set(ref, resolved);
      }
      const constraints = shape(siblings, stack);
      return Object.keys(constraints).length ? { allOf: [resolved, constraints] } : resolved;
    }
    return Object.fromEntries(Object.entries(value)
      .filter(([k]) => map || !['description', 'summary', 'title', 'example', 'examples', '$comment'].includes(k))
      .map(([k, v]) => [k, digest(shape(v, stack, !map && ['properties', 'patternProperties', 'headers', 'content', 'responses', '$defs'].includes(k)))]));
  }
  let cycles = 0;
  const surface = { used: { operations: {}, events: {} }, other: { operations: {}, events: {} } };
  for (const [path, item] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(item)) {
      if (!/^(get|put|post|delete|options|head|patch|trace)$/.test(method)) continue;
      const body = shape({ parameters: [...item.parameters || [], ...op.parameters || []],
        ...(op.requestBody && { requestBody: op.requestBody }), responses: op.responses || {} });
      const key = method.toUpperCase() + ' ' + path;
      surface[used.operations.includes(key) ? 'used' : 'other'].operations[key] = digest(body);
    }
  }
  const union = spec.components?.schemas?.V2Event?.anyOf;
  if (!union) throw new Error('OpenAPI spec has no V2Event union');
  for (const { $ref } of union) {
    const schema = spec.components.schemas[$ref.split('/').at(-1)];
    for (const type of schema.properties?.type?.enum || []) {
      surface[used.events.test(type) ? 'used' : 'other'].events[type] = digest(shape(schema));
    }
  }
  return surface;
}

export function compare(a, b) {
  const diff = { removed: [], changed: [], added: [] };
  function walk(x, y, path) {
    if (canonical(x) === canonical(y)) return;
    if (Array.isArray(x) && Array.isArray(y)) {
      for (const v of x.filter(v => !y.includes(v))) diff.removed.push(path + ' ' + JSON.stringify(v));
      for (const v of y.filter(v => !x.includes(v))) diff.added.push(path + ' ' + JSON.stringify(v));
    } else if (x && y && typeof x === 'object' && typeof y === 'object' && !Array.isArray(x) && !Array.isArray(y)) {
      for (const k of sorted([...Object.keys(x), ...Object.keys(y)])) walk(x[k], y[k], path ? path + '.' + k : k);
    } else if (x === undefined) diff.added.push(path);
    else if (y === undefined) diff.removed.push(path);
    else diff.changed.push(path + ' ' + JSON.stringify(x) + ' → ' + JSON.stringify(y));
  }
  walk(a, b, '');
  return diff;
}
