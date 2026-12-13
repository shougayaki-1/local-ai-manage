// Role separation and lifecycle on the real localhost HTTP preview.
// All page sessions are created by the disposable fixture's normal UI flow; no stored credentials.
import assert from 'node:assert/strict';
import {after,before,test} from 'node:test';
import {work,launch,dashboard,target,openStatusServer,targetHead} from './harness.mjs';
let browser;
before(async()=>{browser=await launch();});
after(async()=>{await browser?.close();});
const frame=async(f,options={})=>{
  const local=await openStatusServer({display:f.display,scope:f.scope,webRoot:'dist/runtime',...options});
  const page=await browser.newPage();
  try{
    await page.route('**/*',r=>new URL(r.request().url()).origin===local.origin?r.continue():r.abort());
    const ready=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/v2/snapshot',{timeout:8_000});
    await page.goto(local.url,{waitUntil:'domcontentloaded'}).catch(()=>{});
    const response=await ready;
    assert.equal(response.status(),200);
    assert.equal(response.headers()['cache-control'],'no-store');
    return await response.json();
  }finally{await page.context().close();await local.close();}
};
const noBrief=s=>{
  assert.ok(s.reviews.length>0,'fixture must include review opportunities');
  for(const r of s.reviews)assert.equal(Object.hasOwn(r,'brief'),false,'non-review scope cannot read the explanation');
  assert.doesNotMatch(JSON.stringify(s),/diff --git|data:image|\.png"|保存前|操作前|synthetic-brief/);
};
test('baseline • public status is only version and status; read-only frame omits private material',async t=>{
  const f=await work(); t.after(f.close);
  const local=await openStatusServer({display:f.display,scope:f.scope,actions:f.actions,capabilities:f.capabilities});
  try{
    const response=await fetch(local.origin+'/api/v2/status');
    assert.equal(response.status,200);
    assert.deepEqual(Object.keys(await response.json()).sort(),['status','version']);
  }finally{await local.close();}
  const s=await frame(f);
  assert.equal(s.readOnly,true); noBrief(s);
  assert.ok(s.reviews.every(r=>!r.independent));
});
test('baseline • project not in display scope never surfaces in the snapshot',async t=>{
  const f=await work();t.after(f.close);
  const task=target(f.read()).taskId;
  const project=f.read().tasks.find(v=>v.id===task).projectId;
  const scope={...f.scope,projects:f.scope.projects.filter(p=>p!==project)};
  const s=await frame(f,{scope,actions:f.actions,capabilities:f.capabilities});
  assert.equal(s.reviews.some(r=>r.taskId===task),false);
  assert.ok(!JSON.stringify(s).includes(targetHead));
});
test('pause-only role has no private explanation or illustration',async t=>{
  const f=await work(); t.after(f.close);
  const s=await frame(f,{actions:f.actions,capabilities:['pause']});
  noBrief(s);
});
test('baseline • SSE commit clears prior checkbox even if the same target remains selected',async t=>{
  const {page,checkbox,f,approve,stats,close}=await dashboard(browser,{intervalMs:200});
  t.after(close);
  await checkbox.click();assert.equal(await approve.isEnabled(),true);
  const id=f.read().reviews.find(r=>r.verification==='unmeasured').taskId;
  assert.equal((await f.run('verify',id)).status,'applied');
  await page.waitForFunction(()=>document.querySelector('.decision-body input[type=checkbox]')?.checked===false);
  assert.equal(await approve.isDisabled(),true);assert.equal(stats.post,0);
  assert.equal(target(f.read()).approval,'pending');
});
test('baseline • SSE expiration removes the decision and any selected consent, not just the button',async t=>{
  const {page,server,checkbox,stats,f,close}=await dashboard(browser,{intervalMs:200});t.after(close);
  await checkbox.click();server.revoke();
  await checkbox.waitFor({state:'detached'});
  const text=await page.locator('body').innerText();
  assert.match(text,/期限|再接続|無効|認証/);
  assert.doesNotMatch(text,/保存ボタンの文言|\.png|diff --git|この差分を承認/);
  assert.equal(target(f.read()).approval,'pending');assert.equal(stats.post,0);
});
for(const when of ['before','after']){
  test('response loss '+when+' recording a hold: one POST, committed status not inferred',async t=>{
    const f=await work();let calls=0;
    const metrics=f.metrics();
    const actions={
      menu:g=>f.actions.menu(g),
      async execute(g,cmd){
        calls++;
        if(when==='after')assert.equal((await f.actions.execute(g,cmd)).status,'applied');
        throw Error('lost preview response');
      }
    };
    const {page,stats,panel,close}=await dashboard(browser,{fixture:{...f,actions},intervalMs:200});t.after(close);
    const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/v2/actions');
    await panel.getByRole('button',{name:/保留/}).click();
    assert.equal((await response).status(),503);
    await page.getByText(/結果を確認でき|結果は未確認|照合が必要|応答を確認/).first().waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(),/保留しました|保留にしました/);
    await page.reload({waitUntil:'domcontentloaded'});
    await page.getByRole('region',{name:'判断材料と操作'}).waitFor();
    assert.equal(calls,1);assert.equal(stats.post,1);assert.deepEqual(f.metrics(),metrics);
    const r=target(f.read());
    if(when==='after')assert.equal(r.disposition,'held');else assert.ok(!r.disposition);
    assert.equal(r.approval,'pending');
  });
}
