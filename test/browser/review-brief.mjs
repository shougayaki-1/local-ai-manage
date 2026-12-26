// Offline acceptance for the actual operations app. Every command targets the
// disposable synthetic controller. Never log its single-use URL or headers.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { controlScenario } from '../fixtures/runtime-controls.ts';
import { openStatusServer } from '../../src/v2/runtime-status/server.ts';
import { previewDiffs } from '../../src/v2/runtime-status/actions-contract.ts';

const output = process.env.RUNTIME_GUI_SCREENSHOTS;
if (output) await mkdir(output, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.RUNTIME_GUI_CHROMIUM });
const ready = (p, revision) => p.locator('[data-feed=live][data-operation=ready]'
  + (revision ? '[data-revision="' + revision + '"]' : '')).waitFor();
const panel = p => p.getByRole('region', { name: '判断材料と操作', exact: true });
const button = (p, name) => p.getByRole('button', { name, exact: true });
const row = (p, title) => p.locator('.decision-open').filter({ hasText: title });
const current = '保存ボタンの文言';

async function open(p, title) {
  const item = row(p, title);
  if ((await item.getAttribute('aria-pressed') ?? await item.getAttribute('aria-expanded')) !== 'true') await item.click();
  await panel(p).waitFor();
}

async function launch(f, capabilities) {
  const server = await openStatusServer({ webRoot: 'dist/runtime', intervalMs: 350, display: f.display, scope: f.scope,
    ...capabilities && { actions: f.actions, capabilities } });
  const context = await browser.newContext({ locale: 'ja-JP', reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });
  const problems = [], commands = [], assets = [];
  const page = await context.newPage();
  page.setDefaultTimeout(12_000);
  page.on('pageerror', () => problems.push('page error'));
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== server.origin || url.search || !['GET', 'POST'].includes(request.method())) {
      problems.push('non-local resource'); return route.abort();
    }
    if (url.pathname.startsWith('/assets/')) assets.push(url.pathname);
    if (url.pathname === '/api/v2/actions' && request.method() === 'POST') {
      const data = request.postDataJSON();
      if (Object.keys(data).sort().join() !== 'cursor,optionId,requestId' || commands.includes(data.requestId))
        problems.push('invalid command');
      commands.push(data.requestId);
    }
    return route.continue();
  });
  try { await page.goto(server.url, { waitUntil: 'domcontentloaded' }); }
  catch { throw Error('Unable to open local synthetic preview'); }
  if (capabilities) await ready(page);
  else await page.locator('[data-feed=live]').waitFor();
  return { page, commands, assets, server, context, async close() {
    await context.close(); await server.close(); assert.deepEqual(problems, []);
  } };
}

async function capture(p, name) {
  await p.evaluate(async () => {
    await document.fonts.ready;
    await new Promise(ok => requestAnimationFrame(() => requestAnimationFrame(ok)));
  });
  assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  if (output) await p.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
}

