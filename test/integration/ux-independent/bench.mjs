// Real disposable v2 controller under test. No remote, checkout, login or existing database.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
export const root=resolve(process.env.RUNTIME_REVIEW_ROOT??'.');
export const load=name=>import(pathToFileURL(resolve(root,name)).href);
const {controlScenario}=await load('test/fixtures/runtime-controls.ts');
export const {decodeActionMenu,decodeActionResult}=await load('src/v2/runtime-status/decode-actions.ts');
export const {decodeSnapshot}=await load('src/v2/runtime-status/decode.ts');
export const {createOperations}=await load('web/v2/runtime/operations.ts');
export const {createFeed}=await load('web/v2/runtime/feed.ts');
export const {inboxRows,reviewPath,nextDetail}=await load('web/v2/runtime/decisions.ts');
export const {preflight,choiceKey,targetId,planBatch,bulkKinds,binding}=await load('web/v2/runtime/batch.ts');
export const {issueAdvice}=await load('src/v2/runtime-status/issue-advice.ts');
export const {matchingRecord,syntheticRecord}=await load('src/v2/runtime-status/synthetic-review.ts');
export const {openStatusServer}=await load('src/v2/runtime-status/server.ts');
export const tick=()=>new Promise(resolve=>setImmediate(resolve));
export const ordinals=Array.from({length:10},(_,i)=>i+8);
export const project=(s,i)=>s.projects.find(x=>x.repository==='fixture/project-'+i);
export const issue=(s,i)=>project(s,i).issues[0];
export const task=(s,i)=>s.tasks.find(x=>x.projectId===project(s,i).id);
export const review=(s,i)=>s.reviews.find(x=>x.taskId===task(s,i).id);
export const advice=(s,m,i)=>m.advice.find(x=>x.issueId===issue(s,i).id);
export function option(s,m,i,kind,attrs={}){
  const found=m.actions.filter(x=>x.projectId===project(s,i).id&&x.kind===kind&&
    (attrs.priority===undefined||x.priority===attrs.priority)&&(!attrs.model||x.route?.model===attrs.model));
  assert.equal(found.length,1,'expected one '+kind+' choice at fixture ordinal '+i);
  return found[0];
}
export const request=(m,o)=>({cursor:m.cursor,optionId:o.id,requestId:randomUUID()});
export async function bench(t,{faults={},realClock=false}={}){
  const time={now:Date.now()};
  const f=await controlScenario(realClock?Date.now:()=>time.now,faults,{workbench:true});
  t?.after(()=>f.close());
  const grant={...structuredClone(f.scope),capabilities:[...f.capabilities],authorized:()=>true};
  const read=()=>f.display.read(f.scope);
  const menu=(g=grant)=>decodeActionMenu(f.actions.menu(g),f.display.read({projects:g.projects,accounts:g.accounts}));
  const select=(i,k,a)=>{const m=menu();return request(m,option(read(),m,i,k,a));};
  async function choose(i,k,a){
    const s=read(),cmd=select(i,k,a);
    const result=decodeActionResult(await f.actions.execute(grant,cmd),s);
    assert.equal(result.status,'applied',k+' did not apply: '+result.reason);
    assert.equal(result.cursor,read().cursor);
    return result;
  }
  const initial=read();
  assert.equal(initial.source,'synthetic');assert.equal(initial.readOnly,false);
  assert.equal(ordinals.filter(n=>task(initial,n)&&issue(initial,n).title.startsWith('一括テスト')).length,10);
  return {...f,read,grant,menu,select,choose,time,faults};
}
export function intercept(t,predicate,action,where='before'){
  const orig=DatabaseSync.prototype.exec;
  let hit=0;
  const spy=t.mock.method(DatabaseSync.prototype,'exec',function(sql){
    if(!hit&&sql==='COMMIT'&&this.prepare('PRAGMA application_id').get()?.application_id===41002&&predicate(this)){
      hit++;
      if(where==='before')action(this);
      const res=orig.call(this,sql);
      if(where==='after')action(this);
      return res;
    }
    return orig.call(this,sql);
  });
  return ()=>{spy.mock.restore();assert.equal(hit,1,'missing synthetic ledger cut');};
}
export const changed=s=>db=>db.prepare('SELECT revision FROM scheduler_stamp').get().revision>s.revision;
export async function eventually(fn){
  // A verified brief takes the asynchronous WebCrypto worker path. Counting
  // event-loop turns can expire before the worker even begins on fast runners.
  // Only the test's waiting mechanism changes: readiness and all receipt/state
  // assertions are still mandatory.
  const deadline=performance.now()+5000;
  do {
    if(fn())return;
    await new Promise(resolve=>setTimeout(resolve,5));
  } while(performance.now()<deadline);
  throw Error('operation UI did not settle on a committed snapshot before the test deadline');
}
function response(data,status=200){
  return new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json','X-Preview-CSRF':'M'.repeat(43)}});
}
// Round trips use the delivered selection port but a deterministic, local
// transport. The browser pass uses the actual HTTP/SSE server separately.
export async function panel(t,r,hooks={}){
  let view={link:'live',snapshot:r.read()};
  const listeners=new Set(),posts=[],gets=[],history=[];
  const notify=()=>{for(const f of listeners)f();};
  function show(s=r.read(),link='live'){view={snapshot:s,link};notify();}
  const feed={
    get:()=>view, subscribe(f){listeners.add(f);return()=>listeners.delete(f);},
    expire(){view={link:'expired'};notify();},
    async refresh(){
      if(view.link==='expired')return;
      show(view.snapshot,'refreshing');
      await hooks.refresh?.(posts.length,api);
      if(view.link!=='expired')show();
    },
  };
  const transport=async (url,init)=>{
    assert.equal(url,'/api/v2/actions');assert.equal(init.mode,'same-origin');
    if(init.method!=='POST'){
      gets.push(view.snapshot?.cursor);
      const override=await hooks.get?.(gets.length,api);
      if(override)return override;
      return response(r.actions.menu(r.grant));
    }
    const cmd=JSON.parse(init.body);
    assert.deepEqual(Object.keys(cmd).sort(),['cursor','optionId','requestId']);
    const match=r.actions.menu(r.grant).actions.find(x=>x.id===cmd.optionId);
    posts.push({cmd,match});
    const skip=await hooks.before?.(posts.length,api,cmd);
    if(skip)return skip;
    const result=await r.actions.execute(r.grant,cmd);
    const after=await hooks.after?.(posts.length,api,result);
    return after??response(result);
  };
  const controller=createOperations(feed,transport);
  const state=()=>controller.get();
  const api={controller,posts,gets,history,state,feed,show,response};
  const unlisten=controller.subscribe(()=>history.push(state().stage));
  const stop=controller.start();
  t.after(()=>{unlisten();stop();});
  await eventually(()=>state().stage==='ready');
  function rows(indices,kind='queue',attrs={}){
    const s=view.snapshot,m=state().menu;
    assert.ok(s&&m&&m.cursor===s.cursor);
    const seed=option(s,m,indices[0],kind,attrs);
    const targets=indices.map(i=>({id:kind==='cancel'?task(s,i).id
      :['queue','select_issue_route','set_priority'].includes(kind)?issue(s,i).id:project(s,i).id,label:issue(s,i).title}));
    return preflight(s,m,targets,choiceKey(seed));
  }
  const send=async(...arguments_)=>{await controller.sendBatch(rows(...arguments_));return state().batch?.results;};
  return {...api,rows,send};
}
