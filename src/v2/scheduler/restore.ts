import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { backup, type DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual as equal } from 'node:util';
import { sameRoute } from '../authority.ts';
import type { LaunchIntent } from '../launch-intent.ts';
import type { QuotaPreparation } from '../quota-manager/index.ts';
import { privateFile, SchedulerDatabase, transaction } from '../sqlite/database.ts';
import { SQLiteExecutionStore } from '../sqlite/store.ts';
import { SQLiteSupervisorJournal } from '../supervisor/sqlite-journal.ts';
import { ensure } from './allocation.ts';
import type { Position } from './checkpoint.ts';
import type { Policy } from './ports.ts';

export type Backup = Readonly<{ sha256: string; position: Position }>;

// Full projection replay and cross-component join. A legitimately unfinished
// transition can keep its entire reservation; a torn restore is not a lease.
export function verifySet(db: DatabaseSync, policy: Policy, store: SQLiteExecutionStore, journal: SQLiteSupervisorJournal) {
  store.verify();
  transaction(db, () => {
    const saved = db.prepare('SELECT policy FROM scheduler WHERE id=1').get();
    const configured = db.prepare('SELECT policy FROM control WHERE id=1').get();
    ensure(saved && equal(policy, JSON.parse(String(saved.policy)))
      && equal(policy.quota, configured ? JSON.parse(String(configured.policy)) : null), 'scheduler_policy_changed');
    for (const item of policy.repositories) {
      const ownership = store.ledger.read(item.id);
      const active = db.prepare('SELECT intent FROM dispatches WHERE repo=? AND active=1').get(item.id);
      ensure(ownership && ownership.owner.engine === 'v2' && ownership.owner.epoch === item.ownerEpoch
        && db.prepare('SELECT 1 FROM repositories WHERE repo=?').get(item.id)
        && (!ownership.run || active && JSON.parse(String(active.intent)).gateRunId === ownership.run.id), 'scheduler_owner');
    }
    ensure(!db.prepare(`SELECT 1 FROM attempts a LEFT JOIN dispatches d ON d.attempt=a.id WHERE d.attempt IS NULL
      UNION ALL SELECT 1 FROM launches l LEFT JOIN dispatches d ON d.attempt=l.attempt WHERE d.attempt IS NULL
      UNION ALL SELECT 1 FROM holds h LEFT JOIN dispatches d ON d.attempt=h.attempt WHERE d.attempt IS NULL`).get(),
    'scheduler_orphan');
    const rows = db.prepare(`SELECT d.*,a.confirmed,a.run,a.repo AS owner_repo,c.payload,
      h.binding,h.state,h.cost,h.budget,h.run AS quota_run,h.reservation AS quota_id
      FROM dispatches d JOIN attempts a ON a.id=d.attempt JOIN changes c ON a.head=c.id
      LEFT JOIN holds h ON h.attempt=a.id`);
    for (const row of rows.iterate()) {
      const intent = JSON.parse(String(row.intent)) as LaunchIntent;
      const current = JSON.parse(String(row.payload)).value.execution;
      const spec = current.attempt.spec;
      const cleared = store.ledger.cleared(intent.repositoryId, intent.gateRunId);
      const run = store.ledger.read(intent.repositoryId)?.run;
      const record = journal.read(intent);
      ensure(equal(current.launchIntent, intent) && row.attempt === intent.attemptId && row.reservation === intent.reservationId
        && row.repo === intent.repositoryId && row.owner_repo === row.repo && row.run === intent.gateRunId
        && row.issue === spec.scope.issueId && row.worker === intent.workerId && row.worktree === intent.worktree.identity
        && row.provider === spec.route.providerId && row.local === Number(spec.route.backend.kind === 'local')
        && row.fence === intent.fence && (cleared ? equal(cleared.intent, intent) : run?.id === intent.gateRunId)
        && (!row.confirmed || cleared && record?.terminal && equal(record.terminal, current.exitEvidence))
        && (row.active || row.confirmed) && (!current.exitEvidence || record?.terminal || current.evidenceConflict)
        && (record?.decision?.kind !== 'spent' || (cleared ? cleared.launchPermitted : run?.phase === 'released')),
      'scheduler_history');
      if (row.local) {
        ensure(!row.binding, 'scheduler_local');
        continue;
      }
      const pre: QuotaPreparation = JSON.parse(String(row.binding));
      const units = db.prepare('SELECT pool FROM units WHERE reservation=? ORDER BY pool')
        .all(intent.reservationId).map(item => item.pool);
      const route = policy.quota?.routes.find(r => sameRoute(r.route, spec.route));
      ensure(route && route.maxCostMicros === row.cost && row.budget === JSON.stringify([spec.route.providerId, pre.billingScope])
        && equal(pre.spec, spec) && pre.repositoryId === row.repo && pre.ownerEpoch === intent.ownerEpoch
        && pre.workerId === intent.workerId && row.quota_run === row.run && row.quota_id === row.reservation
        && Boolean(row.active) === (row.state === 'held') && equal(units, [...spec.route.backend.quotaPoolIds].sort()),
      'scheduler_quota');
    }
  }, true);
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// Controller must first fence all writers, launches and external reconciliation.
// Use SQLite online backup, never a copy of the live main file without its WAL.
export async function save(system: SchedulerDatabase, path: string, policy: Policy): Promise<Backup> {
  const before = system.position();
  privateFile(path, true);
  await backup(system.db, path);
  const copy = new SchedulerDatabase(path, before);
  try {
    verifySet(copy.db, policy, new SQLiteExecutionStore(copy), new SQLiteSupervisorJournal(copy));
    ensure(equal(before, copy.position()) && equal(before, system.position()), 'backup_changed');
  } finally { copy.db.close(); }
  return { position: before, sha256: digest(await readFile(path)) };
}

/** Offline, to a new path only. latest comes from an independent, fenced
 * controller, never from the backup being offered for restore. */
export async function restoreBackup(source: string, destination: string, receipt: Backup, latest: Position) {
  receipt = structuredClone(receipt);
  latest = structuredClone(latest);
  ensure(equal(latest, receipt.position), 'restore_stale');
  privateFile(source, false);
  const bytes = await readFile(source);
  ensure(digest(bytes) === receipt.sha256, 'restore_digest');
  privateFile(destination, true);
  await writeFile(destination, bytes, { mode: 0o600, flush: true });
  const copy = new SchedulerDatabase(destination, latest);
  try {
    ensure(equal(copy.position(), latest), 'restore_position');
    const config = copy.db.prepare('SELECT policy FROM scheduler WHERE id=1').get();
    verifySet(copy.db, JSON.parse(String(config?.policy)), new SQLiteExecutionStore(copy), new SQLiteSupervisorJournal(copy));
    return latest;
  } finally { copy.db.close(); }
}
