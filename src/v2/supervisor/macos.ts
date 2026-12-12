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
  pipe.on('error', () => pipe.destroy());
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
  const count = members.size;
  for (let size = -1; size !== members.size;) {
    size = members.size;
    for (const row of rows) if (members.has(row.parent)) members.add(row.pid);
  }
  if (!members.size) return { status: 'empty', members: [] };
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
      if (key.boot !== boot) throw new Error('boot_changed');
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
      const pipe = child.stdio[3] as Writable;
      const { stdin, stdout } = child;
      if (!stdin || !stdout) throw new Error('spawn_unknown');
      stdin.on('error', () => stdin.destroy());
      pipe.on('error', () => controls.delete(key.nonce));
      if (!child.pid) {
        void ready.catch(() => {});
        throw new Error('spawn_unknown');
      }
      const identity = { ...key, pid: child.pid, group: child.pid };
      controls.set(key.nonce, { identity, stop: () => pipe.end(Buffer.from([0])) });
      const exited = new Promise<Death>(resolve => {
        child.once('exit', (code, signal) => {
          controls.delete(key.nonce);
          resolve({ code, signal });
        });
      });
      const acknowledged = Promise.all([ready, activation]).then(() => connect({ input: stdin, output: stdout }, spec, intent, input));
      return {
        identity: structuredClone(identity), exited, acknowledged,
        activate() {
          pipe.write(Buffer.from([1]));
          activate();
        },
        abandon() {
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
        || identity.supervisor !== key.supervisor || identity.pid !== identity.group || identity.pid <= 1) return unknown;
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
