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

  // The conformance baseline starts mid-run without a Gate. Receipt validation
  // is exercised separately by the real SQLite + Gate integration tests.
  protected override checkGate() {}
  protected override checkReceipt() {}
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
