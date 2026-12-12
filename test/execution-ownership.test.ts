import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { OwnershipGate, type Owner } from "../src/v2/execution-ownership/gate.ts";
import { clear, fixtureChecks, openLedger, v1 } from "./fixtures/execution-ownership.ts";

const repo = "101";
const secondRepo = "202";
const execute = promisify(execFile);

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "execution-ownership-"));
  const path = join(directory, "ownership.db");
  const db = openLedger(path);
  const checks = fixtureChecks();
  db.seed(repo);
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { ...checks, db, path, gate: new OwnershipGate(db.ledger, checks.checks) };
}

function value<T>(result: { ok: true; value: T } | { ok: false; reason: string }): T {
  if (!result.ok) assert.fail(result.reason);
  return result.value;
}

function denied(result: unknown, reason: string) {
  assert.deepEqual(result, { ok: false, reason });
}

function startHandoff(gate: OwnershipGate, owner: Owner) {
  value(gate.pause(repo, owner));
  return value(gate.beginHandoff(repo, owner));
}

function child(path: string, code: string, ...args: string[]) {
  const gateUrl = new URL("../src/v2/execution-ownership/gate.ts", import.meta.url);
  const fixtureUrl = new URL("./fixtures/execution-ownership.ts", import.meta.url);
  return execute(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "--eval", `
    import { OwnershipGate } from ${JSON.stringify(gateUrl.href)};
    import { openLedger, fixtureChecks, v1 } from ${JSON.stringify(fixtureUrl.href)};
    const [, path, ...args] = process.argv;
    const db = openLedger(path);
    const checks = fixtureChecks();
    const gate = new OwnershipGate(db.ledger, checks.checks);
    ${code}
    db.close();
  `, path, ...args], { timeout: 10_000 });
}

test("parallel gate instances admit one request per repository and one launch per reservation", async t => {
  const { db, gate, path } = fixture(t);
  db.seed(secondRepo);
  value(gate.resume(repo, v1));
  value(gate.resume(secondRepo, v1));
  const reserve = "console.log(JSON.stringify(gate.reserve(args[0], v1)));";
  const outputs = await Promise.all([child(path, reserve, repo), child(path, reserve, repo), child(path, reserve, secondRepo)]);
  const results = outputs.map(output => JSON.parse(output.stdout));
  assert.equal(results.slice(0, 2).filter(result => result.ok).length, 1);
  const rejected = results.slice(0, 2).find(result => !result.ok);
  denied(rejected, "busy");
  const runId = value<string>(results.find(result => result.ok));
  assert.equal(results[2].ok, true);
  const launch = "console.log(JSON.stringify(gate.releaseForLaunch(args[0], v1, args[1])));";
  const launches = await Promise.all([child(path, launch, repo, runId), child(path, launch, repo, runId)]);
  const launchResults = launches.map(output => JSON.parse(output.stdout));
  assert.equal(launchResults.filter(result => result.ok).length, 1);
  denied(launchResults.find(result => !result.ok), "stale_run");
});

test("pause keeps a reserved intent, denies launch and waits for exact cancellation proof", t => {
  const { gate, observe } = fixture(t);
  value(gate.resume(repo, v1));
  const runId = value(gate.reserve(repo, v1));
  const handoff = startHandoff(gate, v1);
  denied(gate.reserve(repo, v1), "paused");
  denied(gate.releaseForLaunch(repo, v1, runId), "paused");
  denied(gate.reconcile(repo, handoff), "busy");
  denied(gate.settle(repo, runId), "unreconciled");
  observe({ ...clear, settledRunId: runId });
  value(gate.settle(repo, runId));
  value(gate.reconcile(repo, handoff));
});

