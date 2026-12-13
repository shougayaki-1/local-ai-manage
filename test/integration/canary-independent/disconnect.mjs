import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import test from 'node:test';
import {fixture,load} from './fixture.mjs';
const {chromium}=createRequire(resolve(process.env.RUNTIME_REVIEW_ROOT||'.','package.json'))('playwright');
const {openStatusServer}=await load('src/v2/runtime-status/server.ts');
const {statusPaths}=await load('src/v2/runtime-status/contract.ts');
test('Chromium on loopback: live SSE loses its source, replacement GET drops, another repo advances, no checked consent survives or posts; revocation removes detail', {timeout:35000},async t=>{
  const f=await fixture(t);
  await f.apply(0,'register_project fetch_issues enqueue_issue launch_issue verify');
  let interrupt=false, drop=false, resets=0, failures=0, subscriptions=0, commands=0, external=0, pageErrors=0;
  const display={
    read(scope){if(interrupt){interrupt=false;drop=true;resets++;throw Error('isolated temporary read failure');}return f.display.read(scope);},
    publicStatus:()=>f.display.publicStatus(),
    continuous:(cursor,until)=>f.display.continuous(cursor,until)
  };
  const server=await openStatusServer({display,scope:f.scope,actions:f.actions,capabilities:f.capabilities,webRoot:'dist/runtime',intervalMs:250});
  let browser;
  try{
    browser=await chromium.launch({executablePath:process.env.RUNTIME_GUI_CHROMIUM});
    const context=await browser.newContext({locale:'ja-JP',reducedMotion:'reduce',viewport:{width:1400,height:940}});
    const page=await context.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror',()=>pageErrors++);
    await context.route('**/*',route=>{
      const req=route.request(), u=new URL(req.url());
      if(u.origin!==server.origin||u.search||u.username||u.password){external++;return route.abort();}
      if(u.pathname===statusPaths.snapshot&&drop){drop=false;failures++;return route.abort('connectionclosed');}
      if(u.pathname===statusPaths.events)subscriptions++;
      if(req.method()==='POST'&&u.pathname!=='/api/v2/bootstrap'){commands++;return route.abort();}
      return route.continue();
    });
    try{await page.goto(server.url,{waitUntil:'domcontentloaded'});}catch{throw Error('isolated initial load did not complete');}
    const live=()=>page.locator('[data-operation=ready][data-feed=live][data-revision="'+f.frame().revision+'"]').waitFor();
    await live();
    const panel=page.getByRole('region',{name:'判断材料と操作',exact:true});
    const checkbox=panel.getByRole('checkbox');
    const approve=panel.getByRole('button',{name:'この差分を承認',exact:true});
    assert.match(await panel.getByRole('group',{name:'変更内容の解説'}).innerText(),/合成例.*AIは未接続/);
    await checkbox.check();
    assert.equal(await approve.isEnabled(),true);
    const initial=subscriptions;
    interrupt=true;
    await page.locator('[data-feed=offline]').waitFor();
    await f.apply(1,'register_project fetch_issues');
    await live();
    assert.equal(resets,1);assert.equal(failures,1);assert.ok(subscriptions>initial);
    assert.equal(await checkbox.isChecked(),false);
    assert.equal(await approve.isDisabled(),true);
    assert.equal(f.review(0).approval,'pending');
    assert.equal(f.metrics().drafts,0);
    server.revoke();
    await page.getByText('認証が切れました。',{exact:false}).waitFor();
    assert.equal(await panel.count(),0);
    assert.equal(await checkbox.count(),0);
    assert.equal(await page.getByText('見出しの修正',{exact:false}).count(),0);
    assert.equal(pageErrors,0);assert.equal(commands,0);assert.equal(external,0);
    t.diagnostic(JSON.stringify({resets,failures,subscriptions,commands,external,pageErrors}));
  }finally{await browser?.close();await server.close();}
});
