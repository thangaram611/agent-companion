// Import this FIRST in any suite whose static imports reach lib/state.mjs or
// lib/runtime-paths.mjs — directly or through validation.mjs,
// companion-registry, onboard.mjs, the adapters, or server.mjs.
//
//   import '../test/sandbox-home.mjs';
//   import { validateAgentArgs } from './validation.mjs';
//
// ESM evaluates a module's imports in statement order, so this runs before
// state.mjs binds BASE_DIR at import — which is the only moment that matters,
// and the reason a `process.env.X = …` line in the suite body is too late for
// a static import (it runs after every import has already evaluated). Suites
// that `await import()` after setting their own env keep working: `??=` leaves
// a value that is already set alone.
//
// Why a sandbox is mandatory: under `node --test`, lib/hosts/index.mjs's
// refuseRealHomeUnderTest throws on any path under the operator's real
// account home (see test/runtime-sandbox-guard.test.mjs), because a suite
// that read or wrote live state kept the retired shared codex broker alive for 30 min
// per run (measured 2026-08-28). Everything here lands under os.tmpdir().
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const SANDBOX_HOME = mkdtempSync(join(tmpdir(), 'ac-sandbox-home-'));
// Also isolate the default XDG path when a caller injects an env without HOME.
process.env.HOME = SANDBOX_HOME;
process.env.AGENT_COMPANION_HOME ??= join(SANDBOX_HOME, 'agent-companion');
process.env.AGENT_RUNTIME_DIR ??= join(SANDBOX_HOME, 'runtime');
// Removed on exit, not in test.after: a helper child that imports this and
// ends with process.exit() ran no after hook and left its folder behind.
process.on('exit', () => rmSync(SANDBOX_HOME, { recursive: true, force: true }));
