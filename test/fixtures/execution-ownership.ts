import { DatabaseSync } from "node:sqlite";
import { deepStrictEqual } from "node:assert";
import type { Evidence, Owner, Ownership, OwnershipChecks, OwnershipLedger, Transfer } from "../../src/v2/execution-ownership/gate.ts";

export const v1: Owner = { engine: "v1", epoch: "initial-v1" };
export const clear: Evidence = {
  processes: [],
  externalState: "reconciled",
  fenced: ["v1", "v2"],
  handoffWitness: "verified-fixture-backup-and-routes",
};

export function openLedger(path: string) {
  const db = new DatabaseSync(path, { timeout: 5_000 });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS ownership (repo TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS receipt (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
  `);
  const faults: { beforeCommit?: () => void; afterCommit?: () => void } = {};
  const ledger: OwnershipLedger = {
    transaction(repo, action) {
      db.exec("BEGIN IMMEDIATE");
      let wrote = false;
      let result;
      try {
        result = action({
          read() {
            const row = db.prepare("SELECT state FROM ownership WHERE repo = ?").get(repo);
            return row ? JSON.parse(String(row.state)) as Ownership : null;
          },
          write(state, receipt) {
            db.prepare("UPDATE ownership SET state = ? WHERE repo = ?").run(JSON.stringify(state), repo);
            if (receipt) {
              db.prepare("INSERT INTO receipt VALUES (?, ?)").run(receipt.transfer.handoffId, JSON.stringify(receipt));
            }
            wrote = true;
          },
        });
        if (wrote) faults.beforeCommit?.();
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      if (wrote) faults.afterCommit?.();
      return result;
    },
  };
  return {
    ledger,
    faults,
    seed(repo: string) {
      const initial: Ownership = { owner: v1, paused: true, run: null, handoff: null };
      db.prepare("INSERT INTO ownership VALUES (?, ?)").run(repo, JSON.stringify(initial));
    },
    receipt(id: string) {
      return db.prepare("SELECT payload FROM receipt WHERE id = ?").get(id);
    },
    close() {
      db.close();
    },
  };
}

export function fixtureChecks() {
  let evidence = clear;
  type DecisionBinding = Omit<Transfer, "category"> & { category: string };
  const approvals = new Map<string, DecisionBinding>();
  const checks: OwnershipChecks = {
    observe: () => evidence,
    approvedActor(id, transfer) {
      const approved = approvals.get(id);
      if (!approved) return null;
      try {
        deepStrictEqual(transfer, approved);
        return "fixture-owner";
      } catch {
        return null;
      }
    },
  };
  return {
    checks,
    approve(id: string, transfer: DecisionBinding) {
      approvals.set(id, structuredClone(transfer));
    },
    observe(evidenceForTest: Evidence) {
      evidence = evidenceForTest;
    },
  };
}
