import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { setup, repo, tickets, sql, count, ledger, send, finish, audit, next, policy } from './fixture.mjs';

async function race(f,indices) {
  const path=f.path,anchor=f.s.position(),parties=indices.length;
  const gate=new SharedArrayBuffer(4);
  return Promise.all(indices.map(index=>new Promise((resolve,reject)=>{
    const w=new Worker(new URL('./contest.mjs',import.meta.url),{workerData:{path,anchor,gate,index,parties}});
    let outcome;
    w.once('message',value=>{outcome=value;});
    w.once('error',reject);
    w.once('exit',code=>code===0 && outcome ? resolve(outcome):reject(new Error('worker exit '+code)));
  })));
}

for(const narrow of ['short','week']) test('real worker threads: '+narrow+'=1 wins once, isolated pool advances, loser has no effects',async t=>{
  const f=await setup(t,{short:5,week:5,[narrow]:1});
  const results=await race(f,[0,1,2]);
  t.diagnostic(JSON.stringify(results));
  assert.equal(new Set(results.map(r=>r.threadId)).size,3);
  const [winner,loser]=results[0].kind==='committed'?[results[0],results[1]]:[results[1],results[0]];
  assert.equal(winner.kind,'committed');
  assert.equal(loser.kind,'hold');
  assert.deepEqual(loser.spawns,[]);
  assert.deepEqual(loser.activations,[]);
  assert.equal(results[2].kind,'committed');
  for(const r of [winner,results[2]]){
    assert.equal(r.done,'settled');
    assert.deepEqual(r.spawns,[tickets[r.index].spec.attemptId]);
    assert.deepEqual(r.activations,r.spawns);
  }
  const l=tickets[loser.index].spec;
  assert.equal(count(f.path,'tasks WHERE id=?',l.scope.taskId),0);
  assert.equal(count(f.path,'attempts WHERE id=?',l.attemptId),0);
  assert.equal(count(f.path,'reservations WHERE id=?',l.reservationId),0);
  for(const table of ['holds','dispatches','launches','audit','deliveries']) assert.equal(count(f.path,table+' WHERE attempt=?',l.attemptId),0,table);
  assert.equal(count(f.path,'units WHERE reservation=?',l.reservationId),0);
  assert.equal(count(f.path,"changes WHERE json_extract(payload,'$.kind')='gate' AND json_extract(payload,'$.repo')=? AND json_extract(payload,'$.state.run.id') IS NOT NULL",repo(loser.index)),0);
  assert.equal(count(f.path,'cleared WHERE repo=?',repo(loser.index)),0);
  assert.equal(count(f.path,"ownership WHERE repo=? AND json_extract(state,'$.run') IS NULL",repo(loser.index)),1);
  assert.equal(count(f.path,'units'),3);
  assert.equal(count(f.path,"holds WHERE state='used'"),2);
  assert.equal(count(f.path,'attempts WHERE confirmed=1'),2);
  assert.equal(count(f.path,'inbox WHERE processed=0'),0);
  assert.equal(count(f.path,'deliveries WHERE ack=0'),0);
  assert.equal(count(f.path,'cleared'),2);
  assert.equal(count(f.path,'dispatches WHERE active=1'),0);
  assert.equal(f.reopen().view().status,'idle');
  assert.equal((await send(f,loser.index)).kind,'hold','restart does not refund confirmed usage');
});

test('four independent connections repeating one ticket neither double-book nor double-spawn',async t=>{
  const f=await setup(t,{short:8});
  const results=await race(f,[0,0,0,0]);
  t.diagnostic(JSON.stringify(results));
  assert.equal(results.filter(r=>r.kind==='committed').length,1);
  assert.equal(results.flatMap(r=>r.spawns).length,1);
  assert.equal(results.flatMap(r=>r.activations).length,1);
  const state=ledger(f.path);
  assert.equal(state.holds,1);
  assert.equal(state.units,2);
  assert.equal(state.dispatches,1);
  assert.equal(state.cleared,1);
  f.reopen();
  assert.equal((await send(f)).kind,'hold');
  assert.equal((await f.s.dispatch(next(0),audit)).kind,'hold','a fresh task cannot launder a failed issue');
});

test('durable fair turns at equal priority; independent progress; no implicit follow-up or route switch',async t=>{
  const lone={...policy,slots:1};
  const f=await setup(t,{policy:lone,short:4});
  await finish(send(f,0));
  f.reopen();
  f.services.recovery=binding=>({binding,currentPolicyRevision:2,observedAt:100,validUntil:150,
    reason:{kind:'human_recovery',actorId:'operator'},evidenceRef:'explicit'});
  const prior=JSON.parse(sql(f.path,'SELECT intent FROM dispatches')[0].intent);
  f.flags.live=true;
  const [r0,r1,r2]=await f.s.step([next(0,1,prior),tickets[1],tickets[2]],audit);
  assert.equal(r0.kind,'hold');
  assert.equal(r1.kind,'committed');
  assert.equal(r2.kind,'hold');
  assert.equal(f.s.view().activeJobs[0].intent.repositoryId,repo(1));
  assert.equal(count(f.path,'dispatches'),2);
  for(let i=0;i<100 && !f.handles.has(r1.intent.attemptId);i++)await new Promise(resolve=>setImmediate(resolve));
  f.flags.live=false;
  f.handles.get(r1.intent.attemptId).finish();
  assert.equal((await r1.done).kind,'settled');
  assert.equal(f.spawns.length,2);
  await finish(send(f,2));
});
