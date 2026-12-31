import '../test/sandbox-home.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SANDBOX_HOME } from '../test/sandbox-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMPANION_IDS, getCompanionById } from './companion-registry.mjs';

const modes = {
  grok: { default: 'queue', steer: false, queue: 'bridge', interrupt: true },
  opencode: { default: 'steer', steer: true, queue: 'bridge', interrupt: true },
  copilot: { default: 'queue', steer: true, queue: 'bridge', interrupt: true },
  codex: { default: 'steer', steer: true, queue: 'bridge', interrupt: true },
  claude: { default: 'steer', steer: true, queue: 'bridge', interrupt: true },
  antigravity: { default: 'steer', steer: true, queue: 'bridge', interrupt: true },
};

test('every companion declares intervention modes once, under capabilities', () => {
  assert.deepEqual(COMPANION_IDS, new Set(Object.keys(modes)));
  for (const id of COMPANION_IDS) {
    const companion = getCompanionById(id);
    assert.deepEqual(companion.capabilities.interventions, modes[id], id);
    assert.equal(Object.isFrozen(companion.capabilities.interventions), true, id);
    assert.equal(Object.hasOwn(companion.capabilities, 'reply'), false, id);
    assert.equal(Object.hasOwn(companion.acp ?? {}, 'interventions'), false, id);
  }
});

test('Antigravity checks the macOS keychain exit status without exposing its output', () => {
  const probe = getCompanionById('antigravity').auth.probe;
  // agy 1.6.5 saves a new sign-in as antigravity-unified and removes the older antigravity item (2026-12-30).
  for (const [older, unified, authenticated] of [[0, 44, true], [44, 0, true], [0, 0, true], [44, 44, false], [1, 0, true],
    [1, 44, 'unknown'], [44, 1, 'unknown']]) {
    const result = probe({ platform: 'darwin', run(cmd, args) {
      assert.equal(cmd, 'security');
      assert.deepEqual(args.slice(0, -1), ['find-generic-password', '-s', 'gemini', '-a']);
      const status = { antigravity: older, 'antigravity-unified': unified }[args.at(-1)];
      return { ok: status === 0, status, output: 'private keychain attributes' };
    } });
    assert.equal(result.authenticated, authenticated, `antigravity ${older}, antigravity-unified ${unified}`);
    assert.doesNotMatch(result.detail, /private keychain attributes/);
  }
  assert.equal(probe({ platform: 'linux', run: () => assert.fail('unexpected keychain lookup') }).authenticated, 'unknown');
});

test('Grok starts the measured stdio agent and selects its session model', () => {
  const g = getCompanionById('grok');
  assert.equal(g?.displayName, 'Grok Build');
  assert.equal(g.runtime.adapterKind, 'acp');
  assert.equal(g.runtime.turnSelection, 'time-window');
  assert.equal(g.binaryEnv, 'GROK_BIN');
  assert.deepEqual(g.binaryNames, ['grok']);
  assert.deepEqual(g.install.commands, ['brew install --cask grok-build']);
  assert.deepEqual(g.acp.args({}), ['agent', '--always-approve', 'stdio']);
  assert.equal(g.acp.loadSession && g.acp.loadRequiresReplay, true);
  assert.deepEqual(g.acp.setModel({ sessionId: 's', model: 'fixture' }),
    ['session/set_config_option', { sessionId: 's', configId: 'model', value: 'fixture' }]);
  assert.deepEqual(new Set(g.acp.updates), new Set(['available_commands_update', 'user_message_chunk', 'agent_thought_chunk',
    'agent_message_chunk', 'session_info_update', 'config_option_update', 'tool_call', 'tool_call_update']));
});

test('Grok sign-in checks file presence or key presence and leaves custom models unknown', () => {
  const probe = getCompanionById('grok')?.auth.probe;
  assert.equal(typeof probe, 'function');
  const env = { HOME: SANDBOX_HOME, GROK_HOME: join(SANDBOX_HOME, 'custom-grok') };
  mkdirSync(env.GROK_HOME);
  assert.equal(probe({ env }).authenticated, 'unknown');
  const keyed = probe({ env: { ...env, XAI_API_KEY: 'fixture-secret' } });
  assert.equal(keyed.authenticated, true);
  assert.doesNotMatch(keyed.detail, /fixture-secret/);
  writeFileSync(join(env.GROK_HOME, 'auth.json'), '', { mode: 0 });
  assert.equal(probe({ env }).authenticated, true);
});

test('Grok keeps all six native prompt counters and the reported model', () => {
  const usage = getCompanionById('grok')?.acp.usage;
  assert.equal(typeof usage, 'function');
  assert.equal(usage({ result: { usage: { inputTokens: 1 } } }), null);
  assert.deepEqual(usage({ result: { _meta: { modelId: 'fixture', usage: { inputTokens: 11, outputTokens: 7,
    cachedReadTokens: 5, cacheCreationTokens: 3, reasoningTokens: 2, totalTokens: 18 } } } }),
  { source: 'grok-acp', input_tokens: 11, output_tokens: 7, cached_input_tokens: 5,
    cache_write_input_tokens: 3, reasoning_output_tokens: 2, total_tokens: 18, model: 'fixture' });
});
