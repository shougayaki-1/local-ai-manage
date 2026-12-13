// Test-only: ephemeral synthetic fixtures, never a real approval or live endpoint.
import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {root,task,review,issue,ordinals} from './bench.mjs';
import {profiles,delta,withLocalView} from './measure.mjs';

const {chromium}=createRequire(join(root,'package.json'))('playwright');
const folder=process.env.RUNTIME_EVIDENCE&&resolve(process.env.RUNTIME_EVIDENCE);
if(folder)await mkdir(folder,{recursive:true});
const browser=await chromium.launch({executablePath:process.env.RUNTIME_CHROMIUM});
const report=[],focus=process.env.RUNTIME_SCENARIO;
let failed=0;
async function run(name,profile,exercise){
  const id=profile.width+'-'+name;
  if(focus&&!id.includes(focus))return;
  const row={name,width:profile.width,height:profile.height,colorScheme:profile.colorScheme};
  report.push(row);
  console.log('START',id);
  try{
    await withLocalView(browser,profile,async ctx=>{
      const {page,ready,snap,posted}=ctx;
      const width=profile.width;
      const button=(loc,label)=>loc.getByRole('button',{name:label,exact:true});
      const shot=async suffix=>{
        await page.evaluate(()=>document.fonts.ready);
        const extra=await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth);
        assert.ok(extra<=1,'page overflow '+extra+' at '+suffix);
        if(folder)await page.screenshot({path:join(folder,id+'-'+suffix+'.png'),animations:'disabled'});
      };
      async function go(section){
        const nav=page.getByRole('navigation',{name:'メインナビゲーション'});
        if(width<900)await button(page,'ナビゲーションを開く').click();
        await nav.getByRole('button',{name:new RegExp('^'+section+'(?: |$)')}).click();
        await page.locator('main h1').getByText(section,{exact:true}).or(page.locator('main h1').filter({hasText:section})).first().waitFor();
        if(width<900)await nav.waitFor({state:'hidden'});
        await ready();
      }
      async function committed(locator){
        const n=posted();
        const response=page.waitForResponse(x=>new URL(x.url()).pathname==='/api/v2/actions'&&x.request().method()==='POST');
        await locator.click();
        const res=await response;
        assert.equal(res.status(),200);
        const outcome=await res.json();
        assert.equal(outcome.status,'applied');
        await ready();
        assert.equal(posted(),n+1);
      }
      try{
        await exercise({...ctx,row,go,shot,button,committed});
        row.total=await snap();
      }catch(e){
        if(folder)await page.screenshot({path:join(folder,id+'-failure.png')}).catch(()=>{});
        throw e;
      }
    });
    row.pass=true;
  }catch(e){
    row.pass=false;
    failed++;
    row.message=String(e.stack??e).replace(/https?:\/\/\S+/g,'[loopback]').replaceAll(root,'[product]').slice(0,1000);
  }
  console.log(JSON.stringify(row));
}

async function human({r,page,row,ready,go,snap,posted,shot,button,committed,server}){
  const box=page.locator('.decision-body'),check=box.getByRole('checkbox',{name:'この差分と検証結果を確認しました'});
  const approve=button(box,'この差分を承認');
  async function inspect(index){
    const current=r.read(),proof=review(current,index).independent;
    assert.ok(proof);
    assert.equal(await box.locator('.decision-heading h3').textContent(),issue(current,index).title);
    const steps=await box.locator('.decision-path li').allTextContents();
    assert.equal(steps.length,6);
    assert.match(steps[2],/合格（合成）/);
    assert.match(steps[5],/利用不可/);
    assert.match(await box.innerText(),new RegExp(proof.head));
    assert.equal(await check.isChecked(),false);
    assert.equal(await approve.isDisabled(),true);
    const evidence=box.locator('details');
    if(!(await evidence.evaluate(el=>el.open)))await evidence.locator('summary').click();
    for(const value of [proof.checkpointId,proof.head,proof.verificationId])assert.ok((await evidence.innerText()).includes(value));
    const diff=await box.locator('pre').textContent();
    assert.ok(diff.includes(index===18?'+保存':'+メモ一覧'));
    assert.equal(review(current,index).approval,'pending');
  }
  assert.deepEqual((await page.locator('.decisions li[data-next]').evaluateAll(ns=>ns.map(n=>n.dataset.next))).sort(),
    ['approve','auth_error','handoff','reconcile','verify']);
  await shot('inbox');
  await inspect(18);
  await check.click();
  assert.equal(await approve.isEnabled(),true);
  await r.choose(8,'set_priority',{priority:3});
  await ready();
  assert.equal(await check.isChecked(),false);
  assert.equal(await approve.isDisabled(),true);
  assert.equal(posted(),0);
  assert.equal(review(r.read(),18).approval,'pending');
  row.sseConsentReset=true;
  const initial=await snap();
  await inspect(18);
  await check.focus();
  await page.keyboard.press('Space');
  assert.equal(await approve.isEnabled(),true);
  await shot('evidence');
  await committed(approve);
  assert.equal(review(r.read(),18).approval,'granted');
  assert.equal(review(r.read(),2).approval,'unmeasured');
  assert.equal(r.metrics().drafts,0);
  row.first=delta(initial,await snap());
  const second=await snap();
  const other=page.locator('.decisions li[data-next=verify]');
  if(await other.locator('.decision-open').isVisible()&&!await box.locator('.saved-diff').isVisible())await other.locator('.decision-open').click();
  await committed(button(page.locator('.action-inbox'),'この差分を検証'));
  await page.locator('.decision-body[data-next=approve]').waitFor();
  await inspect(2);
  await check.click();
  assert.equal(await approve.isEnabled(),true);
  await committed(approve);
  assert.equal(review(r.read(),18).approval,'granted');
  assert.equal(review(r.read(),2).approval,'granted');
  assert.equal(r.metrics().drafts,0);
  row.second=delta(second,await snap());
  await go('レビュー');
  await page.locator('.multi-bar input[type=checkbox]').check();
  assert.equal(await page.locator('.compare-grid article').count(),3);
  assert.equal(await page.locator('.multi-bar button').filter({hasText:/承認|マージ/}).count(),0);
  assert.equal(posted(),3);
  await shot('compare');
  await server.revoke();
  await page.getByText(/認証が切れました/).waitFor();
  assert.equal(await page.locator('.runtime,.saved-diff,.compare-grid,.controls').count(),0);
  row.revoked=true;
}

