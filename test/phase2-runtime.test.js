import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createAdaptiveFollower, readEventsAfter, statFileIdentity } from '../src/infra/fs/follower.js';
import { createEventStream, spawnSupervised } from '../src/infra/process/supervisor.js';
import { createRuntime } from '../src/app/runtime.js';
import { createRepo } from '../src/repo.js';
import { pidAlive } from '../src/runtime/live.js';
import { tmpDir, writeJsonl } from './helpers.js';

// ── 1. Adaptive Follower: 16 Subscribers = Same Disk Reads as 1 (§13.3, §6.4) ─

test('Adaptive follower shares 1 reader across 16 subscribers, counts events, and resyncs on truncation', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'session.jsonl');
  const line1 = JSON.stringify({
    type: 'user',
    uuid: 'u1',
    sessionId: 's1',
    cwd: dir,
    timestamp: '2026-11-28T00:00:00Z',
    message: { role: 'user', content: 'hello' },
  });
  fs.writeFileSync(file, `${line1}\n`);

  const member = { key: 'claude:s1', agent: 'claude', providerId: 's1', file };
  const runtime = createRuntime({
    repo: { getSession: (k) => (k === member.key ? member : null) },
    storeDir: dir,
  });

  const actor = runtime.registry.getOrCreate(member.key, { agent: 'claude' });
  const received = Array.from({ length: 16 }, () => []);
  const unsubs = [];
  for (let i = 0; i < 16; i += 1) {
    const res = actor.hub.subscribe(
      { id: `sub-${i}`, send: (env) => received[i].push(env) },
      { snapshot: actor.snapshot() },
    );
    assert.equal(res.ok, true);
    unsubs.push(res.unsubscribe);
  }

  const follower = runtime.followers.get(member.key);
  assert.ok(follower, 'single follower created when subscribers attach');
  assert.equal(runtime.followers.size, 1, '16 subscribers share exactly 1 follower');
  assert.equal(follower.mode, 'idle');

  const beforeReads = follower.stats().readCount;
  const line2 = JSON.stringify({
    type: 'assistant',
    uuid: 'a1',
    sessionId: 's1',
    timestamp: '2026-11-28T00:00:01Z',
    message: { role: 'assistant', content: [{ type: 'text', text: 'world' }] },
  });
  fs.appendFileSync(file, `${line2}\n`);
  follower.tick();

  // Exactly 1 disk read served all 16 subscribers!
  assert.equal(follower.stats().readCount - beforeReads, 1);
  for (let i = 0; i < 16; i += 1) {
    const evFrame = received[i].find((e) => e.type === 'transcript.events');
    assert.ok(evFrame, `subscriber ${i} received transcript.events`);
    assert.equal(evFrame.payload.events[0].text, 'world');
  }

  // Truncation triggers resync to all subscribers (§6.3)
  fs.writeFileSync(file, '');
  follower.tick();
  assert.equal(received[0].at(-1).type, 'resync');
  assert.equal(received[0].at(-1).payload.reason, 'file_truncated');

  // Unsubscribing all stops and removes the follower (P12)
  for (const u of unsubs) u();
  assert.equal(runtime.followers.size, 0);
  await runtime.shutdown();
});

// ── 2. Forward Catchup (`?after=<fileId>:<offset>`, §9.3) ────────────────────

test('readEventsAfter returns events after cursor, 409 stale on fileId mismatch, and gap on huge jump', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'catchup.jsonl');
  const mk = (id, text) => `${JSON.stringify({
    type: 'assistant',
    uuid: id,
    sessionId: 's1',
    timestamp: '2026-11-28T00:00:00Z',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  })}\n`;

  fs.writeFileSync(file, mk('a1', 'first'));
  const id1 = statFileIdentity(file);
  assert.ok(id1);

  fs.appendFileSync(file, mk('a2', 'second') + mk('a3', 'third'));
  const member = { key: 'claude:c', agent: 'claude', file };

  // Valid cursor -> returns only newly appended events
  const ok = await readEventsAfter(member, { fileId: id1.fileId, offset: id1.size });
  assert.equal(ok.stale, false);
  assert.equal(ok.gap, false);
  assert.deepEqual(ok.events.map((e) => e.text), ['second', 'third']);

  // Stale fileId -> signals 409 cursor_stale with fresh cursor
  const stale = await readEventsAfter(member, { fileId: 'wrong:999', offset: 0 });
  assert.equal(stale.stale, true);
  assert.equal(stale.cursor.fileId, id1.fileId);

  // Huge gap (> maxBytes) -> sets gap: true and nextBefore
  const gapped = await readEventsAfter(member, { fileId: id1.fileId, offset: 0, maxBytes: 120 });
  assert.equal(gapped.gap, true);
  assert.ok(typeof gapped.nextBefore === 'number');
});