async function act(p, name) {
  const reply = p.waitForResponse(r => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v2/actions');
  await button(panel(p), name).click();
  const response = await reply;
  const result = await response.json();
  assert.equal(result.status, 'applied');
  const revision = result.cursor.split(':')[1];
  await ready(p, revision);
  return revision;
}

async function reviewFiles(f, revoke) {
  const control = await launch(f, f.capabilities);
  const { page, commands, server } = control;
  const dialog = page.getByRole('dialog');
  const group = dialog.getByRole('group', { name: 'ファイル別の変更', exact: true });
  const before = f.metrics();
  const snapshot = f.display.read(f.scope);
  const select = async title => {
    await page.locator('.work-description').filter({ has: page.getByText(title, { exact: true }) }).click();
    await dialog.locator('.review-brief').waitFor();
  };
  const close = async () => {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
  };
  try {
    await page.getByRole('navigation').getByRole('button', { name: /^レビュー(?: |$)/ }).click();
    await page.getByRole('heading', { name: 'レビュー', level: 1, exact: true }).waitFor();
    if (revoke) {
      await select(current);
      await group.waitFor();
      server.revoke();
      await page.getByText(/認証が切れました/).waitFor();
      assert.equal(await page.locator('[aria-label="ファイル別の変更"],.saved-diff').count(), 0);
      assert.equal(commands.length, 0);
      return;
    }
    for (const [title, name, index, verdict, approval] of [
      [current, 'action.txt', 2, '合格（指定文言「保存」）', '承認待ち'],
      ['リンクの文言', 'link.txt', 1, '失敗（指定文言「戻る」）', '未計測'],
    ]) {
      await select(title);
      await group.waitFor();
      const diff = previewDiffs[index];
      assert.deepEqual(await group.locator('code:visible').allTextContents(),
        [name, ...diff.body.split('\n').slice(4, 6).map(line => line.slice(1))]);
      const text = await group.innerText();
      assert.ok(text.includes('copy-check · ' + verdict));
      assert.ok(text.includes('この差分の承認 · ' + approval));
      assert.equal(await group.locator('a, img, input, button').count(), 0);
      const summary = group.locator('summary');
      await summary.focus();
      await summary.press('Enter');
      await group.locator('details[open]').waitFor();
      const observed = await page.locator('[data-observed-at]').getAttribute('data-observed-at');
      await page.waitForFunction(at => Number(document.querySelector('[data-observed-at]').dataset.observedAt) > Number(at), observed);
      assert.ok(await summary.evaluate(el => el === document.activeElement));
      assert.deepEqual(await group.locator('details[open]').evaluate(el =>
        Array.from(el.querySelectorAll('code'), code => code.textContent)), [diff.base, diff.head, diff.digest]);
      if (index === 2) {
        for (const width of [1440, 320]) {
          await page.setViewportSize({ width, height: width === 320 ? 640 : 900 });
          await group.scrollIntoViewIfNeeded();
          await capture(page, 'review-file-' + width);
          assert.ok(await group.evaluate(e => e.scrollWidth <= e.clientWidth + 1));
        }
        await page.setViewportSize({ width: 1440, height: 900 });
      }
      assert.equal(await dialog.locator('.saved-diff').textContent(), diff.body);
      assert.ok(await dialog.locator('.saved-diff').isHidden());
      if (index === 2) {
        assert.equal(await dialog.getByRole('checkbox').isChecked(), false);
        assert.ok(await button(dialog, 'この差分を承認').isDisabled());
      } else assert.equal(await dialog.getByRole('checkbox').count(), 0);
      await close();
    }
    await select('見出しの修正');
    await dialog.locator('.review-brief[data-status=not_generated]').waitFor();
    assert.equal(await group.count(), 0);
    await close();
    await select(current);
    await group.waitFor();
    const target = snapshot.reviews.find(r => r.diff?.digest === previewDiffs[2].digest);
    await page.clock.setFixedTime(new Date(target.independent.validUntil));
    await close();
    await select(current);
    await dialog.locator('.review-brief[data-status=stale]').waitFor();
    assert.equal(await group.count(), 0);
    assert.equal(await dialog.getByRole('checkbox').count(), 0);
    assert.equal(commands.length, 0);
    assert.deepEqual(f.metrics(), before);
    assert.equal(f.display.read(f.scope).cursor, snapshot.cursor);
  } finally { await control.close(); }
}

async function main(f) {
  const control = await launch(f, f.capabilities);
  const { page, context, commands, server } = control;
  const before = f.metrics();
  const body = panel(page);
  const check = body.getByRole('checkbox');
  const inspect = body.locator('.review-evidence summary');
  try {
    const primary = body.locator('.review-brief[data-status=verified]');
    const summary = await primary.innerText();
    for (const term of ['「決定」から「保存」', '合成例', 'AIは未接続', '影響とリスク', '試験で確認', '独立レビュー',
      '未確認の点', '確認できれば承認', '保留']) assert.ok(summary.includes(term), term);
    assert.ok(await body.locator('.saved-diff').isHidden());
    const images = primary.locator('img');
    assert.equal(await images.count(), 2);
    for (const image of await images.all()) {
      await image.evaluate(node => node.decode());
      assert.ok(await image.evaluate(node => node.naturalWidth === 288 && node.naturalHeight === 96
        && node.src.startsWith('data:image/png;base64,') && !!node.alt));
    }
    await capture(page, 'review-dashboard');
    await inspect.focus(); await page.keyboard.press('Enter');
    assert.ok(await body.locator('.saved-diff').isVisible());
    assert.equal(await body.locator('.saved-diff').textContent(), previewDiffs[2].body);
    assert.ok(await body.locator('.brief-flow').isVisible());
    assert.match(await body.innerText(), /検証ID/);
    await capture(page, 'review-code');
    await page.keyboard.press('Space');
    assert.ok(await body.locator('.saved-diff').isHidden());

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => scrollTo(0, 0));
    await capture(page, 'review-phone');
    await check.focus(); await page.keyboard.press('Space'); await page.keyboard.press('Tab');
    const approve = button(body, 'この差分を承認');
    assert.ok(await approve.evaluate(b => document.activeElement === b && b.getBoundingClientRect().bottom <= innerHeight));
    await capture(page, 'review-phone-controls');
    assert.equal(commands.length, 0);

    // The same live session in a second tab changes the decision. The old
    // viewer must discard local consent even if its main panel moves.
    const peer = await context.newPage();
    await peer.goto(server.origin + '/', { waitUntil: 'domcontentloaded' }); await ready(peer);
    const revision = await act(peer, '保留');
    await ready(page, revision);
    await open(page, current);
    assert.equal(await check.count(), 0);
    await peer.close();
    await page.reload({ waitUntil: 'domcontentloaded' }); await ready(page); await open(page, current);
    await button(body, '保留を解除').scrollIntoViewIfNeeded();
    await capture(page, 'review-held');
    await act(page, '保留を解除');
    await open(page, current);
    assert.equal(await check.isChecked(), false);
    assert.equal(await approve.isDisabled(), true);

    // Throw away only the browser's response after recording the real commit.
    await page.evaluate(() => {
      const fetchLocal = window.fetch;
      window.fetch = async (...args) => {
        const result = await fetchLocal.apply(window, args);
        if (args[1]?.method === 'POST' && new URL(result.url).pathname === '/api/v2/actions') {
          window.fetch = fetchLocal;
          if (result.ok && (await result.clone().json()).status === 'applied') throw Error('response lost');
        }
        return result;
      };
    });
    await act(page, '修正を依頼');
    await page.getByText(/保存結果を確認できません/).waitFor();
    await page.reload({ waitUntil: 'domcontentloaded' }); await ready(page); await open(page, current);
    assert.equal(commands.length, 3);
    assert.deepEqual(f.metrics(), before);
    await button(body, '修正依頼を取り下げる').scrollIntoViewIfNeeded();
    await capture(page, 'review-request');
    await act(page, '修正依頼を取り下げる');
    await open(page, current);
    assert.equal(await check.isChecked(), false);

    await page.setViewportSize({ width: 1440, height: 900 });
    await button(page, 'テーマを切り替える').click();
    await page.getByRole('menuitem', { name: 'ダーク', exact: true }).click();
    await open(page, 'リンクの文言');
    assert.match(await primary.innerText(), /戻るる/);
    assert.equal(await check.count(), 0);
    await page.evaluate(() => scrollTo(0, 0));
    await capture(page, 'review-failed-dark');
    await act(page, '修正を依頼');
    assert.deepEqual(f.metrics(), before);
    await open(page, '見出しの修正');
    assert.match(await body.innerText(), /解説は未生成/);
    assert.equal(await body.locator('img').count(), 0);
    assert.ok(f.display.read(f.scope).reviews.every(r => r.approval !== 'granted' && !r.draftPrId));
    assert.equal(commands.length, 5);
    await open(page, current);
    server.revoke();
    await page.getByText(/認証が切れました/).waitFor();
    assert.equal(await page.locator('.review-brief,.saved-diff,.brief-flow').count(), 0);
  } finally { await control.close(); }
}

