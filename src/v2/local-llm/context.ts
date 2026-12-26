import type { AgentSignal } from '../observations.ts';

type ContextCheck =
  | { status: 'unknown' }
  | { status: 'fits'; remaining: number }
  | { status: 'blocked'; signal: AgentSignal & { kind: 'context_limited' } };

// Use the active runner's measured limit and fully rendered prompt token count.
// A fit is not authorization to launch or a machine resource reservation.
export function checkLocalContext(limit: number | null, prompt: number | null, output: number | null): ContextCheck {
  if (limit === null || prompt === null || output === null || limit <= 0 || prompt < 0 || output <= 0
    || ![limit, prompt, output].every(Number.isSafeInteger)) return { status: 'unknown' };
  if (prompt > limit - output)
    return { status: 'blocked', signal: { kind: 'context_limited', evidence: 'structured' } };
  return { status: 'fits', remaining: limit - output - prompt };
}