// ── 3. Unified CreationRunner + Adopt Handoff (§5.4) ─────────────────────────

test('CreationRunner lands via single-path expectedSession without listChains and hands off via Adopt', async () => {
  const dir = tmpDir();
  const key = 'mock:new-session';
  let listCalls = 0;
  let sessionExists = false;
  const member = { key, agent: 'mock', providerId: 'prov-1', cwd: dir };

  const runtime = createRuntime({
    repo: {
      getSession: (k) => (sessionExists && k === key ? member : null),
      listChains: () => { listCalls += 1; return sessionExists ? [{ chainKey: key, agent: 'mock', members: [member] }] : []; },
    },
    storeDir: dir,
  });

  const stream = createEventStream();
  const done = Promise.withResolvers();
  let landedHookCalled = false;

  const customRuntime = createRuntime({
    repo: {
      getSession: (k) => (sessionExists && k === key ? member : null),
      listChains: () => { listCalls += 1; return []; },
    },
    storeDir: dir,
    onLandedHook: () => { landedHookCalled = true; },
  });

  const creationPromise = customRuntime.creationRunner.startCreation(
    { agent: 'mock', cwd: dir, text: 'hello new session' },
    {
      plan: { expectedKey: key },
      expectedSession: (plan, ev) => (ev?.type === 'thread.started' ? { key: plan.expectedKey, providerId: ev.threadId, agent: 'mock' } : null),
      launch: async () => ({
        channel: 'cli',
        canStop: true,
        events: stream.iterable,
        done: done.promise,
        stop: async () => { done.resolve({ outcome: 'aborted', eventCount: 0 }); return { ok: true }; },
      }),
      pollMs: 20,
      landWaitMs: 2000,
    },
  );

  // Simulate session file appearing and adapter emitting thread.started
  sessionExists = true;
  stream.push({ type: 'thread.started', threadId: 'prov-1' });

  const res = await creationPromise;
  assert.equal(res.kind, 'Accepted');
  assert.equal(res.status, 'landed');
  assert.equal(res.key, key);
  assert.equal(res.statusUrl, `/api/v1/creations/${res.creationId}`);
  assert.equal(listCalls, 0, 'expectedSession landing must NOT call full listChains() scan (Q5)');
  assert.equal(landedHookCalled, true);

  // Creation status query works
  const statusRes = customRuntime.creationRunner.getStatus(res.creationId);
  assert.equal(statusRes.kind, 'Ok');
  assert.equal(statusRes.creation.status, 'landed');

  // Actor has adopted the running turn and reports busy=true
  await new Promise((r) => setImmediate(r));
  const actor = customRuntime.registry.get(key);
  assert.ok(actor);
  assert.equal(actor.isBusy, true);

  // Completing the adopted execution transitions turn through unified TurnEnded pipeline
  done.resolve({ outcome: 'ok', eventCount: 2 });
  stream.close();
  for (let i = 0; i < 400 && actor.isBusy; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(actor.isBusy, false);
  assert.equal(actor.currentTurn.outcome, 'ok');

  await runtime.shutdown();
  await customRuntime.shutdown();
});

// ── 4. Derived Session List Snapshot Benchmark (300 chains p95 <= 150ms, §13.3)

test('Derived session list snapshot serves 300 synthetic chains with p95 <= 150ms (§6.5b, §13.3)', () => {
  const claudeRoot = tmpDir();
  const proj = path.join(claudeRoot, 'C--bench');
  fs.mkdirSync(proj, { recursive: true });
  for (let i = 0; i < 300; i += 1) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    writeJsonl(claudeRoot, path.join('C--bench', `${id}.jsonl`), [
      {
        type: 'user',
        sessionId: id,
        uuid: `u-${i}`,
        cwd: 'C:\\bench',
        timestamp: '2026-11-28T00:00:00Z',
        message: { role: 'user', content: `Task ${i}` },
      },
    ]);
  }
  const stateFile = path.join(tmpDir(), 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ 'electron-persisted-atom-state': { 'thread-descriptions-v1': {} } }));
  const repo = createRepo({
    claudeRoot,
    codexRoot: tmpDir(),
    registryRoot: tmpDir(),
    codexStateFile: stateFile,
  });

  // Warm scan
  const warm = repo.listChains();
  assert.equal(warm.length, 300);

  // Measure 20 cached calls
  const samples = [];
  for (let i = 0; i < 20; i += 1) {
    const t0 = performance.now();
    const chains = repo.listChains();
    samples.push(performance.now() - t0);
    assert.equal(chains.length, 300);
  }
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.floor(samples.length * 0.95)];
  assert.ok(p95 <= 150, `Expected 300-chain p95 <= 150ms, got ${p95.toFixed(1)}ms`);

  // Verify instant invalidation when 1 file changes
  const firstId = '00000000-0000-4000-8000-000000000000';
  fs.appendFileSync(
    path.join(proj, `${firstId}.jsonl`),
    `${JSON.stringify({ type: 'custom-title', customTitle: 'Renamed Live' })}\n`,
  );
  const updated = repo.listChains();
  const renamed = updated.flatMap((c) => c.members).find((m) => m.providerId === firstId);
  assert.equal(renamed?.title, 'Renamed Live');
});

