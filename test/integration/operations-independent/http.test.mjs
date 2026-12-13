// Local software contract: a single, newly-created synthetic controller and
// its corresponding local UI. No browser cookie jar, machine settings or
// provider input is used, and the test never sends requests off this loopback.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {rig,openStatusServer,make} from './fixture.mjs';
async function app(t,configure=()=>({})){
  const r=await rig(t);
  const server=await openStatusServer({display:r.display,scope:r.scope,actions:r.actions,
    capabilities:r.capabilities,ttlMs:60000,intervalMs:200,...configure(r)});
  t.after(()=>server.close());
  const origin=server.origin;
  const endpoint=new URL(server.url);
  assert.equal(endpoint.origin,origin);
  assert.equal(endpoint.hostname,'127.0.0.1');
  assert.equal(endpoint.protocol,'http:');
  let session,csrf;
  async function send(path,options={}){
    const url=new URL('/api/v2/'+path,origin);
    assert.equal(url.origin,origin);
    const {method='GET',body,omitOrigin=false,omitCsrf=false,omitContext=false}=options;
    return fetch(url,{method,redirect:'error',signal:AbortSignal.timeout(6000),headers:{
      ...(!omitOrigin?{Origin:origin}:{}),...(!omitContext?{'Sec-Fetch-Site':'same-origin'}:{}),
      ...(session?{Cookie:session}:{}),...(body?{'Content-Type':'application/json'}:{}),
      ...(!omitCsrf&&method==='POST'?{'X-Preview-CSRF':path==='bootstrap'?endpoint.hash.slice(1):csrf}:{})},
      body:body?JSON.stringify(body):undefined});
  }
  async function open(){
    const result=await send('bootstrap',{method:'POST'});
    assert.equal(result.status,204);
    const h=result.headers.get('set-cookie');
    assert.ok(h&&h.includes('HttpOnly')&&h.includes('SameSite=Strict'));
    session=h.split(';')[0];
  }
  async function choose(n,kind){
    const res=await send('actions');
    assert.equal(res.status,200);
    assert.equal(res.headers.get('cache-control'),'no-store');
    csrf=res.headers.get('x-preview-csrf');
    assert.ok(csrf);
    const menu=await res.json();
    assert.equal(menu.cursor,r.read().cursor);
    return make(menu,r.pick(n,kind,null,menu));
  }
  const post=(body,options={})=>send('actions',{method:'POST',body,...options});
  return {r,server,open,send,post,choose};
}

test('local UI exchanges one temporary grant and keeps the public summary separate; omitted intent cannot make a change',async t=>{
  const a=await app(t);
  const summary=await a.send('status');
  assert.deepEqual(Object.keys(await summary.json()).sort(),['status','version']);
  assert.equal((await a.send('actions')).status,401);
  await a.open();
  const request=await a.choose(7,'resume');
  const prior=a.r.read();
  for(const key of ['omitOrigin','omitCsrf','omitContext']){
    const denied=await a.post(request,{[key]:true});
    assert.equal(denied.status,403);
    assert.equal(await denied.text(),'');
  }
  assert.deepEqual(a.r.read(),prior);
  const result=await a.post(request);
  assert.equal(result.status,200);
  assert.equal((await result.json()).status,'applied');
  const committed=await (await a.send('snapshot')).json();
  assert.deepEqual(committed,a.r.read());
  assert.equal(a.r.row(7).status,'enabled');
  assert.equal((await a.post(request)).status,409);
  a.server.revoke();
  assert.equal((await a.send('actions')).status,401);
  assert.equal((await a.send('snapshot')).status,401);
  assert.deepEqual(a.r.read(),committed);
});

test('limited operator only sees assigned project/action while server projection stays committed',async t=>{
  const a=await app(t,r=>({scope:{accounts:[r.scope.accounts[6]],projects:[r.scope.projects[6]]},capabilities:['resume']}));
  await a.open();
  const menu=await(await a.send('actions')).json();
  assert.deepEqual(menu.actions.map(x=>x.kind),['resume']);
  assert.deepEqual((await(await a.send('snapshot')).json()).projects.map(p=>p.id),[a.r.row(7).id]);
  assert.equal((await a.post(await a.choose(7,'resume'))).status,200);
  const after=await(await a.send('actions')).json();
  assert.deepEqual(after.actions,[]);
  assert.equal(a.r.task(7).attempt,null);
});

test('a stale UI selection and a fresh menu cannot be combined after a second committed project change',async t=>{
  const a=await app(t);
  await a.open();
  const selected=await a.choose(3,'verify');
  await a.r.apply(4,'pause');
  const current=await a.choose(3,'verify');
  assert.notEqual(selected.cursor,current.cursor);
  assert.equal((await a.post(selected)).status,409);
  assert.equal(a.r.review().verification,'unmeasured');
  assert.equal((await a.post(current)).status,200);
  assert.equal(a.r.review().verification,'passed');
  assert.equal(a.r.review().approval,'pending');
});

test('one admission while a prior confirmation is pending; outstanding work is rechecked after revoke',async t=>{
  const entering=Promise.withResolvers(),release=Promise.withResolvers();
  const a=await app(t,r=>({
    actions:{menu:grant=>r.actions.menu(grant),async execute(grant,request){
      entering.resolve();
      await release.promise;
      return r.actions.execute(grant,request);
    }},
  }));
  await a.open();
  const command=await a.choose(3,'verify');
  const old=a.r.read();
  const pending=a.post(command);
  try{
    await entering.promise;
    assert.equal((await a.post(command)).status,429);
    assert.deepEqual(a.r.read(),old);
    a.server.revoke();
  }finally{release.resolve();}
  assert.equal((await pending).status,401);
  assert.deepEqual(a.r.read(),old);
});

test('non-interactive server on the same data remains read only, including its action menu',async t=>{
  const a=await app(t,()=>({actions:undefined,capabilities:undefined}));
  await a.open();
  const res=await a.send('snapshot');
  assert.equal((await res.json()).readOnly,true);
  assert.equal((await a.send('actions')).status,404);
});
