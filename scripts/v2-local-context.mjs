// Read-only observation. Do not echo the model, digest or server responses.
import { inspectLocalContext } from '../src/v2/local-llm/discovery.ts';

const [name, digest, prompt, output] = process.argv.slice(2);
if (process.argv.length !== 6 || !/^\d+$/.test(prompt) || !/^\d+$/.test(output)
  || !Number.isSafeInteger(Number(prompt)) || !Number.isSafeInteger(Number(output)) || Number(output) < 1) {
  console.error('Usage: node scripts/v2-local-context.mjs MODEL:TAG DIGEST PROMPT_TOKENS OUTPUT_TOKENS');
  process.exitCode = 2;
} else {
  const result = await inspectLocalContext({ name, digest }, Number(prompt), Number(output));
  console.log(JSON.stringify(result));
  if (result.status !== 'fits') process.exitCode = 1;
}