test("orphan, running child and unknown external effects preserve released execution", t => {
  const { gate, observe } = fixture(t);
  value(gate.resume(repo, v1));
  const runId = value(gate.reserve(repo, v1));
  value(gate.releaseForLaunch(repo, v1, runId));
  const handoff = startHandoff(gate, v1);
  for (const [processes, reason] of [
    [[{ supervisor: "absent" }], "orphan"],
    [[{ supervisor: "verified" }], "running"],
    [[{ supervisor: "unknown" }], "unreconciled"],
    ["unknown", "unreconciled"],
  ] as const) {
    observe({ ...clear, processes, settledRunId: runId });
    denied(gate.settle(repo, runId), reason);
    denied(gate.reconcile(repo, handoff), reason);
  }
  observe({ ...clear, externalState: "unknown", settledRunId: runId });
  denied(gate.settle(repo, runId), "unreconciled");
  observe({ ...clear, settledRunId: "other-run" });
  denied(gate.settle(repo, runId), "unreconciled");
  assert.equal(value(gate.status(repo)).run?.id, runId);
  observe({ ...clear, settledRunId: runId });
  value(gate.settle(repo, runId));
  value(gate.reconcile(repo, handoff));
});

test("approval binds the exact witness, repo, category, direction and epoch", t => {
  const { gate, approve, observe } = fixture(t);
  const handoff = startHandoff(gate, v1);
  denied(gate.resume(repo, v1), "handoff_pending");
  observe({ ...clear, fenced: ["v2"] });
  denied(gate.reconcile(repo, handoff), "unfenced");
  observe(clear);
  const proposal = value(gate.reconcile(repo, handoff));
  denied(gate.commitHandoff(repo, handoff, "codex:ready"), "approval_required");
  for (const different of [
    { ...proposal, repositoryId: secondRepo },
    { ...proposal, category: "code-review" },
    { ...proposal, to: "v1" as const },
    { ...proposal, from: { ...proposal.from, epoch: "previous" } },
    { ...proposal, handoffId: "other" },
  ]) {
    approve("mismatch", different);
    denied(gate.commitHandoff(repo, handoff, "mismatch"), "approval_required");
  }
  approve("approved", proposal);
  observe({ ...clear, handoffWitness: "changed" });
  denied(gate.commitHandoff(repo, handoff, "approved"), "unreconciled");
  const next = value(gate.reconcile(repo, handoff));
  denied(gate.commitHandoff(repo, handoff, "approved"), "approval_required");
  approve("updated", next);
  observe({ ...clear, fenced: ["v2"], handoffWitness: "changed" });
  denied(gate.commitHandoff(repo, handoff, "updated"), "unfenced");
  observe({ ...clear, handoffWitness: "changed" });
  value(gate.commitHandoff(repo, handoff, "updated"));
});

test("misrouted ready labels and restarted old workers cannot cross the gate; rollback rotates epoch", t => {
  const { gate, approve, db, checks, observe } = fixture(t);
  const handoff = startHandoff(gate, v1);
  approve("forward", value(gate.reconcile(repo, handoff)));
  const v2 = value(gate.commitHandoff(repo, handoff, "forward"));
  assert.equal(v2.engine, "v2");
  assert.ok(db.receipt(handoff));
  const restartedWorker = new OwnershipGate(db.ledger, checks);
  const readyIssue = { repositoryId: repo, labels: ["codex:ready"] };
  const requestOldWorker = () => readyIssue.labels.includes("codex:ready")
    ? restartedWorker.reserve(readyIssue.repositoryId, v1)
    : null;
  denied(requestOldWorker(), "stale_owner");
  denied(gate.reserve(repo, v2), "paused");
  observe({ ...clear, fenced: ["v2"] });
  denied(gate.resume(repo, v2), "unfenced");
  observe(clear);
  value(gate.resume(repo, v2));
  const v2Run = value(gate.reserve(repo, v2, { gateOnly: true }));
  denied(requestOldWorker(), "stale_owner");

  const rollback = startHandoff(gate, v2);
  denied(gate.reconcile(repo, rollback), "busy");
  observe({ ...clear, settledRunId: v2Run });
  value(gate.settle(repo, v2Run));
  approve("reverse", value(gate.reconcile(repo, rollback)));
  denied(gate.commitHandoff(repo, rollback, "forward"), "approval_required");
  const returned = value(gate.commitHandoff(repo, rollback, "reverse"));
  assert.equal(returned.engine, "v1");
  assert.notEqual(returned.epoch, v1.epoch);
  denied(gate.reserve(repo, returned), "paused");
  value(gate.resume(repo, returned));
  denied(restartedWorker.reserve(repo, v1), "stale_owner");
  denied(restartedWorker.reserve(repo, v2), "stale_owner");
  value(gate.reserve(repo, returned));
  assert.ok(db.receipt(handoff));
  assert.ok(db.receipt(rollback));
});

