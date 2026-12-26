import { execFile, spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { promisify } from 'node:util';
import type { LaunchIntent } from '../launch-intent.ts';
import type { RunSpec } from '../model.ts';
import type { StartInput } from '../ports.ts';
import type { Death, Inventory, ProcessHost, ProcessIdentity, WorkerHandle } from './ports.ts';

const execute = promisify(execFile);
const options = { env: { LC_ALL: 'C' }, timeout: 5000, maxBuffer: 4 * 1024 * 1024 };

async function bootId() {
  const { stdout } = await execute('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], options);
  if (!/^[a-f0-9-]{36}$/i.test(stdout.trim())) throw new Error('boot_unknown');
  return stdout.trim();
}

// Only the still-living session leader signals its own group. A stale PID is never a kill capability.
const bootstrap = `
  const pipe = new (require('node:net').Socket)({ fd: 3, readable: true, writable: false });
  let started = false;
  pipe.on('data', data => {
    if (started || data.length !== 1 || data[0] !== 1) process.kill(-process.pid, 'SIGKILL');
    started = true;
    pipe.unref();
    require(process.argv[1]);
  });
  // Loss of the only controller bounds the lifetime of a cooperative synthetic worker.
  pipe.on('error', () => pipe.destroy());
  pipe.once('close', () => {
    if (!started) process.exit(1);
    setTimeout(() => process.kill(-process.pid, 'SIGKILL'), 2000).unref();
  });
`;

const profile = `(version 1)
(allow default)
(deny network*)
(deny file-write*)
(allow file-write-data (literal "/dev/null"))
(deny file-read-data (subpath "/Users") (subpath "/private/var/folders") (subpath "/private/tmp") (subpath "/Volumes"))
(allow file-read-data (subpath "/System") (subpath "/usr") (subpath "/dev")
  (literal (param "WORKER")) (literal (param "NODE")))`;

type Connect = (io: { input: Writable; output: Readable }, spec: RunSpec, intent: LaunchIntent,
  input: StartInput) => WorkerHandle['acknowledged'];

type Row = { pid: number; parent: number; group: number };

export function classifyTree(rows: readonly Row[], identity: ProcessIdentity, matches: boolean, attached: boolean): Inventory {
  const leader = rows.find(row => row.pid === identity.pid);
  const members = new Set(rows.filter(row => row.group === identity.group).map(row => row.pid));
  if (leader && (!matches || leader.group !== identity.group)) return { status: 'reused', members: [...members] };
  // A partial snapshot may omit the leader while retaining a child that
  // moved to a different group. Keep its descendants in the inventory.
  if (!leader) for (const row of rows) if (row.parent === identity.pid) members.add(row.pid);
  const count = members.size;
  for (let size = -1; size !== members.size;) {
    size = members.size;
    for (const row of rows) if (members.has(row.parent)) members.add(row.pid);
  }
  if (!members.size) return { status: attached ? 'unknown' : 'empty', members: [] };
  return { status: leader && attached && members.size === count ? 'live' : 'orphan', members: [...members] };
}

/** Administrator-selected synthetic CommonJS worker only. No inherited environment, shell or repository commands. */
export async function macOSHost(modulePath: string, cwd: string, connect: Connect): Promise<ProcessHost> {
  if (process.platform !== 'darwin' || !isAbsolute(modulePath) || !isAbsolute(cwd)) throw new Error('unsupported_host');
  const boot = await bootId();
  const worker = await realpath(modulePath);
  const home = await realpath(cwd);
  const info = await stat(home);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)
    || !(await stat(worker)).isFile()) throw new Error('unsafe_worker');
  const controls = new Map<string, { identity: ProcessIdentity; stop: () => void }>();
  function control(id: ProcessIdentity) {
    const item = controls.get(id.nonce);
    if (item && id.boot === boot && item.identity.pid === id.pid && id.group === id.pid
      && item.identity.supervisor === id.supervisor) return item;
  }
  return {
    boot,
    spawn(key, spec, intent, input) {
      key = structuredClone(key);
      if (controls.has(key.nonce) || !key.nonce || !key.supervisor || key.boot !== boot) throw new Error('boot_changed');
      const child = spawn('/usr/bin/sandbox-exec', ['-D', 'NODE=' + process.execPath, '-D', 'WORKER=' + worker,
        '-p', profile, process.execPath, '-e', bootstrap, worker, key.nonce], {
        detached: true, cwd: home, env: { HOME: home, TMPDIR: home, LC_ALL: 'C' },
        stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
      });
      let activate!: () => void;
      let abandon!: (error: Error) => void;
      const activation = new Promise<void>((resolve, reject) => { activate = resolve; abandon = reject; });
      const ready = new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('spawn', resolve);
      });
      void ready.catch(() => {});
      const pipe = child.stdio[3] as Writable;
      const { stdin, stdout } = child;
      if (!stdin || !stdout || !pipe) throw new Error('spawn_unknown');
      stdin.on('error', () => stdin.destroy());
      if (!child.pid) throw new Error('spawn_unknown');
      const identity = { ...key, pid: child.pid, group: child.pid };
      const disconnect = () => {
        if (controls.get(key.nonce)?.identity === identity) controls.delete(key.nonce);
      };
      pipe.on('error', disconnect);
      pipe.once('close', disconnect);
      controls.set(key.nonce, { identity, stop: () => {
        disconnect();
        pipe.end(Buffer.from([0]));
      } });
      const exited = new Promise<Death>(resolve => {
        child.once('exit', (code, signal) => {
          disconnect();
          resolve({ code, signal });
        });
      });
      let decided = false;
      const acknowledged = Promise.all([ready, activation]).then(() => {
        if (!control(identity)) throw new Error('control_lost');
        return connect({ input: stdin, output: stdout }, spec, intent, input);
      });
      return {
        identity: structuredClone(identity), exited, acknowledged,
        activate() {
          if (decided || !control(identity)) throw new Error('activation_denied');
          pipe.write(Buffer.from([1]));
          decided = true;
          activate();
        },
        abandon() {
          if (decided) return;
          decided = true;
          disconnect();
          abandon(new Error('identity_unknown'));
          pipe.destroy();
        },
      };
    },
    requestStop(identity) {
      const channel = control(identity);
      if (!channel) throw new Error('control_lost');
      channel.stop();
    },
    async inspect(key, identity) {
      const unknown = { status: 'unknown', members: [] } as const;
      if (!identity || key.boot !== boot || identity.boot !== boot || identity.nonce !== key.nonce
        || identity.supervisor !== key.supervisor || identity.pid !== identity.group || !Number.isSafeInteger(identity.pid) || identity.pid <= 1) return unknown;
      try {
        if (await bootId() !== boot) return unknown;
        const { stdout } = await execute('/bin/ps', ['-axo', 'pid=,ppid=,pgid='], options);
        const rows = stdout.trim().split('\n').map(line => {
          const fields = line.trim().split(/\s+/);
          if (fields.length !== 3 || fields.some(value => !/^\d+$/.test(value))) throw new Error('inventory');
          return { pid: Number(fields[0]), parent: Number(fields[1]), group: Number(fields[2]) };
        });
        if (!rows.some(row => row.pid === process.pid)) return unknown;
        let matches = false;
        if (rows.some(row => row.pid === identity.pid)) {
          const command = await execute('/bin/ps', ['-ww', '-p', String(identity.pid), '-o', 'command='], options);
          matches = command.stdout.trimEnd().endsWith(' ' + key.nonce);
        }
        return classifyTree(rows, identity, matches, !!control(identity));
      } catch {
        return unknown;
      }
    },
  };
}
