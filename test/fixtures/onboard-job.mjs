// Run the setup CLI with one controller-owned job and no native processes.
import { fakeAdapter } from '../controller/helpers.mjs';
import { main } from '../../scripts/onboard.mjs';

const adapter = fakeAdapter({
  start({ model, effort }) { console.error(`fixture job started model=${model ?? '-'} effort=${effort ?? '-'}`); },
  historyError: process.env.FIXTURE_JOB_ERROR,
});
adapter.terminal.resolve({ outcome: 'completed', text: 'ready' });
await main({
  providers: { [process.env.FIXTURE_JOB_COMPANION || 'codex']: { ready: true, enabled: true, modelAllowed: () => true, create: () => adapter } },
  createSupervisor: () => ({ terminate: async () => ({ gone: true }) }),
});
