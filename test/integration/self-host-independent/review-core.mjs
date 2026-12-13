import {resolve} from 'node:path';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';

const {pilotFixture} = await import(resolve('test/fixtures/self-host-pilot.ts'));

const {fixture,policy,grant,pin,GlossaryGitHub} = await import(resolve('test/isolated-review-github.ts'));
const ready=async t=>{const f=await pilotFixture(t); await f.controller.enable();await f.controller.observeCapacity(); const start=f.controller.view();assert.equal(start.phase,'ready'); return {...f,start,req:{revision:start.revision,generation:start.generation,requestId:randomUUID()}};};
const flush=async (f,n=10)=>{for(let i=0;i<n;++i) await new Promise(ok=>setImmediate(ok));};
const settle=async f=>{await flush(f);if(f.controls.spawn){f.source.finish(f.spec,{kind:'interrupted'});await flush(f,20);}};
test('fixed Issue on reused plan / changed source metadata',async t=>{
 const f=await ready(t), c=f.controller;
 const orig=f.connection.scopeEvidence();
 const newIssue={issueNumber:orig.issueNumber+1,issueExternalId:String(Number(orig.issueExternalId)+1)};
 f.connection.pinned=structuredClone(f.connection.pinned);
 Object.assign(f.connection.pinned.plan,newIssue);
 f.connection.scopeEvidence=()=>({...orig,...newIssue});
 const changed=c.view();
 f.changeScope(); // invalidate the original trusted facts, independently of replacement metadata
 let rejected=false; try{await c.request(f.req,()=>true);}catch{rejected=true;}
 await settle(f);
 t.diagnostic(JSON.stringify({issue:f.start.issueNumber,changed:changed.issueNumber,oldRevision:f.start.revision,newRevision:changed.revision,phase:changed.phase,rejected,spawns:f.controls.spawn}));
 assert.equal(changed.issueNumber,f.start.issueNumber);
 assert.equal(rejected,true); assert.equal(f.controls.spawn,0);
});
test('no approval categories in addition to local grant',async t=>{
 const f=await fixture(t);f.service.current=()=>({...policy,requiredApprovals:[],approvals:[]});
 await assert.rejects(f.publish());assert.equal(f.phase(),undefined);
 t.diagnostic(JSON.stringify({phase:f.phase(),posts:f.remote.posts.length}));
 assert.equal(f.remote.posts.length,0);
});
test('local actor of publish grant differs from local decision',async t=>{
 const f=await fixture(t);f.service.current=()=>({...policy,approvals:[{...policy.approvals[0],actorId:'different-human'}]});
 await assert.rejects(f.publish());assert.equal(f.phase(),undefined);
 t.diagnostic(JSON.stringify({phase:f.phase(),posts:f.remote.posts.length}));
 assert.equal(f.remote.posts.length,0);
});
test('read Issue-only port with draft grant',async t=>{
 const f=await fixture(t);let read=false;
 try{await new GlossaryGitHub(pin,f.remote).readIssue();read=true;}catch{}
 t.diagnostic(JSON.stringify({read})); assert.equal(read,false);
});
test('remote Draft binding re-observes maintainer flag',async t=>{
 const f=await fixture(t);await f.stage();
 f.remote.edit=(path,reply)=>{if(path==='/pulls/102')reply.value.maintainer_can_modify=true;};
 await assert.rejects(f.publish());assert.equal(f.remote.posts.length,1);
 t.diagnostic(JSON.stringify({phase:f.phase(),posts:f.remote.posts.length}));
 assert.notEqual(f.phase(),'acknowledged');
});
test('lost Draft response: no repost, reopen requires current independent verification',async t=>{
 const f=await fixture(t);await f.stage();
 f.remote.lose=true;await assert.rejects(f.publish());assert.equal(f.phase(),'creating');assert.equal(f.remote.posts.length,1);
 f.reopen();f.remote.lose=false;
 f.service.current=()=>({...policy,verification:{...policy.verification,evidenceRef:'other'}});await assert.rejects(f.publish());
 assert.equal(f.phase(),'creating');assert.equal(f.remote.posts.length,1);
 f.service.current=()=>policy;const done=await f.publish();assert.equal(done.phase,'acknowledged');assert.equal(f.remote.posts.length,1);
});
test('post-staging exact evidence mismatch remains held with no fake create',async t=>{
 const f=await fixture(t);await f.stage();
 f.remote.authority={...grant,contentDigest:'sha256:'+'1'.repeat(64)};
 await assert.rejects(f.publish());assert.equal(f.phase(),'pushing');assert.equal(f.remote.posts.length,0);
 f.remote.authority=grant;
 const state=await f.publish(); assert.equal(state.phase,'acknowledged');assert.equal(f.remote.posts.length,1);
});
