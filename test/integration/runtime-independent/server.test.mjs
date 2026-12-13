// Functional checks against an ephemeral loopback-only preview created by this test.
// The fixture bootstrap is consumed once by its own simulated UI. No browser profile,
// existing cookie jar, provider, external network target, or production credential.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, scoped, project, audit, repo } from './display-fixture.mjs';
import { load } from './wire-fixture.mjs';
const {openStatusServer}=await load('src/v2/runtime-status/server.ts');

async function serve(t,scope=scoped(),options={}){
  const f=await fixture(t);
  const host=await openStatusServer({display:f.display,scope,intervalMs:250,ttlMs:60_000,...options});
  t.after(()=>host.close());
  const {origin}=host;
  assert.equal(new URL(origin).hostname,'127.0.0.1');
  const local=(path,headers={},options={})=>{
    const url=new URL(path,origin);
    assert.equal(url.origin,origin);
    return fetch(url,{...options,headers:{Origin:origin,'Sec-Fetch-Site':'same-origin',...headers},
      signal:AbortSignal.timeout(8000),redirect:'error'});
  };
  const open=async()=>{
    const boot=new URL(host.url);
    assert.equal(boot.origin,origin);
    assert.ok(boot.hash.length>1);
    const r=await local('/api/v2/bootstrap',{'X-Preview-CSRF':boot.hash.slice(1)},{method:'POST'});
    assert.ok(r.ok,'one-time synthetic bootstrap, status '+r.status);
    const value=r.headers.get('set-cookie')||'';
    assert.ok(/HttpOnly/i.test(value));
    assert.ok(/SameSite=Strict/i.test(value));
    const session=value.split(';')[0];
    assert.ok(session.length>1);
    const body=await r.text();
    assert.equal(body.includes(boot.hash.slice(1)),false);
    return (path,headers={},options={})=>local(path,{Cookie:session,...headers},options);
  };
  return {...f,host,local,open};
}
test('public status is distinct, detail needs an active preview and session expiry removes access',async t=>{
  const f=await serve(t,scoped([2]));
  const brief=await f.local('/api/v2/status');
  assert.ok(brief.ok);
  const data=await brief.json();
  assert.deepEqual(Object.keys(data).sort(),['status','version']);
  const before=await f.local('/api/v2/snapshot');
  assert.ok([401,403].includes(before.status));
  assert.ok(!(await before.text()).includes(project(2)));
  const get=await f.open();
  const response=await get('/api/v2/snapshot');
  assert.equal(response.status,200);
  assert.match(response.headers.get('cache-control')??'',/no-store/);
  const frame=await response.json();
  assert.deepEqual(frame,await f.read(scoped([2])));
  assert.deepEqual(frame.projects.map(row=>row.id),[project(2)]);
  assert.equal(frame.readOnly,true);
  await f.host.revoke();
  const closed=await get('/api/v2/snapshot');
  assert.ok([401,403].includes(closed.status));
  assert.equal((await closed.text()).includes(project(2)),false);
});
test('missing bootstrap intent and invalid origin are refused without a state change; read-only endpoints stay read-only',async t=>{
  const f=await serve(t);
  const at=f.pos();
  const missing=await f.local('/api/v2/bootstrap',{},{method:'POST'});
  assert.ok(!missing.ok);
  assert.equal(missing.headers.has('set-cookie'),false);
  const get=await f.open();
  const denied=await get('/api/v2/snapshot',{Origin:'https://example.invalid','Sec-Fetch-Site':'cross-site'});
  assert.ok(!denied.ok);
  assert.equal(denied.headers.has('access-control-allow-origin'),false);
  assert.equal((await denied.text()).includes(project(0)),false);
  const post=await get('/api/v2/snapshot',{},{method:'POST'});
  assert.ok(!post.ok);
  assert.deepEqual(f.pos(),at);
  assert.deepEqual(f.spawns,[]);
});

