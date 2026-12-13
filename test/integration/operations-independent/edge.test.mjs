import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {rig,cut,phaseIs,decodeActionMenu} from './fixture.mjs';

for(const [n,kind] of [[4,'cancel'],[6,'reconcile']])test('authority retained through observation but withdrawn at '+kind+' writer admission',async t=>{
  const r=await rig(t),prior=r.task(n),counts=r.metrics(),initial=r.read();
  let inspecting=false,denied=false;
  const exec=DatabaseSync.prototype.exec;
  const instrument=t.mock.method(DatabaseSync.prototype,'exec',function(code){
    if(this.prepare('PRAGMA application_id').get()?.application_id===41002){
      if(code==='BEGIN IMMEDIATE')inspecting=true;
      else if(code==='COMMIT'||code==='ROLLBACK')inspecting=false;
    }
    return exec.call(this,code);
  });
  let deniedResult;
  try{
    deniedResult=await r.actions.execute({...r.grant,authorized(){
      if(inspecting)denied=true;
      return !denied;
    }},r.req(n,kind));
  }finally{instrument.mock.restore();}
  assert.ok(denied,'authorization must be sampled at the writer boundary');
  assert.notEqual(deniedResult.status,'applied');
  assert.deepEqual(r.metrics(),counts);
  assert.deepEqual(r.task(n),prior);
  assert.deepEqual(r.read().quota,initial.quota);
  await r.apply(n,kind);
  assert.equal(r.task(n).attempt.gateConfirmed,true);
  assert.equal(r.metrics().spawns,counts.spawns);
  assert.equal(r.metrics().stops,counts.stops+(kind==='cancel'?1:0));
});

test('after an exit witness has committed, expiry cannot erase it or prevent safe Gate/Inbox/ACK settlement',async t=>{
  const r=await rig(t), id=r.task(6).attempt.id, counts=r.metrics();
  let live=true;
  const finish=cut(t,41002,db=>db.prepare("SELECT 1 FROM launches WHERE attempt=? AND json_extract(state,'$.terminal.kind')='exit_confirmed'").get(id),()=>{live=false;},'after');
  let outcome;
  try{outcome=await r.actions.execute({...r.grant,authorized:()=>live},r.req(6,'reconcile'));}
  finally{finish();}
  assert.equal(outcome.reason,'forbidden');
  const settled=r.task(6).attempt;
  assert.equal(settled.id,id);
  assert.equal(settled.reservation,'released');
  assert.equal(settled.gateConfirmed,true);
  assert.equal(settled.pendingReports,0);
  assert.equal(r.metrics().spawns,counts.spawns);
  assert.equal(r.metrics().stops,counts.stops);
  assert.equal(r.pick(6,'native_resume').available,true);
});

test('a rollback of the first exit witness leaves a genuine pending Gate; a new explicit retry settles it once', async t=>{
  const r=await rig(t), id=r.task(6).attempt.id, counts=r.metrics();
  const finish=cut(t,41002,db=>db.prepare("SELECT 1 FROM launches WHERE attempt=? AND json_extract(state,'$.terminal.kind')='exit_confirmed'").get(id),()=>{throw Error('witness rollback');});
  let outcome;
  try{outcome=await r.actions.execute(r.grant,r.req(6,'reconcile'));}
  finally{finish();}
  assert.notEqual(outcome.status,'applied');
  assert.equal(r.task(6).attempt.gateConfirmed,false);
  assert.equal(r.task(6).recovery,'reconciling');
  assert.equal(r.metrics().spawns,counts.spawns);
  await r.apply(6,'reconcile');
  assert.equal(r.task(6).attempt.gateConfirmed,true);
  assert.equal(r.task(6).attempt.pendingReports,0);
  assert.equal(r.metrics().spawns,counts.spawns);
});

test('a recorded stop with an uncertain COMMIT reply cannot shut down another launch; retry stops once',async t=>{
  const r=await rig(t),old=r.task(4).attempt,other=r.task(1).attempt,counts=r.metrics();
  const finish=cut(t,41002,db=>db.prepare("SELECT 1 FROM launches WHERE attempt=? AND json_extract(state,'$.decision.stopRequested')=1").get(old.id),()=>{throw Error('stop reply lost');},'after');
  let outcome;
  try{outcome=await r.actions.execute(r.grant,r.req(4,'cancel'));}
  finally{finish();}
  assert.notEqual(outcome.status,'applied');
  assert.equal(r.metrics().stops,counts.stops);
  assert.deepEqual(r.task(1).attempt,other);
  await r.apply(4,'cancel');
  assert.equal(r.metrics().stops,counts.stops+1);
  assert.equal(r.task(4).attempt.gateConfirmed,true);
  assert.deepEqual(r.task(1).attempt,other);
});

test('the UI cannot change the route shape, write approval facts or substitute a different diff instead of a selection',async t=>{
  const r=await rig(t),before=r.read(),m=r.menu();
  const route=r.pick(7,'select_issue_route','synthetic-pro',m);
  const approval=r.pick(3,'approve',null,m);
  const original=r.req(7,'select_issue_route','synthetic-pro');
  for(const patch of [{route},{diff:approval.diff},{approval:true},{actorId:'demo'},{model:'synthetic-pro'},{requestId:0}]){
    const result=await r.actions.execute(r.grant,{...original,...patch});
    assert.equal(result.reason,'invalid');
  }
  for(const patch of [{model:null},{effort:'exact'},{agentId:null},{accountId:null},{poolIds:[]},{poolIds:[...route.route.poolIds,...route.route.poolIds]}]){
    const copy=structuredClone(m);
    Object.assign(copy.actions.find(o=>o.id===route.id).route,patch);
    assert.throws(()=>decodeActionMenu(copy,before));
  }
  const mixed=structuredClone(m);
  mixed.actions.find(o=>o.id===approval.id).diff.body=r.pick(8,'handoff').diff.body;
  assert.throws(()=>decodeActionMenu(mixed,before));
  assert.deepEqual(r.read(),before);
  const limited={...r.grant,accounts:r.scope.accounts.filter(x=>x!==route.route.accountId),projects:[route.projectId]};
  assert.ok(!r.actions.menu(limited).actions.some(o=>o.id===route.id));
  assert.equal((await r.actions.execute(limited,original)).reason,'forbidden');
  assert.deepEqual(r.read(),before);
});

test('once a publication intent has persisted, authority expiry before the external step prevents that step',async t=>{
  const r=await rig(t);
  await r.apply(3,'verify');await r.apply(3,'approve');
  let live=true;
  const finish=cut(t,35001,phaseIs('intended'),()=>{live=false;},'after');
  let outcome;
  try{outcome=await r.actions.execute({...r.grant,authorized:()=>live},r.req(3,'publish'));}
  finally{finish();}
  assert.notEqual(outcome.status,'applied');
  assert.equal(r.review().draftPrId,null);
  assert.equal(r.metrics().pushes,0);
  assert.equal(r.metrics().drafts,0);
  await r.apply(3,'publish');
  assert.equal(r.metrics().pushes,1);
  assert.equal(r.metrics().drafts,1);
});
