import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { Diff } from '../model.ts';
import { check } from '../publication/remote.ts';
import { glossaryLimit, glossaryPath } from './scope.ts';
import { glossaryPatch } from './worker-checkout.ts';

type Get = (path: string) => Promise<unknown>;
type Entry = { name: string; mode: string; sha: string };
export function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}
export function sha(value: unknown) {
  check(typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) && !/^0+$/.test(value));
  return value;
}

// GitHub.com currently uses SHA-1 object names. This is the Git object
// format, NOT the application evidence digest (SHA-256).
function oid(type: 'blob' | 'tree', data: Buffer) {
  return createHash('sha1').update(type + ' ' + data.length + '\0').update(data).digest('hex');
}

async function root(get: Get, revision: string, parent?: string) {
  const commit = record(await get('/git/commits/' + sha(revision)));
  check(commit.sha === revision);
  if (parent) check(Array.isArray(commit.parents) && commit.parents.length === 1
    && record(commit.parents[0]).sha === parent);
  return sha(record(commit.tree).sha);
}

async function directory(get: Get, expected: string) {
  const tree = record(await get('/git/trees/' + expected));
  check(tree.sha === expected && tree.truncated === false && Array.isArray(tree.tree));
  const entries = new Map<string, Entry>();
  const bytes: Buffer[] = [];
  // Non-recursive trees arrive in Git sort order. Re-hash the entire
  // directory; missing entries or a partial 200 cannot certify a one-file diff.
  for (const raw of tree.tree) {
    const { path: name, type, mode, sha: id } = record(raw);
    check(typeof name === 'string' && name && name !== '.' && name !== '..'
      && !name.includes('/') && !name.includes('\0') && !entries.has(name));
    check(typeof mode === 'string' && ((type === 'tree' && mode === '040000')
      || (type === 'blob' && ['100644', '100755', '120000'].includes(mode))
      || (type === 'commit' && mode === '160000')));
    const hash = sha(id);
    bytes.push(Buffer.from(mode.replace(/^0/, '') + ' ' + name + '\0'), Buffer.from(hash, 'hex'));
    entries.set(name, { name, mode, sha: hash });
  }
  check(oid('tree', Buffer.concat(bytes)) === expected);
  return entries;
}

/** Walk only the changed path. Other subtrees must be byte-identical by OID.
 * Reject edits, extra files, multiple commits, symlinks and mode changes. */
export async function verifyGlossaryTree(get: Get, diff: Diff, contentDigest: string) {
  let base = await root(get, diff.base);
  let head = await root(get, diff.head, diff.base);
  const parts = glossaryPath.split('/');
  for (const [i, name] of parts.entries()) {
    const before = await directory(get, base);
    const after = await directory(get, head);
    const old = before.get(name), next = after.get(name);
    before.delete(name);
    after.delete(name);
    check(next && equal(before, after));
    if (i < parts.length - 1) {
      check(next.mode === '040000' && old?.mode === '040000');
      base = old.sha;
      head = next.sha;
    } else {
      check(!old && next.mode === '100644');
      const file = record(await get('/git/blobs/' + next.sha));
      check(file.sha === next.sha && file.encoding === 'base64' && typeof file.content === 'string'
        && file.content.length <= glossaryLimit * 2);
      const text = file.content.replace(/\r?\n/g, '');
      const bytes = Buffer.from(text, 'base64');
      check(bytes.toString('base64') === text && bytes.length === file.size && bytes.length <= glossaryLimit
        && oid('blob', bytes) === next.sha);
      const patch = glossaryPatch(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
      check(patch.contentDigest === contentDigest && patch.artifactDigest === diff.digest);
    }
  }
}
