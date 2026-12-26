// Discovery only. The caller must separately enforce loopback transport,
// freshness and machine capacity before attempting any inference.
export type OllamaPin = Readonly<{ name: string; digest: string }>;
export type OllamaMatch =
  | { status: 'matched'; model: OllamaPin; sizeBytes: number }
  | { status: 'invalid_pin' | 'invalid_catalog' | 'missing' | 'remote' | 'digest_mismatch' };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function digest(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

// Only explicitly tagged names, optionally prefixed by a namespace.
// Do not resolve :latest, registry prefixes or alternate spellings for callers.
function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 &&
    /^(?:[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*:[a-z0-9][a-z0-9_.-]*$/i.test(value);
}

/** Match one approved pin against decoded GET /api/tags JSON. Never return raw metadata. */
export function matchOllamaPin(payload: unknown, pin: OllamaPin): OllamaMatch {
  if (!record(pin) || !validName(pin.name) || !digest(pin.digest)) return { status: 'invalid_pin' };
  if (!record(payload) || 'error' in payload || !Array.isArray(payload.models) || payload.models.length > 4096)
    return { status: 'invalid_catalog' };

  let candidate: Record<string, unknown> | undefined;
  for (const row of payload.models) {
    if (!record(row) || typeof row.name !== 'string' || row.name !== row.model)
      return { status: 'invalid_catalog' };
    if (row.name.toLowerCase() !== pin.name.toLowerCase()) continue;
    if (candidate || row.name !== pin.name) return { status: 'invalid_catalog' };
    candidate = row;
  }
  if (!candidate) return { status: 'missing' };
  if ('remote_host' in candidate || 'remote_model' in candidate || /(?:^|[/:._-])cloud(?:$|[/:._-])/i.test(pin.name))
    return { status: 'remote' };
  const { size, digest: observed } = candidate;
  if (!digest(observed) || typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0)
    return { status: 'invalid_catalog' };
  if (observed !== pin.digest) return { status: 'digest_mismatch' };
  return { status: 'matched', model: { name: pin.name, digest: observed }, sizeBytes: size };
}
