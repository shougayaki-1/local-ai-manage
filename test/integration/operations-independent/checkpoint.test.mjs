import {test} from 'node:test';
import assert from 'node:assert/strict';
import {rig,cut,newer} from './fixture.mjs';

test('withdrawn release permission cannot clear an unresolved attempt before new independent evidence commits',async t=>{
  const r=await rig(t);
  const prior=r.task(6),counts=r.metrics(),before=r.read();
  assert.equal(prior.attempt.gateConfirmed,false);
  let live=true;
  const work=r.actions.execute({...r.grant,authorized:()=>live},r.req(6,'reconcile'));
  live=false;
  const atWithdrawal=r.read();
  const result=await work;
  t.diagnostic(JSON.stringify({before:before.revision,atWithdrawal:atWithdrawal.revision,after:r.read().revision,
    returned:result.status,reason:result.reason,gateConfirmed:r.task(6).attempt.gateConfirmed}));
  assert.equal(atWithdrawal.revision,before.revision);
  assert.equal(result.reason,'forbidden');
  assert.equal(r.metrics().spawns,counts.spawns);
  assert.equal(r.task(6).attempt.gateConfirmed,false,'reconciliation cleared a previously unresolved Gate after revocation');
  assert.equal(r.task(6).attempt.reservation,prior.attempt.reservation);
});

test('a rolled back queue cannot consume a reservation, hold or launch; the next explicit queue can',async t=>{
  const r=await rig(t);
  await r.apply(7,'resume');
  const before=r.read(),counts=r.metrics();
  let readAt;
  const finish=cut(t,41002,newer(before.revision),()=>{readAt=r.read();throw Error('simulated commit failure');});
  let result;
  try{result=await r.actions.execute(r.grant,r.req(7,'queue'));}finally{finish();}
  assert.deepEqual(readAt,before);
  assert.notEqual(result.status,'applied');
  assert.deepEqual(r.metrics(),counts);
  assert.equal(r.task(7).attempt,null);
  assert.deepEqual(r.read().quota,before.quota);
  await r.apply(7,'queue');
  assert.equal(r.metrics().spawns,counts.spawns+1);
});

test('withdrawn cancellation before admission cannot leave a durable stop request in the Supervisor',async t=>{
  const r=await rig(t);
  const prior=r.task(4),counts=r.metrics(),before=r.read();
  const original=await import('node:sqlite');
  const exec=original.DatabaseSync.prototype.exec;
  let records=0;
  const hook=t.mock.method(original.DatabaseSync.prototype,'exec',function(code){
    if(code==='COMMIT'&&this.prepare('PRAGMA application_id').get().application_id===41002&&
       this.prepare("SELECT json_extract(state,'$.decision.stopRequested') AS stop FROM launches WHERE attempt=?")
       .get(prior.attempt.id)?.stop)records++;
    return exec.call(this,code);
  });
  let live=true;
  const work=r.actions.execute({...r.grant,authorized:()=>live},r.req(4,'cancel'));
  live=false;
  const atWithdrawal=r.read();
  const result=await work;
  hook.mock.restore();
  t.diagnostic(JSON.stringify({before:before.revision,atWithdrawal:atWithdrawal.revision,after:r.read().revision,
    returned:result.status,reason:result.reason,stopRequestedSeen:records>0,stopCount:r.metrics().stops}));
  assert.equal(atWithdrawal.revision,before.revision);
  assert.equal(result.reason,'forbidden');
  assert.equal(r.metrics().stops,counts.stops);
  assert.deepEqual(r.task(4),prior);
  assert.equal(records,0,'stopRequested persisted after revocation');
  await r.apply(4,'cancel');
  assert.equal(r.metrics().stops,counts.stops+1);
});
