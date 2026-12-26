import { get, type IncomingMessage } from 'node:http';
import { matchOllamaPin, type OllamaMatch, type OllamaPin } from './catalog.ts';

// Observation only. No redirects, remote endpoints, inference or model installation.
export async function discoverOllamaModel(pin: OllamaPin, port = 11434): Promise<OllamaMatch | { status: 'unavailable' | 'machine_overloaded' }> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { status: 'unavailable' };
  const approved = { name: pin?.name, digest: pin?.digest };
  let response: IncomingMessage | undefined;
  try {
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      get({ hostname: '127.0.0.1', port, path: '/api/tags', agent: false,
        signal: AbortSignal.timeout(3000) }, resolve).on('error', reject);
    });
    if (response.statusCode === 503) return { status: 'machine_overloaded' };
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
      return matchOllamaPin(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))), approved);
    } catch {
      return { status: 'invalid_catalog' };
    }
  } catch {
    return { status: 'unavailable' };
  } finally {
    response?.destroy();
  }
}
