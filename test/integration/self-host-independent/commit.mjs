import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
const {pilotFixture} = await import(resolve('test/fixtures/self-host-pilot.ts'));
const {SelfHostController} = await import(resolve('src/v2/self-host/controller.ts'));

const ready=async t=>{const f=await pilotFixture(t); await f.controller.enable();await f.controller.observeCapacity(); const start=f.controller.view();assert.equal(start.phase,'ready'); return {...f,start,req:{revision:start.revision,generation:start.generation,requestId:randomUUID()}};};
const flush=async (f,n=10)=>{for(let i=0;i<n;++i) await new Promise(ok=>setImmediate(ok));};
const settle=async f=>{await flush(f);if(f.controls.spawn){f.source.finish(f.spec,{kind:'interrupted'});await flush(f,20);}};
const {decodePilot} = await import(resolve('src/v2/self-host/gui-contract.ts'));
for(const [kind,appid,probe] of [['claim',41003,"SELECT 1 FROM pilot_request WHERE revision=1"],['reservation',36001,"SELECT 1 FROM dispatches WHERE active=1"],['finish',41003,"SELECT 1 FROM pilot_request WHERE revision=2"]]){
 for(const when of ['before','after'])test(when+' '+kind+' COMMIT',async t=>{
  const f=await ready(t);
  const dbExec=DatabaseSync.prototype.exec;let hits=0;
  const m=t.mock.method(DatabaseSync.prototype,'exec',function(sql){
   if(!hits&&sql==='COMMIT'&&this.prepare('PRAGMA application_id').get()?.application_id===appid&&this.prepare(probe).get()){
    ++hits;if(when==='after')dbExec.call(this,sql);throw new Error('synthetic_interruption');
   }
   return dbExec.call(this,sql);
  });
  let error;try{await f.controller.request(f.req,()=>true);}catch(e){error=e.message;}finally{m.mock.restore();}
  await settle(f);const v=f.controller.view(),pos=f.controller.position();
  await assert.rejects(f.controller.request({...f.req,requestId:randomUUID(),revision:v.revision},()=>true));
  await f.controller.close();
  const reopened=new SelfHostController(f.connection,pos);
  const after=reopened.view();await assert.rejects(reopened.request({...f.req,requestId:randomUUID(),revision:after.revision},()=>true));await reopened.close();
  t.diagnostic(JSON.stringify({hits,error,spawns:f.controls.spawn,prior:[v.phase,v.reason,v.task?.status,v.revision],after:[after.phase,after.reason,after.task?.status,after.revision]}));
  assert.equal(hits,1);assert.equal(after.requestAvailable,false);assert.equal(v.revision,after.revision);
  decodePilot(after,v,f.source.clock.now());
  assert.equal(v.requestAvailable,false);assert.ok(f.controls.spawn<=1);
  if(kind!=='finish')assert.equal(f.controls.spawn,0);
  if(kind==='finish'||(kind==='reservation'&&when==='after')){assert.equal(v.phase,'reconciling');assert.equal(after.phase,'reconciling');assert.equal(after.reason,'commit_unknown');}
 });
}