try {
  const f = await controlScenario(Date.now, {}, { workbench: true });
  try {
    await reviewFiles(f, true);
    await reviewFiles(f, false);
    await main(f);
    for (const capabilities of [undefined, ['pause']]) {
      const limited = await launch(f, capabilities);
      try {
        const s = await limited.page.evaluate(async () => (await fetch('/api/v2/snapshot')).json());
        assert.ok(s.reviews.every(r => !r.brief && r.disposition === undefined));
        assert.ok(!limited.assets.some(path => /review-samples-|brief-articles-/.test(path)));
        assert.equal(await limited.page.locator('.review-brief').count(), 0);
      } finally { await limited.close(); }
    }
  } finally { await f.close(); }
  const missing = await controlScenario(Date.now, { uncheckedBrief: true }, { workbench: true });
  try {
    const sample = await launch(missing, missing.capabilities);
    try {
      const { page } = sample;
      assert.match(await panel(page).innerText(), /解説は未検証/);
      assert.doesNotMatch(await panel(page).innerText(), /AIの提案/);
      assert.equal(await panel(page).locator('img').count(), 0);
      await capture(page, 'review-unverified');
    } finally { await sample.close(); }
  } finally { await missing.close(); }
  console.log('PASS: current synthetic explanations, images, optional code, phone keyboard, peer SSE, holds, lost revision request, revoke and read-only.');
} finally { await browser.close(); }
