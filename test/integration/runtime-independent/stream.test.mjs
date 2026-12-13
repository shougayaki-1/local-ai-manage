import test from 'node:test';
import assert from 'node:assert/strict';
import { frame,at,load,cursor } from './wire-fixture.mjs';
const {StatusStream}=await load('src/v2/runtime-status/stream.ts');

function subscriber(t,{previousId,continuous=()=>true,read,blocked=false}={}){
  const packets=[],finals=[];
  const state={valid:true,closed:0,reads:0,blocked,revision:20};
  t.mock.method(Date,'now',()=>at);
  const channel=new StatusStream({
    authorized:()=>state.valid,
    read:()=>{state.reads++;return read ? read(state) : frame(state.revision,at);},
    continuous,previousId,
    sink:{
      write(data){packets.push(data);return !state.blocked;},
      end(data){finals.push(data);},
      destroy(){state.closed++;},
    },
  });
  return {channel,packets,finals,state};
}

test('read finishing after request start is valid but an observation still in the future never reaches SSE',t=>{
  let now=at-10;
  const {channel,packets,finals}=subscriber(t,{read:state=>{
    const payload=frame(state.revision,at+(state.reads===2?1:0));
    now=at;return payload;
  }});
  t.mock.method(Date,'now',()=>now);
  channel.tick(0);
  assert.equal(packets.length,1);
  assert.ok(packets[0].includes(cursor(20)));
  channel.tick(1);
  assert.equal(packets.length,1);
  assert.equal(finals.length,1);
  assert.match(finals[0],/^event: reset/);
  assert.ok(channel.closed);
});

test('blocked subscriber performs no new read and accumulates zero queued frames; drain catches up once',t=>{
  const {channel,packets,finals,state}=subscriber(t,{blocked:true});
  channel.tick(5);
  assert.equal(packets.length,1);
  for(let i=0;i<9999;i++){
    state.revision++;
    channel.tick(6+i);
  }
  assert.equal(state.reads,1); assert.equal(packets.length,1);
  assert.equal(finals.length,0); assert.equal(state.closed,0);
  state.blocked=false;
  channel.drain();channel.tick(10005);
  assert.equal(state.reads,2);
  assert.equal(packets.length,2);
  assert.ok(packets[1].includes(cursor(state.revision)));
  assert.equal(finals.length,0);
});

test('a blocked consumer is retired after a bounded interval regardless of later drain signals',t=>{
  const {channel,packets,finals,state}=subscriber(t,{blocked:true});
  channel.tick(0);channel.tick(10000);
  assert.ok(channel.closed);
  assert.equal(packets.length,1);
  assert.equal(state.closed,1);
  assert.equal(finals.length,0);
  channel.drain();channel.tick(10001);channel.expire();
  assert.equal(state.reads,1);
  assert.equal(packets.length,1);
  assert.equal(state.closed,1);
});

test('revocation between acquisition and flush drops the entire pending projection',t=>{
  const {channel,packets,finals}=subscriber(t,{read:state=>{state.valid=false;return frame();}});
  channel.tick(0);channel.tick(1);
  assert.equal(packets.length,0);
  assert.equal(finals.length,1);
  assert.match(finals[0],/^event: expired/);
  assert.equal(finals[0].includes('snapshot'),false);
});

test('expiry with a blocked socket destroys it rather than buffering private rows',t=>{
  const {channel,packets,finals,state}=subscriber(t,{blocked:true});
  channel.tick(0);
  state.valid=false;
  channel.tick(1);channel.tick(2);channel.drain();channel.tick(3);
  assert.ok(channel.closed);
  assert.equal(packets.length,1);
  assert.equal(state.reads,1);
  assert.equal(state.closed,1);
  assert.equal(finals.length,0);
});

for(const [rev,valid] of [[19,true],[20,true],[18,false],[21,false]]){
  test('reconnect at '+rev+' and fresh revision 20: '+(valid?'send a whole frame':'reset'),t=>{
    const call=[];
    const {channel,packets,finals}=subscriber(t,{previousId:cursor(rev),continuous:(last,next)=>{
      call.push([last,next]);return valid;
    }});
    channel.tick(0);
    assert.deepEqual(call,[[cursor(rev),20]]);
    assert.equal(packets.length,valid?1:0);
    assert.equal(finals.length,valid?0:1);
    if(valid)assert.ok(packets[0].includes(cursor(20)));
    else assert.equal(finals[0],'event: reset\ndata: {}\n\n');
  });
}

for(const why of ['older','forked','failed']){
  test('SSE cannot publish a '+why+' read after a successful response',t=>{
    const {channel,packets,finals}=subscriber(t,{read:state=>{
      if(state.reads===1)return frame(20);
      if(why==='older')return frame(19);
      if(why==='forked')return {...frame(20),paused:true};
      throw new Error('synthetic failure, no projection');
    }});
    channel.tick(1);channel.tick(2);channel.tick(3);
    assert.equal(packets.length,1);
    assert.equal(finals.length,1);
    assert.equal(finals[0],'event: reset\ndata: {}\n\n');
  });
}
