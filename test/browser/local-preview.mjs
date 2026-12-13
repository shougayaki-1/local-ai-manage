// Both preview variants require the same one-time, local browser exchange.
// Keep the launch fragment out of errors, command arguments and artifacts.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

export function localPreview(operations = false, webRoot = 'dist/runtime') {
  const args = ['scripts/v2-status-preview.mjs', '--web', webRoot];
  if (operations) args.push('--operations');
  const preview = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
  const lines = createInterface({ input: preview.stdout });
  async function launchUrl() {
    let timeout;
    try {
      const first = await Promise.race([
        once(lines, 'line'), once(preview, 'exit').then(() => { throw Error('Synthetic preview stopped before bootstrap'); }),
        new Promise((_, reject) => { timeout = setTimeout(() => reject(Error('Preview launch timed out')), 30000); }),
      ]);
      let url;
      try { url = new URL(first[0]); } catch { throw Error('Invalid loopback URL'); }
      if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:' || !url.hash || !url.port || url.search || url.username || url.password)
        throw Error('Expected a loopback-only, one-use preview');
      return url;
    } finally { clearTimeout(timeout); }
  }
  async function close() {
    lines.close();
    if (preview.exitCode === null && preview.signalCode === null) {
      const exit = once(preview, 'exit');
      preview.kill();
      const [code] = await exit;
      assert.equal(code, 0, 'Synthetic fixture must close cleanly');
    }
  }
  return { launchUrl, close };
}
