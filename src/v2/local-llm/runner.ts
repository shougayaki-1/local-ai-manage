import { matchOllamaPin, type OllamaPin } from './catalog.ts';

// GET /api/ps shares the catalog identity fields. Only the loaded runner's
// context_length is evidence of its limit, never the model's design maximum.
export function runnerContext(payload: unknown, pin: OllamaPin): number | null {
  const match = matchOllamaPin(payload, pin);
  if (match.status !== 'matched') return null;
  const { models } = payload as { models: Record<string, unknown>[] };
  const limit = models.find(row => row.name === match.model.name)?.context_length;
  return typeof limit === 'number' && Number.isSafeInteger(limit) && limit > 0 ? limit : null;
}
