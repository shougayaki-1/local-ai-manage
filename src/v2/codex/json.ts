// JSON.parse validates syntax but silently keeps the last value for duplicate keys.
// Scan only structural tokens in the validated input, decoding escaped names too.
export function uniqueJson(source: string): unknown {
  const parsed: unknown = JSON.parse(source);
  const stack: Set<string>[] = [];
  for (const match of source.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
    const token = match[0];
    if (token === '{') stack.push(new Set());
    else if (token === '}') stack.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      const keys = stack.at(-1)!;
      if (keys.has(key)) throw new Error('codex_duplicate_key');
      keys.add(key);
    }
  }
  return parsed;
}
