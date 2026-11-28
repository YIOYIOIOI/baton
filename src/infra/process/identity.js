import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { currentInstanceId } from '../../runtime/instance.js';
import { windowsFilePwsh } from '../../file-identity.js';

const exec = promisify(execFile);
let bootId;

// Linux's start ticks are monotonic within one boot. Include its boot UUID so
// a reused PID and tick count on a later boot are also distinguishable.
export function linuxProcess(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
    bootId ??= fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return { group: Number(fields[2]), state: fields[0], birth: `linux:${bootId}:${fields[19]}` };
  } catch { return null; }
}

function windowsPwshPath() {
  const checked = windowsFilePwsh();
  if (checked.file) return checked.file;
  return path.join(process.env.ProgramW6432 || process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe');
}

function identityCommand(pid) {
  if (process.platform === 'win32') {
    const command = windowsPwshPath();
    // Same native creation timestamp as scripts/windows-supervision.ps1. The PID is a validated integer.
    const script = `$ErrorActionPreference='Stop'; $p=[Diagnostics.Process]::GetProcessById(${pid}); try { [Console]::Write($p.StartTime.ToUniversalTime().Ticks) } finally { $p.Dispose() }`;
    return { command, args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script] };
  }
  return { command: '/bin/ps', args: ['-p', String(pid), '-o', 'lstart='] };
}

const options = { encoding: /** @type {const} */ ('utf8'), windowsHide: true, timeout: 5000, maxBuffer: 4096 };
function identityFrom(stdout) {
  const value = String(stdout ?? '').trim();
  return value && (process.platform !== 'win32' || /^\d+$/.test(value)) ? process.platform + ':' + value : null;
}

// Persistent PowerShell 7 helper for Windows process birth queries (§6.8 / Q13).
// Eliminates spawning pwsh.exe on every turn launch while preserving "record identity before stdin".
const WIN_HELPER_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'",
  'while ($null -ne ($line = [Console]::In.ReadLine())) {',
  '  $id = 0',
  '  if ([int]::TryParse($line.Trim(), [ref]$id) -and $id -gt 0) {',
  '    try {',
  '      $p = [Diagnostics.Process]::GetProcessById($id)',
  '      try { [Console]::Out.WriteLine($p.StartTime.ToUniversalTime().Ticks) } finally { $p.Dispose() }',
  '    } catch { [Console]::Out.WriteLine("ERR") }',
  '  } else { [Console]::Out.WriteLine("ERR") }',
  '  [Console]::Out.Flush()',
  '}',
].join('\n');

const WORKER_IDLE_MS = 30_000;
const WORKER_TIMEOUT_MS = 5000;

/** @type {{ child: any, pwsh: string, stop: () => void, query: (pid: number) => Promise<string | null> } | null} */
let winWorker = null;
let winWorkerRetryAt = 0;

function stopWinWorker() {
  if (winWorker) {
    const w = winWorker;
    winWorker = null;
    w.stop();
  }
}

function queryWinWorker(pid) {
  if (Date.now() < winWorkerRetryAt) return Promise.resolve(undefined);
  const pwsh = windowsPwshPath();
  if (winWorker && winWorker.pwsh !== pwsh) stopWinWorker();
  if (!winWorker) {
    let child;
    try {
      child = spawn(pwsh, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WIN_HELPER_SCRIPT], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...process.env, POWERSHELL_TELEMETRY_OPTOUT: '1', POWERSHELL_UPDATECHECK: 'Off' },
      });
    } catch {
      winWorkerRetryAt = Date.now() + 2000;
      return Promise.resolve(undefined);
    }
    /** @type {Array<{ resolve: (v: string | null | undefined) => void, deadline: number }>} */
    const pending = [];
    let timer;
    const stop = () => {
      clearTimeout(timer);
      if (winWorker?.child === child) winWorker = null;
      try { child.kill(); } catch { /* ignore */ }
      if (pending.length) winWorkerRetryAt = Date.now() + 1000;
      for (const job of pending.splice(0)) job.resolve(undefined);
    };
    const schedule = () => {
      clearTimeout(timer);
      const active = pending.length > 0;
      const method = active ? 'ref' : 'unref';
      child[method]?.();
      for (const pipe of [child.stdout, child.stdin]) if (pipe instanceof Socket) pipe[method]();
      timer = setTimeout(stop, active ? Math.max(1, pending[0].deadline - Date.now()) : WORKER_IDLE_MS);
      if (!active) timer.unref?.();
    };
    const rl = createInterface({ input: child.stdout });
    rl.on('error', stop);
    rl.on('line', (line) => {
      const job = pending.shift();
      if (!job) { stop(); return; }
      const trimmed = line.trim();
      job.resolve(trimmed === 'ERR' ? null : identityFrom(trimmed));
      schedule();
    });
    child.once('error', stop);
    child.once('close', stop);
    child.stdin.on('error', stop);
    winWorker = {
      child,
      pwsh,
      stop,
      query(targetPid) {
        return new Promise((resolve) => {
          pending.push({ resolve, deadline: Date.now() + WORKER_TIMEOUT_MS });
          if (pending.length === 1) schedule();
          try {
            child.stdin.write(`${targetPid}\n`);
          } catch {
            stop();
          }
        });
      },
    };
  }
  return winWorker.query(pid);
}

