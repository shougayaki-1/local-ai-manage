import test from 'node:test';
import assert from 'node:assert/strict';
import { load, id, at, frame, cursor, delivered, source, tick } from './wire-fixture.mjs';

const { decodeSnapshot } = await load('src/v2/runtime-status/decode.ts');
const { createFeed } = await load('web/v2/runtime/feed.ts');

function make(t,first=delivered(200,frame())) {
  const streams=[], requests=[], pending=[first];
  const feed=createFeed({
    fetch:async(url,options)=>{
      requests.push({url,options});
      const response=pending.shift();
      if(!response)throw new Error('no further synthetic response');
      return response;
    },
    stream:url=>{
      const s=source(); s.url=url; streams.push(s);return s;
    },
  });
  t.after(()=>feed.dispose());
  t.mock.method(Date,'now',()=>at+60_000);
  return {feed,streams,requests,pending};
}
async function active(t) {
  const f=make(t);
  await f.feed.refresh();
  assert.ok(f.streams[0]);
  f.streams[0].push('open');
  assert.notEqual(f.feed.get().link,'live');
  f.streams[0].push('snapshot',frame());
  assert.equal(f.feed.get().link,'live');
  return {...f,s:f.streams[0]};
}

test('all observation types age without inventing new committed fields; absence is not zero',()=>{
  const raw=frame();
  const before=decodeSnapshot(raw,undefined,at);
  assert.deepEqual(before,raw);
  raw.quota[0].remaining=0;
  assert.equal(before.quota[0].remaining,2);
  const aged=decodeSnapshot(frame(10,at+5000),before,at+5000);
  assert.equal(aged.revision,before.revision);
  for(const v of [aged.quota[0],aged.accounts[0],aged.agents[0],aged.tasks[0].telemetry])assert.equal(v.freshness,'stale');
  assert.throws(()=>decodeSnapshot(frame(),aged,at+5000));
  const unmeasured=frame(11,at+5000);
  Object.assign(unmeasured.quota[0],{status:'unknown',remaining:null,observedAt:null,validUntil:null,freshness:'unmeasured'});
  assert.equal(decodeSnapshot(unmeasured,aged,at+5000).quota[0].remaining,null);
});

test('contract: no partial frame, unsupported source, hidden data, detached session, unscoped route or inconsistent clock',()=>{
  const changes=[
    x=>{delete x.quota;}, x=>{x.source='fixture';}, x=>{x.privateNote='private fixture';},
    x=>{x.accounts[0].privateValue='not part of the public record';},
    x=>{x.tasks[0].attempt.session.notes='non-public';},
    x=>{x.observedAt=at+1;}, x=>{x.agents[0].observedAt=at+1;},
    x=>{x.tasks[0].telemetry.heartbeatAt=at+1;},x=>{x.quota[0].observedAt=at+1;},
    x=>{x.accounts[0].observedAt=at+1;},x=>{x.quota[0].validUntil=at;},
    x=>{x.accounts[0].routes[0].providerId=id(55);},x=>{x.tasks[0].attempt.route.poolIds=[id(1001)];},
    x=>{x.tasks[0].attempt.session.progressEvents=10;},x=>{x.tasks[0].attempt.session.lastSequence=5;},
    x=>{x.projects[0].issues[0].id=id(555);},x=>{x.accounts.push(structuredClone(x.accounts[0]));},
    x=>{x.reviews[0].checkpointId=id(444);},x=>{x.cursor=cursor(11);},x=>{x.generation=id(555);},
  ];
  for(const change of changes){
    const raw=frame();change(raw);
    assert.throws(()=>decodeSnapshot(raw,undefined,at),change.toString());
  }
});

test('async body completion, not request start, defines future time; a genuinely later reading is held',async t=>{
  const deferred=Promise.withResolvers();
  const f=make(t,{ok:true,status:200,headers:new Headers(),text:()=>deferred.promise});
  let now=at-1;
  t.mock.method(Date,'now',()=>now);
  const req=f.feed.refresh();
  await tick();
  now=at;
  deferred.resolve(JSON.stringify(frame()));
  await req;
  assert.equal(f.feed.get().snapshot?.observedAt,at);
  assert.equal(f.requests[0].url,'/api/v2/snapshot');
  assert.equal(f.requests[0].options.credentials,'same-origin');
  assert.equal(f.requests[0].options.cache,'no-store');
  assert.equal(f.requests[0].options.redirect,'error');
  f.streams[0].push('snapshot',frame(11,at+1));
  assert.equal(f.feed.get().snapshot?.revision,10);
  assert.notEqual(f.feed.get().link,'live');
  assert.equal(f.streams[0].closed,true);
});

for(const why of ['cursor','prior','clock','revision','generation','incomplete'])test('SSE rejection: '+why+' cannot replace committed frame',async t=>{
  const {s,feed}=await active(t);
  s.push('snapshot',frame(11,at+10));
  const accepted=feed.get().snapshot;
  assert.equal(accepted.revision,11);
  let x=frame(12,at+20);
  if(why==='prior')x=frame(10,at+20);
  if(why==='clock')x.observedAt=at+5;
  if(why==='revision'){x=frame(11,at+20);x.paused=true;}
  if(why==='generation'){x.generation=id(99);x.cursor=cursor(12,x.generation);}
  if(why==='incomplete')delete x.tasks;
  s.push('snapshot',x,why==='cursor'?cursor(13):x.cursor);
  assert.equal(s.closed,true);
  assert.notEqual(feed.get().link,'live');
  assert.deepEqual(feed.get().snapshot,accepted);
});

