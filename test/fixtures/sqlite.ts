import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecutionSnapshot } from '../../src/v2/ports.ts';
import { SQLiteExecutionStore } from '../../src/v2/sqlite/store.ts';

export class FixtureStore extends SQLiteExecutionStore {
  constructor(initial: readonly ExecutionSnapshot[], path = ':memory:') {
    super(path);
    try {
      this.seedFixtures(initial);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  // The shared suite has no Gate. Supply a matching cleared run before its confirmation CAS.
  override async commitReleasedAttempt(...args: Parameters<SQLiteExecutionStore['commitReleasedAttempt']>) {
    const [, execution, status] = args;
    const intent = execution.launchIntent;
    if (intent && status === 'confirmed' && !this.ledger.cleared(intent.repositoryId, intent.gateRunId)) {
      const repo = intent.repositoryId;
      const owner = { engine: intent.engine, epoch: intent.ownerEpoch };
      this.ledger.initialize(repo, owner);
      const base = { owner, paused: false, handoff: null, run: null };
      this.ledger.transaction(repo, entry => {
        entry.write(base);
        entry.write({ ...base, run: { id: intent.gateRunId, phase: 'reserved' } });
        entry.write({ ...base, run: { id: intent.gateRunId, phase: 'reserved', intent } });
        entry.write({ ...base, run: { id: intent.gateRunId, phase: 'released', intent } });
        entry.write(base, undefined, { intent, launchPermitted: true });
      });
    }
    return super.commitReleasedAttempt(...args);
  }
}

export async function sqliteHarness(initial: readonly ExecutionSnapshot[]) {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-test-'));
  try {
    const store = new FixtureStore(initial, join(dir, 'test.db'));
    return {
      store, audit: () => store.events,
      close() { store.close(); rmSync(dir, { recursive: true }); },
      loseNextResponse(write: 'commit' | 'attempt') {
        const method = write === 'commit' ? 'commit' : 'commitReleasedAttempt';
        const original = store[method].bind(store);
        Object.assign(store, { [method]: async (...args: unknown[]) => {
          Object.assign(store, { [method]: original });
          await Reflect.apply(original, store, args);
          throw new Error('response_lost');
        } });
      },
    };
  } catch (error) {
    rmSync(dir, { recursive: true });
    throw error;
  }
}
