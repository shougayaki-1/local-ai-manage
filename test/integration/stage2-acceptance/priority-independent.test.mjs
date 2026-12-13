// Run at a checkout of all three stage-2 priority lanes, no real provider, process or GitHub activity.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
const load = file => import(pathToFileURL(resolve(file)));
const { id, spec, ownedFixture } = await load('test/fixtures/owned.ts');
const { projectFixture } = await load('test/fixtures/project-registry.ts');
const { fakeAccounts } = await load('test/fixtures/account-manager.ts');
const { QuotaManager } = await load('src/v2/quota-manager/index.ts');
async function setup(t) {
  const f=ownedFixture(t);
  const clock={now:()=>100};
  const p=projectFixture(spec);
  const {manager:identity,backend,read}=fakeAccounts(f.goodFacts,clock);
  const {agent}=f.goodFacts;
  const pool=f.goodFacts.backend.pools[0],billingScope=f.goodFacts.backend.account.billingScope;
  const account=f.goodFacts.backend.account;
  const other={...account,id:pool.accountIds[1],subject:'second'};
  const route=p.registry.routeFor(spec.scope,spec.stage);
  const a={intent:f.intent,spec,billingScope};
  const b=structuredClone(a);
  b.intent.gateRunId=id(999); b.intent.repositoryId='9876';
  b.intent.taskId=b.spec.scope.taskId=id(800);
  b.spec.scope.projectId=id(801);b.spec.scope.issueId=id(802);
  b.intent.attemptId=b.spec.attemptId=id(803); b.intent.reservationId=b.spec.reservationId=id(804);
  b.intent.worktree=b.spec.worktree={identity:'other-tree',gitCommonDirIdentity:'other-git'};
  b.spec.sessionNamespace='second-ns';
  const alt=b.spec.route;
  Object.assign(alt.backend.profile,{profileId:id(805),accountId:other.id,namespace:b.spec.sessionNamespace});
  identity.register({agent,account:other,profileId:id(805),namespace:b.spec.sessionNamespace,method:'official_cli'});
  backend.responses.set(id(805),probe=>({...read(probe),identity:{...f.goodFacts.backend.identity,subject:other.subject}}));
  await Promise.all([identity.connect(route,agent),identity.connect(alt,agent)]);
  const dir=mkdtempSync(join(tmpdir(),'stage2-priority-review-'));
  const path=join(dir,'quota.db');
  const q=new QuotaManager(path,clock);
  const otherClient=new QuotaManager(path,clock);
  t.after(()=>{q.close();otherClient.close();rmSync(dir,{recursive:true,force:true});});
  q.configure({pools:[pool],routes:[route,alt].map(route=>({route,maxCostMicros:0})),budgets:[{
    providerId:route.providerId,accountIds:pool.accountIds,billingScope,capMicros:0,spentMicros:0}]});
  const initial=identity.forDispatch(route,agent);
  q.observe({observation:initial.observations[0],remaining:4,source:'official'});
  async function denyA() {
    backend.responses.set(route.backend.profile.profileId,probe=>({...read(probe),observations:[
      {...initial.observations[0],observedAt:100,status:'limited',resetsAt:400,sequence:2}]}));
    await identity.refresh(route,agent);
    return identity.forDispatch(route,agent);
  }
  return {p,f,q,initial,identity,otherClient,route,alt,a,b,agent,denyA};
}
test('An explicit disagreement at launch prevents adapter startup even on the third, post-commit check',async t=>{
  const {p,f,q,initial,identity,agent,route,a,denyA}=await setup(t);
  assert.equal(q.reserve(a,initial.observations).kind,'reserved');
  let checks=0;
  const commit=f.store.commit.bind(f.store);
  f.store.commit=async (...args)=>{await commit(...args);await denyA();};
  f.deps.dispatchFacts=()=>{
    checks++;
    const project=p.registry.launch(spec);
    const auth=identity.forDispatch(route,agent);
    const decision=q.forLaunch(a,auth.observations);
    if(decision.kind!=='authorized') throw new Error('quota_block');
    return {...f.goodFacts,...project,backend:{kind:'remote',...auth,...decision.facts}};
  };
  await assert.rejects(f.start());assert.equal(checks,3);assert.equal(f.adapter.calls.length,0);
  assert.equal((await f.store.read(spec.scope.taskId)).execution.attempt.status,'launching');
  assert.equal(f.gate.status(f.intent.repositoryId).value.run.phase,'reserved');
  assert.equal(q.pending().length,1);
});
test('A fresher denial from one profile fences stale positive evidence held by another profile in the same pool',async t=>{
  const {p,q,identity,otherClient,alt,a,b,agent,denyA}=await setup(t);
  p.registry.launch(a.spec);
  const stale=identity.forDispatch(alt,agent);
  const auth=await denyA();
  const {repositoryId,workerId,ownerEpoch}=a.intent;
  const pre={repositoryId,workerId,ownerEpoch,billingScope:a.billingScope,spec:a.spec};
  assert.equal(q.prepare(pre,auth.observations).kind,'blocked');
  assert.equal(otherClient.reserve(b,stale.observations).kind,'blocked');
  assert.deepEqual(otherClient.pending(),[]);
});
test('Positive control: stable project, account and quota snapshots converge exactly once through Gate',async t=>{
  const {p,f,q,identity,agent,route,a,initial}=await setup(t);
  assert.equal(q.reserve(a,initial.observations).kind,'reserved');
  let checks=0;
  f.deps.dispatchFacts=()=>{
    checks++;
    const auth=identity.forDispatch(route,agent);
    const decision=q.forLaunch(a,auth.observations);
    assert.equal(decision.kind,'authorized');
    return {...f.goodFacts,...p.registry.launch(spec),backend:{kind:'remote',...auth,...decision.facts}};
  };
  await f.start();assert.equal(checks,3);
  await assert.rejects(f.start());assert.equal(f.adapter.calls.length,1);
});
