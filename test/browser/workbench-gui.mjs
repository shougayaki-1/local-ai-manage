// Synthetic-only workflow QA. Never send an approval, route or model to a
// real service. Use the authenticated app, not client-side state injection.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { localPreview } from './local-preview.mjs';

const output = process.env.RUNTIME_GUI_SCREENSHOTS;
if (output) await mkdir(output, { recursive: true });
const preview = localPreview(true);
let browser;
try {
  const entry = await preview.launchUrl();
  browser = await chromium.launch({ executablePath: process.env.RUNTIME_GUI_CHROMIUM });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', locale: 'ja-JP' });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const problems = [], intents = new Set();
  page.on('pageerror', () => problems.push('page error'));
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== entry.origin || url.search || !['POST', 'GET'].includes(request.method())) {
      problems.push('unexpected transport'); return route.abort();
    }
    if (request.method() === 'POST' && url.pathname === '/api/v2/actions') {
      const intent = request.postDataJSON();
      if (Object.keys(intent).sort().join() !== 'cursor,optionId,requestId' || intents.has(intent.requestId)) {
        problems.push('invalid or duplicate command'); return route.abort();
      }
      intents.add(intent.requestId);
    }
    return route.continue();
  });
  const button = (p, name) => p.getByRole('button', { name, exact: true });
  const ready = page.locator('[data-feed=live][data-operation=ready]');
  const region = name => page.getByRole('region', { name, exact: true });
  const choices = page.locator('select');
  const result = region('一括操作の結果');
  const row = ordinal => page.locator('[data-ref^="fixture/project-' + ordinal + ' #"]').or(
    page.locator('.work-rows>li').filter({ has: page.getByText('fixture/project-' + ordinal, { exact: true }) }));
  const mark = async (...ordinals) => {
    for (const ordinal of ordinals) await row(ordinal).getByRole('checkbox').check();
  };
  const frame = () => page.evaluate(async () => (await fetch('/api/v2/snapshot')).json());
  const project = (s, n) => s.projects.find(p => p.repository === 'fixture/project-' + n);
  const issue = (s, n) => project(s, n).issues[0];
  const task = (s, n) => s.tasks.find(t => t.projectId === project(s, n).id);
  async function nav(name) {
    await page.getByRole('navigation').getByRole('button', { name: new RegExp('^' + name + '(?: |$)') }).click();
    await page.getByRole('heading', { name, level: 1, exact: true }).waitFor();
  }
  async function mode(value) {
    await button(page, 'テーマを切り替える').click();
    await page.getByRole('menuitem', { name: value === 'dark' ? 'ダーク' : 'ライト', exact: true }).click();
    await page.locator('html[data-' + value + ']').waitFor({ state: 'attached' });
  }
  async function size(width) {
    const height = ({ 1440: 900, 1024: 768, 844: 390, 390: 844, 320: 568 })[width];
    await page.setViewportSize({ width, height });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(ok)));
    });
    const fit = await page.evaluate(() => {
      const wide = [...document.querySelectorAll('.runtime, .decision-body, .multi-bar, .preflight, .batch-results, .controls, .work-rows, .work-description, .saved-diff')]
        .filter(el => el.scrollWidth - el.clientWidth > 1).map(el => el.className);
      const unnamed = [...document.querySelectorAll('button, input[type=checkbox], select')].filter(el =>
        !el.hasAttribute('aria-label') && !el.labels?.length && !el.textContent.trim()).length;
      return { overflow: document.documentElement.scrollWidth - innerWidth, wide, unnamed };
    });
    assert.deepEqual(fit, { overflow: 0, wide: [], unnamed: 0 }, width + ': ' + JSON.stringify(fit));
  }
  async function shots(name) {
    await page.evaluate(() => scrollTo(0, 0));
    for (const width of [1440, 1024, 844, 390, 320]) {
      await size(width);
      if (output && (width === 1440 || width === 390)) {
        await page.screenshot({ path: join(output, name + '-' + width + '.png'), animations: 'disabled' });
      }
    }
    await size(1440);
  }
  async function choose(text) {
    const wanted = choices.locator('option').filter({ hasText: text });
    assert.equal(await wanted.count(), 1);
    await choices.selectOption({ label: await wanted.textContent() });
  }
  async function batch(action, applied, skipped = 0, danger = false) {
    const before = intents.size;
    await button(page, action).click();
    if (danger) {
      assert.equal(intents.size, before, 'must explicitly confirm affected targets');
      await button(page, '対象の' + applied + '件を確定').click();
    }
    await page.locator('[data-running=false]').waitFor({ timeout: 30000 });
    await ready.waitFor();
    const details = await result.innerText();
    assert.equal(await result.locator('[data-result=applied]').count(), applied, details);
    assert.equal(await result.locator('[data-result=skipped]').count(), skipped, details);
    assert.equal(intents.size - before, applied);
    await button(result, '結果を閉じる').click();
  }

  try { await page.goto(entry.href, { waitUntil: 'domcontentloaded' }); }
  catch { throw Error('Could not open isolated preview'); }
  await ready.waitFor();
  const inbox = region('判断待ち');
  assert.equal(await inbox.locator('.decisions>li').count(), 5);
  assert.equal(await inbox.getByText(/一覧の余白|一括テスト|メモの絞り込み/).count(), 0);
  const decision = region('判断材料と操作');
  assert.match(await decision.innerText(), /独立レビュー/);
  await decision.locator('summary').click();
  assert.match(await decision.innerText(), /検証ID/);
  await decision.locator('summary').click();
  await shots('approval');
  await size(390);
  const openReview = inbox.locator('li[data-next=approve] .decision-open');
  await openReview.click();
  assert.equal(await decision.count(), 0);
  await openReview.click();
  await decision.waitFor();
  await size(1440);
  await inbox.locator('li[data-next=auth_error] .decision-open').click();
  assert.match(await decision.innerText(), /認証情報の変更はできません/);
  assert.equal(await page.getByRole('dialog').count(), 0);
  await shots('auth');
  await nav('レビュー');
  await mark(2, 7, 18);
  const compare = page.getByRole('group', { name: '選択したレビュー' });
  assert.equal(await compare.locator('article').count(), 3);
  assert.equal(await compare.locator('.saved-diff').count(), 3);
  assert.equal(await compare.getByRole('checkbox').count(), 1);
  assert.equal(await compare.getByRole('button', { name: 'この差分を承認' }).count(), 1);
  assert.equal(await page.getByText('一括承認').count(), 0);
  await shots('review-compare');
  const firstConsent = compare.getByRole('checkbox');
  await firstConsent.check();
  assert.ok(await button(compare, 'この差分を承認').isEnabled());
  const verifyResponse = page.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v2/actions');
  await button(compare, 'この差分を検証').click();
  const verified = await (await verifyResponse).json();
  assert.equal(verified.status, 'applied');
  await page.locator('[data-operation=ready][data-revision="' + verified.cursor.split(':')[1] + '"]').waitFor();
  assert.equal(await compare.getByRole('checkbox').count(), 2);
  for (const control of await compare.getByRole('checkbox').all()) assert.ok(!await control.isChecked());
  for (const control of await compare.getByRole('button', { name: 'この差分を承認' }).all()) assert.ok(await control.isDisabled());
  assert.equal(intents.size, 1, 'review comparison must not approve or publish');

  await nav('プロジェクト');
  await mark(6, 8);
  await choose('新規実行を一時停止');
  await page.getByText('2件選択 · 実行可能 1件 · 対象外 1件').waitFor();
  await shots('project-partial');
  await batch('1件に適用', 1, 1);
  assert.equal(project(await frame(), 8).status, 'paused');
  await mark(6, 8);
  await choose('プロジェクトを無効にする');
  await batch('2件に適用', 2, 0, true);
  for (const n of [6, 8]) assert.equal(project(await frame(), n).status, 'disabled');
  await mark(6, 8);
  await choose('プロジェクトを有効にする');
  await batch('2件に適用', 2);
  if (project(await frame(), 8).status === 'paused') {
    await mark(6, 8);
    await choose('新規実行を再開');
    await batch('2件に適用', 2);
  }
  await mark(8, 9);
  await choose('synthetic-pro');
  await batch('2件に適用', 2);
  const defaults = await frame();
  for (const n of [8, 9]) {
    assert.equal(issue(defaults, n).route.model, 'synthetic-pro');
    assert.equal(issue(defaults, n).plan.routeSource, 'project');
  }

  await nav('Issue');
  await mark(8, 9);
  await choose('pinned-model');
  await shots('route-override');
  await batch('2件に適用', 2);
  const overrides = await frame();
  for (const n of [8, 9]) {
    assert.equal(issue(overrides, n).route.model, 'pinned-model');
    assert.equal(issue(overrides, n).plan.routeSource, 'issue');
    assert.notEqual(issue(defaults, n).route.agentId, issue(overrides, n).route.agentId);
    assert.notEqual(issue(defaults, n).route.accountId, issue(overrides, n).route.accountId);
  }
  await mark(8, 9);
  await choose('優先度：高');
  await batch('2件に適用', 2);
  for (const n of [8, 9]) assert.equal(issue(await frame(), n).plan.priority, 1);
  await mark(1, 4, 8, 9);
  const selected = page.getByRole('list', { name: '選択した対象と実行可否' });
  assert.match(await selected.innerText(), /認証が必要/);
  assert.match(await selected.innerText(), /利用枠の回復/);
  await shots('queue-partial');
  await batch('2件を待機列に追加', 2, 2);
  const dispatched = await frame();
  for (const n of [8, 9]) {
    assert.equal(task(dispatched, n).status, 'running');
    assert.deepEqual(task(dispatched, n).attempt.route, issue(overrides, n).route);
  }
  for (const n of [1, 4]) assert.equal(task(dispatched, n).attempt, null);

  await nav('セッション');
  await mode('dark');
  await mark(2, 8, 9);
  await button(page, '2件に適用').click();
  await shots('stop-confirm');
  const prior = intents.size;
  await button(page, 'やめる').click();
  assert.equal(intents.size, prior);
  await batch('2件に適用', 2, 1, true);
  for (const n of [8, 9]) assert.notEqual(task(await frame(), n).status, 'running');

  await nav('Issue');
  await mark(10, 11, 12, 13);
  const postCount = intents.size;
  // Preserve the browser's native same-origin request and server response.
  // Only throw away receipt #2 in the test tab, after confirming its commit.
  await page.evaluate(() => {
    const original = window.fetch;
    let ordinal = 0;
    window.fetch = async (...args) => {
      const response = await original.apply(window, args);
      if (args[1]?.method === 'POST' && new URL(response.url).pathname === '/api/v2/actions' && ++ordinal === 2) {
        window.fetch = original;
        if (response.ok && (await response.clone().json()).status === 'applied') throw TypeError('Lost response');
      }
      return response;
    };
  });
  await button(page, '4件を待機列に追加').click();
  await page.locator('[data-running=false]').waitFor({ timeout: 30000 });
  await ready.waitFor();
  assert.equal(intents.size - postCount, 2);
  assert.deepEqual(await result.locator('[data-result]').evaluateAll(nodes => nodes.map(n => n.dataset.result)),
    ['applied', 'unknown', 'stopped', 'stopped']);
  const unsent = result.locator('[data-result=stopped]');
  assert.equal(await unsent.filter({ hasText: '直前の結果を確認できないため、送信を止めました。' }).count(), 2);
  assert.doesNotMatch(await unsent.first().innerText(), /対象の状態が変わりました/);
  await shots('lost-response');
  const lost = await frame();
  for (const n of [10, 11]) assert.equal(task(lost, n).status, 'running');
  for (const n of [12, 13]) assert.equal(task(lost, n).attempt, null);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ready.waitFor();
  assert.equal(intents.size - postCount, 2, 'reload must not retry an ambiguous operation');
  assert.ok((await frame()).reviews.every(r => r.approval !== 'granted' && !r.draftPrId));
  // A 401 during a batch must purge the latest view, including partial
  // results. A fresh preview launch is the only path back to privileged data.
  await nav('Issue');
  await mark(14, 15, 16);
  let sent = 0;
  await page.route('**/api/v2/actions', async route => {
    if (route.request().method() === 'POST' && ++sent === 2) return route.fulfill({ status: 401, body: '' });
    return route.fallback();
  });
  await button(page, '3件を待機列に追加').click();
  await page.getByText(/認証が切れました/).waitFor();
  assert.equal(sent, 2);
  assert.equal(await page.locator('[data-ref], [data-result], .saved-diff, .controls, .decision-body').count(), 0);
  assert.doesNotMatch(await page.locator('body').innerText(), /一括テスト|合成の独立レビュー|fixture\/project-/);
  await shots('auth-purge');
  assert.deepEqual(problems, []);
  console.log('PASS: Inbox, review isolation, project + issue routes, priority, partial eligibility, confirmed cancel, response loss, refresh and auth purge.');
  console.log('Synthetic commands: ' + intents.size + ' unique requests, 5 CSS widths. No bulk approval, merge or real publication.');
  await context.close();
} finally {
  if (browser) await browser.close();
  await preview.close();
}
