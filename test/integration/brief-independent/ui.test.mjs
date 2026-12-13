import {after,before,test} from 'node:test';
import assert from 'node:assert/strict';
import {artifactFolder,dashboard,digest,launch,target,targetHead} from './harness.mjs';
import {inspection} from './sqlite-fixture.mjs';
const dir=artifactFolder();
let browser;
before(async()=>{browser=await launch();});
after(async()=>{await browser?.close();});
async function open(t,options){
  const context=await dashboard(browser,options);t.after(context.close);return context;
}
const status=(root,s)=>root.locator('.review-brief[data-status="'+s+'"]');
async function localPost(page,button){
  const pending=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/v2/actions');
  await button.click();
  const response=await pending;assert.equal(response.status(),200);
  assert.equal((await response.json()).status,'applied');
}
const byName=(root,re)=>root.getByRole('button',{name:re});
const item=(page,name)=>page.locator('.decision-open').filter({hasText:name});
const actualFlow=async (panel)=>{
  const tech=panel.locator('details.review-evidence').filter({hasText:'diff --git'});
  assert.equal(await tech.evaluate(x=>x.open),false);
  const summary=tech.locator('summary');
  await summary.focus();await summary.press('Enter');
  assert.equal(await tech.evaluate(x=>x.open),true);
  const text=await tech.innerText();
  for(const x of ['diff --git a/action.txt b/action.txt','-決定','+保存',targetHead,'artifact-integrity','copy-check','検証ID']) assert.ok(text.includes(x),x);
  const steps=await tech.locator('figure ol li').allInnerTexts();
  assert.equal(steps.length,3);assert.match(steps[1],/別の操作/);
  await summary.press('Space');assert.equal(await tech.evaluate(x=>x.open),false);
};
async function reviewPanel(panel){
  const explanation=status(panel,'verified');await explanation.waitFor();
  const text=await explanation.innerText();
  for(const x of ['合成','別担当','未接続','決定','保存','変更前','変更後','リスク','試験','独立レビュー','未確認','参考','承認','保留'])assert.ok(text.includes(x),x);
  assert.match(text,/実際のアプリ画面ではありません/);
  assert.match(text,/保存.+(か？|のか)/);
  assert.doesNotMatch(await panel.innerText(),/diff --git|HEAD：|[0-9a-f]{64}/);
  assert.equal(await explanation.locator('img').count(),2);
  const pics=await explanation.locator('img').evaluateAll(async list=>Promise.all(list.map(async img=>{
    await img.decode();
    return [img.alt,img.naturalWidth,img.naturalHeight,img.src];
  })));
  let i=0;
  for(const [alt,width,height,src] of pics){
    assert.ok(alt.includes(['決定','保存'][i++]));
    assert.equal(width,288);assert.equal(height,96);
    assert.ok(src.startsWith('data:image/png;base64,'));
    assert.ok((await panel.textContent()).includes(digest(Buffer.from(src.split(',')[1],'base64'))));
  }
}
for(const width of [1440,390,320]){
  test('visible explanation, keyboard raw diff, local images and dedicated review '+width,async t=>{
    const {page,f,panel,stats,checkbox}=await open(t,{width,dark:width!==390});
    await reviewPanel(panel);
    await page.screenshot({animations:'disabled',path:dir+'/'+width+'-story.png'});
    const first=await panel.locator('.review-brief').innerText();
    await actualFlow(panel);
    assert.equal(await checkbox.isChecked(),false);assert.equal(stats.post,0);
    const location=await page.evaluate(()=>({document:document.documentElement.scrollWidth,width:innerWidth,
      content:Array.from(document.querySelectorAll('.decision-body,.brief-lead,.review-brief,.brief-facts,.brief-decision'))
        .map(n=>[n.className,n.scrollWidth-n.clientWidth])}));
    assert.ok(location.document<=location.width);
    for(const [label,excess] of location.content)assert.ok(excess<=1,label+': '+excess);
    if(width<900)await byName(page,/ナビゲーションを開く/).first().click();
    await byName(page,/^レビュー(?: |$)/).first().click();
    const list=page.getByRole('region',{name:'レビュー一覧'});
    await list.locator('.work-description').filter({hasText:'保存ボタンの文言'}).click();
    const detail=page.getByRole('dialog');
    await reviewPanel(detail);
    assert.equal(await detail.locator('.review-brief').innerText(),first);
    await page.screenshot({animations:'disabled',path:dir+'/'+width+'-detail.png'});
    await actualFlow(detail);
    await page.keyboard.press('Escape'); await detail.waitFor({state:'hidden'});
    assert.equal(stats.post,0);assert.equal(stats.outside,0);assert.equal(stats.scriptErrors,0);
    assert.equal(target(f.read()).approval,'pending');
  });
}
for(const [fault,statusName,word] of [['missingBrief','not_generated','未生成'],['uncheckedBrief','unverified','未検証'],['changed','stale','無効']]){
  test('fallback '+statusName+' is explicit, no advice/illustration; raw evidence and human path retained',async t=>{
    const fixture=await inspection({faults:fault==='changed'?{}:{[fault]:true}});
    if(fault==='changed'){
      const saved=fixture.saved();saved.brief.draft.article.checked='すべての端末で合格';fixture.append(saved);
    }
    const {page,panel,f,checkbox,approve,stats}=await open(t,{fixture});
    const report=status(panel,statusName);await report.waitFor();
    assert.ok((await report.innerText()).includes(word));
    assert.doesNotMatch(await panel.innerText(),/すべての端末で合格|AIの提案|照合済み/);
    assert.equal(await panel.locator('img,.brief-decision').count(),0);
    assert.equal(await checkbox.isChecked(),false);assert.ok(await approve.isDisabled());
    const summary=panel.locator('details.review-evidence summary');await summary.press('Enter');
    const body=await panel.innerText();assert.match(body,/diff --git/);assert.ok(body.includes(targetHead));
    await page.screenshot({animations:'disabled',path:dir+'/'+statusName+'.png'});
    assert.equal(stats.post,0);assert.equal(target(f.read()).approval,'pending');
  });
}
test('hold, reload, release, request, reload, withdrawal, new consent, approval, separate fake Draft',async t=>{
  const {page,panel,checkbox,approve,stats,f}=await open(t,{width:390});
  const before=f.metrics();
  for(const [buttonName,resetName,disposition] of [[/^保留$/,/保留を解除/,'held'],[/修正を依頼/,/修正依頼を取り下げ/,'changes_requested']]){
    await checkbox.click();
    await localPost(page,byName(panel,buttonName));
    const targetButton=item(page,'保存ボタンの文言');
    await targetButton.waitFor();
    assert.equal(target(f.read()).disposition,disposition);
    assert.deepEqual(f.metrics(),before);
    await page.reload({waitUntil:'domcontentloaded'});
    await targetButton.waitFor();
    if(await targetButton.getAttribute('aria-expanded')!=='true')await targetButton.click();
    const release=byName(panel,resetName);await release.waitFor();
    assert.equal(await checkbox.count(),0);assert.equal(await approve.count(),0);
    await release.scrollIntoViewIfNeeded();await page.screenshot({animations:'disabled',path:dir+'/'+disposition+'.png'});
    await localPost(page,release);await checkbox.waitFor();
    assert.equal(await checkbox.isChecked(),false);assert.ok(await approve.isDisabled());
    assert.equal(target(f.read()).approval,'pending');assert.deepEqual(f.metrics(),before);
  }
  await checkbox.click();await localPost(page,approve);
  assert.equal(target(f.read()).approval,'granted');assert.deepEqual(f.metrics(),before);
  const publish=byName(panel,/合成Draft PRを作成/);await publish.waitFor();
  await localPost(page,publish);
  assert.ok(target(f.read()).draftPrId);
  assert.equal(f.metrics().drafts,1);assert.equal(f.metrics().pushes,1);
  assert.equal(f.metrics().spawns,before.spawns);
  assert.equal(stats.post,6);assert.equal(stats.outside,0);assert.equal(stats.scriptErrors,0);
});
test('unmeasured and misspelled examples do not suggest approval; failed change can have a verified explanation',async t=>{
  const {page,panel,stats,f}=await open(t,{width:1440});
  const before=f.metrics();
  await item(page,'見出しの修正').click();
  await status(panel,'not_generated').waitFor();
  assert.equal(await panel.locator('.brief-decision,img').count(),0);
  await localPost(page,byName(panel,/差分を検証/));
  await status(panel,'verified').waitFor();
  assert.match(await panel.innerText(),/メモ一覧/);
  await item(page,'リンクの文言').click();
  const failed=status(panel,'verified');await failed.waitFor();
  const text=await failed.innerText();
  for(const clue of ['もどる','戻るる','要修正','失敗','まだありません'])assert.ok(text.includes(clue),clue);
  assert.equal(await failed.locator('.brief-decision').getAttribute('data-advice'),'revise');
  assert.equal(await panel.getByRole('checkbox').count(),0);
  await page.screenshot({animations:'disabled',path:dir+'/failed.png'});
  await localPost(page,byName(panel,/修正を依頼/));
  assert.deepEqual(f.metrics(),before);
  assert.equal(stats.post,2);
});
test('new committed invalidation via SSE hides previously visible text and resets consent in place',async t=>{
  const f=await inspection();
  const {page,panel,approve,checkbox,stats}=await open(t,{fixture:f,intervalMs:200});
  await status(panel,'verified').waitFor();await checkbox.click();assert.equal(await approve.isEnabled(),true);
  const before=f.saved();
  before.brief.confirmation.by=before.brief.draft.author;f.append(before);
  await status(panel,'stale').waitFor();
  assert.equal(await checkbox.isChecked(),false);assert.ok(await approve.isDisabled());
  assert.equal(await panel.locator('img,.brief-decision').count(),0);
  assert.doesNotMatch(await page.locator('body').innerText(),/その場で保存されますか/);
  assert.equal(target(f.read()).approval,'pending');
  assert.equal(stats.post,0);
});
