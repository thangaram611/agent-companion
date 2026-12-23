// Capture-only transformations. Never feed these values back to the live agent.
// Semantic ids (model, config, mode, permission option) are protocol vocabulary.
const opaqueId = /^(agent(?:Instance)?|subagent|session|tool_?call|thread|turn|message|request|terminal|trace|span)_?id$/i;
const secret = /gh[pousr]_|github_pat_|\bsk-|Bearer\s+/i;

// Grok embeds a child session UUID in prose before it sends subagent_spawned,
// and embeds the same UUID in its wake prompt id.
const uuid = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi;

const dashPath = path => path.slice(1).replaceAll('/', '-');

export function createScrubber({ companion, paths = [], forbidden = [] } = {}) {
  const replacements = new Map();
  for (const [from, to] of paths) {
    if (!from) continue;
    // Grok reports both macOS aliases, including inside encoded session paths.
    const aliases = [from];
    if (/^\/private\/(?:var|tmp)(?:\/|$)/.test(from)) aliases.push(from.slice('/private'.length));
    for (const path of aliases) {
      replacements.set(path, to);
      replacements.set(encodeURIComponent(path), encodeURIComponent(to));
      replacements.set(dashPath(path), dashPath(to));
    }
  }
  const longestFirst = [...replacements.keys()].sort((a, b) => b.length - a.length);
  const pathPattern = replacements.size && new RegExp(longestFirst.map(RegExp.escape).join('|'), 'g');
  // Copilot's tool titles keep only the end of a long path: `Creating ...8hr0000gp/T/run/work/a.txt`.
  const shortened = (all, tail) => {
    for (const path of longestFirst) for (let i = 1; i <= path.lastIndexOf('/'); i++) {
      if (tail.startsWith(path.slice(i))) return replacements.get(path) + tail.slice(path.length - i);
    }
    return all;
  };
  const ids = new Map();
  const renumber = (kind, value) => {
    if (value == null) return value;
    if (!ids.has(kind)) ids.set(kind, new Map());
    const values = ids.get(kind);
    if (!values.has(value)) values.set(value, typeof value === 'number' ? values.size + 1 : `${kind}-${values.size + 1}`);
    return values.get(value);
  };
  const replaceText = value => {
    if (pathPattern) value = value.replace(pathPattern, path => replacements.get(path)).replace(/\.\.\.([^\s.]\S*)/g, shortened);
    return companion === 'grok' ? value.replace(uuid, id => renumber('uuid', id)) : value;
  };
  const walk = value => {
    if (typeof value === 'string') return replaceText(value);
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (key === 'hostname') return [key, 'fixture-host'];
      if (key === 'workflowPath' && typeof item === 'string') return [key, '/fixture/workflows/' + renumber('workflow', item)];
      const kind = opaqueId.exec(key)?.[1].toLowerCase().replaceAll('_', '');
      const clean = walk(item);
      return [replaceText(key), kind && clean === item && ['string', 'number'].includes(typeof item) ? renumber(kind, item) : clean];
    }));
  };
  return value => {
    // Check before normalizing ids too: a credential used as an id must not
    // disappear into the id map and quietly turn a bad capture into a good one.
    if (secret.test(JSON.stringify(value))) throw new Error('Refusing ACP capture: token-like text');
    const clean = walk(value);
    if (value.frame?.id != null) {
      const requester = value.frame.method ? value.dir : value.dir === 'agent' ? 'client' : 'agent';
      clean.frame.id = renumber(`rpc-${requester}`, value.frame.id);
    }
    const serialized = JSON.stringify(clean);
    if (secret.test(serialized) || forbidden.some(part => part && serialized.includes(part))) {
      throw new Error('Refusing ACP capture: private text remains after scrubbing');
    }
    return clean;
  };
}
