import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createTurnState,
  transitionTurn,
  canStopTurn,
  IllegalTransitionError,
} from '../src/core/turn-fsm.js';
import {
  createCreationState,
  transitionCreation,
} from '../src/core/creation-fsm.js';
import { decideSendPolicy } from '../src/core/queue-policy.js';
import { EVENT_TYPES, formatEventId, parseEventId } from '../src/core/events.js';
import { createSessionHub } from '../src/core/session-hub.js';
import { createSessionActor, MAX_GOAL_RUNS } from '../src/core/session-actor.js';
import { createActorRegistry } from '../src/core/actor-registry.js';
import { createHostMonitor } from '../src/core/host-monitor.js';
import { getStoreRepos } from '../src/infra/store/repos.js';
import { tmpDir } from './helpers.js';

// ── 1. Architecture Purity Guard (§13.2) ─────────────────────────────────────

test('src/core/* has zero I/O imports and zero agent-name literals (§13.2)', () => {
  const coreDir = path.resolve('src/core');
  const files = fs.readdirSync(coreDir).filter((f) => f.endsWith('.js'));
  assert.ok(files.length >= 7);
  const forbiddenImport = /from\s+['"]node:(fs|http|https|child_process|sqlite|net|tls)['"]/;
  const agentLiteral = /['"](claude|codex|antigravity)['"]/;
  for (const file of files) {
    const content = fs.readFileSync(path.join(coreDir, file), 'utf8');
    assert.equal(forbiddenImport.test(content), false, `Forbidden I/O import in src/core/${file}`);
    assert.equal(agentLiteral.test(content), false, `Forbidden agent literal in src/core/${file}`);
  }
});

// ── 2. Turn FSM (§5.2) ───────────────────────────────────────────────────────

test('Turn FSM enforces explicit transition table and rejects illegal transitions', () => {
  let t = createTurnState({ turnId: 't1', key: 'a:k', agent: 'mock' });
  assert.equal(t.state, 'dispatching');
  assert.equal(canStopTurn(t), true);

  t = transitionTurn(t, { type: 'started', subState: 'owned', identity: { pid: 1234, birth: 'win32:99' } });
  assert.equal(t.state, 'running');
  assert.equal(t.subState, 'owned');
  assert.equal(t.childPid, 1234);

  t = transitionTurn(t, { type: 'orphan' });
  assert.equal(t.state, 'orphaned');
  assert.equal(canStopTurn(t), true, 'orphaned turn with verified pid+birth is stoppable');

  t = transitionTurn(t, { type: 'stop', reason: 'user stop' });
  assert.equal(t.state, 'stopping');

  t = transitionTurn(t, { type: 'end', outcome: 'aborted', eventCount: 0 });
  assert.equal(t.state, 'ended');
  assert.equal(t.outcome, 'aborted');
  assert.equal(canStopTurn(t), false);

  // Terminal state cannot transition further
  assert.throws(() => transitionTurn(t, { type: 'started' }), IllegalTransitionError);
  assert.throws(() => transitionTurn(t, { type: 'stop' }), IllegalTransitionError);

  // Monitored turn cannot be stopped
  let mon = createTurnState({ turnId: 't2', key: 'a:k', agent: 'mock' });
  mon = transitionTurn(mon, { type: 'started', subState: 'monitored', canStop: false });
  assert.equal(canStopTurn(mon), false);
  assert.throws(() => transitionTurn(mon, { type: 'stop' }), IllegalTransitionError);

  // Zero-event ok classifies as anomaly
  const anom = transitionTurn(mon, { type: 'end', outcome: 'ok', eventCount: 0 });
  assert.equal(anom.outcome, 'anomaly');
});

// ── 3. Creation FSM (§5.4) ───────────────────────────────────────────────────

test('Creation FSM enforces requested -> spawned -> landed/unconfirmed/failed', () => {
  let c = createCreationState({ id: 'c1', agent: 'mock', cwd: '/proj' });
  assert.equal(c.state, 'requested');
  assert.throws(() => transitionCreation(c, { type: 'land', key: 'mock:1' }), IllegalTransitionError);

  c = transitionCreation(c, { type: 'spawned', delivery: 'cli', providerId: 'p1' });
  assert.equal(c.state, 'spawned');

  c = transitionCreation(c, { type: 'unconfirm', delivery: 'unknown' });
  assert.equal(c.state, 'unconfirmed');

  c = transitionCreation(c, { type: 'land', key: 'mock:1' });
  assert.equal(c.state, 'landed');
  assert.equal(c.key, 'mock:1');

  assert.throws(() => transitionCreation(c, { type: 'fail' }), IllegalTransitionError);
});

// ── 4. Queue Policy Decision Table (§5.5) ────────────────────────────────────

test('decideSendPolicy matches every cell of §5.5 decision table', () => {
  const owned = transitionTurn(createTurnState({ turnId: '1', key: 'k', agent: 'm' }), { type: 'started', subState: 'owned' });
  const monitored = transitionTurn(createTurnState({ turnId: '2', key: 'k', agent: 'm' }), { type: 'started', subState: 'monitored', canStop: false });
  const orphanStoppable = transitionTurn(
    transitionTurn(createTurnState({ turnId: '3', key: 'k', agent: 'm' }), { type: 'started', subState: 'owned', identity: { pid: 10, birth: 'b1' } }),
    { type: 'orphan' },
  );
  const orphanUnverified = transitionTurn(
    transitionTurn(createTurnState({ turnId: '4', key: 'k', agent: 'm' }), { type: 'started', subState: 'owned' }),
    { type: 'orphan' },
  );
  const unconfirmed = transitionTurn(owned, { type: 'end', outcome: 'unconfirmed', eventCount: 0 });

  // Idle & waiting -> start immediately
  assert.equal(decideSendPolicy({ when: 'auto', turn: null, host: 'idle' }).action, 'start');
  assert.equal(decideSendPolicy({ when: 'auto', turn: null, host: 'waiting' }).action, 'start');

  // Owned running
  assert.equal(decideSendPolicy({ when: 'auto', turn: owned }).action, 'enqueue');
  assert.equal(decideSendPolicy({ when: 'now', turn: owned }).action, 'enqueue');
  assert.equal(decideSendPolicy({ when: 'interrupt', turn: owned }).action, 'interrupt_enqueue_front');

  // Monitored running
  assert.equal(decideSendPolicy({ when: 'auto', turn: monitored }).action, 'enqueue');
  assert.equal(decideSendPolicy({ when: 'interrupt', turn: monitored }).action, 'reject');

  // Orphaned: stoppable when pid+birth verified, rejected otherwise
  assert.equal(decideSendPolicy({ when: 'interrupt', turn: orphanStoppable }).action, 'interrupt_enqueue_front');
  assert.equal(decideSendPolicy({ when: 'interrupt', turn: orphanUnverified }).action, 'reject');

  // Host busy
  assert.equal(decideSendPolicy({ when: 'auto', turn: null, host: 'busy' }).action, 'enqueue');
  assert.equal(decideSendPolicy({ when: 'now', turn: null, host: 'busy' }).action, 'start');
  assert.equal(decideSendPolicy({ when: 'interrupt', turn: null, host: 'busy' }).action, 'start');

  // Unconfirmed previous turn
  assert.equal(decideSendPolicy({ when: 'auto', turn: unconfirmed, host: 'idle' }).action, 'enqueue');
  assert.equal(decideSendPolicy({ when: 'now', turn: unconfirmed, host: 'idle' }).action, 'start');
  assert.equal(decideSendPolicy({ when: 'interrupt', turn: unconfirmed, host: 'idle' }).action, 'start');
});

// ── 5. SessionHub (§6.3, §6.6) ───────────────────────────────────────────────

test('SessionHub supports Last-Event-ID replay, resync on eviction/epoch mismatch, max 16 subs, and backpressure gap', () => {
  assert.deepEqual(parseEventId(formatEventId('ep1', 42)), { epoch: 'ep1', seq: 42 });
  assert.equal(parseEventId('bad'), null);

  const hub = createSessionHub({
    key: 'mock:s1',
    epoch: 'ep1',
    maxRingItems: 3,
    maxSubscribers: 2,
    maxSubscriberBytes: 100,
  });

  const gotA = [];
  const subA = hub.subscribe(
    { id: 'a', send: (env) => { gotA.push(env); }, bufferedBytes: () => 0 },
    { snapshot: { running: false } },
  );
  assert.equal(subA.ok, true);
  assert.equal(subA.mode, 'snapshot');
  assert.equal(gotA[0].type, EVENT_TYPES.SNAPSHOT);

  // Publish 5 events -> ring retains last 3 (seq 3, 4, 5)
  for (let i = 1; i <= 5; i += 1) {
    hub.publish(EVENT_TYPES.TRANSCRIPT_EVENTS, { events: [{ id: `e${i}` }] }, { cursor: { fileId: 'f1', offset: i * 10 } });
  }
  assert.equal(hub.stats().ringItems, 3);

  // Max subscribers cap (2)
  const gotB = [];
  let bBuffered = 0;
  const subB = hub.subscribe(
    { id: 'b', send: (env) => { gotB.push(env); }, bufferedBytes: () => bBuffered },
    { lastEventId: 'ep1.3', snapshot: { running: false } },
  );
  assert.equal(subB.ok, true);
  assert.equal(subB.mode, 'replay');
  assert.deepEqual(gotB.map((e) => e.seq), [4, 5]);

  const rejected = hub.subscribe({ id: 'c', send: () => {} }, { snapshot: {} });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.httpStatus, 429);

  // Backpressure on subB (>100 bytes) emits gap with pre-drop cursor (offset 50) instead of disconnecting, then auto-resumes when drained
  bBuffered = 500;
  hub.publish(EVENT_TYPES.TRANSCRIPT_EVENTS, { events: [{ id: 'e6' }] }, { cursor: { fileId: 'f1', offset: 60 } });
  assert.equal(gotB.at(-1).type, EVENT_TYPES.GAP);
  assert.deepEqual(gotB.at(-1).payload.resumeCursor, { fileId: 'f1', offset: 50 });
  assert.equal(hub.subscriberCount, 2, 'subscriber stays connected in pull mode');

  bBuffered = 0;
  hub.publish(EVENT_TYPES.TRANSCRIPT_EVENTS, { events: [{ id: 'e7' }] }, { cursor: { fileId: 'f1', offset: 70 } });
  assert.equal(gotB.at(-1).type, EVENT_TYPES.TRANSCRIPT_EVENTS);

  // Evicted seq or different epoch triggers resync
  subA.unsubscribe();
  const gotC = [];
  const subC = hub.subscribe(
    { id: 'c', send: (env) => { gotC.push(env); } },
    { lastEventId: 'ep1.1', snapshot: { seq: 7 } },
  );
  assert.equal(subC.mode, 'resync');
  assert.equal(gotC[0].type, EVENT_TYPES.RESYNC);
  assert.equal(gotC[0].payload.reason, 'history_evicted');

  subB.unsubscribe();
  const gotD = [];
  const subD = hub.subscribe(
    { id: 'd', send: (env) => { gotD.push(env); } },
    { lastEventId: 'old-epoch.7', snapshot: { seq: 7 } },
  );
  assert.equal(subD.mode, 'resync');
  assert.equal(gotD[0].payload.reason, 'epoch_mismatch');
});

// ── 6. Randomized Property Test on SessionActor (§13.1) ──────────────────────

test('Property test: SessionActor guarantees max 1 active turn & idempotent requestId under 200 randomized commands', async () => {
  const dir = tmpDir();
  const repos = getStoreRepos(dir);
  const key = 'mock:prop-session';

  let runningNow = 0;
  let maxConcurrent = 0;
  const activeDeferreds = new Map();
  const launchedRequestIds = new Map();

  const actor = createSessionActor({
    key,
    agent: 'mock',
    epoch: 'ep-prop',
    store: {
      latestTurn: (k) => repos.turns.latest(k),
      listQueue: (k) => repos.queue.list(k),
      acceptTurnOrEnqueue: (input) => repos.atomic.acceptTurnOrEnqueue(input),
      endTurnAndPeekNext: (input) => repos.atomic.endTurnAndPeekNext(input),
      updateTurnControl: (k, id, fields) => repos.turns.updateControl(k, id, fields),
      removeQueued: (k, id) => repos.queue.remove(k, id),
      promoteQueued: (k, id) => repos.queue.promote(k, id),
    },
    launcher: {
      async launch(intent) {
        runningNow += 1;
        maxConcurrent = Math.max(maxConcurrent, runningNow);
        assert.equal(runningNow, 1, 'Invariant violated: >1 concurrent turn running on same session!');
        const d = Promise.withResolvers();
        activeDeferreds.set(intent.turnId, d);
        return {
          channel: 'cli',
          canStop: true,
          identity: Promise.resolve({ pid: 1000 + runningNow, birth: 'mock:1' }),
          done: d.promise.finally(() => { runningNow -= 1; }),
          async stop() {
            d.resolve({ outcome: 'aborted', eventCount: 0 });
            return { ok: true };
          },
        };
      },
    },
  });

  // Deterministic PRNG (Mulberry32) so failures are 100% reproducible
  let seed = 0x517cc1b7;
  const rand = () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const seenReceipts = new Map(); // reqId -> { sig, queueId, turnId }

  for (let step = 0; step < 200; step += 1) {
    const r = rand();
    if (r < 0.45) {
      // Send (sometimes replaying a previous requestId!)
      const replay = seenReceipts.size > 0 && rand() < 0.25;
      const reqId = replay
        ? [...seenReceipts.keys()][Math.floor(rand() * seenReceipts.size)]
        : `req-${step}`;
      const text = replay ? `msg-${reqId}` : `msg-${reqId}`;
      const when = rand() < 0.2 ? 'interrupt' : 'auto';
      const sig = crypto.createHash('sha256').update(JSON.stringify([text, false, when])).digest('hex');

      const res = await actor.dispatch({
        type: 'Send',
        text,
        when,
        request: { id: reqId, signature: sig },
        principalId: 'owner',
      });

      if (seenReceipts.has(reqId)) {
        const prev = seenReceipts.get(reqId);
        if (prev.sig === sig) {
          assert.equal(res.kind, 'Replayed', `step ${step}: same requestId+sig must replay`);
          assert.equal(res.turnId ?? null, prev.turnId ?? null);
          assert.equal(res.queueId ?? null, prev.queueId ?? null);
        } else {
          assert.equal(res.kind, 'Conflict', `step ${step}: same requestId+different sig must conflict`);
        }
      } else if (res.kind === 'Accepted') {
        seenReceipts.set(reqId, { sig, turnId: res.turnId ?? null, queueId: res.queueId ?? null });
        launchedRequestIds.set(reqId, (launchedRequestIds.get(reqId) ?? 0) + 1);
      }
    } else if (r < 0.65) {
      // Complete active turn if any
      const active = actor.currentTurn;
      if (active && activeDeferreds.has(active.turnId)) {
        const d = activeDeferreds.get(active.turnId);
        activeDeferreds.delete(active.turnId);
        d.resolve({ outcome: rand() < 0.8 ? 'ok' : 'failed', eventCount: 2 });
        await new Promise((res) => setImmediate(res));
      }
    } else if (r < 0.8) {
      // Stop active turn
      const active = actor.currentTurn;
      if (active && active.state !== 'ended') {
        await actor.dispatch({ type: 'Stop', turnId: active.turnId });
        await new Promise((res) => setImmediate(res));
      }
    } else if (r < 0.9) {
      // Cancel or promote a queued item
      const q = repos.queue.list(key);
      if (q.length > 0) {
        const target = q[Math.floor(rand() * q.length)];
        await actor.dispatch({ type: rand() < 0.5 ? 'CancelQueued' : 'Promote', queueId: target.id });
      }
    } else {
      // Host transition
      const states = ['idle', 'busy', 'waiting'];
      await actor.dispatch({ type: 'HostChanged', state: states[Math.floor(rand() * states.length)] });
    }

    // Assert DB never has >1 non-ended turn for this session!
    const runningInDb = repos.turns.listRunning(key);
    assert.ok(runningInDb.length <= 1, `DB had ${runningInDb.length} active turns at step ${step}`);
  }

  // Drain any remaining deferreds cleanly
  for (const [id, d] of activeDeferreds) {
    activeDeferreds.delete(id);
    d.resolve({ outcome: 'ok', eventCount: 1 });
  }
  const waitUntil = async (fn, timeoutMs = 2000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (fn()) return;
      await new Promise((res) => setTimeout(res, 5));
    }
    throw new Error('Timed out waiting for actor condition');
  };
  await waitUntil(() => !actor.isBusy && repos.turns.listRunning(key).length === 0);
  actor.dispose();

  assert.ok(maxConcurrent <= 1);
  for (const [reqId, count] of launchedRequestIds) {
    assert.equal(count, 1, `requestId ${reqId} accepted more than once!`);
  }
});