// ── 5. Empirical Child-Survival Test (§6.7, ADR-9) ───────────────────────────

test('Empirical §6.7 shutdownPolicy test: kill stops worker tree, detach allows grandchild to survive parent exit', { timeout: 15_000 }, async () => {
  const dir = tmpDir();

  // Mode A: default shutdownPolicy='kill' stops child cleanly
  const workerA = path.join(dir, 'worker-kill.cjs');
  fs.writeFileSync(workerA, "process.stdin.resume(); process.stdin.on('end', () => console.log('READY')); setTimeout(() => {}, 10000);\n");
  const execA = spawnSupervised({
    command: process.execPath,
    args: [workerA],
    cwd: dir,
    message: 'ping',
    runtime: { command: process.execPath, shell: false, env: process.env },
  });
  const idA = await execA.identity;
  assert.ok(idA?.pid && pidAlive(idA.pid));
  await execA.stop('shutdown');
  const resA = await execA.done;
  assert.equal(resA.outcome, 'aborted');
  assert.equal(pidAlive(idA.pid), false);

  // Mode B: shutdownPolicy='detach' — real parent Node process spawns a detached grandchild
  // writing a completion marker after parent exits, proving empirical child survival on this OS!
  const markerFile = path.join(dir, 'survived.txt');
  const pidFile = path.join(dir, 'grandchild.pid');
  const grandchildScript = path.join(dir, 'grandchild.cjs');
  const parentScript = path.join(dir, 'parent.mjs');

  fs.writeFileSync(
    grandchildScript,
    `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setTimeout(() => { fs.writeFileSync(${JSON.stringify(markerFile)}, 'SURVIVED:' + process.pid); process.exit(0); }, 400);
`,
  );
  fs.writeFileSync(
    parentScript,
    `import { spawnSupervised } from ${JSON.stringify(new URL('../src/infra/process/supervisor.js', import.meta.url).href)};
const exec = spawnSupervised({
  command: process.execPath,
  args: [${JSON.stringify(grandchildScript)}],
  cwd: ${JSON.stringify(dir)},
  message: 'go',
  detachable: true,
  runtime: { command: process.execPath, shell: false, env: process.env },
});
await exec.identity;
exec.detach();
process.exit(0);
`,
  );

  const parentExit = await new Promise((resolve) => {
    const p = spawn(process.execPath, [parentScript], { cwd: dir, windowsHide: true, stdio: 'ignore' });
    p.on('close', resolve);
  });
  assert.equal(parentExit, 0);

  // Wait up to 3s for detached grandchild to finish writing its marker after parent exited
  let survived = false;
  for (let i = 0; i < 30; i += 1) {
    if (fs.existsSync(markerFile)) {
      survived = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(survived, true, `Detached grandchild must survive parent exit on ${process.platform}`);
  assert.match(fs.readFileSync(markerFile, 'utf8'), /^SURVIVED:\d+$/);

  // Clean up follower helper import assertion
  assert.equal(typeof createAdaptiveFollower, 'function');
});
