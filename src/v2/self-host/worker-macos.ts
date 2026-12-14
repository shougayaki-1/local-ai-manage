import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import { isDeepStrictEqual as equal, promisify } from 'node:util';
import { codexAppServerArguments } from '../codex/adapter.ts';
import { classifyTree } from '../supervisor/macos.ts';
import { issue61OneShot } from '../quota-manager/contract.ts';
import type { Death, ProcessIdentity } from '../supervisor/ports.ts';
import { codexInvocation, createCodexRun, type CodexRunRequest } from './codex-account.ts';
import { glossaryPath } from './scope.ts';
import { bindGlossaryWorker, type WorkerAuthority, type WorkerMachine, type WorkerPlan } from './worker-host.ts';

// Before the Supervisor commits PID+PGID this process can only wait for a
// complete single-use launch frame. EOF, a partial write or a lost controller
// cannot select a different command. execve retains the original PID + pipes.
// No prompt, auth value, settings, arbitrary argv or cwd arrive via the GUI.
const standby = `
const pipe = new (require('node:net').Socket)({fd:3,readable:true,writable:false});
const fail = () => process.exit(125);
const chunks = [];
let length = 0;
pipe.on('error', fail);
pipe.on('data', part => {
  length += part.length;
  if (length > 32768) fail();
  chunks.push(part);
});
pipe.once('end', () => {
  try {
    const body = Buffer.concat(chunks);
    if (require('node:crypto').createHash('sha256').update(body).digest('hex') !== process.argv[1]) fail();
    const {args, home} = JSON.parse(body.toString('utf8'));
    process.execve('/usr/bin/sandbox-exec', ['/usr/bin/sandbox-exec', ...args], {CODEX_HOME: home});
  } catch { fail(); }
  fail();
});
`;

// Extra write fence, NOT a claim to establish independent process, account,
// network, credential or filesystem isolation. Those remain mandatory, external
// and attested separately. There is deliberately no unsandboxed fallback.
const writeFence = `(version 1)
(allow default)
(deny file-write*)
(allow file-write* (literal (param "GLOSSARY")) (subpath (param "PROFILE")))
(deny file-write* (literal (param "AUTH")) (literal (param "CONFIG")) (literal (param "HOOKS")))
(allow file-write-data (literal "/dev/null"))`;

const execute = promisify(execFile);
const command = { env: { LC_ALL: 'C' }, timeout: 5_000, maxBuffer: 4 * 1024 * 1024 };
function bootId() {
  const boot = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'],
    { ...command, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(boot)) throw new Error('worker_boot_unknown');
  return boot;
}

