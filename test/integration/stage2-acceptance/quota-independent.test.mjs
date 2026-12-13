// Run from repository root: node --test path/to/quota-independent.test.mjs
// All data and identities are synthetic. No inference/Worker, provider, or network access.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
const load = file => import(pathToFileURL(resolve(file)));
const { QuotaManager } = await load('src/v2/quota-manager/index.ts');
const { id, spec, ownedFixture, complete } = await load('test/fixtures/owned.ts');
const { clear } = await load('test/fixtures/execution-ownership.ts');
const { settleOwnedLaunch, reconcileOwnedLaunch } = await load('src/v2/execution-ownership/coordinator.ts');

function makeRequest(n, poolIds, options = {}) {
  const { attemptId = id(100+n), reservationId = id(200+n), agentId = id(300+n), accountId = id(400+n),
    providerId = spec.route.providerId, profileId = id(500+n), taskId = id(600+n), generation = 1,
    spend = 'included_only', billingScope = 'org', model = 'demo' } = options;
  const worktree = {identity:'wt-'+n,gitCommonDirIdentity:'git-'+n};
  const sessionNamespace = 'ns-'+n;
  const profile = {profileId,accountId,generation,namespace:sessionNamespace};
  const route = {agentId,providerId,model,effort:'high',backend:{kind:'remote',profile,quotaPoolIds:poolIds,spend}};
  const fence = 'fence-'+n;
  return {
    intent: {attemptId,reservationId,workerId:id(700+n),ownerEpoch:'epoch-'+n,repositoryId:String(10000+n),
      engine:'v2',gateRunId:id(800+n),taskId,worktree,fence},
    spec: {...spec,scope:{projectId:id(900+n),issueId:id(1000+n),taskId,policyRevision:1},worktree,sessionNamespace,
      route,attemptId,reservationId,fence,expiresAt:2_000_000}, billingScope,
  };
}
function makePool(key, ids, window = 'week', providerId = spec.route.providerId) {
  return { id:key, revision:1, owner:'org', externalPoolId:key, providerId,
    scope:'all-models', window, accountIds:ids, status:'verified' };
}
function sample(poolId, remaining, sequence=1, observedAt=999, additional={}) {
  return {observation:{poolId, topologyRevision:1, sequence, observedAt, validUntil:1_000_000,
    status:'available', ...additional}, remaining, source:'official'};
}
function create(t) {
  const dir = mkdtempSync(join(tmpdir(), 'stage2-quota-'));
  const path = join(dir,'synthetic.db');
  const clock = {value:1000, now(){return this.value}};
  const connections = new Set();
  function open() { const m=new QuotaManager(path, clock);connections.add(m);return m; }
  function close(m) { if (connections.delete(m)) m.close(); }
  t.after(()=>{for(const m of connections) m.close();rmSync(dir,{recursive:true,force:true});});
  const short=id(1), week=id(2), isolated=id(3);
  const a=makeRequest(1,[short,week]), b=makeRequest(2,[short,week]), c=makeRequest(3,[isolated]);
  const accountIds = [a,b,c].map(x=>x.spec.route.backend.profile.accountId);
  const pools=[makePool(short,accountIds.slice(0,2),'short'),makePool(week,accountIds.slice(0,2)),makePool(isolated,accountIds.slice(2))];
  const routes=[a,b,c].map(x=>({route:x.spec.route,maxCostMicros:0}));
  const budgets=[{providerId:spec.route.providerId,billingScope:'org',accountIds,capMicros:0,spentMicros:0}];
  const config={pools,routes,budgets};
  function initialize(shortLeft=1,weekLeft=1,independent=1) {
    const m=open();m.configure(config);
    for (const [key,count] of [[short,shortLeft],[week,weekLeft],[isolated,independent]]) m.observe(sample(key,count));
    return m;
  }
  return {dir,path,clock,open,close,config,initialize,short,week,isolated,a,b,c};
}
function block(result) {assert.equal(result.kind,'blocked',JSON.stringify(result));}
function reserve(m,r) {const d=m.reserve(r);assert.equal(d.kind,'reserved',JSON.stringify(d));}
function authorize(m,r) {const d=m.forLaunch(r);assert.equal(d.kind,'authorized',JSON.stringify(d));}
function refuses(fn) {let out;try{out=fn();}catch{return;}block(out);}
if (!isMainThread) {
  const { path, request, start, dropReply }=workerData;
  const m=new QuotaManager(path,{now:()=>1000});
  const barrier=new Int32Array(start);
  parentPort.postMessage('ready');
  Atomics.wait(barrier,0,0,20000);
  // Deliberately do not deliver an ACK or settle the reservation.
  const result=m.reserve(request);
  if(dropReply) process.exit(result.kind==='reserved'?86:87);
  m.close();parentPort.postMessage(result.kind);
} else {
  test('Two repo/agent/account writers race for the same last window slot; independent route progresses; reopen is exact',async t=>{
    const x=create(t); x.close(x.initialize(5,1));
    const start=new SharedArrayBuffer(4);
    const writers=[x.a,x.b,x.c].map(request=>new Worker(new URL(import.meta.url),{workerData:{path:x.path,request,start}}));
    t.after(async()=>{await Promise.all(writers.map(w=>w.terminate()));});
    const ready=await Promise.all(writers.map(w=>once(w,'message')));assert.ok(ready.every(([v])=>v==='ready'));
    const results=Promise.all(writers.map(w=>once(w,'message').then(([v])=>v)));
    const latch=new Int32Array(start);Atomics.store(latch,0,1);Atomics.notify(latch,0);
    const outcomes=await results;assert.deepEqual(outcomes.slice(0,2).sort(),['blocked','reserved']);assert.equal(outcomes[2],'reserved');
    const [winner,loser]=outcomes[0]==='reserved'?[x.a,x.b]:[x.b,x.a];
    const m=x.open();reserve(m,winner);authorize(m,winner);block(m.reserve(loser));block(m.forLaunch(loser));authorize(m,x.c);
    // A newer observation may not silently forget a still-pending reservation.
    m.observe(sample(x.week,1,2,1000));block(m.reserve(loser));
    const changed=structuredClone(winner);changed.intent.ownerEpoch='new';refuses(()=>m.forLaunch(changed));
    const changedSpec=structuredClone(winner);changedSpec.spec.scope.policyRevision+=1;refuses(()=>m.reserve(changedSpec));
    const expired=x.open();x.clock.value=2_000_001;refuses(()=>expired.forLaunch(winner));
    const different={...loser,spec:{...loser.spec,expiresAt:9_000_000}};
    for (const pool of [x.short,x.week]) expired.observe(sample(pool,1,3,x.clock.value,{validUntil:8_000_000}));
    block(expired.reserve(different));
  });
  test('A failed reservation leaves no phantom quota nor authority after reconnect',t=>{
    const x=create(t);let m=x.initialize();
    const locked=new DatabaseSync(x.path);
    try {
      locked.exec('BEGIN IMMEDIATE');
      const result=(()=>{try{return m.reserve(x.a).kind;}catch{return 'failed';}})();
      assert.ok(['failed','blocked'].includes(result));locked.exec('ROLLBACK');
    } finally {locked.close();}
    x.close(m);m=x.open();refuses(()=>m.forLaunch(x.a));reserve(m,x.b);block(m.reserve(x.a));
  });
  test('Freshness, conflict, reset and spend cannot create capacity',t=>{
    const x=create(t);const m=x.initialize();
    m.observe(sample(x.week,null,2,1000,{status:'limited',resetsAt:1100}));
    block(m.reserve(x.a));block(m.reserve(x.b));reserve(m,x.c);
    x.clock.value=1101;block(m.reserve(x.a));
    try {m.observe(sample(x.week,1,1,1101));} catch{}
    block(m.reserve(x.a));
    try {m.observe(sample(x.week,1,3,998));} catch{}
    block(m.reserve(x.a));
    x.close(m);block(x.open().reserve(x.a));
  });
  test('A stale exact reserve receipt is not authority for a later launch', t=>{
    const x=create(t);const m=x.initialize();
    reserve(m,x.a);authorize(m,x.a);
    m.observe(sample(x.week,null,2,1000,{status:'limited',resetsAt:null}));
    block(m.forLaunch(x.a));x.close(m);const second=x.open();block(second.forLaunch(x.a));
    x.clock.value=1001;
    try { second.observe(sample(x.week,1,2,1001)); } catch{}
    block(second.forLaunch(x.a));
  });
  test('Unknown billing group, foreign account and omission of a configured pool do not become an allowed route',t=>{
    const x=create(t);const m=x.initialize();
    for(const mutate of [
      r=>{r.billingScope='unverified';},r=>{r.spec.route.backend.profile.generation+=1;},
      r=>{r.spec.route.backend.quotaPoolIds=[x.short];},r=>{r.spec.route.backend.spend='explicit_budget';},
      r=>{r.spec.route.agentId=x.b.spec.route.agentId;},r=>{r.spec.route.providerId=id(92321);},
      r=>{r.spec.route.backend.profile.accountId=x.b.spec.route.backend.profile.accountId;}]) {
      const r=structuredClone(x.a);mutate(r);refuses(()=>m.reserve(r));
    }
    reserve(m,x.a);
  });
  test('Confirmed Domain release only; duplicate settlement and stale observations never mint credits',async t=>{
    const x=create(t), f=ownedFixture(t); x.clock.value=100;
    const a={intent:f.intent,spec:f.execution.attempt.spec,billingScope:f.goodFacts.backend.account.billingScope};
    const m=x.open();const pool=f.goodFacts.backend.pools[0];
    const b=makeRequest(2,[pool.id],{accountId:pool.accountIds[1],billingScope:a.billingScope});
    m.configure({pools:[pool],routes:[a,b].map(z=>({route:z.spec.route,maxCostMicros:0})),budgets:[
      {providerId:pool.providerId,billingScope:a.billingScope,accountIds:pool.accountIds,capMicros:0,spentMicros:0}]});
    x.clock.value=100;m.observe(sample(pool.id,1,1,95));
    reserve(m,a);authorize(m,a);
    await f.start();
    await reconcileOwnedLaunch(f.deps,f.intent,{launch:f.started,exit:f.exited,
      completion:complete({kind:'interrupted'}),observedAt:103},f.audit);
    const unconfirmed=await f.store.readAttempt(f.intent);
    assert.equal(unconfirmed.gateRelease,'pending');
    try{m.settle(a,unconfirmed);}catch{}
    block(m.reserve(b));
    f.checks.observe({...clear,settledRunId:f.intent.gateRunId});
    assert.ok((await settleOwnedLaunch(f.deps,f.intent,f.audit)).ok);
    const release=await f.store.readAttempt(f.intent);
    assert.equal(release.gateRelease,'confirmed');
    x.clock.value=110;
    m.settle(a,release);m.settle(a,release);refuses(()=>m.forLaunch(a));block(m.reserve(b));
    x.close(m);const again=x.open();block(again.reserve(b));
    try{again.observe(sample(pool.id,1,2,99));}catch{}
    block(again.reserve(b));
  });

  test('Pending unbound intent is durable: withhold shared capacity before Gate bind, exact owner only',t=>{
    const x=create(t),m=x.initialize();
    const {repositoryId,workerId,ownerEpoch}=x.a.intent;
    const pre={repositoryId,workerId,ownerEpoch,spec:x.a.spec,billingScope:x.a.billingScope};
    assert.equal(m.prepare(pre).kind,'prepared');x.close(m);
    const later=x.open();block(later.reserve(x.b));reserve(later,x.c);
    refuses(()=>later.forLaunch(x.a));
    const wrong=structuredClone(x.a);wrong.intent.ownerEpoch='other';
    refuses(()=>later.bind(wrong));block(later.reserve(x.b));
    assert.equal(later.bind(x.a).kind,'reserved');authorize(later,x.a);
    const duplicate=structuredClone(x.a);duplicate.intent.gateRunId=id(7887);
    refuses(()=>later.bind(duplicate));refuses(()=>later.forLaunch(duplicate));block(later.reserve(x.b));
  });
  test('One billing scope across routes: spend earmark survives retry, no overflow of total cost',t=>{
    const x=create(t);const m=x.open();
    x.config.budgets[0].capMicros=100;
    x.config.budgets[0].spentMicros=50;
    x.config.budgets[0].extraSpendAuthorized=true;
    x.a.spec.route.backend.spend='explicit_budget';
    x.b.spec.route.backend.spend='explicit_budget';
    for(const item of x.config.routes.slice(0,2)){item.maxCostMicros=30;}
    m.configure(x.config);for(const pool of x.config.pools)m.observe(sample(pool.id,5));
    reserve(m,x.a);reserve(m,x.a);block(m.reserve(x.b));reserve(m,x.c);
    const again=x.open();authorize(again,x.a);block(again.reserve(x.b));
    assert.equal(again.forLaunch(x.a).facts.extraSpendAuthorized,true);
  });

  test('A newer structured pool denial in committed Domain history is not lost upon non-quota completion',async t=>{
    const x=create(t), f=ownedFixture(t);x.clock.value=100;
    const a={intent:f.intent,spec:f.execution.attempt.spec,billingScope:f.goodFacts.backend.account.billingScope};
    const m=x.open();const pool=f.goodFacts.backend.pools[0];
    const b=makeRequest(2,[pool.id],{accountId:pool.accountIds[1],billingScope:a.billingScope});
    m.configure({pools:[pool],routes:[a,b].map(z=>({route:z.spec.route,maxCostMicros:0})),budgets:[
      {providerId:pool.providerId,billingScope:a.billingScope,accountIds:pool.accountIds,capMicros:0,spentMicros:0}]});
    m.observe(sample(pool.id,8,1,95));reserve(m,a);authorize(m,a);
    await f.start();
    const notice=sample(pool.id,null,2,101,{status:'limited',resetsAt:500}).observation;
    await reconcileOwnedLaunch(f.deps,f.intent,{launch:f.started,exit:f.exited,
      events:[{kind:'quota',sequence:1,version:1,attemptId:f.intent.attemptId,
        occurredAt:101,observation:notice}],
      completion:{...complete({kind:'interrupted'},2),occurredAt:102},observedAt:103},f.audit);
    f.checks.observe({...clear,settledRunId:f.intent.gateRunId});
    assert.ok((await settleOwnedLaunch(f.deps,f.intent,f.audit)).ok);
    const release=await f.store.readAttempt(f.intent);
    assert.deepEqual(release.execution.events[0].observation,notice);
    x.clock.value=110;m.settle(a,release);x.close(m);
    block(x.open().reserve(b));
  });

  test('Post-commit writer exits without returning a decision; exact retry must not debit twice or free the slot',async t=>{
    const x=create(t);x.close(x.initialize());
    const start = new SharedArrayBuffer(4), flag = new Int32Array(start);
    const writer = new Worker(new URL(import.meta.url),{workerData:{path:x.path,request:x.a,start,dropReply:true}});
    const done=once(writer,'exit');
    assert.deepEqual(await once(writer,'message'),['ready']);
    Atomics.store(flag,0,1);Atomics.notify(flag,0);
    assert.deepEqual(await done,[86]);
    const recovered=x.open();
    assert.equal(recovered.pending().length,1);block(recovered.reserve(x.b));
    reserve(recovered,x.a);reserve(recovered,x.a);authorize(recovered,x.a);
    assert.equal(recovered.pending().length,1);
    reserve(recovered,x.c);assert.equal(recovered.pending().length,2);
  });
  test('Pool aliases and incomplete shared topology are rejected before accounting',t=>{
    const x=create(t);
    const m=x.open();
    const second=structuredClone(x.config);
    second.pools[1].owner=second.pools[0].owner.toUpperCase();
    second.pools[1].externalPoolId=second.pools[0].externalPoolId;
    second.pools[1].window=second.pools[0].window;
    assert.throws(()=>m.configure(second));
    const omission=structuredClone(x.config);omission.routes[1].route.backend.quotaPoolIds=[x.short];
    assert.throws(()=>m.configure(omission));
    m.configure(x.config);assert.deepEqual(m.pending(),[]);
  });

  test('A newer official topology cannot leave the superseded shared contract launchable',t=>{
    const x=create(t);const m=x.initialize(8,8);
    reserve(m,x.a);
    const notice=sample(x.week,null,2,1000,{status:'limited',resetsAt:9000,topologyRevision:2});
    try{m.observe(notice);}catch{}
    const independent=x.open();
    reserve(independent,x.c);
    block(independent.forLaunch(x.a));block(independent.reserve(x.b));
  });

  test('Safety and unknown diagnostic stops retain their classification and Task isolation after reopening',async t=>{
    for(const kind of ['unknown_agent_error','content_safety','copyright_filter']) {
      const x=create(t), f=ownedFixture(t);x.clock.value=100;
      const a={intent:f.intent,spec:f.execution.attempt.spec,billingScope:f.goodFacts.backend.account.billingScope};
      const m=x.open();const pool=f.goodFacts.backend.pools[0];
      const b=makeRequest(2,[pool.id],{accountId:pool.accountIds[1],billingScope:a.billingScope});
      m.configure({pools:[pool],routes:[a,b].map(z=>({route:z.spec.route,maxCostMicros:0})),budgets:[
        {providerId:pool.providerId,billingScope:a.billingScope,accountIds:pool.accountIds,capMicros:0,spentMicros:0}]});
      m.observe(sample(pool.id,8,1,95));reserve(m,a);authorize(m,a);await f.start();
      const error={kind,evidence:kind==='unknown_agent_error'?'unknown':'structured',diagnosticRef:'synthetic'};
      await reconcileOwnedLaunch(f.deps,f.intent,{launch:f.started,exit:f.exited,
        completion:complete({kind:'failed',error}),observedAt:103},f.audit);
      f.checks.observe({...clear,settledRunId:f.intent.gateRunId});assert.ok((await settleOwnedLaunch(f.deps,f.intent,f.audit)).ok);
      const release=await f.store.readAttempt(f.intent);
      x.clock.value=110;m.settle(a,release);x.close(m);
      const again=x.open(),rerouted=structuredClone(b);rerouted.intent.taskId=f.intent.taskId;
      rerouted.spec.scope=a.spec.scope;
      const decision=again.reserve(rerouted);
      block(decision);assert.equal(decision.reason,kind);assert.equal(decision.retryAt,null);
      reserve(again,b);authorize(again,b);
    }
  });
}
