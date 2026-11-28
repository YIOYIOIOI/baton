import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { createServer } from '../src/http/server.js';
import { createAuth } from '../src/http/auth.js';
import { createRepo } from '../src/repo.js';
import { sseV1Stats } from '../src/http/sse/hub-gateway.js';
import { tmpDir, writeJsonl } from './helpers.js';

const TOKEN = 'b'.repeat(64);
const AUTH_HEADERS = { Authorization: `Bearer ${TOKEN}` };

async function startPerfServer(repo) {
  const auth = createAuth({ token: TOKEN });
  const server = createServer({
    repo,
    auth,
    config: { host: '127.0.0.1', port: 0, allowSend: true },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function createSseReader(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  return {
    async nextEvent(wanted) {
      for (;;) {
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (!frame.includes(`event: ${wanted}`)) continue;
          const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
          const idLine = frame.split('\n').find((l) => l.startsWith('id: '));
          return {
            id: idLine ? idLine.slice(4).trim() : null,
            data: dataLine ? JSON.parse(dataLine.slice(6)) : null,
          };
        }
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`SSE closed before event: ${wanted}`);
        buf += decoder.decode(chunk.value, { stream: true });
      }
    },
    cancel: () => reader.cancel().catch(() => {}),
  };
}

test('perf baseline (§13.3): 300 synthetic chains GET /api/v1/sessions p95 <= 150ms', { timeout: 30_000 }, async (t) => {
  const claudeRoot = tmpDir();
  const cwd = tmpDir();
  const projDir = path.join(claudeRoot, 'perf-300');
  fs.mkdirSync(projDir, { recursive: true });
  const baseTime = Date.parse('2026-11-28T00:00:00Z');

  for (let i = 0; i < 300; i += 1) {
    const id = crypto.randomUUID();
    const ts1 = new Date(baseTime + i * 2000).toISOString();
    const ts2 = new Date(baseTime + i * 2000 + 1000).toISOString();
    const content = [
      JSON.stringify({
        type: 'user',
        sessionId: id,
        uuid: `u-${i}`,
        cwd,
        timestamp: ts1,
        message: { role: 'user', content: `Synthetic chain prompt #${i}` },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: id,
        uuid: `a-${i}`,
        timestamp: ts2,
        isSidechain: false,
        message: { role: 'assistant', content: [{ type: 'text', text: `Synthetic chain reply #${i}` }] },
      }),
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(projDir, `${id}.jsonl`), content);
  }

  const repo = createRepo({
    claudeRoot,
    codexRoot: tmpDir(),
    registryRoot: tmpDir(),
    codexStateFile: null,
  });
  const srv = await startPerfServer(repo);
  t.after(() => srv.close());

  // Warm the repo head/tail caches once (steady-state list refresh).
  const warmRes = await fetch(`${srv.base}/api/v1/sessions`, { headers: AUTH_HEADERS });
  assert.equal(warmRes.status, 200);
  const warmBody = await warmRes.json();
  assert.equal(warmBody.chains.length, 300);

  const samples = [];
  for (let i = 0; i < 15; i += 1) {
    const start = performance.now();
    const res = await fetch(`${srv.base}/api/v1/sessions`, { headers: AUTH_HEADERS });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.chains.length, 300);
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.ceil(samples.length * 0.95) - 1];
  assert.ok(
    p95 <= 150,
    `GET /api/v1/sessions (300 chains) p95=${p95.toFixed(1)}ms exceeded 150ms gate (samples: ${samples.map((n) => n.toFixed(1)).join(', ')})`,
  );
});

