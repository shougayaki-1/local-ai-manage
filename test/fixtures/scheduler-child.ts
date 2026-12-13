// Disposable process only. Parent controls a two-sided readiness barrier.
// Faults are injected below the implementation, on the actual SQLite COMMIT.
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { audit, setup } from './scheduler.ts';
import type { Position } from '../../src/v2/scheduler/index.ts';

const params = JSON.parse(process.argv[2]!) as { path: string; position: Position; index: number; crash?: string };
const cleanups: (() => void)[] = [];
const f = await setup({ after(fn) { cleanups.push(fn); } }, params);
const ready = once(process, 'message');
process.send!('ready');
await ready;
const entry = f.entries[params.index]!;
if (params.crash) {
  const original = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function(sql) {
    const found = sql === 'COMMIT' && this.prepare(`SELECT 1 FROM dispatches WHERE active=1`).get();
    if (found && params.crash === 'before') process.exit(71);
    original.call(this, sql);
    if (found && params.crash === 'after') process.exit(72);
  };
}
const result = await f.scheduler.dispatch(entry.ticket, audit);
if (result.kind === 'committed') {
  const launch = await Promise.race([f.activated.promise, result.done]);
  if (launch) throw new Error(JSON.stringify(launch));
}
process.send!({ kind: result.kind, spawned: f.controls.spawn });
for (const cleanup of cleanups) cleanup();
process.disconnect();
