// Independent #35 acceptance. From a #35 or integrated checkout:
// node --test /path/to/publication-acceptance.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const load = file => import(pathToFileURL(resolve(file)).href);
const { ownedFixture, id, checkpoint, scope, complete, gateValue } = await load('test/fixtures/owned.ts');
const { startOwnedExecution, reconcileOwnedLaunch, settleOwnedLaunch } = await load('src/v2/execution-ownership/coordinator.ts');
const { OwnershipGate } = await load('src/v2/execution-ownership/gate.ts');
const { SQLiteExecutionStore } = await load('src/v2/sqlite/store.ts');
const { SQLitePublicationOutbox } = await load('src/v2/publication/outbox.ts');
const { admissionFor } = await load('src/v2/sqlite/database.ts');
const { publishDraft } = await load('src/v2/publication/publish.ts');

const sha = c => c.repeat(40);
const diff = { base: sha('e'), head: sha('4'), digest: '6'.repeat(64) };
const seal = { ...checkpoint, diff };
const { attemptId } = seal;
const { taskId } = scope;
const job = { repositoryId: '815', taskId, attemptId };
const targetKey = createHash('sha256').update(JSON.stringify(['github.com','v2:publish','815','829',1])).digest('hex');

async function lab(t) {
  const dir = mkdtempSync(resolve(tmpdir(), 'pub-proof-'));

  const src = ownedFixture(t);
  const domainPath = resolve(dir, 'execution');
  const journalPath = resolve(dir, 'draft');
  let now = 112;
  const requiredApprovals = ['db','auth'].map(category => ({ category, operation: 'publish', diff }));
  const policy = {
    repositoryId:job.repositoryId, activeGeneration: 1, baseRef: 'develop/v2', headPrefix: 'v2/publish/', issueExternalId: '829',
    issueNumber: 7, publisherId: '81', currentPolicyRevision: scope.policyRevision, canPublish: true,
    draftOnly: true, deploymentDisabled: true, currentDiff: diff, requiredApprovals,
    verification: { scope, checkpointId: seal.id, diff, verdict: 'passed', evidenceRef: 'independent' },
    approvals: requiredApprovals.map((target, i) => ({ target, scope, revision: 8, id: id(396+i),
      status:'granted', source:'github', actorId:'82', decidedAt:110, expiresAt:130 })),
  };
  const e = structuredClone(src.execution);
  e.attempt.spec.diff = { ...diff, head: diff.base };
  const run = { ...src.intent, repositoryId: job.repositoryId };
  const p = { policy, sent: [], durable: [], mutations: [], waiting: false, head: null, base: diff.base, prs: [] };
  let inside = false;
  let guarded = false;
  const deps = {
    clock: {now: () => now}, current: () => structuredClone(policy),
    withClearEvidence(intent, action) {
      assert.ok(inside);
      assert.deepEqual(intent, run);
      if (p.waiting) throw Error('pending-evidence');
      guarded = true;
      try { return action(); } finally { guarded = false; }
    },
  };
  function open() {
    deps.store = new SQLiteExecutionStore(domainPath);
    deps.gate = new OwnershipGate(deps.store.ledger, src.checks.checks);
    const admit = admissionFor(domainPath);
    deps.withAdmission = (repo, action) => admit(repo, async () => {
      inside = true;
      try { return await action(); } finally { inside = false; }
    });
    deps.outbox = new SQLitePublicationOutbox(journalPath);
    const append = deps.outbox.append.bind(deps.outbox);
    deps.outbox.append = (before, next) => {
      append(before, next);
      p.durable.push(next.phase);
      p.afterCommit?.(next.phase);
    };
  }
  const close = () => { deps.store.close(); deps.outbox.close(); };
  open();
  t.after(() => { close(); rmSync(dir, { recursive: true, force: true }); });
  p.restart = () => { close(); open(); deps.store.verify(); };
  p.setTime = value => { now = value; };
  p.deps = deps;
  p.path = journalPath;
  deps.store.ledger.initialize(job.repositoryId, src.currentOwner);
  gateValue(deps.gate.resume(job.repositoryId, src.currentOwner));
  run.gateRunId = gateValue(deps.gate.reserve(job.repositoryId, src.currentOwner));
  const live = { ...deps, repositoryIdFor: () => job.repositoryId,
    dispatchFacts: () => ({ ...src.goodFacts, observedDiff: e.attempt.spec.diff }) };
  await deps.store.commit(0, { revision:1, execution:e },src.audit);
  await startOwnedExecution(live,run,src.adapter,{kind:'fresh',prompt:'fixture'},src.audit);
  p.seal = { launch:{...src.started,launchIntent:run}, exit:{...src.exited,launchIntent:run},
    completion:complete({kind:'candidate',checkpointId:seal.id}), checkpoint:seal, observedAt:112 };
  await reconcileOwnedLaunch(live,run,p.seal,src.audit);
  src.checks.observe({ processes: [], externalState:'reconciled', fenced:['v1','v2'], settledRunId:run.gateRunId });
  gateValue(await settleOwnedLaunch(live, run, src.audit));
  p.run = run;
  p.injectConflict = async () => reconcileOwnedLaunch(live, run,
    { launch:null, exit:null, completion:complete({kind:'unknown'}), observedAt:115 },src.audit);
  const mutate = (phase, target, expectedHead) => {
    p.sent.push(phase);
    assert.ok(inside && guarded && !p.waiting);
    assert.equal(deps.outbox.read(taskId).phase,phase);
    assert.deepEqual(Object.keys(target).sort(), [
      'baseRef','diff','headRef','issueExternalId','issueNumber','marker','publisherId','repositoryId',
    ]);
    assert.equal(target.headRef,'v2/publish/'+targetKey);
    assert.equal(target.marker,'<!-- local-ai-manage:v2:publish:'+targetKey+' -->');
    assert.deepEqual(target.diff,diff);
    assert.equal(expectedHead,phase==='pushing'?null:diff.head);
    p.beforeCAS?.(phase);
    if ((p.head?.head ?? null)!==expectedHead || p.prs.length || p.base!==diff.base) throw Error('CAS changed');
    if (p.absent===phase) return;
    p.mutations.push(phase);
    if (phase==='pushing') p.head = structuredClone(target.diff);
    else p.prs.push({
      databaseId:'660', number:19, repositoryId:'815', headRepositoryId:'815', authorId:'81',
      headRef:target.headRef, headSha:diff.head, baseRef:'develop/v2', baseSha:diff.base, marker:target.marker,
      state:'open',draft:true,
    });
    if (p.lose===phase) throw Error('lost response after effect');
  };
  deps.github = {
    async inspect(target) {
      assert.ok(!guarded);
      const phase = deps.outbox.read(taskId).phase;
      const view = structuredClone({kind:'complete',repositoryId:'815',issueExternalId:'829',issueNumber:7,
        baseRef:'develop/v2',headRef:target.headRef,baseSha:p.base,head:p.head,pulls:p.prs});
      await p.onInspect?.(phase,view);
      return view;
    },
    async pushNewHead(...a) { mutate('pushing',...a); },
    async createDraft(...a) { mutate('creating',...a); },
  };
  p.publish = () => publishDraft(deps,job);
  return p;
}

