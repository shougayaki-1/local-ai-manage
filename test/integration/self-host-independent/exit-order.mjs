import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
const {pilotFixture}=await import(resolve('test/fixtures/self-host-pilot.ts'));
const {query}=await import(resolve('test/fixtures/scheduler.ts'));
test('earliest exit receipt is not completion; wait for independent terminal and exact report',async t=>{
 const f=await pilotFixture(t),c=f.controller;
 await c.enable();await c.observeCapacity(); const {generation,revision}=c.view();
 await c.request({generation,revision,requestId:randomUUID()},()=>true);
 await f.source.waitForLaunch(f.spec.attemptId).promise;
 for(let i=0;i<80&&c.view().task?.status!=='running';i++)await new Promise(ok=>setImmediate(ok));
 assert.equal(c.view().task?.status,'running');
 const checkpointId=randomUUID();f.candidate();f.source.finish(f.spec,{kind:'candidate',checkpointId});
 let terminal=false;
 for(let i=0;i<50;++i){
  await c.observeExit();terminal=query(f.path,'SELECT state FROM launches').some(x=>JSON.parse(x.state).terminal?.kind==='exit_confirmed');
  if(terminal)break;
  await new Promise(ok=>setImmediate(ok));
 }
 assert(terminal);
 const site=f.work.site,head=f.work.commit();let result;
 for(let i=0;i<10;++i){
  try{result=await c.seal(site,head);break;}catch(e){assert.equal(e.message,'awaiting_independent_evidence');}
  await new Promise(ok=>setImmediate(ok));await c.observeExit();
 }
 t.diagnostic(JSON.stringify({phase:c.view().phase,spawns:f.controls.spawn,seal:!!result}));
 assert.equal(f.controls.spawn,1);assert.equal(result?.checkpoint.id,checkpointId);
});
