// This demo never starts authentication. It only exercises built-in fake data.
import { rmSync } from 'node:fs';
import {
  createSyntheticConsentSession, createSyntheticConsentPeer,
  inspectSyntheticConsentSession, syntheticConsentCounters,
} from '../test/support/siwc-consent-fixture.ts';

if (process.argv.length !== 2) {
  process.stderr.write('Usage: node scripts/v2-siwc-consent-fixture.mjs (synthetic only; no arguments)\n');
  process.exitCode = 2;
} else {
  const run = createSyntheticConsentSession();
  try {
    const peer = createSyntheticConsentPeer();
    const outcome = await run.register(peer);
    const counts = syntheticConsentCounters(peer), inspection = inspectSyntheticConsentSession(run.directory);
    process.stdout.write(JSON.stringify({ mode: 'synthetic-only', counts, outcome, inspection }, null, 2) + '\n');
    if (outcome.status !== 'verified-synthetic-receipt' || !inspection.fixtureReceiptValidated
      || counts.callbacks !== 1 || counts.exchanges !== 1) process.exitCode = 3;
  } finally {
    run.close();
    rmSync(run.directory, { recursive: true, force: true });
  }
}