test("process abort during transfer commit leaves both engines paused and the handoff recoverable", async t => {
  const { gate, path, approve, db } = fixture(t);
  const handoff = startHandoff(gate, v1);
  await assert.rejects(child(path, `
    const [handoff] = args;
    const proposal = gate.reconcile("101", handoff);
    if (!proposal.ok) throw new Error(proposal.reason);
    checks.approve("human", proposal.value);
    db.faults.beforeCommit = () => process.exit(73);
    gate.commitHandoff("101", handoff, "human");
  `, handoff), { code: 73 });

  assert.equal(db.receipt(handoff), undefined);
  const recovered = openLedger(path);
  t.after(() => recovered.close());
  const restarted = new OwnershipGate(recovered.ledger, fixtureChecks().checks);
  const state = value(restarted.status(repo));
  assert.deepEqual(state.owner, v1);
  assert.equal(state.handoff?.id, handoff);
  assert.equal(state.paused, true);
  denied(restarted.reserve(repo, v1), "paused");
  denied(restarted.reserve(repo, { engine: "v2", epoch: v1.epoch }), "stale_owner");
  denied(restarted.commitHandoff(repo, handoff, "human"), "approval_required");
  approve("human", value(gate.reconcile(repo, handoff)));
  const owner = value(gate.commitHandoff(repo, handoff, "human"));
  denied(restarted.reserve(repo, owner), "paused");
  assert.ok(db.receipt(handoff));
});

test("persistence failure and lost commit response never grant a launch", t => {
  const { db, gate, observe } = fixture(t);
  value(gate.resume(repo, v1));
  db.faults.beforeCommit = () => { throw new Error("write failed"); };
  denied(gate.reserve(repo, v1), "unavailable");
  assert.equal(value(gate.status(repo)).run, null);
  delete db.faults.beforeCommit;
  const runId = value(gate.reserve(repo, v1));
  db.faults.afterCommit = () => { throw new Error("response lost"); };
  denied(gate.releaseForLaunch(repo, v1, runId), "unavailable");
  delete db.faults.afterCommit;
  denied(gate.releaseForLaunch(repo, v1, runId), "stale_run");
  denied(gate.reserve(repo, v1), "busy");
  denied(gate.settle(repo, runId), "unreconciled");
  observe({ ...clear, settledRunId: runId });
  value(gate.settle(repo, runId));
});

test("missing repo, repo aliases, unconfirmed routes and failed observations fail closed", t => {
  const { db, gate, observe } = fixture(t);
  denied(gate.reserve(secondRepo, v1), "unknown_ownership");
  denied(gate.reserve("owner/repo", v1), "unknown_ownership");
  denied(gate.reserve("0101", v1), "unknown_ownership");
  denied(gate.reserve(repo, v1), "paused");
  value(gate.resume(repo, v1));
  observe({ ...clear, fenced: [] });
  denied(gate.reserve(repo, v1), "unfenced");
  const offline = new OwnershipGate(db.ledger, {
    observe: () => { throw new Error("offline"); },
    approvedActor: () => null,
  });
  denied(offline.reserve(repo, v1), "unavailable");
  assert.equal(value(gate.status(repo)).run, null);
});

test("a lost transfer response exposes only the committed paused owner and audit receipt", t => {
  const { db, gate, approve, checks } = fixture(t);
  const id = startHandoff(gate, v1);
  const proposal = value(gate.reconcile(repo, id));
  approve("human", proposal);
  db.faults.afterCommit = () => { throw new Error("response lost"); };
  denied(gate.commitHandoff(repo, id, "human"), "unavailable");
  delete db.faults.afterCommit;

  const restarted = new OwnershipGate(db.ledger, checks);
  const state = value(restarted.status(repo));
  assert.equal(state.owner.engine, "v2");
  assert.equal(state.paused, true);
  assert.equal(state.handoff, null);
  assert.deepEqual(JSON.parse(String(db.receipt(id)?.payload)), {
    transfer: proposal,
    approvalId: "human",
    actor: "fixture-owner",
    newOwner: state.owner,
  });
  denied(restarted.commitHandoff(repo, id, "human"), "stale_handoff");
  denied(restarted.reserve(repo, v1), "stale_owner");
  denied(restarted.reserve(repo, state.owner), "paused");
});
