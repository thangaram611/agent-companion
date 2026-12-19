// Environment diagnostics shared by the CLI doctor and MCP status surface.
//
// Health is companion-aware: the bridge lets you attach your companion, so a
// doctor run is OK when the common prerequisites pass AND the configured companion
// (or, if none is configured, at least one selectable companion) is ready. Copilot is
// never required for an OpenCode-only install, and vice versa.

import { launcherCommand } from './ui-launcher.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runtimeRoot } from './hosts/runtime.mjs';
import {
  inspectCompanions,
  companionReadinessSummary,
  probeCommand,
  probeInstall,
  memoizeProbe,
} from './companion-diagnostics.mjs';
import { getCompanionById } from './companion-registry.mjs';
import { HOSTS } from './hosts/index.mjs';
import { lastVerifiedTimes, verificationSummary } from '../bridge-server/last-runs.mjs';
import { readCompanionChecks, readDefaultCompanion } from './state.mjs';
// Doctor used to carry its own copy of this helper. They drifted: the copy in
// companion-diagnostics.mjs was the only one anyone thought to look at, so neither
// got a timeout. One shared probe (see probeCommand's comment for why the
// timeout matters) means there is nowhere left for that to happen.
const runCommand = probeCommand;

function commandVersion(cmd, args = ['--version'], run = runCommand) {
  const result = run(cmd, args);
  return { found: result.ok, version: result.ok ? result.output.split('\n')[0] : null };
}

function nodeInfo(nodeVersion = process.versions.node) {
  const cleanVersion = String(nodeVersion || '').replace(/^v/, '');
  const major = Number(cleanVersion.split('.')[0]);
  return {
    found: true,
    version: `v${cleanVersion}`,
    ok: major >= 26,
    required: '>=26',
  };
}

function installedPlugin(host, env, bin, probe, needs) {
  if (host === HOSTS.opencode) {
    const file = join(host.configDir(env), 'plugins', 'agent-companion', 'package.json');
    try { return JSON.parse(readFileSync(file, 'utf8')).name === 'agent-companion'; }
    catch (err) { return err.code === 'ENOENT' ? false : null; }
  }
  const codex = host === HOSTS.codex;
  // Codex asks its remote catalog unless the listing names a marketplace. On
  // 0.179.0 that request did not return (measured 2026-12-19) and the doctor
  // waited the whole probe limit; the named listing answered in 1 s.
  const result = probe(bin, ['plugin', 'list', '--json', ...(codex ? ['--marketplace', 'agent-companion'] : [])], { timeoutMs: 20_000 });
  if (!result.ok) return null;
  try {
    const list = JSON.parse(result.output);
    if (host === HOSTS.claude) {
      const matches = list.filter(p => p.id === 'agent-companion@agent-companion');
      if (matches.length && matches.every(p => p.enabled === false)) {
        needs.push({ message: 'Enable the installed plugin.', command: 'claude plugin enable agent-companion@agent-companion' });
      }
      return matches.length > 0;
    }
    return codex
      ? list.installed.some(p => p.pluginId === 'agent-companion@agent-companion' && p.installed)
      : list.some(p => p.name === 'agent-companion' && p.marketplace === 'agent-companion');
  } catch { return null; }
}

export function inspectHosts(env, probe) {
  return Object.fromEntries(Object.values(HOSTS).map(host => {
    const descriptor = getCompanionById(host.id);
    const { installed: found, version, binary } = probeInstall(descriptor, env, probe);
    const cli = { found, version: found ? version ?? '' : null };
    if (host === HOSTS.codex) cli.pluginAdd = found && probe(binary, ['plugin', 'add', '--help']).ok;
    let installMarkerPresent = false;
    try { installMarkerPresent = readFileSync(join(host.stateDir(env), '.host'), 'utf8').trim() === host.id; }
    catch { /* no install marker */ }
    const needs = [];
    if (found && cli.pluginAdd === false) {
      needs.push({ message: 'Update Codex for plugin add support.', command: descriptor.install.commands[0] });
    }
    const installed = found ? installedPlugin(host, env, binary, probe, needs) : null;
    const cloneLoad = installed === false && installMarkerPresent && host.cloneLoad;
    return [host.id, { ...cli, installMarkerPresent, installed, needs, ...(cloneLoad && { cloneLoad }),
      installCommands: installed === false && !cloneLoad ? host.installCommands : [] }];
  }));
}

export function hostInUse({ installed, installMarkerPresent }) {
  return installed === true || installMarkerPresent;
}

export function inspectCompanionsWithVerification({ env, ...options }) {
  const companions = inspectCompanions({ env, ...options });
  const verifiedTimes = lastVerifiedTimes(env, readCompanionChecks());
  for (const companion of Object.values(companions)) {
    companion.verifiedAt = verifiedTimes.get(companion.id) ?? null;
    companion.verified = companion.verifiedAt !== null;
  }
  return companions;
}

