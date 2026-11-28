/**
 * Process supervisor & Execution port (§6.7, §7.1, ADR-9).
 *
 * Wraps child process spawning with:
 * - "Record process identity before writing stdin" invariant (P6, §6.8).
 * - Optional `shutdownPolicy: 'kill' | 'detach'` (default `'kill'`).
 *   In `'detach'` mode, child processes are spawned `detached: true` so they can survive
 *   parent daemon exit on both POSIX and Windows (`CREATE_NEW_PROCESS_GROUP` + detached),
 *   allowing the next daemon instance to adopt them as verified orphans.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { cliLaunch } from '../../agent/codexRuntime.js';
import { childTree } from '../../agent/childTree.js';
import { workerIdentity } from './identity.js';

export { killChildTree, killVerifiedOrphan } from '../../agent/childTree.js';

/**
 * Create an async iterable queue that bridges callback-based events into `Execution.events`.
 */
export function createEventStream() {
  /** @type {any[]} */
  const buffer = [];
  /** @type {Array<(res: IteratorResult<any>) => void>} */
  const waiters = [];
  let closed = false;

  return {
    push(item) {
      if (closed) return;
      const waiter = waiters.shift();
      if (waiter) waiter({ value: item, done: false });
      else buffer.push(item);
    },
    close() {
      if (closed) return;
      closed = true;
      while (waiters.length > 0) {
        const waiter = waiters.shift();
        waiter?.({ value: undefined, done: true });
      }
    },
    /** @type {AsyncIterable<any>} */
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (buffer.length > 0) {
              return Promise.resolve({ value: buffer.shift(), done: false });
            }
            if (closed) {
              return Promise.resolve({ value: undefined, done: true });
            }
            return new Promise((resolve) => { waiters.push(resolve); });
          },
        };
      },
    },
  };
}

/**
 * Spawn a supervised child process returning a §7.1 `Execution` handle.
 *
 * @param {{
 *   command: string,
 *   args: string[],
 *   cwd?: string,
 *   message?: string,
 *   env?: NodeJS.ProcessEnv,
 *   runtime?: { command: string, shell: boolean | string, env: NodeJS.ProcessEnv } | null,
 *   detachable?: boolean,
 *   timeoutMs?: number | null,
 *   maxStderrBytes?: number,
 *   maxRetainedBytes?: number,
 *   summarize?: (result: { code: number | null, lines: string[], stderr: string, timedOut: boolean, killed: boolean }) => any,
 *   channel?: string | null,
 * }} opts
 */
