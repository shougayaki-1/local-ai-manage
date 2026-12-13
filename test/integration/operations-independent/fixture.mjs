// Disposable operations profile only. The controller and fixtures here are the
// *product under test*, not stand-ins: only its downstream sources are fake.
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
export const root=resolve(process.env.RUNTIME_REVIEW_ROOT??'.');
export const load=file=>import(pathToFileURL(resolve(root,file)).href);
const {controlScenario}=await load('test/fixtures/runtime-controls.ts');
export const {openStatusServer}=await load('src/v2/runtime-status/server.ts');
export const {decodeActionMenu,decodeActionResult}=await load('src/v2/runtime-status/decode-actions.ts');
export const {createOperations}=await load('web/v2/runtime/operations.ts');
export const make=(menu,option)=>({cursor:menu.cursor,optionId:option.id,requestId:randomUUID()});
export const tick=()=>new Promise(resolve=>setImmediate(resolve));
export async function rig(t,faults={},realClock=false){
  const clock={value:Date.now()};
  const f=await controlScenario(realClock?Date.now:()=>clock.value,faults);
  t?.after(()=>f.close());
  const grant={...structuredClone(f.scope),capabilities:[...f.capabilities],authorized:()=>true};
  const read=()=>f.display.read(f.scope);
  const menu=()=>decodeActionMenu(f.actions.menu(grant),read());
  const row=(n,s=read())=>s.projects.find(p=>p.repository==='fixture/project-'+(n-1));
  const task=(n,s=read())=>s.tasks.find(a=>a.projectId===row(n,s).id);
  const review=(n=3,s=read())=>s.reviews.find(r=>r.taskId===task(n,s).id);
  const pick=(n,kind,model=null,m=menu())=>{
    const opt=m.actions.find(o=>o.projectId===row(n).id&&o.kind===kind&&(!model||o.route?.model===model));
    assert.ok(opt,'missing '+kind+' in '+n);return opt;
  };
  const req=(n,kind,model)=>{const m=menu();return make(m,pick(n,kind,model,m));};
  const apply=async(n,kind,model)=>{
    const before=read();
    const result=decodeActionResult(await f.actions.execute(grant,req(n,kind,model)),before);
    assert.equal(result.status,'applied',kind+' '+JSON.stringify(result));
    assert.equal(result.reason,null);
    assert.equal(result.cursor,read().cursor);
    assert.ok(read().revision>before.revision);
    return result;
  };
  return {...f,clock,faults,grant,read,menu,row,task,review,pick,req,apply};
}
// Intercept exactly one commit of the local, disposable SQLite service.
// A reader during the cut uses the real second connection, not a copied object.
export function cut(t,application,predicate,onCut,phase='before'){
  let called=0;
  const original=DatabaseSync.prototype.exec;
  const mock=t.mock.method(DatabaseSync.prototype,'exec',function(code){
    if(code==='COMMIT'&&!called&&this.prepare('PRAGMA application_id').get().application_id===application&&predicate(this)){
      called++;
      if(phase==='before')onCut(this);
      const r=original.call(this,code);
      if(phase==='after')onCut(this);
      return r;
    }
    return original.call(this,code);
  });
  return ()=>{mock.mock.restore();assert.equal(called,1,'commit cut was not exercised');};
}
export const newer=revision=>db=>db.prepare('SELECT revision FROM scheduler_stamp').get().revision>revision;
export const phaseIs=phase=>db=>db.prepare('SELECT phase FROM delivery ORDER BY rowid DESC LIMIT 1').get()?.phase===phase;