test('stable identity, two human categories, private evidence excluded; no further send after restart',async t => {
  const p = await lab(t);
  const result = await p.publish();
  assert.equal(result.phase,'acknowledged');
  assert.equal(result.intent.key,targetKey);
  assert.deepEqual(result.pull,{databaseId:'660',number:19});
  assert.deepEqual(p.durable,['intended','pushing','pushed','creating','draft','acknowledged']);
  p.restart();
  assert.deepEqual(await p.publish(),result);
  assert.deepEqual(p.sent,['pushing','creating']);
  assert.equal((await p.deps.store.read(taskId)).execution.task.status,'review');
  assert.deepEqual(p.deps.outbox.pending(),[]);
  assert.equal('merge' in p.deps.github,false);
});

for (const phase of ['pushing','creating']) {
  const prefix = phase==='pushing'?[]:['pushing'];
  test('lost reply + reopened SQLite: '+phase,async t=>{
    const p = await lab(t);
    p.lose = phase;
    await assert.rejects(p.publish(),/response_unknown/);
    assert.deepEqual(p.deps.outbox.pending(),[job]);
    p.restart();
    assert.equal(p.deps.outbox.read(taskId).phase,phase);
    assert.equal((await p.publish()).phase,'acknowledged');
    assert.deepEqual(p.sent,['pushing','creating']);
    assert.deepEqual(p.mutations,p.sent);
  });
  test('authoritatively absent after ambiguous success cannot resend: '+phase,async t=>{
    const p = await lab(t);
    p.absent = phase;
    await assert.rejects(p.publish(),/reconciliation/);
    p.restart();
    await assert.rejects(p.publish(),/reconciliation/);
    assert.deepEqual(p.sent,[...prefix,phase]);
    assert.deepEqual(p.mutations,prefix);
    assert.equal(p.deps.outbox.read(taskId).phase,phase);
  });
  test('expiry after irrevocable marker but before send: '+phase,async t=>{
    const p = await lab(t);
    p.afterCommit = step => { if (phase===step) p.setTime(130); };
    await assert.rejects(p.publish(),/publication_binding/);
    p.restart();
    for (const grant of p.policy.approvals) grant.expiresAt = 160;
    await assert.rejects(p.publish(),/reconciliation/);
    assert.deepEqual(p.sent,prefix);
    assert.equal(p.deps.outbox.read(taskId).phase,phase);
  });
  test('server-side CAS refuses changed remote between inspect and mutation: '+phase,async t=>{
    const p = await lab(t);
    p.beforeCAS = step => { if (step===phase) p.base = sha('9'); };
    await assert.rejects(p.publish(),/response_unknown/);
    p.restart();
    await assert.rejects(p.publish(),/remote_reconciliation/);
    assert.deepEqual(p.sent,[...prefix,phase]);
    assert.deepEqual(p.mutations,prefix);
    assert.equal(p.deps.outbox.read(taskId).phase,phase);
  });
}

