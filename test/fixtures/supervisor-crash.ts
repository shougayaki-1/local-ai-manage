import { join } from 'node:path';
import { fakeRun } from '../../src/v2/fakes.ts';
import { macOSHost } from '../../src/v2/supervisor/macos.ts';
import { WorkerSupervisor } from '../../src/v2/supervisor/supervisor.ts';
import { ownedFixture } from './owned.ts';
import { temporaryJournal } from './supervisor-journal.ts';

const dir = process.argv[2]!;
const { journal, faults } = temporaryJournal(join(dir, 'journal'));
const f = ownedFixture({ after() {} });
const host = await macOSHost(join(dir, 'worker.cjs'), dir, async (io, spec) => {
  for await (const line of io.output) {
    if (String(line).trim() === 'ready') return { effectiveRoute: spec.route, run: fakeRun().run };
  }
  throw new Error('worker_not_ready');
});
const supervisor = new WorkerSupervisor({ deps: f.deps, journal, host, clock: { now: () => 110 },
  external: { verify: async () => 'unknown' } });
faults.after = state => {
  if (state.decision?.kind !== 'spent') return;
  if (process.argv[3] === 'spent' && !state.decision.process
    || process.argv[3] === 'spawn' && state.decision.process) process.exit(71);
};
await supervisor.start(f.intent, { kind: 'fresh', prompt: 'synthetic' }, f.audit);
if (process.argv[3] === 'killed') process.kill(process.pid, 'SIGKILL');
process.exit(71);
