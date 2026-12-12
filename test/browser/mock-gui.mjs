import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';

const url = new URL(process.env.MOCK_GUI_URL ?? 'http://127.0.0.1:43116/');
assert.equal(url.hostname, '127.0.0.1', 'Use a loopback Vite mock server');
const screenshotDir = process.env.MOCK_GUI_SCREENSHOTS;
if (screenshotDir) await mkdir(screenshotDir, { recursive: true });

const browser = await chromium.launch({ executablePath: process.env.MOCK_GUI_CHROMIUM });
const pages = {
  ダッシュボード: ['dashboard', 'region', '実行中のセッション'],
  プロジェクト: ['projects', 'table', 'プロジェクト一覧'],
  Issue: ['issues', 'table', 'Issue一覧'],
  セッション: ['sessions', 'region', 'セッション一覧'],
  エージェント: ['agents', 'region', 'エージェント一覧'],
  レビュー: ['reviews', 'table', 'レビュー一覧'],
  設定: ['settings', 'button', '保存'],
};
const unexpected = [];
try {
  for (const width of [1440, 1920, 2560, 1024, 390]) {
    const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 }, reducedMotion: 'reduce' });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.on('pageerror', error => unexpected.push(error.message));
    page.on('console', message => { if (message.type() === 'error') unexpected.push(message.text()); });
    await page.route('**/*', async route => {
      const request = route.request();
      const target = new URL(request.url());
      if (target.origin === url.origin && request.method() === 'GET' && !target.pathname.startsWith('/api/')) {
        await route.continue();
      } else {
        unexpected.push(`${request.method()} ${target.origin}${target.pathname}`);
        await route.abort();
      }
    });

    async function navigate(label) {
      if (width === 390) await page.getByRole('button', { name: 'ナビゲーションを開く' }).click();
      await page.getByRole('navigation').getByRole('button', { name: new RegExp(`^${label}(?: |$)`) }).click();
      await page.getByRole('heading', { name: label, exact: true, level: 1 }).waitFor();
      const [, role, name] = pages[label];
      await page.getByRole(role, { name, exact: true }).waitFor();
    }

    async function theme(label, value) {
      await page.getByRole('button', { name: 'テーマを切り替える' }).click();
      await page.getByRole('menuitem', { name: label }).click();
      await page.locator(`html[data-${value}]`).waitFor({ state: 'attached' });
    }

    async function screenshot(file, fullPage = false) {
      if (screenshotDir && width !== 1024) await page.screenshot({ path: join(screenshotDir, file), animations: 'disabled', fullPage });
    }

    async function layout() {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      const main = await page.getByRole('main').boundingBox();
      assert.ok(main && main.width > width - 300, 'Main fills the available width');
      const heading = await page.getByRole('heading', { level: 1 }).boundingBox();
      assert.ok(heading && heading.width > main.width - 100, 'Page content fills the main region');
    }

    await page.goto(url.href);
    await page.getByRole('heading', { name: 'ダッシュボード', level: 1 }).waitFor();
    for (const [label, value] of [['ライト', 'light'], ['ダーク', 'dark']]) {
      await theme(label, value);
      await navigate('ダッシュボード');
      const running = await page.getByRole('region', { name: '実行中のセッション' }).boundingBox();
      const quota = await page.getByRole('region', { name: 'アカウントと利用枠' }).boundingBox();
      assert.ok(running && quota);
      if (width < 1200) assert.ok(quota.y >= running.y + running.height);
      else assert.ok(quota.x >= running.x + running.width && Math.abs(quota.y - running.y) < 2);
      const bars = page.getByRole('region', { name: 'アカウントと利用枠' }).getByRole('progressbar');
      assert.equal(await bars.count(), 1);
      assert.equal(await bars.getAttribute('aria-valuenow'), '84');
      await page.evaluate(() => document.fonts.ready);
      assert.ok(await page.evaluate(() => [
        ['Google Sans Flex Variable', 'Dashboard'],
        ['Noto Sans JP Variable', '設定'],
        ['Material Symbols Rounded', 'dashboard'],
      ].every(([family, glyphs]) => document.fonts.check('16px "' + family + '"', glyphs) &&
        [...document.fonts].some(face => face.family.replaceAll('"', '') === family && face.status === 'loaded'))));
      const warningContrast = await page.getByRole('table', { name: '対応が必要なIssue' })
        .getByText('承認待ち', { exact: true }).evaluate(label => {
          const luminance = css => {
            const channels = css.match(/[\d.]+/g).slice(0, 3).map(channel => {
              const v = Number(channel) / 255;
              return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
          };
          const values = [luminance(getComputedStyle(label).color), luminance(getComputedStyle(label.parentElement).backgroundColor)];
          return (Math.max(...values) + 0.05) / (Math.min(...values) + 0.05);
        });
      assert.ok(warningContrast >= 4.5, `Warning status contrast: ${warningContrast}`);
      for (const screen of Object.keys(pages)) {
        if (screen !== 'ダッシュボード') await navigate(screen);
        await layout();
        if (screen === 'セッション' && width >= 1440) {
          const list = await page.getByRole('region', { name: 'セッション一覧' }).boundingBox();
          const chat = await page.getByRole('region', { name: '会話' }).boundingBox();
          const runtime = await page.getByRole('region', { name: '実行情報' }).boundingBox();
          assert.ok(list && chat && runtime);
          assert.equal(new Set([list.y, chat.y, runtime.y]).size, 1, 'Three panes are side by side');
        }
        await screenshot(`${pages[screen][0]}-${width}-${value}.png`, true);
        if (screen === 'Issue') {
          const issue = page.getByRole('button', { name: /^#16 / });
          await issue.focus();
          await page.keyboard.press('Enter');
          await page.getByRole('dialog').waitFor();
          if (width === 390 && value === 'dark') await screenshot('issue-detail-390-dark.png');
          await page.keyboard.press('Escape');
          await page.getByRole('dialog').waitFor({ state: 'hidden' });
          assert.equal(await issue.evaluate(element => element === document.activeElement), true);
        }
      }
    }

    await page.emulateMedia({ colorScheme: 'dark' });
    await theme('システムに合わせる', 'dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await page.locator('html[data-light]').waitFor({ state: 'attached' });

    if (width === 1440) {
      const dialog = page.getByRole('dialog');
      const close = () => dialog.getByRole('button', { name: '閉じる' }).click();
      await navigate('ダッシュボード');
      await page.getByRole('button', { name: 'sess_01JFX9K2M4CODEX16' }).click();
      const runtime = page.getByRole('region', { name: '実行情報' });
      const conversation = page.getByRole('region', { name: '会話' });
      await runtime.getByRole('heading', { name: 'sess_01JFX9K2M4CODEX16' }).waitFor();
      await page.getByRole('button', { name: 'サイドバーを閉じる' }).click();
      await page.getByRole('navigation').getByRole('button', { name: /^セッション/ }).waitFor();
      await page.getByRole('button', { name: 'ナビゲーションを開く' }).click();
      await page.getByText('同時実行', { exact: true }).first().waitFor();
      await navigate('プロジェクト');
      await page.getByRole('button', { name: 'demo/study-ai' }).click();
      await dialog.getByRole('button', { name: '登録内容を検証' }).click();
      await dialog.getByRole('alert').waitFor();
      await dialog.getByRole('button', { name: '新規実行を再開' }).click();
      await close();

      await navigate('Issue');
      await page.getByRole('textbox', { name: 'Issueを検索' }).fill('nothing-matches');
      await page.getByText('該当する項目はありません').waitFor();
      await page.getByRole('textbox', { name: 'Issueを検索' }).fill('#12');
      await page.getByRole('combobox', { name: '状態' }).click();
      await page.getByRole('option', { name: '完了', exact: true }).click();
      await page.getByText('該当する項目はありません').waitFor();
      await page.getByRole('combobox', { name: '状態' }).click();
      await page.getByRole('option', { name: 'すべて' }).click();
      await page.getByRole('button', { name: /^#12 / }).click();
      await dialog.getByRole('combobox', { name: '担当エージェント' }).click();
      assert.equal(await page.getByRole('option', { name: 'Claude Code' }).getAttribute('aria-disabled'), 'true');
      await page.getByRole('option', { name: 'Codex', exact: true }).click();
      await dialog.getByRole('button', { name: '割り当て' }).click();
      await dialog.getByRole('button', { name: '待機列に追加' }).click();
      await dialog.getByText('待機中', { exact: true }).waitFor();
      await close();

      await page.getByRole('button', { name: '全体を一時停止' }).click();
      await navigate('セッション');
      const session = page.getByRole('button', { name: 'sess_01JFX9K2M4CODEX16' });
      await session.click();
      await runtime.getByText('実行中', { exact: true }).waitFor();
      await conversation.getByRole('textbox', { name: '追加の指示' }).fill('デモ用の確認です');
      await conversation.getByRole('button', { name: '送信' }).click();
      await conversation.getByText('デモ用の確認です').waitFor();
      await runtime.getByRole('button', { name: '一時停止', exact: true }).click();
      assert.equal(await runtime.getByRole('button', { name: '同じセッションを再開' }).isDisabled(), true);
      await page.getByRole('button', { name: '全体を再開' }).click();
      await session.click();
      await runtime.getByRole('button', { name: '同じセッションを再開' }).click();
      await runtime.getByRole('button', { name: '中止', exact: true }).click();
      await page.getByRole('dialog', { name: 'セッションを中止しますか？' }).getByRole('button', { name: '中止する' }).click();
      await runtime.getByText('失敗', { exact: true }).waitFor();

      await navigate('レビュー');
      await page.getByRole('button', { name: /^#88 / }).click();
      assert.equal(await dialog.getByRole('button', { name: '承認', exact: true }).isDisabled(), true);
      await dialog.getByRole('button', { name: '再検証' }).click();
      await dialog.getByText('デモの検証結果を再表示しました。').waitFor();
      await dialog.getByRole('button', { name: '却下', exact: true }).click();
      await dialog.getByText('却下', { exact: true }).waitFor();
      await close();
      await page.getByRole('button', { name: /^#91 / }).click();
      const approve = dialog.getByRole('button', { name: '承認', exact: true });
      assert.equal(await approve.isDisabled(), true);
      await dialog.getByRole('checkbox', { name: '認証' }).check();
      assert.equal(await approve.isDisabled(), true);
      await dialog.getByRole('checkbox', { name: '手動E2E' }).check();
      const diff = dialog.locator('pre').first();
      assert.ok((await diff.textContent()).split('\n').length > 2, 'Unified diff uses real line breaks');
      const reviewRect = await dialog.boundingBox();
      assert.ok(reviewRect && reviewRect.width > width * 0.85);
      if (screenshotDir) {
        await page.getByText('レビューを却下しました', { exact: true }).waitFor({ state: 'hidden' });
        await dialog.getByRole('heading', { name: '変更差分' }).scrollIntoViewIfNeeded();
        await screenshot('review-detail-1440-light.png');
      }
      await approve.click();
      await dialog.getByText('承認済み', { exact: true }).waitFor();
      await close();

      await navigate('エージェント');
      await page.getByRole('button', { name: '状態を更新' }).click();
      await page.getByText('読み込み中…', { exact: true }).waitFor();
      await page.getByText('デモの表示を更新', { exact: false }).waitFor();
      await navigate('設定');
      await page.getByRole('combobox', { name: '全体の同時実行上限' }).click();
      await page.getByRole('option', { name: '3件' }).click();
      await page.getByRole('button', { name: '保存', exact: true }).click();
      await page.getByText('1 / 3件', { exact: true }).waitFor();
      await page.getByRole('switch', { name: 'デモを未接続にする' }).click();
      await page.getByText('デモの接続が切れています。', { exact: false }).waitFor();
      await navigate('エージェント');
      assert.equal(await page.getByRole('button', { name: '状態を更新' }).isDisabled(), true);
      assert.ok(await page.getByText('古い情報', { exact: true }).count());
    }
    console.log(`${width}px: 7 screens, keyboard detail, no page overflow, Light/Dark/System`);
    await context.close();
  }
  assert.deepEqual(unexpected, []);
  console.log('PASS: mock interactions and local GET-only requests');
} finally {
  await browser.close();
}