for (const [name,change] of Object.entries({
  'stale second category': p=>{p.policy.approvals[1].status='stale';},
  'publisher self-approval': p=>{p.policy.approvals[1].actorId='81';},
  'changed independent report': p=>{p.policy.verification.evidenceRef='newer';},
  'changed repo': p=>{p.policy.repositoryId='178';},
  'changed HEAD digest': p=>{p.policy.currentDiff={...diff,digest:'2'.repeat(64)};},
  'foreign remote': (_p,v)=>{v.repositoryId='12';},
  'new remote HEAD': (_p,v)=>{v.head.head=sha('3');},
  'unprocessed Supervisor proof': p=>{p.waiting=true;},
  'unprocessed SQLite Inbox': p=>{p.deps.store.receive({id:'late',intent:p.run,evidence:p.seal});},
  'contradictory delayed outcome': p=>p.injectConflict(),
})) {
  test('post-read fence blocks '+name,async t=>{
    const p=await lab(t);
    p.onInspect = async (step,v)=>{ if(step==='pushed') await change(p,v); };
    const expected = {
      'stale second category': 'publication_binding', 'publisher self-approval': 'publication_grant',
      'changed independent report': 'publication_intent_changed', 'changed repo': 'publication_policy',
      'changed HEAD digest': 'publication_binding', 'foreign remote': 'remote_reconciliation',
      'new remote HEAD': 'remote_reconciliation', 'unprocessed Supervisor proof': 'pending-evidence',
      'unprocessed SQLite Inbox': 'publication_unsettled', 'contradictory delayed outcome': 'publication_unsettled',
    };
    await assert.rejects(p.publish(), { message: expected[name] });
    assert.deepEqual(p.sent,['pushing']);
    assert.equal(p.deps.outbox.read(taskId).phase,'pushed');
    assert.equal((await p.deps.store.read(taskId)).execution.task.status,'publishing');
  });
}

test('outbox exact predecessor and four concurrent publishers cannot double mutate',async t=>{
  const p=await lab(t);
  const second = new SQLitePublicationOutbox(p.path);
  try {
    let prior;
    p.afterCommit = phase=>{ if (phase==='intended') prior=second.read(taskId); };
    const outcomes=await Promise.allSettled(Array.from({length:4},p.publish));
    assert.ok(outcomes.some(result=>result.status==='fulfilled'));
    assert.deepEqual(p.sent,['pushing','creating']);
    assert.equal(second.read(taskId).phase,'acknowledged');
    assert.throws(()=>second.append(prior,{...prior,phase:'pushing'}),/publication_conflict/);
    assert.deepEqual(second.pending(),[]);
  } finally { second.close(); }
});

test('a conflicting PR found after a lost response never advances review',async t=>{
  const p=await lab(t);
  p.lose='creating';
  await assert.rejects(p.publish(),/response_unknown/);
  for (const patch of [{draft:false},{headRepositoryId:'183'},{databaseId:'000'},{authorId:'91'},{state:'closed'}]) {
    p.onInspect=(_step,view)=>Object.assign(view.pulls[0],patch);
    await assert.rejects(p.publish(),/remote_pr/);
  }
  assert.equal(p.deps.outbox.read(taskId).phase,'creating');
  assert.deepEqual(p.sent,['pushing','creating']);
  p.onInspect=undefined;
  assert.equal((await p.publish()).phase,'acknowledged');
});

test('an existing identical branch without a local send marker is not adopted',async t=>{
  const p=await lab(t);
  p.head=structuredClone(diff);
  await assert.rejects(p.publish(),/remote_unexpected/);
  p.restart();
  await assert.rejects(p.publish(),/remote_unexpected/);
  assert.deepEqual(p.sent,[]);
  assert.equal(p.deps.outbox.read(taskId).phase,'intended');
});

test('a pending physical Issue cannot be reopened under a new generation or Task',async t=>{
  const p=await lab(t);
  p.absent='pushing';
  let first;
  p.afterCommit = phase=>{ if (phase==='intended') first=p.deps.outbox.read(taskId); };
  await assert.rejects(p.publish(),/push_reconciliation/);
  p.restart();
  const next=structuredClone(first);
  const newKey=createHash('sha256').update(JSON.stringify(['github.com','v2:publish','815','829',2])).digest('hex');
  next.intent.job.taskId=next.intent.scope.taskId=id(811);
  next.intent.job.attemptId=id(812);
  next.intent.key=newKey;
  next.intent.generation=2;
  next.intent.target.headRef='v2/publish/'+newKey;
  next.intent.target.marker='<!-- local-ai-manage:v2:publish:'+newKey+' -->';
  next.intent.draftPrId=id(813);
  next.audit.requestId=id(814);
  assert.throws(()=>p.deps.outbox.append(null,next),/publication_busy/);
  assert.deepEqual(p.deps.outbox.pending(),[job]);
  assert.deepEqual(p.sent,['pushing']);
});
