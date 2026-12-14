import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { codexAppServerArguments } from '../src/v2/codex/adapter.ts';
import { verifyBinary, verifyHome } from '../src/v2/self-host/codex-files.ts';

test('Codex pin checks actual bytes, execute bit and canonical private home without running a program', t => {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'self-host-pins-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const home = join(dir, 'private');
  const binary = join(dir, 'example');
  const pin = 'sha256:' + createHash('sha256').update('fixture').digest('hex');
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(binary, 'fixture', { mode: 0o700 });
  verifyBinary(binary, pin);
  verifyHome(home);
  assert.throws(() => verifyBinary(binary, pin.toUpperCase()), /binary_unverified/);
  assert.throws(() => verifyBinary(home, pin), /binary_unverified/);
  for (const mode of [0o600, 0o722]) {
    chmodSync(binary, mode);
    assert.equal(statSync(binary).mode & 0o7777, mode);
    assert.throws(() => verifyBinary(binary, pin), /binary_unverified/);
  }
  chmodSync(binary, 0o700);
  symlinkSync(binary, join(dir, 'via-link'));
  assert.throws(() => verifyBinary(join(dir, 'via-link'), pin), /binary_unverified/);
  symlinkSync(home, join(dir, 'via-home'));
  assert.throws(() => verifyHome(join(dir, 'via-home')), /home_unverified/);
  writeFileSync(binary, 'changed');
  assert.throws(() => verifyBinary(binary, pin), /binary_unverified/);
  chmodSync(home, 0o755);
  assert.throws(() => verifyHome(home), /home_unverified/);
  chmodSync(home, 0o700);
  symlinkSync(join(dir, 'absent'), join(home, 'config.toml'));
  assert.throws(() => verifyHome(home), /home_unverified/);
  const args = codexAppServerArguments();
  args.pop();
  assert.notDeepEqual(args, codexAppServerArguments());
});

test('Codex pin rejects a setuid fixture when the filesystem retains its mode', t => {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'self-host-mode-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const binary = join(dir, 'fixture');
  writeFileSync(binary, 'fixture', { mode: 0o700 });
  const pin = 'sha256:' + createHash('sha256').update('fixture').digest('hex');
  verifyBinary(binary, pin);
  chmodSync(binary, 0o4700);
  assert.equal(statSync(binary).mode & 0o7777, 0o4700, 'setuid fixture unavailable');
  assert.throws(() => verifyBinary(binary, pin), /binary_unverified/);
});