export function buildDoctorReport({
  run = runCommand,
  env = process.env,
  nodeVersion = process.versions.node,
} = {}) {
  // Share repeated prerequisite probes within this report.
  const probe = memoizeProbe(run);
  const defaultCompanion = readDefaultCompanion(env);
  const companions = inspectCompanionsWithVerification({ run: probe, env, configuredCompanion: defaultCompanion.companion });
  const report = {
    node: nodeInfo(nodeVersion),
    npm: commandVersion('npm', ['--version'], probe),
    jq: commandVersion('jq', ['--version'], probe),
    ...inspectHosts(env, probe),
    defaultCompanion,
    companions,
    runtime: Object.fromEntries(Object.values(HOSTS).map(host => {
      const dir = runtimeRoot(host, env);
      return [host.id, { dir, bridgeLog: env.AGENT_BRIDGE_LOG_FILE || join(dir, 'agent-bridge.log') }];
    })),
  };

  const commonOk = Boolean(
    report.node.ok &&
    report.npm.found &&
    Object.keys(HOSTS).some(id => report[id].found)
  );

  // Companion health: a configured companion must have no hard blockers. With no
  // companion configured, at least one supported companion must be selectable
  // (ready), and we flag that no default is saved.
  let companionOk;
  const warnings = [];
  if (defaultCompanion.companion) {
    const t = companions[defaultCompanion.companion];
    companionOk = Boolean(t && t.ready);
    if (!t) {
      warnings.push(`Configured default companion "${defaultCompanion.companion}" is not a supported companion.`);
    }
  } else {
    const readyIds = Object.values(companions).filter((t) => t.ready).map((t) => t.id);
    companionOk = readyIds.length > 0;
    if (companionOk) {
      warnings.push(`No default companion is saved. Name a companion in a request and it becomes the default, or run \`${launcherCommand('setup', env)}\`.`);
    } else {
      warnings.push(`No companion is ready. Run \`${launcherCommand('setup', env)} --list-companions\` to see install/auth next steps.`);
    }
  }

  report.warnings = warnings;
  report.ok = Boolean(commonOk && companionOk);

  return report;
}

// The common prerequisite report is synchronous. The CLI also checks the
// live host endpoints without blocking a bridge or sending a user message.
export async function inspectDoctor(options = {}) {
  const report = buildDoctorReport(options);
  for (const host of Object.values(HOSTS)) {
    if (host.diagnostics && hostInUse(report[host.id])) {
      const { needs, ...facts } = await host.diagnostics(options.env ?? process.env);
      Object.assign(report[host.id], facts).needs.push(...needs);
    }
  }
  return report;
}

export function renderDoctorReport(report) {
  const lines = [
    `agent-companion doctor: ${report.ok ? 'ok' : 'needs attention'}`,
    `node:    ${report.node.version} (${report.node.ok ? 'ok' : `requires ${report.node.required}`})`,
    `npm:     ${report.npm.version || 'missing'}`,
    `jq:      ${report.jq.version || 'missing'} (needed only for setup.sh)`,
  ];
  for (const host of Object.values(HOSTS)) {
    const { version, found, installed, pluginAdd, installMarkerPresent, detail, installCommands, needs, cloneLoad } = report[host.id];
    const status = installed === null ? 'unknown' : installed ? 'installed'
      : cloneLoad ? 'loaded per session from a clone (' + cloneLoad + ')' : 'absent';
    lines.push(host.displayName + ':', '  CLI ' + (found ? 'found (' + version + ')' : 'missing') + ', plugin ' + status);
    if (found && pluginAdd !== undefined) lines.push('  plugin add: ' + (pluginAdd ? 'ok' : 'missing'));
    if (installMarkerPresent) lines.push('  install marker present');
    if (detail) lines.push('  ' + detail);
    for (const need of needs) lines.push('  Needs: ' + need.message, '    ' + need.command);
    if (installCommands.length) lines.push('  Install:', ...installCommands.map(command => '    ' + command));
  }
  lines.push(`default companion: ${report.defaultCompanion.companion || 'unset'} (${report.defaultCompanion.source})`);
  if (!report.node.ok) {
    lines.push(`agent-companion: Node.js 26 or newer is required (found ${report.node.version}). Upgrade with \`brew upgrade node\`, or install the current LTS from https://nodejs.org.`);
  }
  for (const t of Object.values(report.companions)) {
    const verification = t.ready ? ' — ' + verificationSummary(t.verifiedAt) : '';
    lines.push(`  - ${companionReadinessSummary(t, verification)}`);
    if (t.configuredDefault && t.nextSteps[0]) lines.push(`    Next: ${t.nextSteps[0]}`);
  }
  for (const w of report.warnings || []) lines.push(`! ${w}`);
  return lines.join('\n');
}
