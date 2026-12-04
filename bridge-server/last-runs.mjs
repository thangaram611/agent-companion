import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { stateDirs } from '../lib/hosts/index.mjs';
import { modelName } from '../lib/model-name.mjs';
import { COMPANION_IDS } from '../lib/companion-registry.mjs';
import { Records } from './controller/records.mjs';

// OpenCode reports its model as { providerID, id, variant }: named as every view names it.
function reported(run, key) {
  return [run.terminal?.[key], run.progress?.[key], run[key]]
    .map(value => key === 'effectiveModel' ? modelName(value) : value)
    .find(value => typeof value === 'string' && value.trim()) ?? null;
}

function* hostRecords(env, kind, warnings) {
  for (const { host, dir } of stateDirs(env)) {
    const records = new Records({ dir });
    let files;
    try { files = readdirSync(join(dir, kind), { withFileTypes: true }); }
    catch (err) {
      if (err.code !== 'ENOENT') warnings?.push(host + ' job records: ' + err.code);
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      const id = file.name.slice(0, -5);
      try { yield { host, record: kind === 'jobs' ? records.readJob(id) : records.readResult(id) }; }
      catch (err) {
        warnings?.push(host + ' job record ' + file.name + ': ' + (err.code || 'invalid record'));
      }
    }
  }
}

// The CLI shows one run. The catalog can cite different runs for model and effort.
export function lastRuns(env, warnings) {
  const latest = new Map();
  const now = Date.now();
  for (const { host, record: run } of hostRecords(env, 'jobs', warnings)) {
    const { companion, startedAt } = run ?? {};
    if (!COMPANION_IDS.has(companion) || typeof startedAt !== 'number' || !Number.isFinite(new Date(startedAt).getTime())) continue;
    const model = reported(run, 'effectiveModel');
    const effort = reported(run, 'effectiveEffort');
    if (!model && !effort) continue;
    const report = { model, effort, source: 'last run', host, startedAt, ageMs: Math.max(0, now - startedAt) };
    const entry = latest.get(companion) ?? {};
    const newerThan = previous => !previous || startedAt > previous.startedAt;
    if (newerThan(entry.run)) entry.run = report;
    if (model && newerThan(entry.model)) entry.model = report;
    if (effort && newerThan(entry.effort)) entry.effort = report;
    latest.set(companion, entry);
  }
  return latest;
}

// Only the published result establishes the final outcome of a job.
export function lastVerifiedTimes(env, checks) {
  const times = new Map();
  function remember(id, ms) {
    if (!COMPANION_IDS.has(id) || !Number.isFinite(new Date(ms).getTime())) return;
    if (!times.has(id) || ms > times.get(id)) times.set(id, ms);
  }
  for (const [id, check] of Object.entries(checks ?? {})) {
    if (typeof check?.verifiedAt === 'string') remember(id, Date.parse(check.verifiedAt));
  }
  for (const { record } of hostRecords(env, 'results')) {
    if (record?.outcome === 'completed' && typeof record.finishedAt === 'number') {
      remember(record.companion, record.finishedAt);
    }
  }
  return new Map(Array.from(times, ([id, ms]) => [id, new Date(ms).toISOString()]));
}

export const verificationSummary = at => at ? 'verified ' + at : 'not verified';
