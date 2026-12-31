// The CLI dialect shared by dispatch, onboarding and readiness diagnostics.
import { readFileSync } from 'node:fs';

export function openCodeCliMajor(version) {
  return Number(String(version || '').match(/\bv?(\d+)\.\d+(?:\.\d+)?/)?.[1] || 0);
}

// What an OpenCode process we start needs in its environment, so that its server
// leaves the owner's automations alone. OpenCode ends its own Bun options with
// `--`, so BUN_OPTIONS cannot preload; this variable still does. Sent as text
// because an upgrade can delete this install under a live bridge, and Bun refuses
// to start without a preload file. Percent-encoding was ignored.
export const automationsGuard = () => ({ BUN_INSPECT_PRELOAD: 'data:text/javascript;base64,'
  + readFileSync(new URL('../bridge-server/adapters/opencode-guard.mjs', import.meta.url)).toString('base64') });

export function probeOpenCodeAuth({ run, install }) {
  if (openCodeCliMajor(install.version) < 2) {
    const result = run(install.binary, ['models']);
    return { authenticated: Boolean(result.ok && result.output), detail: 'model listing' };
  }
  // V2 did not list this machine's working pinned model. Check native
  // connection metadata instead, without exposing provider secrets. The command
  // starts a server of its own, and the guard knows both by their arguments:
  // change them in both files.
  const result = run(install.binary, ['auth', 'list', '--standalone', '--format', 'json'], { env: automationsGuard() });
  if (!result.ok) return { authenticated: 'unknown', detail: 'native credential check failed' };
  let integrations;
  try { integrations = JSON.parse(result.output); }
  catch { return { authenticated: 'unknown', detail: 'native credential metadata was unreadable' }; }
  if (!Array.isArray(integrations)) return { authenticated: 'unknown', detail: 'native credential metadata was not a list' };
  return { authenticated: integrations.some(i => Array.isArray(i.connections) && i.connections.length > 0), detail: 'native provider connections' };
}
