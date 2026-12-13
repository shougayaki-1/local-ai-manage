import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { check } from '../codex/stdio.ts';

function canonical(path: string) {
  check(process.getuid && isAbsolute(path) && path !== '/' && resolve(path) === path
    && realpathSync.native(path) === path && !/[\x00-\x1f\x7f]/u.test(path));
  return process.getuid();
}

/**
 * Recheck the pinned, native executable at the last trusted host boundary.
 * The operator must also isolate its parent directory from concurrent writers:
 * spawning by pathname is not atomic with this check.
 */
export function verifyBinary(binary: string, binaryIdentity: string): void {
  try {
    const uid = canonical(binary);
    check(/^sha256:[a-f0-9]{64}$/.test(binaryIdentity));
    const before = lstatSync(binary, { bigint: true });
    check(before.isFile() && before.size > 0n && before.size <= 1_073_741_824n
      && (before.uid === 0n || before.uid === BigInt(uid)) && (before.mode & 0o6022n) === 0n);
    accessSync(binary, constants.X_OK);
    const fd = openSync(binary, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stable = (stat: typeof before) => check(stat.dev === before.dev && stat.ino === before.ino
        && stat.ctimeNs === before.ctimeNs && stat.size === before.size && stat.isFile());
      stable(fstatSync(fd, { bigint: true }));
      const digest = createHash('sha256');
      const buffer = Buffer.alloc(1024 * 1024);
      for (let bytes = 0; bytes < Number(before.size);) {
        const count = readSync(fd, buffer, 0, Math.min(buffer.length, Number(before.size) - bytes), null);
        check(count > 0);
        digest.update(buffer.subarray(0, count));
        bytes += count;
      }
      stable(fstatSync(fd, { bigint: true }));
      stable(lstatSync(binary, { bigint: true }));
      check(binaryIdentity === 'sha256:' + digest.digest('hex'));
    } finally { closeSync(fd); }
  } catch { throw new Error('codex_binary_unverified'); }
}

/** No credential, session or transcript contents are read or copied here. */
export function verifyHome(home: string): void {
  try {
    const uid = canonical(home);
    const stat = lstatSync(home);
    check(stat.isDirectory() && stat.uid === uid && (stat.mode & 0o7777) === 0o700);
    for (const override of ['config.toml', '.codex', 'hooks.json']) {
      check(!lstatSync(join(home, override), { throwIfNoEntry: false }));
    }
  } catch { throw new Error('codex_home_unverified'); }
}