// ── 7. TurnEnded Pipeline: Goal Continuation (max 30), Unconfirmed Pause, Push ─

test('SessionActor TurnEnded pipeline handles goal.driver=baton, unconfirmed pause, and push on empty queue', async () => {
  const dir = tmpDir();
  const repos = getStoreRepos(dir);
  const key = 'mock:pipeline';

  let goalActive = true;
  let launches = 0;
  const pushes = [];

  const actor = createSessionActor({
    key,
    agent: 'mock',
    epoch: 'ep-pipe',
    store: {
      latestTurn: (k) => repos.turns.latest(k),
      listQueue: (k) => repos.queue.list(k),
      acceptTurnOrEnqueue: (input) => repos.atomic.acceptTurnOrEnqueue(input),
      endTurnAndPeekNext: (input) => repos.atomic.endTurnAndPeekNext(input),
      updateTurnControl: (k, id, fields) => repos.turns.updateControl(k, id, fields),
      removeQueued: (k, id) => repos.queue.remove(k, id),
      promoteQueued: (k, id) => repos.queue.promote(k, id),
    },
    launcher: {
      async launch() {
        launches += 1;
        if (launches >= 3) goalActive = false;
        return {
          channel: 'cli',
          canStop: true,
          done: Promise.resolve({ outcome: 'ok', eventCount: 1 }),
          async stop() { return { ok: true }; },
        };
      },
    },
    goalPort: {
      driver: 'baton',
      async read() { return goalActive ? { status: 'active' } : { status: 'completed' }; },
    },
    pushPort: {
      send(info) { pushes.push(info); },
    },
  });

  const waitUntil = async (fn, timeoutMs = 2000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (fn()) return;
      await new Promise((res) => setTimeout(res, 5));
    }
    throw new Error('Timed out waiting for actor pipeline condition');
  };

  await actor.dispatch({ type: 'Send', text: 'start goal', principalId: 'owner' });
  await waitUntil(() => launches === 3 && pushes.length === 1 && !actor.isBusy);

  assert.equal(launches, 3, 'initial turn + 2 automatic goal continuations until completed');
  assert.equal(pushes.length, 1, 'push fires once only after goal finishes and queue is empty');
  assert.ok(MAX_GOAL_RUNS === 30);

  // Verify unconfirmed pauses auto-drain
  const key2 = 'mock:unconfirmed';
  let launches2 = 0;
  const actor2 = createSessionActor({
    key: key2,
    agent: 'mock',
    epoch: 'ep-pipe',
    store: {
      latestTurn: (k) => repos.turns.latest(k),
      listQueue: (k) => repos.queue.list(k),
      acceptTurnOrEnqueue: (input) => repos.atomic.acceptTurnOrEnqueue(input),
      endTurnAndPeekNext: (input) => repos.atomic.endTurnAndPeekNext(input),
      updateTurnControl: (k, id, fields) => repos.turns.updateControl(k, id, fields),
      removeQueued: (k, id) => repos.queue.remove(k, id),
      promoteQueued: (k, id) => repos.queue.promote(k, id),
    },
    launcher: {
      async launch() {
        launches2 += 1;
        return {
          channel: 'bridge',
          canStop: false,
          done: Promise.resolve({ outcome: 'unconfirmed', eventCount: 0 }),
          async stop() { return { ok: false }; },
        };
      },
    },
  });
  repos.queue.enqueue({ key: key2, text: 'wait behind unconfirmed' });
  await actor2.dispatch({ type: 'Send', text: 'first', when: 'now', principalId: 'owner' });
  await waitUntil(() => !actor2.isBusy && actor2.currentTurn?.outcome === 'unconfirmed');
  assert.equal(launches2, 1, 'queued message must NOT auto-drain after unconfirmed');
  assert.equal(repos.queue.list(key2).length, 1);

  actor.dispose();
  actor2.dispose();
});

