import assert from 'node:assert/strict';
import test from 'node:test';
import {fixture,interruptCommit,load} from './fixture.mjs';
const {setup,audit,query}=await load('test/fixtures/scheduler.ts');
const {Scheduler,restoreBackup}=await load('src/v2/scheduler/index.ts');
const stage='register_project fetch_issues enqueue_issue';
for(const when of ['before','after']){
  test('Registration + artifact '+when+' COMMIT on the independent OpenCode candidate: read back, rejoin the other registry, no duplicate or hidden authority',async t=>{
    const f=await fixture(t);
    const reg=interruptCommit(t,db=>db.prepare("SELECT 1 FROM repositories WHERE repo='119' AND status='enabled'").get(),when);
    const r=await f.run(1,'register_project');reg();
    if(when==='before'){
      assert.equal(r.reason,'storage_unknown');assert.equal(f.project(1).status,'paused');
      await f.apply(1,'register_project');
    }else assert.equal(r.status,'applied');
    await f.apply(0,stage);
    await f.apply(1,'fetch_issues enqueue_issue');
    const stop=interruptCommit(t,db=>db.prepare('SELECT 1 FROM review_assets').get(),when);
    const result=await f.run(1,'launch_issue');stop();
    assert.equal(f.task(1).attempt.gateConfirmed,true);
    assert.equal(f.task(1).attempt.reservation,'released');
    assert.ok(!f.options(1).some(o=>o.kind==='launch_issue'));
    if(when==='before'){
      assert.equal(result.reason,'storage_unknown');
      assert.ok(!f.options(1).some(o=>o.available&&['verify','approve','publish'].includes(o.kind)));
      // Change the global revision before attempting reconciliation.
      await f.apply(0,'launch_issue verify');
      await f.apply(1,'reconcile');
    }else assert.equal(result.status,'applied');
    await f.apply(1,'verify');
    assert.equal(f.review(1).brief.status,'verified');
    assert.equal(f.review(1).approval,'pending');
    assert.equal(f.metrics().processes.filter(p=>p.repositoryId==='119').length,1);
    assert.equal(f.metrics().drafts,0);
  });
}
test('Response lost after durable booking: no start or reservation release, no replacement, independent project can proceed, repeated checks are observational only',async t=>{
  const f=await fixture(t);
  await f.apply(0,stage);
  const stop=interruptCommit(t,db=>db.prepare('SELECT 1 FROM dispatches WHERE active=1').get(),'after');
  const result=await f.run(0,'launch_issue');stop();
  assert.equal(result.reason,'reconciling');
  const before=f.task(0).attempt;
  assert.equal(before.reservation,'reserved');
  for(let i=0;i<3;i++){
    assert.equal((await f.run(0,'reconcile')).reason,'reconciling');
    assert.deepEqual(f.task(0).attempt,before);
    assert.ok(!f.options(0).some(o=>o.available && o.kind!=='reconcile'));
    if(i===1)await f.apply(1,stage+' launch_issue verify');
  }
  assert.deepEqual(f.metrics().processes.map(p=>p.repositoryId),['119']);
  assert.equal(f.review(0),undefined);
});
test('Separate durable Scheduler drill: unresolved spent run survives a paused backup, fresh reopen and restore; only later proof settles it and stale bytes cannot roll it back',async t=>{
  const f=await setup(t);
  f.controls.proof=false;
  const job=await f.scheduler.dispatch(f.b.ticket,audit);
  assert.equal(job.kind,'committed');
  assert.equal(await Promise.race([f.waitForLaunch(job.intent.attemptId).promise,job.done]),undefined);
  f.finish(f.b.plan);
  assert.equal((await job.done).kind,'hold');
  assert.equal(f.reopen().view().activeJobs.length,1);
  await f.scheduler.setPaused(true,audit);
  const file=f.path+'.independent-backup',path=f.path+'.independent-restored';
  const receipt=await f.scheduler.backup(file);
  const authoritative=f.scheduler.position();
  await assert.rejects(restoreBackup(file,path+'.wronghash',{...receipt,sha256:'0'.repeat(64)},authoritative),/restore_digest/);
  const position=await restoreBackup(file,path,receipt,authoritative);
  const restored=new Scheduler(path,position,f.policy,f.services);
  try{
    assert.deepEqual(restored.view(),f.scheduler.view());
    assert.deepEqual(query(path,'SELECT state FROM holds'),[{state:'held'}]);
    assert.deepEqual(query(path,'SELECT active FROM dispatches'),[{active:1}]);
    assert.equal((await restored.dispatch(f.b.ticket,audit)).kind,'hold');
    assert.equal((await restored.recover(job.intent,audit)).kind,'hold');
    assert.equal(f.controls.spawn,1);
    f.controls.proof=true;
    assert.equal((await restored.recover(job.intent,audit)).kind,'settled');
    assert.deepEqual(query(path,'SELECT state FROM holds'),[{state:'used'}]);
    assert.deepEqual(query(path,'SELECT active FROM dispatches'),[{active:0}]);
    assert.deepEqual(query(path,'SELECT confirmed FROM attempts'),[{confirmed:1}]);
    assert.deepEqual(query(path,'SELECT 1 FROM inbox WHERE NOT processed'),[]);
    assert.deepEqual(query(path,'SELECT 1 FROM deliveries WHERE NOT ack'),[]);
    assert.equal(f.controls.spawn,1);
    assert.equal(f.controls.activate,1);
    await assert.rejects(restoreBackup(file,path+'.rollback',receipt,restored.position()),/restore_stale/);
  } finally { restored.close(); }
});
