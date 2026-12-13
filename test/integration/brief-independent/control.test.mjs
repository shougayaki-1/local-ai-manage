import {test} from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { exactBody,target,work } from './harness.mjs';
import { inspection } from './sqlite-fixture.mjs';
const open=async(t,options,create=work)=>{const f=await create(options);t.after(f.close);return f;};
const available=(f,kind,id=target(f.read()).taskId)=>f.menu().actions.some(a=>a.kind===kind&&a.taskId===id&&a.available);
const idleDecision=f=>{
  const r=target(f.read());
  assert.equal(r.approval,'pending');
  assert.equal(r.draftPrId,null);
  assert.equal(f.metrics().drafts,0);
  assert.equal(f.metrics().pushes,0);
  assert.equal(available(f,'publish'),false);
};
test('baseline • preapproved explanation or successful test never implies the human decision',async t=>{
  const f=await open(t,{},inspection);
  idleDecision(f);
  const r=target(f.reopened());
  assert.equal(r.verification,'passed');
  assert.equal(r.independent?.verdict,'accepted');
  assert.equal(f.saved().approval,null);
  const actions=f.menu().actions.filter(a=>a.taskId===r.taskId);
  assert.equal(actions.find(a=>a.kind==='approve').diff.body,exactBody);
  assert.equal(actions.filter(a=>a.kind==='approve'&&a.available).length,1);
  const before=f.metrics();
  const approval=f.command('approve');
  assert.equal((await f.execute(approval)).status,'applied');
  const final=target(f.reopened());
  assert.equal(final.approval,'granted');
  assert.equal(final.draftPrId,null);
  assert.deepEqual(f.metrics(),before);
  assert.equal(f.saved().approval.actorId,'local-human-reviewer');
  assert.equal(f.saved().approval.source,'local');
  assert.deepEqual(f.saved().approval.target.diff,final.diff);
});
test('baseline • approved identity remains separate from change recommendation, old menu stale after unrelated commit',async t=>{
  const f=await open(t);
  const before=f.command('approve');
  const unmeasured=f.read().reviews.find(r=>r.verification==='unmeasured');
  assert.equal((await f.run('verify',unmeasured.taskId)).status,'applied');
  assert.equal((await f.execute(before)).status,'rejected');
  idleDecision(f);
  assert.equal((await f.run('approve')).status,'applied');
  assert.equal(target(f.read()).approval,'granted');
});
test('baseline • missing independent change verdict denies approval even if verification passed',async t=>{
  const f=await open(t,{faults:{missingReview:true}});
  idleDecision(f);assert.equal(available(f,'approve'),false);
  assert.notEqual((await f.run('approve')).status,'applied'); idleDecision(f);
});
test('baseline • post-menu stale HEAD and invalidated verifier each stop approval',async t=>{
  const faults={};
  const f=await open(t,{faults});
  const before=f.metrics();
  for(const key of ['headChanged','denyVerification']){
    const cmd=f.command('approve'); faults[key]=true;
    assert.notEqual((await f.execute(cmd)).status,'applied'); delete faults[key];
    idleDecision(f);assert.deepEqual(f.metrics(),before);
  }
});
test('baseline • after synthetic approval expiry, stale draft option does not publish',async t=>{
  let now=Date.now();
  const f=await open(t,{clock:()=>now});
  assert.equal((await f.run('approve')).status,'applied');
  const cmd=f.command('publish');
  now=target(f.read()).approvalExpiresAt;
  assert.equal(target(f.read()).approval,'stale');
  assert.notEqual((await f.execute(cmd)).status,'applied');
  assert.equal(f.metrics().pushes,0);
  assert.equal(f.metrics().drafts,0);
});
test('hold → release → explicit approval; loss/repetition cannot commit twice or retain old consent',async t=>{
  const f=await open(t,{},inspection);
  const before=f.metrics(), prior=f.read(), count=f.count();
  const old=f.command('approve'),hold=f.command('hold_review');
  const a=await f.execute(hold);assert.equal(a.status,'applied');
  assert.equal(f.count(),count+1);
  const saved=f.reopened();
  assert.equal(target(saved).disposition,'held');
  assert.ok(saved.revision>prior.revision);
  assert.equal(available(f,'approve'),false);
  assert.equal(available(f,'release_review'),true);
  assert.notEqual((await f.execute(old)).status,'applied');
  const again=await f.execute(hold);
  if(again.status==='applied') assert.equal(again.cursor,a.cursor);
  assert.equal(f.count(),count+1);
  assert.notEqual((await f.execute({...hold,requestId:randomUUID()})).status,'applied');
  assert.equal((await f.run('release_review')).status,'applied');
  assert.ok(!target(f.reopened()).disposition);
  idleDecision(f);
  assert.notEqual((await f.execute(old)).status,'applied');
  assert.equal((await f.run('approve')).status,'applied');
  assert.equal(target(f.reopened()).approval,'granted');
  assert.deepEqual(f.metrics(),before);
});
test('changes requested persist without repair, spawn, implicit failure, approval or publication',async t=>{
  const f=await open(t,{},inspection);
  const initial=f.read(), metrics=f.metrics(), old=f.command('approve');
  assert.equal((await f.run('request_changes')).status,'applied');
  const current=f.reopened(),r=target(current);
  assert.equal(r.disposition,'changes_requested');
  assert.equal(r.verification,'passed');
  assert.equal(r.independent.verdict,'accepted');
  assert.equal(available(f,'approve'),false);
  assert.equal(available(f,'handoff'),false);
  assert.notEqual((await f.execute(old)).status,'applied');
  assert.deepEqual(current.tasks,initial.tasks);
  assert.deepEqual(f.metrics(),metrics);
  idleDecision(f);
});
for(const first of ['hold_review','request_changes','approve']){
  test('competing commands selected on same revision, first='+first,async t=>{
    const f=await open(t,{},inspection);
    const count=f.count(),metrics=f.metrics(),cursor=f.read().cursor;
    const choices=[first,...['approve','request_changes','hold_review'].filter(k=>k!==first)];
    const requests=choices.map(k=>f.command(k));
    assert.ok(requests.every(r=>r.cursor===cursor));
    const results=await Promise.all(requests.map(r=>f.execute(r)));
    assert.equal(results.filter(r=>r.status==='applied').length,1);
    assert.equal(f.count(),count+1);assert.deepEqual(f.metrics(),metrics);
    const winner=choices[results.findIndex(x=>x.status==='applied')];
    const review=target(f.reopened());
    if(winner==='approve'){assert.equal(review.approval,'granted');assert.ok(!review.disposition);}
    else {idleDecision(f);assert.equal(review.disposition,winner==='hold_review'?'held':'changes_requested');}
  });
}
test('authority is checked afresh for each operator action; no execution on revoked capability',async t=>{
  const f=await open(t,{},inspection); const count=f.count(),metrics=f.metrics();
  for(const action of ['approve','hold_review','request_changes']){
    const cmd=f.command(action);
    for(const g of [{...f.grant,authorized:()=>false},{...f.grant,capabilities:f.capabilities.filter(k=>k!==action)},
      {...f.grant,projects:f.scope.projects.filter(p=>!p.endsWith('2750'))}]){
      assert.notEqual((await f.execute(cmd,g)).status,'applied');
    }
    assert.equal(f.count(),count);idleDecision(f);assert.deepEqual(f.metrics(),metrics);
  }
});
for(const where of ['before','after']){
  test('simulated loss '+where+' SQLite COMMIT, cold reader and no duplicate application',async t=>{
    const f=await open(t,{},inspection); const prior=f.read(),n=f.count(),metrics=f.metrics();
    const hold=f.command('hold_review');
    const stop=f.boundary(where,()=>{throw Error('synthetic response interrupted');});
    let result; try{result=await f.execute(hold);} finally {stop();}
    const cold=f.reopened();
    if(where==='before'){
      assert.notEqual(result.status,'applied');
      assert.equal(cold.cursor,prior.cursor);
      assert.equal(f.count(),n);assert.ok(!target(cold).disposition);
      assert.equal((await f.run('hold_review')).status,'applied');
    }else{
      assert.notEqual(cold.cursor,prior.cursor);assert.equal(target(cold).disposition,'held');
      assert.notEqual((await f.execute({...hold,requestId:randomUUID()})).status,'applied');
    }
    assert.equal(target(f.reopened()).disposition,'held');
    assert.equal(f.count(),n+1);assert.deepEqual(f.metrics(),metrics);idleDecision(f);
  });
}