export function spawnSupervised({
  command,
  args,
  cwd,
  message = '',
  env = process.env,
  runtime = null,
  detachable = false,
  timeoutMs = null,
  maxStderrBytes = 512 * 1024,
  maxRetainedBytes = 8 * 1024 * 1024,
  summarize = null,
  channel = 'cli',
}) {
  const stream = createEventStream();
  const idRes = Promise.withResolvers();
  const doneRes = Promise.withResolvers();

  let child = null;
  let tree = null;
  let killed = false;
  let detached = false;
  let settled = false;

  const finish = (outcome) => {
    if (settled) return;
    settled = true;
    stream.close();
    doneRes.resolve(outcome);
  };

  (async () => {
    if (typeof cwd !== 'string' || !cwd || !path.isAbsolute(cwd)) {
      idRes.resolve(null);
      finish({ outcome: 'failed', status: 'failed', error: '工作目录必须是绝对路径。', tokens: null, eventCount: 0 });
      return;
    }
    let cwdValid = false;
    try { cwdValid = fs.statSync(cwd).isDirectory(); } catch { cwdValid = false; }
    if (!cwdValid) {
      idRes.resolve(null);
      finish({ outcome: 'failed', status: 'failed', error: `工作目录不存在或不可访问：${cwd}`, tokens: null, eventCount: 0 });
      return;
    }
    let launch;
    try {
      launch = runtime ?? await cliLaunch(command, env, true, cwd);
    } catch (err) {
      idRes.resolve(null);
      finish({ outcome: 'failed', status: 'failed', error: err instanceof Error ? err.message : String(err), tokens: null, eventCount: 0 });
      return;
    }

    if (killed) {
      idRes.resolve(null);
      finish({ outcome: 'aborted', status: 'aborted', error: null, tokens: null, eventCount: 0 });
      return;
    }

    const useDetached = process.platform !== 'win32' || detachable;
    const identityTracker = workerIdentity();
    identityTracker.observe((pid, birth) => {
      const id = {
        pid,
        birth: birth ?? null,
        pgid: process.platform !== 'win32' ? pid : null,
      };
      idRes.resolve(id);
      stream.push({ type: 'started', identity: id, channel, canStop: true });
    });

    child = spawn(launch.command, args, {
      cwd,
      env: launch.env,
      shell: launch.shell,
      windowsHide: true,
      detached: useDetached,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    tree = childTree(child);

    const headBudget = Math.max(256, Math.floor(maxRetainedBytes / 4));
    const headLines = [];
    let headBytes = 0;
    const tailLines = [];
    let tailBytes = 0;
    const retainLine = (line) => {
      if (headLines.length < 32 && headBytes + line.length <= headBudget) {
        headLines.push(line);
        headBytes += line.length;
        return;
      }
      const entry = line.length > maxRetainedBytes ? line.slice(-maxRetainedBytes) : line;
      tailLines.push(entry);
      tailBytes += entry.length;
      while (tailLines.length > 1 && headBytes + tailBytes > maxRetainedBytes) {
        tailBytes -= tailLines.shift().length;
      }
    };

    let buf = '';
    let stderr = '';
    let timedOut = false;
    let spawnFailed = false;

    const timer = timeoutMs && timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        tree?.stop();
      }, timeoutMs)
      : null;
    timer?.unref?.();

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > 16 * 1024 * 1024) buf = buf.slice(-8 * 1024 * 1024);
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        retainLine(line);
        stream.push({ type: 'line', line });
      }
    });

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (c) => {
      if (stderr.length >= maxStderrBytes) return;
      const room = maxStderrBytes - stderr.length;
      stderr += c.length > room ? `${c.slice(0, room)}\n...[stderr truncated]` : c;
    });

    child.on('error', (err) => {
      spawnFailed = !child?.pid;
      stderr += `\n${err.message}`;
    });

    child.on('close', async (code) => {
      clearTimeout(timer);
      if (!detached) {
        await tree?.wait();
      }
      if (buf.trim()) {
        const line = buf.trim();
        retainLine(line);
        stream.push({ type: 'line', line });
      }
      if (detached) return;
      const raw = { code: spawnFailed ? -1 : code, lines: [...headLines, ...tailLines], stderr, timedOut, killed };
      if (summarize) {
        const sum = summarize(raw);
        finish({
          outcome: killed ? 'aborted' : (sum?.status ?? (raw.code === 0 ? 'ok' : 'failed')),
          status: killed ? 'aborted' : (sum?.status ?? (raw.code === 0 ? 'ok' : 'failed')),
          error: sum?.error ?? (raw.code !== 0 && !killed ? (stderr.trim() || `exit ${raw.code}`) : null),
          tokens: sum?.tokens ?? null,
          eventCount: sum?.eventCount ?? 0,
          raw,
          summary: sum,
        });
      } else {
        const outcome = killed ? 'aborted' : (raw.code === 0 ? 'ok' : 'failed');
        finish({
          outcome,
          status: outcome,
          error: raw.code !== 0 && !killed ? (stderr.trim() || `exit ${raw.code}`) : null,
          tokens: null,
          eventCount: raw.lines.length,
          raw,
        });
      }
    });

    child.stdin?.on('error', (err) => { stderr += `\n写 stdin 失败：${err.message}`; });
    // Strict §6.8 ordering: record process identity BEFORE writing prompt to stdin
    void identityTracker.bind(child).then(() => {
      child?.stdin?.end(killed || timedOut ? '' : message, 'utf8');
    }, (err) => {
      stderr += `\n登记运行进程失败：${err.message}`;
      idRes.resolve(null);
      tree?.stop();
      child?.stdin?.end();
    });
  })();

  return {
    channel,
    canStop: true,
    identity: idRes.promise,
    events: stream.iterable,
    done: doneRes.promise,
    async stop() {
      killed = true;
      tree?.stop();
      return { ok: true };
    },
    /**
     * Detach from child process without signaling it (for `shutdownPolicy === 'detach'`).
     * Unrefs child and stdio handles so parent Node process can exit while child keeps running.
     */
    detach() {
      detached = true;
      try {
        child?.stdout?.destroy();
        child?.stderr?.destroy();
        child?.unref?.();
      } catch {
        // ignore
      }
      finish({ outcome: 'detached', status: 'detached', derived: true, error: null, tokens: null, eventCount: 0 });
    },
  };
}
