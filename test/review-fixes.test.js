import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from '../src/http/server.js';
import { createAuth } from '../src/http/auth.js';
import { createRepo } from '../src/repo.js';
import { createSessionHub } from '../src/core/session-hub.js';
import { clearSseV1Hubs, notifySessionSuperseded, sseV1Stats } from '../src/http/sse/hub-gateway.js';
import { enqueue, removeQueued } from '../src/runtime/queue.js';
import { startTurn, recoverTurnWithAdapter } from '../src/runtime/turns.js';
import { getStoreRepos } from '../src/infra/store/repos.js';
import { createSession, creationStatus } from '../src/http/handlers/create.js';
import { runProcess } from '../src/agent/spawn.js';
import { checkServiceHealth, runServiceCommand } from '../src/cli/service.js';
import { runDoctorBundle } from '../src/doctor.js';
import { recordUnknownRecord, getUnknownRecordCounts, resetUnknownRecordCounts } from '../src/infra/diagnostics.js';
import { createBatonClient } from '../packages/client-core/client.js';
import { createSessionStream, parseSseV1Chunk } from '../packages/client-core/stream.js';
import { tmpDir, writeJsonl } from './helpers.js';

const TOKEN = 'c'.repeat(64);
const AUTH = { Authorization: `Bearer ${TOKEN}` };

function createSseReader(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  return {
    async nextFrame(filterFn = () => true) {
      for (;;) {
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx).replace(/\r\n/g, '\n');
          buf = buf.slice(idx + 2);
          if (!chunk || chunk.startsWith(':')) continue;
          const lines = chunk.split('\n');
          const id = lines.find((l) => l.startsWith('id: '))?.slice(4) ?? null;
          const event = lines.find((l) => l.startsWith('event: '))?.slice(7) ?? 'message';
          const dataLine = lines.find((l) => l.startsWith('data: '))?.slice(6) ?? '';
          const frame = { id, event, data: dataLine ? JSON.parse(dataLine) : null };
          if (filterFn(frame)) return frame;
        }
        const part = await reader.read();
        if (part.done) throw new Error('SSE stream ended prematurely');
        buf += decoder.decode(part.value, { stream: true });
      }
    },
    cancel: () => reader.cancel().catch(() => {}),
  };
}

