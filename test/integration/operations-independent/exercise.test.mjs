import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {rig,cut,phaseIs} from './fixture.mjs';

test('action choices carry no authority: one synthetic backlog, two running jobs and distinct blocked reasons',async t=>{
  const r=await rig(t), start=r.read(), m=r.menu();
  assert.deepEqual(r.display.publicStatus(),{version:1,status:'reconciling'});
  assert.equal(start.tasks.filter(x=>x.attempt?.status==='running').length,2);
  assert.deepEqual([r.pick(2,'queue').reason,r.pick(5,'queue').reason,r.pick(7,'queue').reason],
    ['quota_wait','auth_error','dispatch_paused']);
  for(const n of [2,5,7]){
    assert.equal(r.task(n).attempt,null);
    assert.equal((await r.actions.execute(r.grant,r.req(n,'queue'))).status,'held');
  }
  assert.doesNotMatch(JSON.stringify([start,m]),/private-session|do-not-store|synthetic-copy-check|not-for-display|profile-\d|nativeId|secret|credential|reasoningChain/i);
  assert.deepEqual(r.read(),start);
});

test('a local Project choice and an Issue override bind separate off/on cycles to one actual Agent and Account',async t=>{
  const r=await rig(t), metrics=r.metrics();
  const pinned=r.row(7).issues[0].route,alternate=r.row(8).issues[0].route;
  const earlier=r.req(7,'resume');
  assert.notEqual(alternate.accountId,pinned.accountId);
  assert.notEqual(alternate.agentId,pinned.agentId);
  await r.apply(7,'select_project_route','synthetic-pro');
  assert.deepEqual(r.row(7).issues[0].route,alternate);
  await r.apply(7,'select_issue_route','pinned-model');
  await r.apply(7,'select_project_route','pinned-model');
  await r.apply(7,'select_project_route','synthetic-pro');
  assert.deepEqual(r.row(7).issues[0].route,pinned);
  assert.equal((await r.actions.execute(r.grant,earlier)).reason,'stale');
  await r.apply(7,'disable');
  assert.equal(r.pick(7,'queue').reason,'disabled');
  await r.apply(7,'enable');
  assert.deepEqual(r.metrics(),metrics);
  await r.apply(7,'queue');
  assert.deepEqual(r.task(7).attempt.effectiveRoute,pinned);
  assert.equal(r.metrics().spawns,metrics.spawns+1);
  assert.equal(r.metrics().activations,metrics.activations+1);
  assert.equal(r.task(7).attempt.session.progressEvents,1);
});

test('only one competing queue commits; duplicate request receipt is a read, another operation with same ID is stale',async t=>{
  const r=await rig(t);
  await r.apply(7,'resume');
  const before=r.metrics(), request=r.req(7,'queue');
  const common=()=>r.actions.execute(r.grant,request);
  const race=await Promise.all(Array.from({length:24},common));
  const accepted=race.filter(x=>x.status==='applied');
  assert.equal(accepted.length,1);
  assert.equal(race.filter(x=>x.reason==='busy').length,23);
  const after=r.read();
  assert.deepEqual(await common(),accepted[0]);
  assert.equal((await r.actions.execute(r.grant,{...request,requestId:randomUUID()})).reason,'stale');
  assert.equal((await r.actions.execute(r.grant,{...r.req(7,'cancel'),requestId:request.requestId})).reason,'stale');
  assert.deepEqual(r.read(),after);
  assert.equal(r.metrics().spawns,before.spawns+1);
  assert.equal(r.metrics().stops,before.stops);
});

test('a shared final slot is not refunded by cancellation; unrelated permission, reconciliation and native resume progress',async t=>{
  const r=await rig(t), first=r.task(6).attempt, counts=r.metrics();
  const short=r.read().quota.find(q=>q.window==='short');
  assert.equal(short.status,'limited');
  assert.equal(short.held,1);
  await r.apply(1,'cancel');
  assert.equal(r.task(1).attempt.gateConfirmed,true);
  assert.equal(r.read().quota.find(q=>q.id===short.id).held,0);
  assert.equal(r.read().quota.find(q=>q.id===short.id).remaining,0);
  assert.equal(r.pick(2,'queue').reason,'quota_wait');
  assert.equal(r.pick(1,'native_resume').reason,'quota_wait');
  assert.ok(!r.menu().actions.some(x=>x.projectId===r.row(6).id&&x.kind==='native_resume'));
  await r.apply(6,'reconcile');
  assert.equal(r.task(6).attempt.gateConfirmed,true);
  assert.equal(r.task(6).attempt.pendingReports,0);
  assert.equal(r.metrics().spawns,counts.spawns);
  await r.apply(6,'native_resume');
  const current=r.task(6).attempt;
  assert.equal(current.session.id,first.session.id);
  assert.equal(current.number,first.number+1);
  assert.notEqual(current.id,first.id);
  assert.equal(r.task(2).attempt,null);
  assert.equal(r.task(5).attempt,null);
  assert.equal(r.metrics().spawns,counts.spawns+1);
});

test('two project controls freeze dispatch only, not a running session; only explicit cancel and native resume create a new attempt',async t=>{
  const r=await rig(t),job=r.task(4).attempt;
  await r.apply(4,'pause');
  assert.equal(r.pick(4,'resume').reason,'occupied');
  await r.apply(4,'disable');
  assert.deepEqual(r.task(4).attempt,job);
  await r.apply(4,'cancel');
  assert.equal(r.pick(4,'native_resume').reason,'disabled');
  assert.equal(r.task(4).attempt.reservation,'released');
  assert.equal(r.task(4).attempt.gateConfirmed,true);
  await r.apply(4,'enable');
  assert.equal(r.task(4).attempt.id,job.id);
  await r.apply(4,'native_resume');
  assert.equal(r.task(4).attempt.session.id,job.session.id);
  assert.notEqual(r.task(4).attempt.id,job.id);
});