// ── 8. HostMonitor & ActorRegistry Idle Eviction ─────────────────────────────

test('HostMonitor dispatches HostChanged only on transitions & ActorRegistry evicts idle actors', async () => {
  let state = new Map([['p1', 'busy']]);
  const changes = [];
  let clock = 1000;

  const monitor = createHostMonitor({
    probes: [() => state],
    onChange: (c) => { changes.push(...c); },
    ttlMs: 3000,
    now: () => clock,
  });

  await monitor.poll();
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0], { providerId: 'p1', prev: 'idle', next: 'busy' });

  // Within TTL -> skipped
  clock += 1000;
  await monitor.poll();
  assert.equal(changes.length, 1);

  // Same state after TTL -> no change event
  clock += 5000;
  await monitor.poll();
  assert.equal(changes.length, 1);

  // Transition busy -> idle -> emits HostChanged
  state = new Map();
  clock += 5000;
  await monitor.poll();
  assert.equal(changes.length, 2);
  assert.deepEqual(changes[1], { providerId: 'p1', prev: 'busy', next: 'idle' });

  // ActorRegistry idle eviction
  const dir = tmpDir();
  const repos = getStoreRepos(dir);
  const reg = createActorRegistry({
    epoch: 'ep-reg',
    idleEvictMs: 1000,
    now: () => clock,
    createDeps: () => ({
      store: {
        latestTurn: (k) => repos.turns.latest(k),
        listQueue: (k) => repos.queue.list(k),
        acceptTurnOrEnqueue: (input) => repos.atomic.acceptTurnOrEnqueue(input),
        endTurnAndPeekNext: (input) => repos.atomic.endTurnAndPeekNext(input),
        updateTurnControl: (k, id, fields) => repos.turns.updateControl(k, id, fields),
        removeQueued: (k, id) => repos.queue.remove(k, id),
        promoteQueued: (k, id) => repos.queue.promote(k, id),
      },
    }),
  });
  reg.getOrCreate('mock:idle-1', { agent: 'mock' });
  assert.equal(reg.size, 1);
  assert.equal(reg.sweepIdle(clock + 500), 0);
  assert.equal(reg.sweepIdle(clock + 2000), 1);
  assert.equal(reg.size, 0);
});
