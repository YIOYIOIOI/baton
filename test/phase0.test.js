import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir, writeJsonl } from './helpers.js';
import {
  createLogger, readRecentLogs, redactFields, redactPath, captureEnvSnapshot,
} from '../src/infra/log.js';
import { collectDiagnostics } from '../src/infra/diagnostics.js';
import { createLruCache, createHeadCache, createTailCache } from '../src/cache.js';
import { pruneCreations, saveCreation, readCreation } from '../src/runtime/creations.js';
import { killVerifiedOrphan } from '../src/agent/childTree.js';
import { stopTurn, settleRecoveredTurn } from '../src/http/handlers/turns.js';
import { codexRuntime, clearCodexRuntimeCache } from '../src/agent/codexRuntime.js';
import { birthAtLaunch, shutdownIdentityWorker } from '../src/infra/process/identity.js';
import { parseCliArgs } from '../src/cli-args.js';
import { runDoctorBundle } from '../src/doctor.js';
import { createServer } from '../src/http/server.js';
import { createAuth } from '../src/http/auth.js';
import { createRepo } from '../src/repo.js';
import { OWNER } from '../src/principals.js';
import { startTurn, listTurns } from '../src/runtime/turns.js';
import { enqueue, listQueue, takeNext, removeQueued, restoreQueueItem } from '../src/runtime/queue.js';
import { reconcileOrphans, writeIntent } from '../src/runtime/intents.js';

test('structured logger redacts secrets, prompts, and full paths, and rotates files', () => {
  const dir = tmpDir();
  const logger = createLogger({ dir: () => dir, maxBytes: 400, maxFiles: 3, now: () => Date.UTC(2026, 10, 28, 12, 0, 0) });

  const syntheticKey = ['sk', 'ant', 'api03', '1234567890abcdef123456'].join('-');
  for (let i = 0; i < 10; i += 1) {
    logger.info('turn.started', {
      turnId: `t-${i}`,
      prompt: 'secret user message that must not be logged',
      token: 'd2.device123.abcdefghijklmnopqrstuvwxyz',
      cwd: '/home/demo/my-secret-project',
      note: `contains ${syntheticKey}`,
    });
  }
  logger.error('turn.failed', { code: 'missing_credentials', reqId: 'req-42' });

  const logsDir = path.join(dir, 'logs');
  const files = fs.readdirSync(logsDir).filter((n) => n.endsWith('.jsonl'));
  assert.ok(files.length >= 1 && files.length <= 3, `expected 1..3 rotated files, got ${files.length}`);

  const entries = readRecentLogs(100, { dir });
  assert.ok(entries.length >= 1);
  const raw = JSON.stringify(entries);
  assert.ok(!raw.includes('secret user message'), 'prompt must be redacted');
  assert.ok(!raw.includes(syntheticKey), 'API key must be redacted');
  assert.ok(!raw.includes('d2.device123'), 'device credential must be redacted');
  assert.ok(!raw.includes('/home/demo/my-secret-project'), 'full cwd path must be redacted');
  assert.match(redactPath('/home/demo/proj'), /^[0-9a-f]{8}\/proj$/);

  const errs = logger.recentErrors();
  assert.equal(errs.length, 1);
  assert.equal(errs[0].code, 'missing_credentials');
  assert.equal(errs[0].reqId, 'req-42');

  const redacted = /** @type {any} */ (redactFields({ authorization: 'Bearer abcdefghijklmnop', text: 'hello' }));
  assert.equal(redacted.authorization, '[REDACTED]');
  assert.equal(redacted.text, '[REDACTED]');
});

test('captureEnvSnapshot records presence booleans only, never secret values', () => {
  const syntheticToken = ['sk', 'ant', 'super-secret-value-12345'].join('-');
  const snap = captureEnvSnapshot({
    ANTHROPIC_AUTH_TOKEN: syntheticToken,
    HTTPS_PROXY: 'http://127.0.0.1:7890',
  });
  assert.equal(snap.vars.ANTHROPIC_AUTH_TOKEN, true);
  assert.equal(snap.vars.OPENAI_API_KEY, false);
  assert.equal(snap.vars.HTTPS_PROXY, true);
  assert.ok(!JSON.stringify(snap).includes('super-secret-value'));
  assert.ok(!JSON.stringify(snap).includes('7890'));
});

