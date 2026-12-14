// Fake fixture only; deliberately no path, credential, model or prompt flags.
import { rmSync } from 'node:fs';
import {
  createFakeSiwcPeer, createSiwcSimulation, fakeSiwcCalls, inspectSiwcSimulation,
  siwcSimulationBinding,
} from '../test/support/siwc-simulation.ts';

if (process.argv.length !== 2) {
  process.stderr.write('Usage: node scripts/v2-siwc-simulation.mjs (no arguments; synthetic only)\n');
  process.exitCode = 2;
} else {
  const run = createSiwcSimulation();
  try {
    const peer = createFakeSiwcPeer();
    const fixture = await run.attempt(peer);
    process.stdout.write(JSON.stringify({
      mode: 'synthetic-only',
      issue: siwcSimulationBinding.issue,
      realServiceReady: false,
      deployed: false,
      fakeCalls: fakeSiwcCalls(peer),
      ledger: inspectSiwcSimulation(run.directory),
      outcome: fixture,
    }, null, 2) + '\n');
  } finally {
    run.close();
    rmSync(run.directory, { recursive: true, force: true });
  }
}
