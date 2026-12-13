// Offline reference captures. These are isolated type samples, not screenshots
// of a target application. Updating them is a manual, reviewable source change.
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { previewDiffs } from '../../src/v2/runtime-status/actions-contract.ts';

const browser = await chromium.launch({ executablePath: process.env.RUNTIME_GUI_CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 144, height: 48 }, deviceScaleFactor: 2, locale: 'ja-JP' });
  await page.route('**/*', route => route.abort());
  const pairs = {};
  for (const [i, kind] of ['title', 'link', 'action'].entries()) {
    const lines = previewDiffs[i].body.split('\n');
    const tag = ['h2', 'a', 'button'][i];
    await page.setContent(`<!doctype html><html lang="ja"><meta charset="UTF-8"><style>
      body { margin:0; height:48px; display:grid; place-items:center; background:#f6f8ff; }
      h2,a,button { margin:0; border:0; font:600 17px/1.4 'Noto Sans CJK JP',sans-serif; color:#1d2637; }
      button { min-width:104px; padding:6px 20px; border-radius:24px; background:#1455bd; color:white; }
      a { color:#154fa3; text-decoration:underline; text-underline-offset:3px; }
    </style><${tag}></${tag}></html>`);
    pairs[kind] = {};
    for (const [n, phase] of ['before', 'after'].entries()) {
      const label = lines[4 + n].slice(1);
      await page.locator(tag).evaluate((node, text) => { node.textContent = text; }, label);
      const bytes = await page.screenshot({ type: 'png' });
      pairs[kind][phase] = { sha256: createHash('sha256').update(bytes).digest('hex'), png: bytes.toString('base64') };
    }
  }
  const file = new URL('../../src/v2/runtime-status/review-samples.ts', import.meta.url);
  await writeFile(file, '// Generated offline by test/browser/review-samples.mjs. Only static, local PNG samples.\n'
    + 'export const samples = ' + JSON.stringify(pairs, null, 2) + ' as const;\n');
} finally {
  await browser.close();
}