test('SSE gap requests one complete frame and stale messages from the previous stream are inert',async t=>{
  const {s,feed,streams,pending,requests}=await active(t);
  pending.push(delivered(200,frame(19,at+40)));
  s.push('snapshot',frame(18,at+20));
  assert.equal(s.closed,true);
  assert.equal(feed.get().snapshot?.revision,10);
  for(let i=0;i<20 && streams.length<2;i++)await new Promise(r=>setTimeout(r,5));
  assert.equal(requests.length,2);
  assert.equal(streams.length,2);
  assert.equal(feed.get().snapshot?.revision,19);
  s.push('snapshot',frame(20,at+50));s.push('expired');s.push('error');
  assert.equal(feed.get().snapshot?.revision,19);
  streams[1].push('snapshot',frame(20,at+50));
  assert.equal(feed.get().snapshot?.revision,20);
});

for(const code of [401,403])test('GET '+code+' expires the local view and never publishes a delayed earlier reply',async t=>{
  const {feed,s,pending}=await active(t);
  const deferred=Promise.withResolvers();
  pending.push(deferred.promise,delivered(code));
  const first=feed.refresh();
  await feed.refresh();
  assert.equal(feed.get().link,'expired');
  assert.equal(feed.get().snapshot,undefined);
  deferred.resolve(delivered(200,frame(20)));
  await first;
  s.push('snapshot',frame(11));
  assert.equal(feed.get().link,'expired');
  assert.equal(feed.get().snapshot,undefined);
});

test('SSE session expiry removes privileged rows; stale callbacks do not repopulate them',async t=>{
  const {feed,s,requests}=await active(t);
  s.push('expired');s.push('snapshot',frame(11));s.push('error');
  await feed.refresh();
  assert.equal(s.closed,true);
  assert.equal(feed.get().link,'expired');
  assert.equal(feed.get().snapshot,undefined);
  assert.equal(requests.length,1);
});

for(const why of ['disconnect','suspend','reset'])test('no stale rollback after '+why+' and resync',async t=>{
  const {feed,pending,s}=await active(t);
  s.push('snapshot',frame(11,at+10));
  assert.equal(feed.get().snapshot?.revision,11);
  if(why==='suspend'){feed.suspend();assert.equal(feed.get().snapshot,undefined);}
  else s.push(why==='disconnect'?'error':'reset');
  pending.push(delivered(200,frame(9,at+15)));
  await feed.refresh();
  const after=feed.get();
  t.diagnostic(JSON.stringify({why,link:after.link,revision:after.snapshot?.revision}));
  assert.ok(!after.snapshot||after.snapshot.revision>=11,'rollback after '+why);
  assert.notEqual(after.link,'live');
  pending.push(delivered(200,frame(12,at+20)));
  await feed.refresh();
  assert.equal(feed.get().snapshot?.revision,12);
});

test('connection watchdog: an open socket without fresh frames stops reporting live and requests one refresh',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {feed,s,pending,requests}=await active(t);
  pending.push(delivered(401));
  t.mock.timers.tick(15_001);
  assert.equal(s.closed,true);
  assert.notEqual(feed.get().link,'live');
  t.mock.timers.tick(1_001);
  await tick();
  assert.equal(requests.length,2);
  assert.equal(feed.get().link,'expired');
  assert.equal(feed.get().snapshot,undefined);
});
test('suspended tab ignores an old GET body, an old stream and same-revision conflicting content on resume',async t=>{
  const {feed,s,pending}=await active(t);
  s.push('snapshot',frame(11,at+10));
  const body=Promise.withResolvers();
  pending.push({status:200,ok:true,headers:new Headers(),text:()=>body.promise});
  const old=feed.refresh();
  await tick();
  feed.suspend();
  body.resolve(JSON.stringify(frame(13,at+30)));await old;
  s.push('snapshot',frame(12,at+20));
  assert.equal(feed.get().snapshot,undefined);
  const fork=frame(11,at+20);fork.paused=true;
  pending.push(delivered(200,fork));
  await feed.refresh();
  assert.equal(feed.get().snapshot,undefined);
  pending.push(delivered(200,frame(12,at+30)));
  await feed.refresh();
  assert.equal(feed.get().snapshot?.revision,12);
});

test('a grant needs a live expiry, ages on the same revision, and cannot come back without a new receipt',()=>{
  const granted=frame();
  Object.assign(granted.reviews[0],{approval:'granted',verification:'passed',approvalExpiresAt:at+50});
  granted.tasks[0].checkpointId=granted.reviews[0].checkpointId=id(9003);
  granted.reviews[0].diff={base:'base',head:'head',digest:'sha256:sample'};
  const old=decodeSnapshot(granted,undefined,at);
  const aged=structuredClone(granted);aged.observedAt=at+50;
  assert.throws(()=>decodeSnapshot(aged,undefined,at+50));
  aged.reviews[0].approval='stale';
  const current=decodeSnapshot(aged,old,at+50);
  assert.equal(current.reviews[0].approval,'stale');
  const revived=structuredClone(current);
  revived.reviews[0].approval='granted';revived.reviews[0].approvalExpiresAt=at+100;
  assert.throws(()=>decodeSnapshot(revived,current,at+50));
});