test('HTTP responses include X-Request-Id and /api/v1/diagnostics is owner-only', async () => {
  const claudeRoot = tmpDir();
  const id = crypto.randomUUID();
  writeJsonl(claudeRoot, path.join('proj', `${id}.jsonl`), [
    { type: 'user', sessionId: id, uuid: 'u1', cwd: tmpDir(), timestamp: '2026-10-01T00:00:00Z', message: { role: 'user', content: 'hi' } },
  ]);
  const repo = createRepo({ claudeRoot, codexRoot: tmpDir(), registryRoot: tmpDir(), codexStateFile: null });
  const token = 'd'.repeat(64);
  const guest = { id: 'friend', name: 'Friend', roots: [tmpDir()], allowSend: false };
  const auth = createAuth({ token, principals: [OWNER, guest] });
  const server = createServer({ repo, auth, config: { host: '127.0.0.1', port: 0, allowSend: true } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const ownerRes = await fetch(`${base}/api/v1/diagnostics`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(ownerRes.status, 200);
    assert.ok(ownerRes.headers.get('x-request-id'), 'X-Request-Id header must be present');
    const body = await ownerRes.json();
    assert.ok(typeof body.uptimeSec === 'number');
    assert.ok(typeof body.epoch === 'string' && body.epoch.length >= 8);
    assert.ok(body.envSnapshot && typeof body.envSnapshot.vars === 'object');

    const code = auth.newPairingCode('friend');
    const pairRes = await fetch(`${base}/api/v1/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, want: 'bearer' }),
    });
    const { bearer } = await pairRes.json();
    const guestRes = await fetch(`${base}/api/v1/diagnostics`, { headers: { Authorization: `Bearer ${bearer}` } });
    assert.equal(guestRes.status, 403);
    await guestRes.json();
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('baton doctor --bundle parses CLI flag and returns redacted bundle JSON', async () => {
  const parsed = parseCliArgs(['doctor', '--bundle']);
  assert.equal(parsed.ok, true);
  if (parsed.ok && parsed.cmd === 'doctor') {
    assert.equal(parsed.bundle, true);
    assert.equal(parsed.json, true);
  }
  const dir = tmpDir();
  const bundle = await runDoctorBundle({
    batonDir: dir,
    home: tmpDir(),
    env: {},
    fetchImpl: null,
    checkCmd: async () => ({ ok: true, version: '1.0.0' }),
  });
  assert.ok(bundle.generatedAt);
  assert.ok(bundle.doctor);
  assert.ok(bundle.diagnostics);
  assert.ok(Array.isArray(bundle.recentLogs));
  assert.ok(collectDiagnostics({ dir }).epoch);
});

test('Q10: bounded LRU caches evict by entries and bytes, and head/tail caches respect fileId', () => {
  const lru = createLruCache({ maxEntries: 3, maxBytes: 10_000 });
  lru.set('a', '1');
  lru.set('b', '2');
  lru.set('c', '3');
  assert.equal(lru.get('a'), '1'); // refresh 'a'
  lru.set('d', '4'); // should evict 'b'
  assert.equal(lru.get('b'), undefined);
  assert.equal(lru.get('a'), '1');
  assert.equal(lru.size, 3);
  assert.equal(lru.evictions, 1);

  const head = createHeadCache({ maxEntries: 10 });
  head.set('/p/a.jsonl', 100, { cwd: '/old' }, true, '1:100');
  assert.deepEqual(head.get('/p/a.jsonl', 120, '1:100'), { cwd: '/old' });
  // Inode changed (file replaced): cache miss!
  assert.equal(head.get('/p/a.jsonl', 120, '1:200'), undefined);

  const tail = createTailCache({ maxEntries: 10 });
  tail.set('/p/a.jsonl', 100, 5000, { lastTs: 't1' }, '1:100');
  assert.deepEqual(tail.get('/p/a.jsonl', 100, 5000, '1:100'), { lastTs: 't1' });
  assert.equal(tail.get('/p/a.jsonl', 100, 5000, '1:200'), undefined);
});

test('Q10: pruneCreations removes expired terminal creations and retains unconfirmed ones', () => {
  const dir = tmpDir();
  const oldId = crypto.randomUUID();
  const freshId = crypto.randomUUID();
  const unconfirmedId = crypto.randomUUID();
  const now = Date.now();
  const tenDaysAgo = now - 10 * 24 * 60 * 60 * 1000;

  saveCreation({ turnId: oldId, status: 'identified', startedAt: tenDaysAgo, updatedAt: tenDaysAgo, cwd: '/tmp/a', principalId: 'owner' }, dir);
  saveCreation({ turnId: freshId, status: 'identified', startedAt: now, updatedAt: now, cwd: '/tmp/a', principalId: 'owner' }, dir);
  saveCreation({ turnId: unconfirmedId, status: 'unconfirmed', startedAt: tenDaysAgo, updatedAt: tenDaysAgo, cwd: '/tmp/a', principalId: 'owner' }, dir);

  const removed = pruneCreations({ dir, now });
  assert.equal(removed, 1);
  assert.equal(readCreation(oldId, dir), null);
  assert.ok(readCreation(freshId, dir));
  assert.ok(readCreation(unconfirmedId, dir));
});

test('Q6②: killVerifiedOrphan enforces birth verification and stopTurn stops verified orphans', () => {
  const signals = [];
  // PID reused (birth mismatch) must refuse to signal
  const mismatch = killVerifiedOrphan(9999, { childStarted: 'linux:boot:100' }, {
    platform: 'linux',
    signal: (pid, sig) => { signals.push([pid, sig]); return true; },
    birthOf: () => 'linux:boot:200',
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'pid_reused');
  assert.equal(signals.length, 1); // only probe 0

  // Matching birth sends SIGTERM to process group
  signals.length = 0;
  const matched = killVerifiedOrphan(9999, { childStarted: 'linux:boot:100', childGroup: 9999 }, {
    platform: 'linux',
    graceMs: 60_000,
    signal: (pid, sig) => { signals.push([pid, sig]); return true; },
    birthOf: () => 'linux:boot:100',
  });
  assert.equal(matched.ok, true);
  assert.deepEqual(signals, [[9999, 0], [-9999, 'SIGTERM']]);

  // stopTurn on an orphan turn with verified childPid/childStarted invokes killOrphan and returns stopping: true
  const key = 'claude:orphan-test';
  const turnId = crypto.randomUUID();
  const fakeTurn = { key, turnId, status: 'running', childPid: 4321, childStarted: 'win32:123456', canStop: true };
  let killedPid = null;
  let wroteIntent = false;
  let controlFields = null;
  const res = stopTurn({
    repo: { getSession: () => ({ key, agent: 'claude' }) },
    config: { allowSend: true },
    key,
    turnId,
    live: new Map(),
    turns: {
      list: () => [fakeTurn],
      control: (_k, _id, fields) => { controlFields = fields; return { ...fakeTurn, ...fields }; },
      end: () => fakeTurn,
    },
    intents: { write: () => { wroteIntent = true; } },
    asks: { pending: () => null, cancel: () => {} },
    killOrphan: (pid) => { killedPid = pid; return { ok: true, alive: true }; },
  });
  assert.equal(res.status, 202);
  assert.equal(res.body.stopping, true);
  assert.equal(killedPid, 4321);
  assert.equal(wroteIntent, true);
  assert.ok(controlFields?.stopReason);

  // Runtime intent consumption settles dead orphan as aborted
  const dir = tmpDir();
  startTurn({ key, turnId, agent: 'claude' }, { dir });
  writeIntent({ key, type: 'stop', turnId }, { dir });
  const ended = reconcileOrphans({ dir, isAlive: () => false });
  assert.equal(ended.length, 1);
  assert.equal(ended[0].status, 'aborted');
  assert.equal(listTurns(key, { dir })[0].status, 'aborted');
});

test('Q6③: settleRecoveredTurn immediately drains queued message or sends push when queue is empty', async () => {
  const dir = tmpDir();
  const key = 'claude:recover-drain';
  const member = { key, agent: 'claude', providerId: crypto.randomUUID(), cwd: tmpDir() };
  const repo = { getSession: (k) => (k === key ? member : null) };
  const config = { allowSend: true };

  // Case 1: queued message is drained immediately
  enqueue({ key, text: 'next queued message', principalId: 'owner' }, { dir });
  let ranMessage = null;
  const r1 = await settleRecoveredTurn({
    turn: { key, turnId: crypto.randomUUID(), status: 'failed', principalId: 'owner' },
    repo,
    config,
    env: { ANTHROPIC_AUTH_TOKEN: 'test-token' },
    live: () => new Map(),
    turns: {
      start: (rec) => rec,
      end: (rec) => rec,
      latest: () => ({ status: 'failed' }),
      list: () => [],
    },
    queue: {
      list: (k) => listQueue(k, { dir }),
      takeNext: (k, opts) => takeNext(k, { dir, ...opts }),
      remove: (k, id, opts) => removeQueued(k, id, { dir, ...opts }),
      restore: (item, opts) => restoreQueueItem(item, { dir, ...opts }),
    },
    runner: async ({ message }) => {
      ranMessage = message;
      return { code: 0, lines: [], stderr: '', summary: { status: 'ok', eventCount: 1 } };
    },
    audit: () => {},
    push: { send: async () => {} },
  });
  assert.equal(r1.drained, true);
  assert.equal(ranMessage, 'next queued message');

  // Case 2: empty queue triggers push notification
  let pushedTurn = null;
  const r2 = await settleRecoveredTurn({
    turn: { key, turnId: 't-push', status: 'aborted', principalId: 'owner' },
    repo,
    config,
    live: () => new Map(),
    turns: { latest: () => ({ turnId: 't-push', status: 'aborted' }) },
    queue: { list: () => [] },
    push: { send: async ({ turn }) => { pushedTurn = turn; } },
  });
  assert.equal(r2.drained, false);
  assert.equal(r2.pushed, true);
  assert.equal(pushedTurn?.turnId, 't-push');
});

test('Q13: codexRuntime caches Windows runtime lookup and invalidates on binary mtime change', async () => {
  clearCodexRuntimeCache();
  const dir = tmpDir();
  const fakeBin = path.join(dir, 'codex.exe');
  fs.writeFileSync(fakeBin, 'v1');
  let reads = 0;
  const readWindows = async () => {
    reads += 1;
    return { desktop: fakeBin, variables: {} };
  };
  const env = { LOCALAPPDATA: dir, ProgramFiles: dir };
  const first = await codexRuntime(env, { platform: 'win32', readWindows, useCache: true });
  const second = await codexRuntime(env, { platform: 'win32', readWindows, useCache: true });
  assert.equal(first.command, fakeBin);
  assert.equal(second.command, fakeBin);
  assert.equal(reads, 1);

  // Touch binary with new mtime -> invalidates cache automatically
  const future = new Date(Date.now() + 10_000);
  fs.utimesSync(fakeBin, future, future);
  await codexRuntime(env, { platform: 'win32', readWindows, useCache: true });
  assert.equal(reads, 2);
  clearCodexRuntimeCache();
});

test('Q13: birthAtLaunch resolves current process birth identity cleanly across repeated calls', async () => {
  try {
    const first = await birthAtLaunch(process.pid);
    const second = await birthAtLaunch(process.pid);
    assert.ok(first, 'expected non-null birth identity for current process');
    assert.equal(first, second, 'birth identity should be stable across persistent worker calls');
  } finally {
    shutdownIdentityWorker();
  }
});
