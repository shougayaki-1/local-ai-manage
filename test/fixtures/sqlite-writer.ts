import { settleOwnedLaunch } from '../../src/v2/execution-ownership/coordinator.ts';
import { OwnershipGate } from '../../src/v2/execution-ownership/gate.ts';
import { clear, fixtureChecks } from './execution-ownership.ts';
import { appendFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { SQLiteExecutionStore } from '../../src/v2/sqlite/store.ts';
import { admissionFor } from '../../src/v2/sqlite/database.ts';

const path = process.argv[2]!;
const mode = process.argv[3];
const input = JSON.parse(process.argv[4]!);
const store = new SQLiteExecutionStore(path);
try {
  if (mode === 'telemetry') {
    for (let i = 0; i < 50; i++) {
      const now = Date.now();
      const owner = { engine: 'v1', epoch: 'fixture' } as const;
      store.ledger.initialize(String(now) + String(i), owner);
      await delay(1);
    }
  } else if (mode === 'lock') {
    await admissionFor(path)('101', async () => {
      appendFileSync(path + '.log', input + '\n');
      await delay(12);
      appendFileSync(path + '.log', input + '\n');
    });
  } else {
    const exec = DatabaseSync.prototype.exec;
    const prepare = DatabaseSync.prototype.prepare;
    let armed = !input.intent;
    DatabaseSync.prototype.prepare = function(sql) {
      if (input.intent && sql.startsWith(input.target)) armed = true;
      return prepare.call(this, sql);
    };
    DatabaseSync.prototype.exec = function(sql) {
      if (armed && sql === 'COMMIT' && mode === 'before') process.kill(process.pid, 'SIGKILL');
      exec.call(this, sql);
      if (armed && sql === 'COMMIT' && mode === 'after') process.kill(process.pid, 'SIGKILL');
    };
    if (input.intent) {
      const checks = fixtureChecks();
      checks.observe({ ...clear, settledRunId: input.intent.gateRunId });
      await settleOwnedLaunch({ store, gate: new OwnershipGate(store.ledger, checks.checks),
        repositoryIdFor: () => input.intent.repositoryId, withAdmission: admissionFor(path),
        dispatchFacts: () => { throw new Error('unexpected_dispatch'); },
      }, input.intent, input.audit);
    } else await store.commit(0, input.initial, input.audit);
  }
} catch (error) {
  if (mode !== 'race' || !/revision_conflict|UNIQUE constraint failed/.test(String(error))) throw error;
  process.exitCode = 2;
} finally { store.close(); }
