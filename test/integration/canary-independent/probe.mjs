import {fixture,interruptCommit} from './fixture.mjs';
import test from 'node:test';
for (const [name,predicate,side] of [
 ['registration',db=>db.prepare("SELECT status FROM repositories WHERE repo='103'").get()?.status==='enabled','after'],
 ['artifact',db=>db.prepare("SELECT count(*) AS n FROM review_assets").get()?.n===1,'before'],
 ['artifact',db=>db.prepare("SELECT count(*) AS n FROM review_assets").get()?.n===1,'after'],
 ['dispatch',db=>db.prepare("SELECT count(*) AS n FROM dispatches").get()?.n===1,'after'],
]){
 test(name+' '+side,async t=>{
  const f=await fixture(t);
  if(name!=='registration')await f.apply(0,'register_project fetch_issues enqueue_issue');
  const done=interruptCommit(t,predicate,side);
  const res=await f.run(0,name==='registration'?'register_project':'launch_issue');
  done();
  for(let i=0;i<3;i++){
   const p=f.project(0), task=f.task(0);
   const ops=f.options(0).map(o=>[o.kind,o.reason]);
   t.diagnostic(JSON.stringify({name,side,i,status:res.status,reason:res.reason,project:p.status,gate:p.gate,task:task?.status,attempt:task?.attempt?.status,ops}));
   const op=['fetch_issues','reconcile','verify'].find(kind=>ops.some(o=>o[0]===kind&&!o[1]));
   if(!op)break;
   const next=await f.run(0,op);
   t.diagnostic(JSON.stringify({op,status:next.status,reason:next.reason}));
   if(next.status==='applied')break;
  }
 });
}
