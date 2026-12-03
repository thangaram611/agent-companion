#!/usr/bin/env node
// Environment diagnostics for agent-companion.

import { launcherCommand } from '../lib/ui-launcher.mjs';
import { lastCompanionChecks } from '../lib/companion-diagnostics.mjs';
import { writeCompanionChecks } from '../lib/state.mjs';
import { inspectDoctor, renderDoctorReport } from '../lib/doctor.mjs';

const args = process.argv.slice(2);
const usage = `Usage: ${launcherCommand('doctor')} [--json] [--help]`;
const unknown = args.find(arg => !['--json', '-h', '--help'].includes(arg));
if (unknown) {
  console.error(`Unknown argument: ${unknown}\n${usage}`);
  process.exit(2);
}
if (args.includes('--help') || args.includes('-h')) {
  console.log(usage);
  process.exit(0);
}
const asJson = args.includes('--json');
const report = await inspectDoctor();
writeCompanionChecks(lastCompanionChecks());

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(renderDoctorReport(report));
}

process.exit(report.ok ? 0 : 1);
