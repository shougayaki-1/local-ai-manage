import { get, type IncomingMessage } from 'node:http';
import { matchOllamaPin, pinProblem, type OllamaMatch, type OllamaPin } from './catalog.ts';

import { runnerContext } from './runner.ts';
import { checkLocalContext } from './context.ts';

type ReadFailure = { status: 'unavailable' | 'invalid_catalog' };

async function readLocal(path: '/api/tags' | '/api/ps', port: number): Promise<ReadFailure | { status: 'ok'; data: unknown }> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { status: 'unavailable' };
  let response: IncomingMessage | undefined;
  try {
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      get({ hostname: '127.0.0.1', port, path, agent: false,
        signal: AbortSignal.timeout(3000) }, resolve).on('error', reject);
    });
    if (response.statusCode !== 200) return { status: 'unavailable' };
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response) {
      length += chunk.length;
      if (length > 1024 * 1024) return { status: 'invalid_catalog' };
      chunks.push(chunk);
    }
    if (!response.complete) return { status: 'unavailable' };
    try {
      return { status: 'ok', data: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) };
    } catch {
      return { status: 'invalid_catalog' };
    }
  } catch {
    return { status: 'unavailable' };
  } finally {
    response?.destroy();
  }
}

export async function discoverOllamaModel(pin: OllamaPin, port = 11434): Promise<OllamaMatch | ReadFailure> {
  const approved = { name: pin?.name, digest: pin?.digest };
  const problem = pinProblem(approved);
  if (problem) return { status: problem };
  const result = await readLocal('/api/tags', port);
  return result.status === 'ok' ? matchOllamaPin(result.data, approved) : result;
}

// Never load a model to estimate capacity. Report only the measured context budget.
export async function inspectLocalContext(pin: OllamaPin, prompt: number, output: number, port = 11434) {
  const installed = await discoverOllamaModel(pin, port);
  if (installed.status !== 'matched') return installed;
  const running = await readLocal('/api/ps', port);
  if (running.status !== 'ok') return running;
  return checkLocalContext(runnerContext(running.data, installed.model), prompt, output);
}
