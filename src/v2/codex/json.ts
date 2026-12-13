import { createHash } from 'node:crypto';

// Wire values are parsed JSON. Preserve arrays, explicit null and nested timestamp
// keys in arguments; only the envelope's lifecycle times are snapshot metadata.
export function digest(value: unknown): string {
  const json = JSON.stringify(value, (_, v: unknown) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    const record = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(record).sort().map(k => [k, record[k]]));
  });
  if (json === undefined) throw new Error('codex_json');
  return createHash('sha256').update(json).digest('hex');
}

// JSON.parse validates syntax but silently keeps the last value for duplicate keys.
// Scan structural tokens and numbers in the validated input, decoding escaped names too.
export function uniqueJson(source: string): unknown {
  const parsed: unknown = JSON.parse(source);
  const stack: Set<string>[] = [];
  for (const match of source.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
    const token = match[0];
    if (token === '{') stack.push(new Set());
    else if (token === '}') stack.pop();
    else if (!token.startsWith('"')) {
      const value = Number(token);
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))
        || (String(value) !== token && decimal(token) !== decimal(String(value)))) {
        throw new Error('codex_lossy_number');
      }
    } else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      const keys = stack.at(-1)!;
      if (keys.has(key)) throw new Error('codex_duplicate_key');
      keys.add(key);
    }
  }
  return parsed;
}

// Equivalent spellings (1.0, 10e-1) are fine. A rounded argument must never
// alias a different wire value in a replay or operation fingerprint.
function decimal(token: string) {
  const [mantissa, exponent = '0'] = token.toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa!.replace('-', '').split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  const significant = digits.slice(0, end);
  return [token.startsWith('-'), significant, Number(exponent) - fraction.length + digits.length - significant.length].join('/');
}
