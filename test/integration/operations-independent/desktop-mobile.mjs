// Browser-only independent pass: actual distributed build and loopback
// controller. The fake service loses the response AFTER creating a local Draft.
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {root,rig,openStatusServer} from './fixture.mjs';
const {chromium}=createRequire(join(root,'package.json'))('playwright');
const folder=process.env.RUNTIME_EVIDENCE&&resolve(process.env.RUNTIME_EVIDENCE);
if(folder)await mkdir(folder,{recursive:true});
const browser=await chromium.launch({executablePath:process.env.RUNTIME_CHROMIUM});
const results=[];
const profiles=[[1440,900,'light'],[390,844,'dark'],[320,640,'light']];
try{
for(const [width,height,colorScheme] of profiles){
  const r=await rig(null,{loseDraftResponse:true},true);
  const server=await openStatusServer({display:r.display,scope:r.scope,actions:r.actions,
    capabilities:r.capabilities,intervalMs:250,ttlMs:180000,webRoot:join(root,'dist/runtime')});
  const ctx=await browser.newContext({viewport:{width,height},colorScheme,reducedMotion:'reduce',
    locale:'ja-JP',serviceWorkers:'block',acceptDownloads:false});
  const page=await ctx.newPage();
  page.setDefaultTimeout(6500);
  const errors=[],views=[],timeline=[];
  const record={width,height,colorScheme,errors,views,timeline};
  results.push(record);
  let posts=0;
  page.on('pageerror',e=>errors.push(e.name));
  const origin=new URL(server.origin);
  assert.equal(origin.hostname,'127.0.0.1');
  assert.equal(origin.protocol,'http:');
  await ctx.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.origin!==origin.origin||!(req.method()==='GET'||req.method()==='POST'&&
      ['/api/v2/bootstrap','/api/v2/actions'].includes(url.pathname))){
      errors.push('request outside synthetic preview');await route.abort();return;
    }
    if(req.method()==='POST'&&url.pathname==='/api/v2/actions'){
      posts++;
      const keys=Object.keys(req.postDataJSON()).sort().join(' ');
      if(keys!=='cursor optionId requestId')errors.push('UI sent unexpected fields');
    }
    await route.continue();
  });
  const d=page.getByRole('dialog'),main=page.locator('main');
  const button=name=>d.getByRole('button',{name,exact:true});
  const ready=(revision=r.read().revision)=>page.locator('main [data-operation=ready][data-feed=live][data-revision="'+revision+'"]').waitFor();
  async function go(section,title){
    if(await d.isVisible()){
      await page.keyboard.press('Escape');
      await d.waitFor({state:'hidden'});
    }
    const current=await main.locator('h1').innerText();
    if(current!==section){
      if(width<900)await page.getByRole('button',{name:'ナビゲーションを開く',exact:true}).click();
      const nav=page.getByRole('navigation',{name:'メインナビゲーション'});
      await nav.getByRole('button',{name:new RegExp('^'+section+'(?: |$)')}).click();
      await main.getByRole('heading',{level:1,name:section,exact:true}).waitFor();
      if(width<900)await nav.waitFor({state:'hidden'});
    }
    const entry=main.locator('.list>li>button').filter({hasText:title});
    await entry.focus();
    await page.keyboard.press('Enter');
    await d.waitFor();
    await d.locator('.controls').waitFor();
    await ready();
  }
  async function inspect(key){
    await page.evaluate(async()=>{await document.fonts.ready;await new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(ok)));});
    const info=await d.evaluate(el=>{
      const visible=sel=>Array.from(el.querySelectorAll(sel)).filter(x=>x.getClientRects().length);
      const overflows=visible('dd,.controls,.controls .operation-button,.chooser,.saved-diff,.confirm')
        .filter(x=>x.scrollWidth>x.clientWidth+2).map(x=>[x.tagName,x.clientWidth,x.scrollWidth]);
      const unnamed=visible('button,input').filter(x=>!x.textContent?.trim()&&!x.getAttribute('aria-label')
        &&!x.getAttribute('aria-labelledby')&&!x.labels?.length).length;
      const clippedButtons=visible('button,label').filter(x=>{
        const rect=x.getBoundingClientRect();return rect.left< -1||rect.right>innerWidth+1;
      }).length;
      return {screen:innerWidth,content:document.documentElement.scrollWidth,overflows,unnamed,clippedButtons,
        focused:el.contains(document.activeElement)};
    });
    views.push({key,...info});
    assert.equal(info.focused,true);assert.equal(info.unnamed,0);
    assert.equal(info.clippedButtons,0);
    assert.deepEqual(info.overflows,[]);
    assert.equal(info.screen,info.content);
    if(folder){await page.mouse.move(width-2,height-2);
      await page.screenshot({path:join(folder,width+'-'+key+'.png'),animations:'disabled'});}
  }
  async function operate(label,key){
    const pre=r.read().revision;
    const done=page.waitForResponse(x=>x.request().method()==='POST'&&new URL(x.url()).pathname==='/api/v2/actions');
    const b=button(label);
    assert.ok(await b.isEnabled(),key);
    await b.focus();await page.keyboard.press('Enter');
    const res=await done;
    assert.equal(res.status(),200);
    const result=await res.json();
    const post=r.read().revision;
    await ready(post);
    timeline.push([key,result.status,result.reason,pre,post]);
    assert.equal(result.cursor,r.read().cursor);
    assert.ok(post>=pre);
    return result;
  }
  try{
    try{await page.goto(server.url,{waitUntil:'domcontentloaded'});}
    catch{throw Error('Local browser preview not ready');}
    await ready();
    assert.equal(new URL(page.url()).hash,'');
    assert.ok((await page.locator('body').innerText()).includes('合成操作'));
    await go('レビュー','見出しの修正');
    const patch=d.locator('.saved-diff');
    assert.equal(await patch.textContent(),r.pick(3,'verify').diff.body);
    await inspect('diff');
    assert.equal((await operate('この差分を検証','verify')).status,'applied');
    const consent=d.getByRole('checkbox');
    await consent.check();
    assert.ok(await button('この差分を承認').isEnabled());
    const checked=r.read().revision;
    await r.apply(7,'resume'); // second operator via the real committed controller, not a DOM edit
    assert.ok(r.read().revision>checked);
    await ready();
    assert.equal(await consent.isChecked(),false);
    assert.equal(await button('この差分を承認').isEnabled(),false);
    await consent.check();
    assert.equal((await operate('この差分を承認','approve')).status,'applied');
    assert.equal(r.review().approval,'granted');
    assert.equal((await operate('合成Draft PRを作成','lost')).reason,'publication_unknown');
    assert.equal(r.metrics().drafts,1);
    assert.equal(r.review().draftPrId,null);
    await d.getByRole('alert').waitFor();
    record.notice=(await d.getByRole('alert').innerText()).slice(0,130);
    assert.match(record.notice,/作成結果は未確認/);
    assert.doesNotMatch(await d.innerText(),/未作成|再度作成しない/);
    assert.ok((await d.innerText()).includes('合成Draft PRの結果を照合'));
    await inspect('unknown');
    await page.keyboard.press('Escape');await d.waitFor({state:'hidden'});
    const rowAfterLoss=await main.locator('.list>li>button').filter({hasText:'見出しの修正'}).innerText();
    assert.match(rowAfterLoss,/作成結果は未確認/);assert.doesNotMatch(rowAfterLoss,/未公開/);
    await page.reload();await ready();
    assert.equal(posts,3,'a refresh must not resubmit the lost response');
    await go('レビュー','見出しの修正');
    const followup=d.locator('.controls button:not([disabled])');
    assert.equal(await followup.count(),1);
    record.followup=await followup.innerText();
    assert.equal(record.followup,'合成Draft PRの結果を照合');
    assert.equal((await operate(record.followup,'reconcile draft')).status,'applied');
    assert.equal(r.metrics().drafts,1);
    assert.equal(r.metrics().pushes,1);
    assert.equal(r.task(3).status,'review');
    assert.ok((await d.innerText()).includes(r.review().draftPrId));
    await inspect('published');
    await go('セッション','日付の表記');
    const original=r.task(4).attempt;
    await button('実行を中止').click();
    await button('やめる').click();
    assert.equal(r.metrics().stops,0);
    await button('実行を中止').click();
    await inspect('stop-confirmation');
    assert.equal((await operate('中止を確定','cancel')).status,'applied');
    assert.equal(r.metrics().stops,1);
    assert.equal(r.task(4).attempt.gateConfirmed,true);
    assert.equal((await operate('同じセッションで再開','resume')).status,'applied');
    const current=r.task(4).attempt;
    assert.equal(current.session.id,original.session.id);
    assert.notEqual(current.id,original.id);
    await inspect('resumed');
    await go('Issue','メモの絞り込み');
    await d.getByRole('radio',{name:/synthetic-pro/}).check();
    assert.equal((await operate('このIssueに設定','assign')).status,'applied');
    await inspect('route');
    assert.equal((await operate('待機列に追加','queue')).status,'applied');
    assert.deepEqual(r.task(7).attempt.effectiveRoute,r.row(8).issues[0].route);
    assert.equal(r.metrics().spawns,7);
    assert.equal(r.metrics().activations,7);
    assert.equal(posts,8);
    await go('レビュー','リンクの文言');
    const changed=r.pick(8,'handoff').diff.body;
    assert.equal(await patch.textContent(),changed);
    await button('新しいセッションに引き継ぐ').click();
    await inspect('repair-confirmation');
    await server.revoke();
    await page.getByText(/認証が切れました/).waitFor();
    assert.equal(await d.count(),0);
    assert.doesNotMatch(await page.locator('body').innerText(),/戻るる|照合しています|合成Draft|fixture\/project/);
    assert.equal(r.metrics().spawns,7);
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({width,views:views.length,posts,followup:record.followup,
      left:r.metrics().drafts,revoked:true,errors}));
  }finally{
    await ctx.close();await server.close();await r.close();
  }
}
}finally{
  await browser.close();
  if(folder)await writeFile(join(folder,'operations.json'),JSON.stringify(results,null,2));
}
console.log('PASS: signed local operations, simultaneous update, lost fake response, refresh, one Draft, cancellation, explicit resume, independent queue, revocation.');
