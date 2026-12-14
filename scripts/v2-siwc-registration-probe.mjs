// Standalone, owner-interactive, one registration diagnostic. The default
// command does not access the home directory, network, browser or any file.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync,
  writeFileSync, closeSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { authorizationEndpoint, isCleanRegistrationEnv, runRegistrationProbe } from './support/v2-siwc-registration-probe.mjs';

const confirm = 'REGISTER LOCAL AI MANAGE ONCE';
const receiptDir = 'Local AI Manage - SIWC Registration Probe';
const args = process.argv.slice(2);
const [major, minor] = process.versions.node.split('.').map(Number);
const supportedNode = major > 24 || major === 24 && minor >= 12;
// Runbook uses env -i before starting Node; an in-process check alone cannot
// neutralize earlier preloads. Refuse all variables except the fixed clean PATH.
const cleanEnvironment = isCleanRegistrationEnv(process.env, process.execArgv, process.platform);
const ownerTerminal = process.platform === 'darwin' && supportedNode && Number(process.getuid?.()) > 0
  && !!process.stdin.isTTY && !!process.stdout.isTTY && cleanEnvironment;
const check = value => { if (!value) throw Error('siwc_probe_refused'); };

function ownerDirectory(path, privateMode = false) {
  const st = lstatSync(path, { bigint: true });
  check(st.isDirectory() && realpathSync(path) === path && st.uid === BigInt(process.getuid())
    && (st.mode & 0o7022n) === 0n && (!privateMode || (st.mode & 0o7777n) === 0o700n));
  return st;
}
function same(a, b) { return a.ino === b.ino && a.dev === b.dev; }
function syncDir(path, identity) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    check(same(fstatSync(fd, { bigint: true }), identity));
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function oneShotStore() {
  // Dedicated non-synced Library subdirectory. Never read credentials or an
  // existing Journal. Any existing directory consumes this probe slot.
  const { homedir: home, uid } = userInfo();
  check(uid === process.getuid() && home.startsWith('/Users/') && home.split('/').length === 3 && !/\p{C}/u.test(home));
  ownerDirectory(home);
  const library = join(home, 'Library');
  ownerDirectory(library);
  const appSupport = join(library, 'Application Support');
  const support = ownerDirectory(appSupport);
  const dir = join(appSupport, receiptDir);
  let identity;
  const writeOnce = (name, body) => {
    const freshDir = () => check(identity && same(ownerDirectory(appSupport), support)
      && same(ownerDirectory(dir, true), identity));
    freshDir();
    const fd = openSync(join(dir, name), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      const st = fstatSync(fd, { bigint: true });
      check(st.isFile() && st.uid === BigInt(process.getuid()) && st.nlink === 1n && (st.mode & 0o7777n) === 0o600n);
      writeFileSync(fd, JSON.stringify({ schemaVersion: 1, ...body }) + '\n');
      fsyncSync(fd);
      freshDir();
      const after = lstatSync(join(dir, name), { bigint: true });
      check(after.isFile() && after.nlink === 1n && after.uid === st.uid && (after.mode & 0o7777n) === 0o600n
        && same(after, st));
    } finally { closeSync(fd); }
    syncDir(dir, identity);
  };
  return {
    claim() {
      // Must be persisted before the callback listener or browser. No reuse,
      // repair, backup restore, CLI reset, or removal on refusal/crash.
      mkdirSync(dir, { mode: 0o700 });
      identity = ownerDirectory(dir, true);
      syncDir(appSupport, support);
      const host = 'urn:uuid:' + randomUUID();
      writeOnce('registration-intent.json', { stage: 'registration-start-claimed', host });
      return { host };
    },
    beforeExchange({ host, client }) {
      writeOnce('exchange-intent.json', { stage: 'single-exchange-start-claimed', host, client });
    },
    note(stage, proof) {
      if (stage === 'declined') writeOnce('result.json', { stage: 'declined', host: proof.host });
      else writeOnce('result.json', { stage: 'diagnostic-only', host: proof.host, client: proof.client,
        issuerIdentityVerified: proof.issuerIdentityVerified, planGrantObserved: proof.planGrantObserved });
    },
  };
}

function openSystemBrowser(url) {
  check(url instanceof URL && url.origin + url.pathname === authorizationEndpoint && !url.hash
    && url.username === '' && url.password === '' && url.href.length <= 4096);
  const executable = '/usr/bin/open';
  const st = lstatSync(executable);
  check(st.isFile() && st.uid === 0 && (st.mode & 0o6022) === 0 && (st.mode & 0o111) !== 0
    && realpathSync(executable) === executable);
  return new Promise((resolve, reject) => {
    const p = spawn(executable, [url.href], { env: { PATH: '/usr/bin:/bin' }, stdio: 'ignore', shell: false });
    const timer = setTimeout(() => { p.kill(); reject(Error('browser_open_unknown')); }, 8000);
    p.once('error', () => { clearTimeout(timer); reject(Error('browser_open_unknown')); });
    p.once('exit', code => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(Error('browser_open_unknown'));
    });
  });
}

function output(fields) {
  process.stdout.write(JSON.stringify({ phase: 'registration-probe-only', ...fields,
    workspaceVerified: false, providerCostControlVerified: false, serviceReady: false, nativeIssue61Ready: false }, null, 2) + '\n');
}

function readConfirmation() {
  return new Promise(resolve => {
    let prefix = '', finished = false;
    const finish = approved => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', stop);
      process.stdin.off('error', stop);
      process.stdin.pause();
      resolve(approved);
    };
    const stop = () => finish(false);
    const onData = bytes => {
      const end = bytes.indexOf(0x0a);
      const length = end < 0 ? bytes.length : end;
      if (prefix.length + length > confirm.length) return stop();
      prefix += bytes.subarray(0, length).toString();
      if (end >= 0) finish(end === bytes.length - 1 && prefix === confirm);
    };
    const timer = setTimeout(stop, 60_000);
    process.stdin.once('end', stop);
    process.stdin.once('error', stop);
    process.stdin.on('data', onData);
  });
}

if (args.length === 0 || args.length === 1 && args[0] === '--check') {
  output({ status: 'dry-check', networkRequests: 0, browserOpened: false, filesystemTouched: false,
    macInteractivePrerequisite: ownerTerminal, cleanEnvironment });
} else if (args.length === 1 && args[0] === '--register-once' && ownerTerminal) {
  process.stderr.write([
    'REGISTRATION DIAGNOSTIC ONLY. Run only after separate explicit owner approval of this reviewed version.',
    'Select your same personal Plus account/workspace; the software cannot independently verify the workspace.',
    'OpenAI may create a real app registration and renewable OAuth session. Local app/host IDs and a masked receipt may be kept.',
    'This command sends no model requests, keeps no OAuth tokens, does not revoke remote access and cannot ready #61.',
    'Do not retry or remove the one-shot state after refusal, timeout or unknown outcome.',
    'Type ' + confirm + ' to continue, or press Ctrl-C to stop.\n',
  ].join('\n'));
  try {
    if (await readConfirmation()) {
      const result = await runRegistrationProbe({ store: oneShotStore(), openOfficial: openSystemBrowser });
      output(result);
      process.exitCode = 3;
    } else {
      output({ status: 'not-confirmed' });
      process.exitCode = 2;
    }
  } catch {
    // lstat/owner/TTY/browser failures can contain paths or command details.
    output({ status: 'held' });
    process.exitCode = 3;
  }
} else {
  output({ status: 'blocked', reason: 'exact_local_interactive_mac_command_required' });
  process.exitCode = 2;
}