async function single({r,page,row,go,snap,posted,shot,committed}){
  const current=r.read(),spawns=r.metrics().spawns,initial=await snap();
  await go('Issue');
  const item=n=>page.locator('.work-rows li').filter({hasText:issue(current,n).title});
  assert.equal(await item(4).locator('.work-next').getByText('開発を依頼').count(),0);
  assert.equal(await item(8).locator('.work-next').innerText(),'開発を依頼');
  await shot('defaults');
  const selected=await snap();
  await committed(item(8).locator('.work-next'));
  row.fromIssue=delta(selected,await snap());
  row.fromDashboard=delta(initial,await snap());
  assert.equal(row.fromIssue.clicks,1);
  assert.equal(r.metrics().spawns,spawns+1);
  assert.deepEqual(task(r.read(),8).attempt.effectiveRoute,issue(current,8).route);
  assert.equal(posted(),1);
  assert.equal(r.metrics().drafts,0);
  await item(4).locator('.work-description').click();
  const modal=page.getByRole('dialog');
  await modal.waitFor();
  assert.match(await modal.innerText(),/認証/);
  assert.equal(await modal.locator('button:enabled').filter({hasText:/開発を依頼|待機列に追加/}).count(),0);
  await page.keyboard.press('Escape');
  await modal.waitFor({state:'hidden'});
  await page.waitForFunction(()=>document.activeElement?.classList.contains('work-description'));
  assert.equal(posted(),1);
  row.keyboardRestored=true;
}

async function batch({r,page,row,go,snap,posted,shot,button}){
  const initial=await snap(),current=r.read(),spawns=r.metrics().spawns;
  await go('Issue');
  const start=await snap();
  const bar=page.locator('.multi-bar');
  const all=bar.locator('input[type=checkbox]');
  await all.check();
  const status=await bar.getByRole('status').innerText();
  assert.match(status,/19件選択.*実行可能 10件.*対象外 9件/);
  assert.match(await page.locator('.preflight').innerText(),/元に戻りません/);
  assert.equal(await page.locator('.preflight li').count(),19);
  assert.equal(await page.locator('.preflight li').filter({hasText:'対象外：'}).count(),9);
  assert.equal(posted(),0);
  await shot('preflight');
  await button(bar,'10件を待機列に追加').click();
  const result=page.locator('.batch-results[data-running=false]');
  await result.waitFor({timeout:50000});
  row.fromIssue=delta(start,await snap());
  row.fromDashboard=delta(initial,await snap());
  row.results=await result.locator('li').evaluateAll(ns=>ns.map(n=>n.dataset.result));
  const applied=row.results.filter(x=>x==='applied').length;
  assert.equal(row.results.filter(x=>x==='skipped').length,9);
  assert.equal(row.results.length,19);
  assert.equal(row.fromIssue.clicks,2);
  if(row.name==='loss'){
    assert.equal(applied,1);
    assert.equal(row.results.filter(x=>x==='unknown').length,1);
    assert.equal(row.results.filter(x=>x==='stopped').length,8);
    assert.match(await result.innerText(),/結果未確認/);
    assert.equal(posted(),2);
    assert.equal(r.metrics().spawns,spawns+2);
  }else{
    assert.equal(applied,10);
    assert.equal(posted(),10);
    assert.equal(r.metrics().spawns,spawns+10);
    const after=r.read();
    for(const i of ordinals)assert.deepEqual(task(after,i).attempt.effectiveRoute,issue(current,i).route);
  }
  assert.equal(r.metrics().drafts,0);
  await shot('result');
}

async function revoked({r,page,row,go,posted,button}){
  const spawns=r.metrics().spawns;
  await go('Issue');
  const bar=page.locator('.multi-bar');
  await button(bar,'実行可能な10件を選択').click();
  await button(bar,'10件を待機列に追加').click();
  await page.getByText(/認証が切れました/).waitFor();
  assert.equal(await page.locator('.work-rows,.controls,.batch-results,.saved-diff').count(),0);
  assert.equal(r.metrics().spawns,spawns+1);
  assert.equal(posted(),1);
  row.revoked=true;
}
try{
  for(const profile of profiles){
    await run('human',profile,human);
    await run('single',profile,single);
    await run('batch',profile,batch);
  }
  await run('loss',{...profiles[0],afterCommit:n=>{if(n===2)throw Error('simulated missing result');}},batch);
  await run('revoked',{...profiles[1],afterCommit:async(n,server)=>{if(n===1)await server.revoke();}},revoked);
}finally{
  await browser.close();
  if(folder)await writeFile(join(folder,'browser.json'),JSON.stringify(report,null,2)+'\n');
}
console.log('Browser cases '+(report.length-failed)+'/'+report.length);
if(failed||!report.length)process.exitCode=1;
