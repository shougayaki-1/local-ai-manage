import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
const {pilotFixture}=await import(resolve('test/fixtures/self-host-pilot.ts'));
const {SelfHostController}=await import(resolve('src/v2/self-host/controller.ts'));
const {resultId}=await import(resolve('src/v2/review-narrative/index.ts'));
const {fixture}=await import(resolve('test/isolated-review-worker.ts'));
const {query}=await import(resolve('test/fixtures/scheduler.ts'));
const flush=async (n=8)=>{for(let i=0;i<n;++i)await new Promise(ok=>setImmediate(ok));};
async function sealed(t){
 const f=await pilotFixture(t),c=f.controller;
 await c.enable();await c.observeCapacity(); const {generation,revision}=c.view();
 await c.request({generation,revision,requestId:randomUUID()},()=>true);
 await f.source.waitForLaunch(f.spec.attemptId).promise; await flush();
 assert.equal(c.view().task?.status,'running');
 const checkpointId=randomUUID();f.candidate();f.controls.proof=false;f.source.finish(f.spec,{kind:'candidate',checkpointId});
 await assert.rejects(c.seal(f.work.site,f.work.site.base));f.controls.proof=true;
 for(let i=0;i<50;++i){
  await c.observeExit(); if(query(f.path,'SELECT state FROM launches').some(x=>JSON.parse(x.state).terminal?.kind==='exit_confirmed'))break;
  await flush(1);
 }
 const site=f.work.site,head=f.work.commit(),seal=await c.seal(site,head);assert.equal(c.view().phase,'review_required');
 f.allowed.add('explain');
 const verified={scope:seal.checkpoint.scope,diff:seal.checkpoint.diff,checkpointId,verdict:'passed',evidenceRef:'synthetic-manual-review'};
 const counters={authors:0,editors:0}, mutable={witness:null,show:true,grant:true};
 const evidence={
  source:r=>mutable.grant?{result:r,roles:{author:'author-one',editor:'editor-two',revision:1},
   evidence:{forResult:resultId(r),reviewer:'reviewer-three',verdict:'accepted',observedAt:95,validUntil:145,
    purpose:'待機と照合待ちを区別します。',before:'説明なし',after:'日本語の用語集を追加',checked:'一つの文書を確認',finding:'現地検証は未実施',material:null}}:null,
  witness:()=>mutable.show?mutable.witness:null,
 };
 const author={identity:'author-one',async generate(p){counters.authors++;return {target:p.target,references:p.references,copy:{
  subject:'用語集の追加',reason:p.purpose,effect:'停止の意味が分かります。',risk:'実機は未確認',outstanding:'機材の確認',decision:'内容の採否',suggestion:'hold',rationale:'運用は未承認です。',
 }}}};
 const editor={identity:'editor-two',async check(p,d){counters.editors++;const receipt={target:p.target,contentHash:d.contentHash,verdict:'consistent'};
  mutable.witness={...receipt,editor:this.identity};return receipt;}};
 const generate=()=>c.explain(site,head,verified,evidence,author,editor);
 const read=(controller=c)=>controller.explanation(site,head,verified,evidence);
 return {f,c,read,generate,editor,counters,mutable};
}
for(const when of ['before','after'])test(when+' narrative COMMIT: exact receipt and independent source on reopen',async t=>{
 const {f,c,read,generate,counters,mutable}=await sealed(t);
 const dbExec=DatabaseSync.prototype.exec;let hits=0;
 const m=t.mock.method(DatabaseSync.prototype,'exec',function(sql){
  if(!hits&&sql==='COMMIT'&&this.prepare('PRAGMA application_id').get()?.application_id===41004&&this.prepare('SELECT 1 FROM pilot_narrative WHERE target IS NOT NULL').get()){
   ++hits;if(when==='after')dbExec.call(this,sql);throw new Error('synthetic_narrative_interruption');
  }
  return dbExec.call(this,sql);
 });
 try{await assert.rejects(generate(),/synthetic_narrative_interruption/);}finally{m.mock.restore();}
 assert.equal(hits,1);
 const expected=when==='after'?'verified':'not_generated';
 assert.equal((await read()).status,expected);
 if(when==='after')assert.equal((await generate()).status,'verified');
 assert.deepEqual(counters,{authors:1,editors:1});
 const position=c.position();await c.close();const reopened=new SelfHostController(f.connection,position);
 try{
  assert.equal((await read(reopened)).status,expected);
  if(when==='after'){
   mutable.show=false;assert.equal((await read(reopened)).status,'unverified');
   mutable.show=true;mutable.grant=false;assert.equal((await read(reopened)).status,'stale');
  }
  assert.equal(reopened.view().phase,'review_required');assert.equal(f.controls.spawn,1);
 }finally{await reopened.close();}
});
test('permission revoked by operator during editor check: no verified draft committed',async t=>{
 const {f,c,read,generate,editor}=await sealed(t);const original=editor.check.bind(editor);
 editor.check=async(...args)=>{const answer=await original(...args);f.allowed.delete('explain');return answer;};
 await assert.rejects(generate());assert.equal((await read()).status,'not_generated');assert.equal(c.view().phase,'review_required');
});
for(const when of ['before park','after park'])test('Worker '+when+' veto consumes one local claim, no second process',async t=>{
 const f=await fixture(t); const {host}=f.bind();
 const start=()=>host.spawn(f.key,f.spec,f.intent,f.plan.pilot.ticket.input,f.context);
 if(when==='before park'){
  f.state.permitted=false;assert.throws(start);f.state.permitted=true;assert.throws(start);assert.equal(f.state.parked,0);
 }else{
  const parked=start();f.state.current=false;assert.throws(parked.activate);parked.abandon();await assert.rejects(parked.acknowledged);f.state.current=true;
  assert.throws(start);assert.equal(f.state.parked,1);
 }
 assert.equal(f.state.opened,0);assert.equal(f.state.called,0);
});
