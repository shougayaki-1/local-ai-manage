// End-to-end, loopback only. The synthetic preview is a child process. Its
// one-use URL is never written to the report or passed in command arguments.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { localPreview } from './local-preview.mjs';
import { chromium } from 'playwright';

const output = process.env.RUNTIME_GUI_SCREENSHOTS;
if (output) await mkdir(output, { recursive: true });
const preview = localPreview();
const problems = new Set();
const sections = [
  ['dashboard', 'ダッシュボード'], ['projects', 'プロジェクト'], ['issues', 'Issue'], ['sessions', 'セッション'],
  ['agents', 'エージェント'], ['reviews', 'レビュー'], ['settings', '設定'],
];
let browser;
try {
  const entry = await preview.launchUrl();
  browser = await chromium.launch({ executablePath: process.env.RUNTIME_GUI_CHROMIUM });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', locale: 'ja-JP' });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  page.on('pageerror', () => problems.add('pageerror'));
  let injectedStatus = 0, exchanges = 0;
  page.on('console', message => {
    if (message.type() === 'error' && !(injectedStatus && message.text().includes(String(injectedStatus)))) {
      problems.add('console error');
    }
  });
  await context.route('**/*', route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== entry.origin || url.search || url.username || url.password) {
      problems.add('foreign origin or query data'); return route.abort();
    }
    if (url.pathname === '/api/v2/actions') { problems.add('controls in read-only mode'); return route.abort(); }
    if (req.method() === 'POST' && url.pathname === '/api/v2/bootstrap' && exchanges === 0) exchanges++;
    else if (req.method() !== 'GET') { problems.add('unexpected write request in read-only mode'); return route.abort(); }
    return route.continue();
  });
  try { await page.goto(entry.href, { waitUntil: 'domcontentloaded' }); }
  catch { throw Error('Local bootstrap could not be opened'); }
  await page.locator('[data-feed="live"]').waitFor();
  assert.equal(page.url() === entry.origin + '/', true, 'Fragment is removed by bootstrap');
  assert.equal(exchanges, 1, 'Only the isolated start page may POST once');
  const revision = async () => Number(await page.locator('[data-revision]').getAttribute('data-revision'));
  const observedAt = async () => Number(await page.locator('[data-observed-at]').getAttribute('data-observed-at'));
  const first = await revision();
  const firstObserved = await observedAt();
  await page.waitForFunction(previous => Number(document.querySelector('[data-observed-at]')?.dataset.observedAt) > previous, firstObserved);
  await page.waitForFunction(previous => Number(document.querySelector('[data-revision]')?.dataset.revision) > previous, first);
  assert.ok(await revision() > first, 'A committed synthetic Scheduler observation must reach the page');
  assert.ok(await observedAt() > firstObserved);
  await page.getByRole('region', { name: '実行中のタスク' }).waitFor();
  await page.getByRole('region', { name: '利用枠', exact: true }).waitFor();
  const modes = { light: 'ライト', dark: 'ダーク', system: 'システムに合わせる' };
  async function mode(target) {
    await page.getByRole('button', { name: 'テーマを切り替える' }).click();
    await page.getByRole('menuitem', { name: modes[target] }).click();
    if (target !== 'system') await page.locator('html[data-' + target + ']').waitFor({ state: 'attached' });
  }
  async function open(label, width) {
    if (width < 900) await page.getByRole('button', { name: 'ナビゲーションを開く' }).click();
    await page.getByRole('navigation').getByRole('button', { name: new RegExp('^' + label + '(?: |$)') }).click();
    await page.getByRole('heading', { level: 1, name: label, exact: true }).waitFor();
    await page.evaluate(async () => { await document.fonts.ready; });
  }
  async function fits() {
    const result = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - innerWidth,
      unnamed: [...document.querySelectorAll('button:not([aria-label])')].filter(b => !b.textContent.trim()).length,
      headings: document.querySelectorAll('main h1').length,
      fixture: !!document.body.textContent.includes('この画面でのみ反映'),
      external: [...document.querySelectorAll('img,link[href],script[src]')].some(e => new URL(e.src || e.href, location.href).origin !== location.origin),
    }));
    assert.ok(result.overflow <= 1 && !result.unnamed && result.headings === 1 && !result.fixture && !result.external, JSON.stringify(result));
  }
  async function chipContrast() {
    const min = await page.locator('main .MuiChip-root').evaluateAll(chips => {
      const luminance = color => {
        const [r, g, b] = color.match(/[\d.]+/g).slice(0, 3).map(channel => {
          const x = Number(channel) / 255;
          return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
        });
        return r * 0.2126 + g * 0.7152 + b * 0.0722;
      };
      return Math.min(...chips.map(node => {
        const { color, backgroundColor } = getComputedStyle(node);
        const fg = luminance(color), bg = luminance(backgroundColor);
        return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      }));
    });
    assert.ok(Number.isFinite(min) && min >= 4.5, 'Status text contrast must be at least 4.5:1');
  }
  async function capture(name) {
    if (output) await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
  }
  await open('Issue', 1440);
  assert.ok(await page.evaluate(() => [
    ['Google Sans Flex Variable', 'Local AI Manage'],
    ['Noto Sans JP Variable', '設定'],
    ['Material Symbols Rounded', 'dashboard'],
  ].every(([family, text]) => document.fonts.check('16px "' + family + '"', text) &&
      [...document.fonts].some(face => face.family.replaceAll('"', '') === family && face.status === 'loaded'))),
  'Local fonts and icon glyphs must load');
  for (const title of ['共有枠で実行中', '共有枠の空き待ち', 'レビュー待ち', '独立枠で実行中', '再認証待ち', '終了の照合待ち', '一時停止中']) {
    await page.getByRole('region', { name: 'Issue一覧' }).locator('small').filter({ hasText: title }).first().waitFor();
  }
  const search = page.getByRole('searchbox', { name: 'Issueを検索' });
  await search.fill('独立枠で実行中');
  assert.equal(await page.getByRole('region', { name: 'Issue一覧' }).getByRole('button').count(), 1);
  await search.clear();
  await open('セッション', 1440);
  const sessions = page.getByRole('region', { name: 'セッション一覧' }).getByRole('button');
  assert.ok(await sessions.count() >= 2);
  await sessions.first().click();
  await page.getByRole('dialog').getByText('Attempt ID', { exact: true }).waitFor();
  await page.getByRole('dialog').getByText('Session ID', { exact: true }).waitFor();
  const history = page.getByRole('dialog').getByRole('region', { name: '今回の実行履歴' });
  const kinds = history.getByRole('combobox', { name: '履歴の種類' });
  await history.getByText('#1 セッション記録', { exact: true }).waitFor();
  await history.scrollIntoViewIfNeeded();
  await capture('session-history');
  await kinds.selectOption('progress');
  assert.equal(await history.getByRole('listitem').count(), 1);
  await history.getByText('#2 進捗報告', { exact: true }).waitFor();
  await kinds.selectOption('quota');
  await history.getByText('表示範囲に該当する記録はありません。').waitFor();
  await kinds.selectOption('');
  assert.ok(await history.getByRole('listitem').count() >= 2);
  const inspect = page.getByRole('button', { name: '実行記録の詳細を見る' });
  const report = page.getByRole('region', { name: '実行記録の詳細' });
  const selectReport = report.getByRole('combobox', { name: '詳細の種類' });
  await inspect.click();
  await report.getByText('進捗を記録しました。本文は省略しています。').waitFor();
  await report.getByText(/会話本文.*検証ログは未取得/).waitFor();
  await report.scrollIntoViewIfNeeded();
  await capture('session-report');
  assert.doesNotMatch(await report.innerText(), /private-session|messageRef|not-for-display|nativeId|diagnosticRef/);
  await selectReport.selectOption('progress');
  const reportRevision = await revision();
  await page.waitForFunction(old => Number(document.querySelector('[data-revision]')?.dataset.revision) > old, reportRevision);
  await report.getByText('2件中 1件を表示').waitFor();
  assert.equal(await selectReport.inputValue(), 'progress');
  await page.setViewportSize({ width: 320, height: 568 });
  await report.scrollIntoViewIfNeeded();
  assert.ok(await report.evaluate(e => e.scrollWidth <= e.clientWidth + 1));
  await capture('session-report-320');
  await selectReport.selectOption('quota');
  await report.getByText('表示範囲にこの種類の記録はありません。').waitFor();
  await page.getByRole('button', { name: '実行履歴の概要に戻る' }).click();
  await history.waitFor();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  for (const width of [1440, 390, 844, 320, 1024]) {
    await page.setViewportSize({ width, height: width === 844 ? 390 : width > 600 ? 900 : width === 320 ? 568 : 844 });
    for (const scheme of ['light', 'dark']) {
      await mode(scheme);
      for (const [key, label] of sections) {
        await open(label, width); await fits();
        if (key === 'dashboard' || key === 'agents') await chipContrast();
        if (width === 1440 || width === 390) await capture([key, width, scheme].join('-'));
      }
      await open('プロジェクト', width);
      const row = page.getByRole('region', { name: 'プロジェクト一覧' }).getByRole('button').first();
      await row.focus(); await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog');
      await dialog.getByText('Project ID', { exact: true }).waitFor();
      await dialog.getByText('起動許可済み（占有中）', { exact: true }).waitFor();
      await page.keyboard.press('Escape'); await dialog.waitFor({ state: 'hidden' });
      assert.ok(await row.evaluate(node => node === document.activeElement), 'Escape restores keyboard focus');
      await open('ダッシュボード', width);
      await page.getByRole('region', { name: '利用枠', exact: true }).getByRole('button').first().click();
      await dialog.getByText('Pool ID', { exact: true }).waitFor();
      await dialog.getByRole('button', { name: '閉じる', exact: true }).click();
    }
    if (width === 390) {
      const menu = page.getByRole('button', { name: 'ナビゲーションを開く' });
      const item = page.getByRole('navigation').getByRole('button', { name: /^セッション/ });
      await menu.focus(); await page.keyboard.press('Enter');
      await item.focus(); await page.keyboard.press('Enter');
      await page.waitForFunction(() => document.activeElement.tagName === 'H1');
      assert.equal(await page.getByRole('tooltip').count(), 0);
      await menu.focus(); await page.keyboard.press('Enter');
      await item.focus(); await page.keyboard.press('Escape');
      await page.getByRole('navigation').waitFor({ state: 'hidden' });
      assert.ok(await menu.evaluate(button => document.activeElement === button));
    }
    await page.emulateMedia({ colorScheme: 'light' });
    await mode('system');
    await page.locator('html[data-light]').waitFor({ state: 'attached' });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.locator('html[data-dark]').waitFor({ state: 'attached' });
    console.log(width + 'px: seven runtime screens, light/dark/system, keyboard navigation, focus restoration, no page overflow.');
  }
  const previous = await revision();
  await page.getByRole('button', { name: '最新の状態を取得' }).click();
  await page.locator('[data-feed="live"]').waitFor();
  assert.ok(await revision() >= previous, 'Manual refresh cannot cause rollback');
  // Interrupt one authenticated lookup, then resume the real loopback GET
  // and event stream. Never return replacement data from a test double.
  injectedStatus = 503;
  await page.route('**/api/v2/history/snapshot', route => route.fulfill({ status: 503, body: '' }), { times: 1 });
  await page.getByRole('button', { name: '最新の状態を取得' }).click();
  await page.locator('[data-feed="offline"]').getByText(/最後に確認できた情報/).waitFor();
  const floor = await revision();
  await page.locator('[data-feed="live"]').waitFor();
  assert.ok(await revision() >= floor, 'Recovered feed must not rewind');
  // A synthetic failed re-authorization must clear the current view, not
  // silently substitute the #38 fixture or redisplay the last privileged data.
  injectedStatus = 401;
  await page.route('**/api/v2/history/snapshot', route => route.fulfill({ status: 401, body: '' }));
  await page.getByRole('button', { name: '最新の状態を取得' }).click();
  await page.getByText(/認証が切れました/).waitFor();
  assert.equal(await page.locator('[data-revision]').count(), 0);
  assert.equal(await page.getByRole('navigation').count(), 0);
  await context.close();
  assert.deepEqual([...problems], []);
  console.log('PASS: local authenticated launch, live snapshot and SSE, no fixture fallback or external requests.');
} finally {
  if (browser) await browser.close();
  await preview.close();
}
