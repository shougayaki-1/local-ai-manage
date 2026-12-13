import { statSync } from 'node:fs';
import { join } from 'node:path';
import { openStatusServer } from '../src/v2/runtime-status/server.ts';
import { scenario } from '../test/fixtures/runtime-status.ts';

const [option, webRoot, ...extra] = process.argv.slice(2);
if (option !== '--web' || !webRoot || extra.length || !statSync(join(webRoot, 'index.html')).isFile()) {
  throw new Error('Build the trusted GUI first, then run with --web dist/runtime');
}
const fixture = await scenario();
let local;
try {
  local = await openStatusServer({ display: fixture.display, scope: fixture.scope, webRoot });
} catch {
  await fixture.close();
  throw new Error('Unable to start the isolated preview');
}
const timer = setInterval(() => {
  try { fixture.sample(); }
  catch { void stop(1); }
}, 3000);
let stopping = false;
async function stop(exitCode = 0) {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  process.exitCode = exitCode;
  try { await local.close(); }
  finally { await fixture.close(); }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void stop(); });
// Single-use capability for the local operator. Do not store this output.
process.stdout.write(local.url + '\n');