test('failed copy uses its own sealed artifact for handoff; repair never impersonates a native continuation',async t=>{
  const r=await rig(t),prior=r.task(8).attempt,seal=r.review(8).checkpointId;
  const handoff=r.pick(8,'handoff');
  assert.equal(handoff.diff.checkpointId,seal);
  assert.equal(r.review(8).verification,'failed');
  assert.equal(r.pick(8,'approve').available,false);
  assert.equal(r.pick(8,'publish').available,false);
  await r.apply(8,'handoff');
  const repair=r.task(8).attempt;
  assert.equal(repair.stage,'repair');
  assert.notEqual(repair.session.id,prior.session.id);
  assert.equal(repair.number,prior.number+1);
  await r.apply(8,'cancel');
  assert.equal(r.pick(8,'native_resume').reason,'unsupported');
  assert.equal(r.metrics().drafts,0);
});

test('a verified artifact, a fresh named decision and publication are three independent transitions',async t=>{
  const r=await rig(t),diff=r.pick(3,'verify').diff;
  const hash=v=>createHash('sha256').update(v).digest('hex');
  assert.equal(diff.digest,'sha256:'+hash(diff.body));
  assert.equal(diff.base,hash('メモ\n'));
  assert.equal(diff.head,hash('メモ一覧\n'));
  assert.equal(r.pick(3,'approve').available,false);
  await r.apply(3,'verify');
  assert.equal(r.review().verification,'passed');
  assert.equal(r.review().approval,'pending');
  assert.equal(r.metrics().drafts,0);
  const stale=r.req(3,'approve');
  await r.apply(4,'pause');
  assert.equal((await r.actions.execute(r.grant,stale)).reason,'stale');
  assert.equal(r.review().approval,'pending');
  await r.apply(3,'approve');
  const approval=r.review();
  assert.equal(approval.approval,'granted');
  assert.equal(approval.approvalExpiresAt,r.clock.value+300000);
  assert.deepEqual(r.pick(3,'publish').diff,diff);
  const old=r.req(3,'publish');
  r.clock.value=approval.approvalExpiresAt;
  const expired=await r.actions.execute(r.grant,old);
  assert.notEqual(expired.status,'applied');
  assert.equal(r.review().approval,'stale');
  assert.equal(r.metrics().pushes,0);
  await r.apply(3,'approve');
  await r.apply(3,'publish');
  assert.ok(r.review().draftPrId);
  assert.equal(r.task(3).status,'review');
  assert.equal(r.metrics().drafts,1);
  assert.equal(r.metrics().pushes,1);
  assert.equal(r.pick(3,'publish').available,false);
});

test('loss of the fake Draft reply, a second project commit and later renewal still converge on one Draft only',async t=>{
  const r=await rig(t,{loseDraftResponse:true});
  await r.apply(3,'verify');
  await r.apply(3,'approve');
  const request=r.req(3,'publish');
  const unknown=await r.actions.execute(r.grant,request);
  assert.equal(unknown.reason,'publication_unknown');
  assert.equal(r.review().draftPrId,null);
  assert.equal(r.task(3).status,'publishing');
  assert.equal(r.metrics().drafts,1);
  assert.deepEqual(await r.actions.execute(r.grant,request),unknown);
  await r.apply(7,'resume');
  r.clock.value=r.review().approvalExpiresAt+1;
  assert.equal(r.pick(3,'publish').reason,'approval_expired');
  await r.apply(3,'approve');
  await r.apply(3,'publish');
  assert.equal(r.task(3).status,'review');
  assert.ok(r.review().draftPrId);
  assert.equal(r.metrics().drafts,1);
  assert.equal(r.metrics().pushes,1);
});

for(const stage of ['intended','pushed','draft'])test('rollback of publication '+stage+' is invisible as success and explicit reconciliation has one effect',async t=>{
  const r=await rig(t);
  await r.apply(3,'verify');
  await r.apply(3,'approve');
  const done=cut(t,35001,phaseIs(stage),()=>{throw Error('simulated outbox rollback');});
  let interrupted;
  try{interrupted=await r.actions.execute(r.grant,r.req(3,'publish'));}
  finally{done();}
  assert.notEqual(interrupted.status,'applied');
  assert.equal(r.review().draftPrId,null);
  assert.equal(r.metrics().drafts,stage==='draft'?1:0);
  await r.apply(3,'publish');
  assert.equal(r.task(3).status,'review');
  assert.equal(r.metrics().drafts,1);
  assert.equal(r.metrics().pushes,1);
});

for(const change of ['headChanged','denyVerification'])test('changed local '+change+' prevents publication before the fake service is invoked',async t=>{
  const r=await rig(t);
  await r.apply(3,'verify');
  await r.apply(3,'approve');
  r.faults[change]=true;
  const bad=await r.actions.execute(r.grant,r.req(3,'publish'));
  assert.notEqual(bad.status,'applied');
  assert.equal(r.metrics().pushes,0);
  assert.equal(r.metrics().drafts,0);
  assert.equal(r.review().draftPrId,null);
});