async function stream(response) {
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type')??'',/^text\/event-stream/i);
  const reader=response.body.getReader(),decoder=new TextDecoder();
  let buffer='';
  async function next(){
    for(;;){
      const end=buffer.indexOf('\n\n');
      if(end!==-1){
        const block=buffer.slice(0,end);buffer=buffer.slice(end+2);
        const parts=Object.fromEntries(block.split('\n').map(row=>{
          const n=row.indexOf(':');
          return [row.slice(0,n),row.slice(n+1).trim()];
        }));
        if(parts.event)return parts;
        continue;
      }
      const {value,done}=await reader.read();
      if(done)return {event:'closed'};
      buffer+=decoder.decode(value,{stream:true}).replaceAll('\r','');
      assert.ok(buffer.length<1024*1024);
    }
  }
  return {next,cancel:()=>reader.cancel().catch(()=>{})};
}

test('actual loopback SSE publishes the latest committed cursor; live session revocation drops the stream',async t=>{
  const f=await serve(t);
  const get=await f.open();
  const snapshot=await (await get('/api/v2/snapshot')).json();
  const s=await stream(await get('/api/v2/events',{Accept:'text/event-stream'}));
  try{
    const initial=await s.next();
    assert.equal(initial.event,'snapshot');
    assert.equal(initial.id,snapshot.cursor);
    assert.deepEqual(JSON.parse(initial.data),snapshot);
    await f.s.control(repo(0),'pause',audit);
    const committed=await f.read();
    let next;
    for(let n=0;n<12;n++){
      const value=await s.next();
      if(value.id===committed.cursor){next=value;break;}
    }
    assert.ok(next,'fresh committed cursor was not published');
    assert.equal(next.event,'snapshot');
    assert.deepEqual(JSON.parse(next.data),committed);
    await f.host.revoke();
    const terminal=await s.next();
    assert.ok(['expired','closed'].includes(terminal.event));
    assert.equal((terminal.data??'').includes(project(0)),false);
  }finally{await s.cancel();}
});


test('SSE reconnect compares Last-Event-ID with the same database lineage and requests a refresh after a gap',async t=>{
  const f=await serve(t);
  const get=await f.open();
  const old=await f.read();
  await f.s.control(repo(0),'pause',audit);
  await f.s.control(repo(1),'pause',audit);
  const current=await f.read();
  assert.ok(current.revision-old.revision>1);
  const s=await stream(await get('/api/v2/events',{Accept:'text/event-stream','Last-Event-ID':old.cursor}));
  try{
    const reset=await s.next();
    assert.equal(reset.event,'reset');
    assert.deepEqual(JSON.parse(reset.data),{});
  }finally{await s.cancel();}
  const now=await (await get('/api/v2/snapshot')).json();
  assert.deepEqual(now,current);
  const same=await stream(await get('/api/v2/events',{Accept:'text/event-stream','Last-Event-ID':now.cursor}));
  try{
    const fresh=await same.next();
    assert.equal(fresh.event,'snapshot');
    assert.equal(fresh.id,current.cursor);
    assert.deepEqual(JSON.parse(fresh.data),current);
  }finally{await same.cancel();}
});

test('the synthetic preview expires without further readings even if the refresh interval has not elapsed',async t=>{
  const f=await serve(t,scoped([1]),{intervalMs:5000,ttlMs:800});
  const get=await f.open();
  const events=await stream(await get('/api/v2/events',{Accept:'text/event-stream'}));
  try{
    assert.equal((await events.next()).event,'snapshot');
    const last=await events.next();
    assert.ok(['expired','closed'].includes(last.event));
    assert.equal((last.data??'').includes(project(1)),false);
    assert.ok([401,403].includes((await get('/api/v2/snapshot')).status));
  }finally{await events.cancel();}
});

test('an unreachable projection after a backwards clock never becomes cached detail or public output',async t=>{
  const f=await serve(t);
  const get=await f.open();
  const before=await (await get('/api/v2/snapshot')).json();
  f.time.value--;
  const failed=await get('/api/v2/snapshot');
  assert.equal(failed.status,503);
  assert.equal((await failed.text()).includes(project(0)),false);
  f.time.value++;
  const after=await (await get('/api/v2/snapshot')).json();
  assert.deepEqual(before,after);
});
