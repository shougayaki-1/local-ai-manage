import {strict as assert} from 'node:assert';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
export const load = path => import(pathToFileURL(resolve(process.env.RUNTIME_REVIEW_ROOT || '.',path)).href);
export async function fixture(t,faults={},factory=null) {
  const {canaryScenario}=await load('test/fixtures/runtime-canary.ts');
  const {decodeActionMenu,decodeActionResult}=await load('src/v2/runtime-status/decode-actions.ts');
  let now=Date.now();
  const f=await (factory || canaryScenario)(()=>now,faults);
  t.after(()=>f.close());
  const grant={...structuredClone(f.scope), capabilities:[...f.capabilities], authorized:()=>true};
  const frame=()=>f.display.read(f.scope);
  const menu=(g=grant)=>decodeActionMenu(f.actions.menu(g), f.display.read({projects:g.projects,accounts:g.accounts}));
  const project=(index)=>frame().projects.find(p=>p.id===f.scope.projects[index]);
  const options=(index,g=grant)=>menu(g).actions.filter(o=>o.projectId===f.scope.projects[index]);
  const task=(index,which=0)=>frame().tasks.find(t=>t.issueId===project(index).issues[which]?.id && t.projectId===f.scope.projects[index]);
  const review=(index,which=0)=>frame().reviews.find(r=>r.taskId===task(index,which)?.id);
  function request(index,kind,which=0,g=grant){
    const {cursor,actions}=menu(g);
    const option=actions.find(o=>o.projectId===f.scope.projects[index]&&o.kind===kind&&(o.issueId===null||o.issueId===project(index).issues[which]?.id)&&o.available);
    assert.ok(option,'No available '+kind+' for '+index+'/'+which+': '+JSON.stringify(options(index,g).map(o=>[o.kind,o.reason,o.issueId])));
    return {cursor,optionId:option.id,requestId:randomUUID()};
  }
  const execute=async (req,g=grant)=>{const initial=frame(); return decodeActionResult(await f.actions.execute(g,req),initial)};
  const run=(index,kind,which=0,g=grant)=>execute(request(index,kind,which,g),g);
  async function apply(index,kinds,which=0,g=grant) {
    for(const kind of kinds.split(' ')){
      const result=await run(index,kind,which,g);
      assert.equal(result.status,'applied',kind+': '+result.reason);
      assert.equal(result.cursor,frame().cursor);
    }
  }
  return {...f,grant,frame,menu,project,options,task,review,request,execute,run,apply,advance:n=>{now+=n;}};
}
export function interruptCommit(t,predicate,side){
  const raw=DatabaseSync.prototype.exec;
  let hits=0;
  const hook=t.mock.method(DatabaseSync.prototype,'exec',function(sql){
    if(sql==='COMMIT' && !hits && this.prepare('PRAGMA application_id').get()?.application_id===41002 && predicate(this)){
      ++hits;
      if(side==='after')raw.call(this,sql);
      throw new Error(side==='after'?'fixture_lost_commit_reply':'fixture_commit_rollback');
    }
    return raw.call(this,sql);
  });
  return ()=>{hook.mock.restore();assert.equal(hits,1,'injection count')};
}