async function startFixture() {
  const claudeRoot = tmpDir();
  const cwd = tmpDir();
  const id = crypto.randomUUID();
  const file = writeJsonl(claudeRoot, path.join('proj', `${id}.jsonl`), [
    {
      type: 'user', sessionId: id, uuid: 'u1', cwd, timestamp: '2026-11-28T01:00:00Z',
      message: { role: 'user', content: 'hello review' },
    },
  ]);
  const repo = createRepo({ claudeRoot, codexRoot: tmpDir(), registryRoot: tmpDir(), codexStateFile: null });
  const auth = createAuth({ token: TOKEN });
  const server = createServer({ repo, auth, config: { host: '127.0.0.1', port: 0, allowSend: true } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const key = repo.listChains()[0].members[0].key;
  return {
    base, key, file, cwd, repo, auth,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((r) => server.close(r));
      clearSseV1Hubs();
    },
  };
}

test('review #2 & #5: SSE v1 emits queue.changed & session.superseded and preserves solo-viewer replay buffer', async (t) => {
  const fx = await startFixture();
  t.after(() => fx.close());

  const url = `${fx.base}/api/v1/sessions/${encodeURIComponent(fx.key)}/stream`;
  const res1 = await fetch(url, { headers: AUTH, signal: AbortSignal.timeout(5000) });
  assert.equal(res1.status, 200);
  const r1 = createSseReader(res1.body);
  t.after(() => r1.cancel());

  const snap = await r1.nextFrame((f) => f.event === 'snapshot');
  assert.equal(snap.data.v, 1);

  // Queue mutation emits live queue.changed over SSE v1 (#2)
  const item = enqueue({ key: fx.key, text: 'queued via review test' });
  const qAdd = await r1.nextFrame((f) => f.event === 'queue.changed');
  assert.equal(qAdd.data.queueLength, 1);
  assert.equal(qAdd.data.queued[0].id, item.id);
  const lastIdBeforeDisconnect = qAdd.id;
  assert.ok(lastIdBeforeDisconnect);

  // Disconnect solo viewer (subscriber count 1 -> 0): follower stops, but hub stays cached for replay (#5)
  await r1.cancel();
  for (let i = 0; i < 100 && sseV1Stats().subscribers > 0; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(sseV1Stats().subscribers, 0);
  assert.equal(sseV1Stats().activeFollowers, 0);

  // Queue cancel & session.superseded happen while solo viewer is disconnected
  removeQueued(fx.key, item.id);
  notifySessionSuperseded(fx.key, 'claude:successor');

  // Solo viewer reconnects with Last-Event-ID -> exact replay (NOT resync!)
  const res2 = await fetch(url, {
    headers: { ...AUTH, 'Last-Event-ID': lastIdBeforeDisconnect },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(res2.status, 200);
  const r2 = createSseReader(res2.body);
  t.after(() => r2.cancel());

  const replayedQueue = await r2.nextFrame();
  assert.equal(replayedQueue.event, 'queue.changed');
  assert.equal(replayedQueue.data.queueLength, 0);

  const replayedSuperseded = await r2.nextFrame();
  assert.equal(replayedSuperseded.event, 'session.superseded');
  assert.equal(replayedSuperseded.data.successorKey, 'claude:successor');
});

test('review #6: backpressure gap emits pre-drop resumeCursor, not post-drop cursor', () => {
  const hub = createSessionHub({
    key: 'claude:bp',
    epoch: 'ep-bp',
    maxSubscriberBytes: 100,
  });
  const sent = [];
  let buffered = 0;
  hub.subscribe(
    {
      id: 'slow',
      bufferedBytes: () => buffered,
      send(env) { sent.push(env); return true; },
    },
    { snapshot: { key: 'claude:bp', cursor: { fileId: '1:1', offset: 100 } } },
  );
  // First event succeeds -> subscriber lastCursor advances to 200
  hub.publish('transcript.events', { events: [{ id: 'e1' }] }, { cursor: { fileId: '1:1', offset: 200 } });
  // Socket backs up -> second event (offset 450) is dropped and gap must report resumeCursor=200 (pre-drop!)
  buffered = 500;
  hub.publish('transcript.events', { events: [{ id: 'e2' }] }, { cursor: { fileId: '1:1', offset: 450 } });

  const gap = sent.find((e) => e.type === 'gap');
  assert.ok(gap);
  assert.deepEqual(gap.payload.resumeCursor, { fileId: '1:1', offset: 200 });
});

test('review #4 & #7 & nit #10: client-core stream handles 401/404, loops multi-page catchup, and splits CRLF', async () => {
  // CRLF delimiter parsing
  const crlf = parseSseV1Chunk('id: ep.1\r\nevent: transcript.events\r\ndata: {"events":[]}\r\n\r\n');
  assert.equal(crlf.frames.length, 1);
  assert.equal(crlf.frames[0].type, 'transcript.events');

  // HTTP 401 on stream open calls onUnauthorized and passes BatonApiError (no onHeard, no spin)
  let unauthCalls = 0;
  let heardCalls = 0;
  let streamErr = null;
  const client = createBatonClient({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: async () => new Response(
      JSON.stringify({ error: { code: 'unauthorized', message: 'revoked', fix: 're-pair' } }),
      { status: 401, headers: { 'x-baton': '1', 'content-type': 'application/json' } },
    ),
    onUnauthorized: () => { unauthCalls += 1; },
    onHeard: () => { heardCalls += 1; },
  });
  await new Promise((resolve) => {
    client.stream('claude:x', () => {}, (err) => { streamErr = err; resolve(); });
  });
  assert.equal(unauthCalls, 1);
  assert.equal(heardCalls, 0);
  assert.equal(streamErr?.status, 401);
  assert.equal(streamErr?.code, 'unauthorized');

  // Multi-page ?after= catch-up loops until hasMore=false
  const collected = [];
  let pagesFetched = 0;
  let streamOpenHandler = null;
  const ctrl = createSessionStream({
    key: 'claude:x',
    initialCursor: { fileId: '1:1', offset: 0 },
    openStream: ({ onFrame }) => {
      streamOpenHandler = onFrame;
      return () => {};
    },
    fetchEventsAfter: async (after) => {
      pagesFetched += 1;
      if (after === '1:1:0') {
        return { events: [{ id: 'a' }], cursor: { fileId: '1:1', offset: 10 }, hasMore: true, gap: false };
      }
      if (after === '1:1:10') {
        return { events: [{ id: 'b' }], cursor: { fileId: '1:1', offset: 20 }, hasMore: false, gap: false };
      }
      throw new Error(`unexpected after=${after}`);
    },
    onEvents: (evs) => collected.push(...evs.map((e) => e.id)),
  });
  // Trigger resync frame to invoke multi-page catchUpFromCursor
  streamOpenHandler({ id: 'ep.1', type: 'resync', data: { reason: 'epoch_mismatch', snapshot: { cursor: { fileId: '1:1', offset: 20 } } } });
  for (let i = 0; i < 100 && collected.length < 2; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  ctrl.stop();
  assert.equal(pagesFetched, 2);
  assert.deepEqual(collected, ['a', 'b']);
});

test('review #1 & #9: creations.all persists Claude creation status, adapter recover() derives detached, and startTurn rollback clears receipt', async () => {
  // #9: rollback cleans BOTH turns and receipts
  const dir = tmpDir();
  const key = 'claude:rollback';
  const turnId = crypto.randomUUID();
  assert.throws(() => {
    startTurn(
      { key, turnId, agent: 'claude', prompt: 'hi', request: { id: 'req-rb-1', signature: 'sig1' } },
      { dir, beforePublish: () => { throw new Error('boom'); } },
    );
  }, /boom/);
  const repos = getStoreRepos(dir);
  assert.equal(repos.turns.get(key, turnId), null);
  const orphanReceipt = repos.db.prepare("SELECT * FROM receipts WHERE ref_id = ?").get(turnId);
  assert.equal(orphanReceipt, undefined);

  // #1 (creations.all): non-antigravity creation persists creation row & returns statusUrl
  const claudeRoot = tmpDir();
  const cwd = tmpDir();
  let landedFile = null;
  const repo = createRepo({ claudeRoot, codexRoot: tmpDir(), registryRoot: tmpDir(), codexStateFile: null });
  const created = await createSession({
    repo,
    config: { allowSend: true },
    agent: 'claude',
    cwd,
    message: 'create unified receipt test',
    env: { ...process.env, ANTHROPIC_AUTH_TOKEN: 'test-only' },
    registrar: () => null,
    titler: async () => null,
    pollMs: 25,
    runner: async ({ member }) => {
      landedFile = writeJsonl(claudeRoot, path.join('proj', `${member.providerId}.jsonl`), [
        { type: 'user', sessionId: member.providerId, uuid: 'u1', cwd, timestamp: '2026-11-28T01:00:00Z', message: { role: 'user', content: 'create unified receipt test' } },
        { type: 'assistant', sessionId: member.providerId, uuid: 'a1', timestamp: '2026-11-28T01:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
      ]);
      return { code: 0, lines: [], stderr: '', summary: { status: 'ok', sessionId: member.providerId, tokens: null, eventCount: 1 } };
    },
  });
  assert.equal(created.status, 202);
  assert.equal(created.body.statusUrl, `/api/v1/creations/${created.body.turnId}`);
  await created.settled;
  const st = creationStatus({ turnId: created.body.turnId, principal: { id: 'owner', roots: null }, repo });
  assert.equal(st.status, 200);
  assert.equal(st.body.status, 'identified');
  assert.equal(st.body.key, created.body.key);

  // #1 (adapter recover): dead Claude turn with clean assistant reply settles as derived `detached`
  const recTurnId = crypto.randomUUID();
  const recTurn = startTurn({ key: created.body.key, turnId: recTurnId, agent: 'claude', prompt: 'hi' }, { dir });
  assert.ok(landedFile);
  const recovered = await recoverTurnWithAdapter(
    { ...recTurn, ownerId: 'other-daemon', childPid: 999999 },
    { repo, dir, alive: () => false },
  );
  assert.equal(recovered?.status, 'detached');
  assert.equal(recovered?.derived, true);
});

test('review #8: runProcess detachable=true exposes working detach() that preserves child', async () => {
  const cwd = tmpDir();
  const marker = path.join(cwd, 'detached-survived.txt');
  let handle = null;
  let childPid = null;
  const promise = runProcess({
    command: process.execPath,
    args: ['-e', `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'alive'), 400);`],
    cwd,
    detachable: true,
    runtime: { command: process.execPath, shell: false, env: process.env },
    onStart: (h) => {
      handle = h;
      h.onPid?.((pid) => { childPid = pid; });
    },
  });
  for (let i = 0; i < 100 && !childPid; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(typeof handle?.detach, 'function');
  assert.equal(handle.detach(), true);
  const res = await promise;
  assert.equal(res.detached, true);
  // Child survived detach and finishes writing marker
  for (let i = 0; i < 150 && !fs.existsSync(marker); i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(fs.readFileSync(marker, 'utf8'), 'alive');
});

test('review #10, #11, nit #8: IPv6 service/doctor URLs, plist/systemd hardening, redacted publicUrl, and bounded unknownRecords', async () => {
  // #10: IPv6 URL formatting in checkServiceHealth
  let seenUrl = '';
  const health = await checkServiceHealth({
    host: '::1',
    port: 3002,
    fetchImpl: async (u) => {
      seenUrl = String(u);
      return new Response('{}', { status: 200, headers: { 'x-baton': '1' } });
    },
  });
  assert.equal(health.healthy, true);
  assert.equal(seenUrl, 'http://[::1]:3002/api/v1/health');

  // #10: macOS launchd uses dev.baton.daemon + BATON_DIR; Linux quotes ExecStart + BATON_DIR
  const home = tmpDir();
  const batonDir = tmpDir();
  const mac = await runServiceCommand(['install'], { batonDir, platform: 'darwin', home });
  assert.ok(mac.unitPath.endsWith('dev.baton.daemon.plist'));
  const plist = fs.readFileSync(mac.unitPath, 'utf8');
  assert.match(plist, /<string>dev\.baton\.daemon<\/string>/);
  assert.match(plist, /<key>BATON_DIR<\/key>/);

  const lin = await runServiceCommand(['install'], { batonDir, platform: 'linux', home });
  const unit = fs.readFileSync(lin.unitPath, 'utf8');
  assert.match(unit, /ExecStart=".*"/);
  assert.match(unit, /Environment="BATON_DIR=/);

  // #10: Windows status recognizes Task Scheduler installation & install cleans legacy .lnk shortcuts
  const winStartup = path.join(home, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
  fs.mkdirSync(winStartup, { recursive: true });
  fs.writeFileSync(path.join(winStartup, 'Baton Daemon.lnk'), 'legacy');
  fs.writeFileSync(path.join(winStartup, 'Baton Watchdog.lnk'), 'legacy');
  const winExecCalls = [];
  const winInst = await runServiceCommand(['install'], {
    batonDir,
    platform: 'win32',
    home,
    env: { ...process.env, APPDATA: path.join(home, 'AppData', 'Roaming') },
    exec: (cmd, argv) => {
      winExecCalls.push({ cmd, argv });
      return Buffer.from('Ready\n');
    },
  });
  assert.equal(winInst.ok, true);
  assert.equal(winInst.kind, 'windows-task');
  assert.equal(winInst.windowless, true);
  assert.deepEqual(winInst.removedLegacy, ['Baton Daemon.lnk', 'Baton Watchdog.lnk']);
  assert.equal(fs.existsSync(path.join(winStartup, 'Baton Daemon.lnk')), false);
  assert.equal(fs.existsSync(path.join(winStartup, 'Baton Watchdog.lnk')), false);
  assert.ok(winExecCalls.some((c) => /pwsh/i.test(c.cmd) && c.argv.join(' ').includes('launch-hidden.vbs')));

  const winSt = await runServiceCommand(['status', '--scheduler', 'task'], {
    batonDir,
    platform: 'win32',
    home,
    env: { ...process.env, APPDATA: path.join(home, 'AppData', 'Roaming') },
    exec: () => 'Running\n',
    fetchImpl: async () => new Response('{}', { status: 200, headers: { 'x-baton': '1' } }),
  });
  assert.equal(winSt.installed, true);
  assert.equal(winSt.kind, 'windows-task');
  assert.equal(winSt.taskState, 'Running');

  // Nit #8 + #10: runDoctorBundle handles IPv6 and redacts publicUrl from network check detail
  fs.writeFileSync(path.join(batonDir, 'token'), 't'.repeat(64));
  let diagUrl = '';
  const bundle = await runDoctorBundle({
    batonDir,
    config: { host: '::1', port: 3002, allowSend: false, publicUrl: 'https://secret-tunnel.example.com' },
    fetchImpl: async (u) => {
      diagUrl = String(u);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    probe: async () => ({ ok: false, version: null }),
  });
  assert.equal(diagUrl, 'http://[::1]:3002/api/v1/diagnostics');
  const netCheck = bundle.doctor.checks.find((c) => c.id === 'network');
  assert.ok(!netCheck.detail.includes('secret-tunnel.example.com'));
  assert.match(netCheck.detail, /<configured>/);

  // #11: unknownRecords bounded to <= 100 distinct keys + '(other)'
  resetUnknownRecordCounts();
  for (let i = 0; i < 250; i += 1) {
    recordUnknownRecord('claude', `custom_type_${i}`);
  }
  const counts = getUnknownRecordCounts();
  assert.equal(Object.keys(counts.claude).length, 101);
  assert.equal(counts.claude['(other)'], 150);
  resetUnknownRecordCounts();
});