test('perf baseline (§13.3): SSE v1 first snapshot <= 300ms and 16 concurrent subscribers share 1 follower', { timeout: 30_000 }, async (t) => {
  const claudeRoot = tmpDir();
  const cwd = tmpDir();
  const id = crypto.randomUUID();
  const file = writeJsonl(claudeRoot, path.join('sse-perf', `${id}.jsonl`), [
    {
      type: 'user',
      sessionId: id,
      uuid: 'u1',
      cwd,
      timestamp: '2026-11-28T01:00:00Z',
      message: { role: 'user', content: 'perf sse greeting' },
    },
  ]);
  const repo = createRepo({
    claudeRoot,
    codexRoot: tmpDir(),
    registryRoot: tmpDir(),
    codexStateFile: null,
  });
  const key = repo.listChains()[0].members[0].key;
  const srv = await startPerfServer(repo);
  t.after(() => srv.close());

  const streamUrl = `${srv.base}/api/v1/sessions/${encodeURIComponent(key)}/stream`;

  // Gate: SSE connect to first snapshot <= 300ms.
  const t0 = performance.now();
  const firstRes = await fetch(streamUrl, { headers: AUTH_HEADERS, signal: AbortSignal.timeout(5000) });
  assert.equal(firstRes.status, 200);
  const firstReader = createSseReader(firstRes.body);
  const firstSnap = await firstReader.nextEvent('snapshot');
  const firstMs = performance.now() - t0;
  assert.equal(firstSnap.data?.v, 1);
  assert.ok(firstMs <= 300, `SSE v1 first snapshot took ${firstMs.toFixed(1)}ms (gate: <= 300ms)`);

  // Gate: 16 concurrent SSE subscribers on one session share exactly 1 follower.
  const readers = [firstReader];
  const controllers = [];
  t.after(async () => {
    for (const c of controllers) c.abort();
    await Promise.all(readers.map((r) => r.cancel()));
  });

  const extraSnaps = await Promise.all(
    Array.from({ length: 15 }, async () => {
      const ac = new AbortController();
      controllers.push(ac);
      const res = await fetch(streamUrl, { headers: AUTH_HEADERS, signal: ac.signal });
      assert.equal(res.status, 200);
      const reader = createSseReader(res.body);
      readers.push(reader);
      return reader.nextEvent('snapshot');
    }),
  );
  assert.equal(extraSnaps.length, 15);
  assert.equal(readers.length, 16);

  const diagRes = await fetch(`${srv.base}/api/v1/diagnostics`, { headers: AUTH_HEADERS });
  assert.equal(diagRes.status, 200);
  const diag = await diagRes.json();
  assert.equal(diag.followerCount, 1, `expected 1 shared follower, got ${diag.followerCount}`);
  assert.equal(diag.sseConnections, 16, `expected 16 SSE connections, got ${diag.sseConnections}`);
  const stats = sseV1Stats();
  assert.equal(stats.activeFollowers, 1);
  assert.equal(stats.subscribers, 16);

  // Append a single record and assert fan-out delivers it to all 16 subscribers.
  const liveText = 'shared follower fan-out event';
  fs.appendFileSync(
    file,
    `${JSON.stringify({
      type: 'assistant',
      sessionId: id,
      uuid: 'a-live',
      timestamp: '2026-11-28T01:00:05Z',
      isSidechain: false,
      message: { role: 'assistant', content: [{ type: 'text', text: liveText }] },
    })}\n`,
  );

  const delivered = await Promise.all(readers.map((r) => r.nextEvent('transcript.events')));
  for (const frame of delivered) {
    assert.ok(
      frame.data?.events?.some((e) => e.text === liveText),
      'every subscriber must receive the fanned-out transcript event',
    );
  }
});

test('perf baseline (§13.3): 175 MB large sparse transcript open reads <= 8 MB', { timeout: 30_000 }, async (t) => {
  const claudeRoot = tmpDir();
  const cwd = tmpDir();
  const id = crypto.randomUUID();
  const projDir = path.join(claudeRoot, 'sparse-175m');
  fs.mkdirSync(projDir, { recursive: true });
  const largeFile = path.join(projDir, `${id}.jsonl`);

  const targetSize = 175 * 1024 * 1024;
  const headLine = `${JSON.stringify({
    type: 'user',
    sessionId: id,
    uuid: 'u-head',
    cwd,
    timestamp: '2026-11-28T00:00:00Z',
    message: { role: 'user', content: 'head record of 175 MB sparse transcript' },
  })}\n`;

  const tailLines = [];
  for (let i = 0; i < 60; i += 1) {
    tailLines.push(JSON.stringify({
      type: 'assistant',
      sessionId: id,
      uuid: `a-tail-${i}`,
      timestamp: new Date(Date.parse('2026-11-28T02:00:00Z') + i * 1000).toISOString(),
      isSidechain: false,
      message: { role: 'assistant', content: [{ type: 'text', text: `tail message #${i}` }] },
    }));
  }
  const tailBuf = Buffer.from(`\n${tailLines.join('\n')}\n`, 'utf8');

  fs.writeFileSync(largeFile, headLine);
  if (process.platform === 'win32') {
    try {
      execFileSync('fsutil', ['sparse', 'setflag', largeFile], { stdio: 'ignore' });
    } catch {
      // Fallback: NTFS still writes cleanly without sparse flag if fsutil is restricted.
    }
  }
  const fd = fs.openSync(largeFile, 'r+');
  try {
    const tailOffset = targetSize - tailBuf.length;
    fs.writeSync(fd, tailBuf, 0, tailBuf.length, tailOffset);
  } finally {
    fs.closeSync(fd);
  }
  t.after(() => {
    fs.rmSync(largeFile, { force: true });
  });

  assert.equal(fs.statSync(largeFile).size, targetSize);

  const repo = createRepo({
    claudeRoot,
    codexRoot: tmpDir(),
    registryRoot: tmpDir(),
    codexStateFile: null,
  });
  const key = repo.listChains()[0].members[0].key;
  const srv = await startPerfServer(repo);
  t.after(() => srv.close());

  // Measure actual bytes read via fs.readSync during GET /api/v1/sessions/:key/events?limit=50.
  let bytesRead = 0;
  const origReadSync = fs.readSync;
  fs.readSync = function wrappedReadSync(...args) {
    const n = origReadSync.apply(this, args);
    if (typeof n === 'number' && n > 0) bytesRead += n;
    return n;
  };
  let res;
  let body;
  try {
    res = await fetch(`${srv.base}/api/v1/sessions/${encodeURIComponent(key)}/events?limit=50`, {
      headers: AUTH_HEADERS,
    });
    body = await res.json();
  } finally {
    fs.readSync = origReadSync;
  }

  assert.equal(res.status, 200);
  assert.equal(body.events.length, 50);
  assert.equal(body.events.at(-1)?.text, 'tail message #59');
  assert.notEqual(body.nextBefore, null);
  assert.ok(
    bytesRead > 0 && bytesRead <= 8 * 1024 * 1024,
    `opening 175 MB transcript read ${(bytesRead / (1024 * 1024)).toFixed(2)} MB (gate: <= 8 MB)`,
  );
});