// macOS batch ps cache (short 2s TTL) for concurrent/repeated birth lookups (§6.8).
let darwinCache = { at: 0, map: new Map() };
const DARWIN_CACHE_TTL_MS = 2000;

async function darwinBatchBirth(pid) {
  const now = Date.now();
  if (now - darwinCache.at < DARWIN_CACHE_TTL_MS && darwinCache.map.has(pid)) {
    return darwinCache.map.get(pid) ?? null;
  }
  try {
    const { stdout } = await exec('/bin/ps', ['-A', '-o', 'pid=,lstart='], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    });
    const map = new Map();
    for (const line of stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (m) map.set(Number(m[1]), identityFrom(m[2]));
    }
    darwinCache = { at: Date.now(), map };
    return map.get(pid) ?? null;
  } catch {
    return null;
  }
}

export function shutdownIdentityWorker() {
  stopWinWorker();
  darwinCache = { at: 0, map: new Map() };
}

export function processBirth(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') return linuxProcess(pid)?.birth ?? null;
  try {
    const { command, args } = identityCommand(pid);
    return identityFrom(execFileSync(command, args, { ...options, env: { ...process.env, LC_ALL: 'C' }, stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch { return null; }
}

export async function birthAtLaunch(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') return linuxProcess(pid)?.birth ?? null;
  if (process.platform === 'win32') {
    const fast = await queryWinWorker(pid);
    if (fast !== undefined) return fast;
  }
  if (process.platform === 'darwin') {
    const batched = await darwinBatchBirth(pid);
    if (batched) return batched;
  }
  const { command, args } = identityCommand(pid);
  try { return identityFrom((await exec(command, args, { ...options, env: { ...process.env, LC_ALL: 'C' } })).stdout); } catch { return null; }
}

// Recovery starts conservatively, then samples known survivors without blocking the
// HTTP event loop on a PowerShell/ps process per orphan every timer tick.
export function recoveryBirthLookup() {
  if (process.platform === 'linux') return processBirth;
  const observations = new Map();
  let probing = 0;
  return (pid) => {
    const entry = observations.get(pid) ?? { value: null, next: 0 };
    if (probing < 3 && entry.next <= Date.now()) {
      observations.set(pid, entry);
      entry.next = Infinity;
      probing++;
      void birthAtLaunch(pid).then((value) => { entry.value = value; }).finally(() => {
        entry.next = Date.now() + 3000;
        probing--;
      });
    }
    return entry.value;
  };
}

// Register before or after spawn. The new-session handler can land later and still
// claim the exact same worker. The launch path waits for bind() before sending a prompt.
export function workerIdentity() {
  let listener;
  let pid;
  let birth;
  return {
    observe(next) { listener = next; if (pid) next(pid, birth); },
    async bind(child) {
      const childPid = child?.pid;
      if (!Number.isInteger(childPid) || childPid <= 0) return;
      if (currentInstanceId()) {
        birth = await birthAtLaunch(childPid);
        if (!birth) throw new Error('系统未能确认新进程的创建时间。');
      }
      if (child.exitCode != null || child.signalCode != null) throw new Error('登记运行身份前，原子进程已经退出。');
      pid = childPid;
      listener?.(pid, birth);
    },
  };
}
