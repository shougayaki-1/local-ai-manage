import assert from 'node:assert/strict';
import test from 'node:test';
import { realpathSync } from 'node:fs';
import { setup, send, count, DatabaseSync, short, other, limited, finish } from './fixture.mjs';

test('activation: a project grant expiring during the final account check is not authority',async t=>{
  const f=await setup(t);
  f.projects[0].observation.validUntil=105;
  const launch=f.services.projects.launch.bind(f.services.projects);
  const isCurrent=f.credentials.isCurrent.bind(f.credentials);
  let ready=false,cut=false;
  f.services.projects.launch=spec=>{
    const project=launch(spec);
    if(f.spawns.length>0)ready=true;
    return project;
  };
  f.credentials.isCurrent=probe=>{
    if(ready){f.time.value=105;cut=true;}
    return isCurrent(probe);
  };
  const d=await send(f);
  const done=await d.done;
  t.diagnostic(JSON.stringify({cut,done:done?.kind,active:f.activations.length,now:f.time.value,
    validUntil:f.projects[0].observation.validUntil}));
  assert.equal(cut,true);
  assert.equal(f.activations.length,0,'activated after Project evidence expired');
  assert.equal(done.kind,'hold');
});

for(const phase of ['spawn','activate']) test('never '+phase+' on expired authority when final SQLite fsync crosses expiry',async t=>{
  const f=await setup(t,{expires:110});
  const path=realpathSync(f.path);
  const orig=DatabaseSync.prototype.exec;
  const account=f.manager.forDispatch.bind(f.manager);
  let cut=false,pending=false;
  f.manager.forDispatch=(...args)=>{
    const sample=account(...args);
    if(!cut && ((phase==='activate' && f.spawns.length>0) ||
      (phase==='spawn' && f.spawns.length===0 && count(f.path,'launches')>0))) pending=true;
    return sample;
  };
  DatabaseSync.prototype.exec=function(command){
    const result=orig.call(this,command);
    if (pending && !cut && command==='COMMIT' && this.location()===path) {
      cut=true;f.time.value=110;
    }
    return result;
  };
  let d,done;
  try {d=await send(f);done=await d.done;}
  finally {DatabaseSync.prototype.exec=orig;}
  t.diagnostic(JSON.stringify({cut,phase,done:done?.kind,spawns:f.spawns.length,active:f.activations.length}));
  assert.equal(cut,true);
  if(phase==='spawn')assert.equal(f.spawns.length,0,'spawned after expiry');
  assert.equal(f.activations.length,0,'activated after expiry');
  assert.equal(done.kind,'hold');
});


for (const phase of ['spawn','activate']) for (const update of ['account','pool','independent'])
test('last read before '+phase+': concurrent '+update+' observation is checked against the held lease',async t=>{
  const f=await setup(t,{short:4});
  const reader=f.open(f.path,f.s.position());
  const path=realpathSync(f.path);
  const exec=DatabaseSync.prototype.exec;
  const account=f.manager.forDispatch.bind(f.manager);
  let transactionOpen=()=>true,reads=0,cut=false;
  DatabaseSync.prototype.exec=function(cmd){
    const value=exec.call(this,cmd);
    if(cmd==='BEGIN IMMEDIATE' && this.location() && realpathSync(this.location())===path) transactionOpen=()=>this.isTransaction;
    return value;
  };
  f.manager.forDispatch=(route,agent)=>{
    const current=account(route,agent);
    if(agent.id!==f.agent[0].id || transactionOpen() || cut
      || (phase==='spawn')!==(!f.spawns.length) || !count(f.path,'launches'))return current;
    if(++reads!==2)return current;
    cut=true;
    if(update==='account')current.observations[0]=limited();
    else reader.observe({observation:limited(update==='independent'?other:short),source:'official',remaining:null});
    return current;
  };
  let result,done;
  try {result=await send(f);done=await result.done;}
  finally {DatabaseSync.prototype.exec=exec;f.manager.forDispatch=account;}
  const sibling=await send(f,1);
  await sibling.done;
  t.diagnostic(JSON.stringify({phase,update,cut,done:done?.kind,sibling:sibling.kind,spawns:f.spawns,active:f.activations}));
  assert.equal(cut,true);
  if(update==='independent'){
    assert.equal(done.kind,'settled');
    assert.equal(sibling.kind,'committed');
    assert.equal(f.spawns.length,2);
    assert.equal(f.activations.length,2);
    assert.equal((await send(f,2)).kind,'hold');
    return;
  }
  assert.equal(done.kind,'hold');
  assert.equal(sibling.kind,'hold','stale authority escaped the new warning');
  assert.equal(f.spawns.length,phase==='spawn'?0:1);
  assert.equal(f.activations.length,0);
  await finish(send(f,2));
});