function macMachine(): WorkerMachine {
  if (process.platform !== 'darwin' || typeof process.execve !== 'function' || process.getuid?.() === 0) {
    throw new Error('worker_platform_unverified');
  }
  for (const executable of [process.execPath, '/usr/bin/sandbox-exec', '/usr/sbin/sysctl', '/bin/ps']) {
    const stat = lstatSync(executable);
    if (!stat.isFile() || executable !== realpathSync(executable) || (stat.mode & 0o6022)
      || !(stat.uid === 0 || executable === process.execPath && stat.uid === process.getuid?.())) {
      throw new Error('worker_executable_unverified');
    }
    accessSync(executable, constants.X_OK);
  }
  const boot = bootId();
  let active: { identity: ProcessIdentity; attached(): boolean; stop(): void } | undefined;
  const owned = (identity: ProcessIdentity) => active && equal(active.identity, identity) && active.attached();
  return {
    boot,
    park(key, { binary, cwd, home }) {
      if (active || key.boot !== boot || bootId() !== boot) throw new Error('worker_boot_unknown');
      const args = ['-D', 'GLOSSARY=' + join(cwd, glossaryPath), '-D', 'PROFILE=' + home,
        '-D', 'AUTH=' + join(home, 'auth.json'), '-D', 'CONFIG=' + join(home, 'config.toml'),
        '-D', 'HOOKS=' + join(home, 'hooks.json'), '-p', writeFence, binary, ...codexAppServerArguments()];
      const frame = Buffer.from(JSON.stringify({ args, home }));
      if (frame.length > 32768) throw new Error('worker_frame');
      const child = spawn(process.execPath, ['--input-type=commonjs', '-e', standby,
        createHash('sha256').update(frame).digest('hex')], {
        env: {}, detached: true, shell: false, cwd, stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
      });
      let closed = false, opened = false;
      const pipe = child.stdio[3] as Writable;
      const { stdin, stdout } = child;
      const close = () => {
        closed = true;
        pipe?.destroy();
        stdin?.end();
      };
      const ready = new Promise<void>((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', () => { close(); reject(new Error('worker_launch_unknown')); });
      });
      void ready.catch(() => {});
      const exited = new Promise<Death>((resolve, reject) => {
        child.once('exit', (code, signal) => { closed = true; resolve({ code, signal }); });
        child.once('error', () => reject(new Error('worker_wait_unknown')));
      });
      void exited.catch(() => {});
      pipe?.on('error', close);
      stdin?.on('error', () => stdin.destroy());
      stdout?.on('error', () => stdout.destroy());
      if (!child.pid || !stdin || !stdout || !pipe) {
        close();
        throw new Error('worker_spawn_unknown');
      }
      const identity = { ...key, pid: child.pid, group: child.pid };
      active = { identity, attached: () => !closed && child.exitCode === null && child.signalCode === null, stop: close };
      return {
        identity: structuredClone(identity), ready, exited, abandon: close,
        open() {
          if (!owned(identity) || opened || !pipe.writable || bootId() !== boot) throw new Error('worker_detached');
          opened = true;
          pipe.end(frame);
          return { stdin, stdout };
        },
      };
    },
    requestStop(identity) {
      // Half-close the original channel only. No PID signals, takeover,
      // forced cleanup or inferred stop receipt. Unknown exits stay held.
      if (!owned(identity) || bootId() !== boot) throw new Error('control_lost');
      active!.stop();
    },
    async inspect(key, identity) {
      const unknown = { status: 'unknown', members: [] } as const;
      try {
        if (!identity || !Number.isSafeInteger(identity.pid) || identity.pid < 2 || key.boot !== boot
          || !equal(identity, { ...key, pid: identity.pid, group: identity.pid }) || bootId() !== boot) return unknown;
        const { stdout } = await execute('/bin/ps', ['-axo', 'pid=,ppid=,pgid='], command);
        const rows = stdout.trim().split('\n').map(line => {
          const fields = line.trim().split(/\s+/);
          if (fields.length !== 3 || !fields.every(v => /^\d+$/.test(v) && Number.isSafeInteger(Number(v)))) {
            throw new Error('worker_inventory_unknown');
          }
          return { pid: Number(fields[0]), parent: Number(fields[1]), group: Number(fields[2]) };
        });
        if (!rows.some(row => row.pid === process.pid) || bootId() !== boot) return unknown;
        const attached = !!owned(identity);
        const inventory = classifyTree(rows, identity, attached, attached);
        if (attached && inventory.status === 'empty') return unknown;
        return inventory;
      } catch { return unknown; }
    },
  };
}

export type MacWorkerPorts = WorkerAuthority & Readonly<{
  codex: Pick<CodexRunRequest, 'profile' | 'accountManager' | 'credential' | 'checkpointId' | 'permitted'>;
}>;

/** Opt-in controller composition only. No GUI-facing I/O, default account,
 * approval, sandbox attestation, telemetry, receipt or process authority. */
export function macGlossaryWorker(value: WorkerPlan, ports: MacWorkerPorts) {
  const plan = structuredClone(value);
  const cwd = plan.site.tree;
  const { accountManager, credential, checkpointId, permitted } = ports.codex;
  const profile = structuredClone(ports.codex.profile);
  const machine = macMachine();
  return bindGlossaryWorker(plan, {
    clock: ports.clock,
    permit: binding => ports.permit(binding),
    evidence: record => ports.evidence(record),
    invocation: (spec, owner) => codexInvocation(profile, spec.route, { spec, owner, cwd, pilot: plan.pilot }),
    run: (connect, _spec, owner, input, execution, assertCurrent, beforeTurn) => createCodexRun({
      profile, accountManager, credential, checkpointId, permitted, cwd, owner, input, execution,
      ...(plan.pilot.policy.quota?.routes[0]?.capacityMode === issue61OneShot && { issue61LocalAttempt: true, pilot: plan.pilot }),
      host: { connect, now: () => ports.clock.now(), assertCurrent, beforeTurn },
    }),
  }, machine);
}
