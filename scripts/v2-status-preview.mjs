import { statSync } from 'node:fs';
import { join } from 'node:path';
import { openStatusServer } from '../src/v2/runtime-status/server.ts';
import { scenario } from '../test/fixtures/runtime-status.ts';

const [option, webRoot, ...extra] = process.argv.slice(2);
const canary = extra.length === 1 && extra[0] === '--canary';
const operations = canary || extra.length === 1 && extra[0] === '--operations';
if (option !== '--web' || !webRoot || (extra.length && !operations) || !statSync(join(webRoot, 'index.html')).isFile()) {
  throw new Error('Build the trusted GUI first, then run with --web dist/runtime [--operations | --canary]');
}
const fixture = canary ? await (await import('../test/fixtures/runtime-canary.ts')).canaryScenario() : operations
  ? await (await import('../test/fixtures/runtime-controls.ts')).controlScenario(Date.now, {}, { workbench: true })
  : await scenario();
let local;
try {
  local = await openStatusServer({ display: fixture.display, scope: fixture.scope, webRoot,
    ...(operations ? { actions: fixture.actions, capabilities: fixture.capabilities } : {}) });
} catch {
  await fixture.close();
  throw new Error('Unable to start the isolated preview');
}
// Read-only mode needs a changing sample. In operation mode the operator's
// committed commands drive SSE; a synthetic timer must not invalidate choices.
const timer = operations ? undefined : setInterval(() => {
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
