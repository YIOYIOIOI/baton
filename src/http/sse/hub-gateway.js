/**
 * SSE v1 Hub Gateway (§6.3, §9.3).
 *
 * Bridges HTTP ServerResponse streams onto per-session `SessionHub` + single adaptive follower:
 * - Emits v1 frames (`id: <epoch>.<seq>`, `event: snapshot | transcript.events | turn.changed |
 *   queue.changed | ask.opened | ask.closed | host.changed | session.superseded | resync | gap`).
 * - Sends `: ping` every 15s (keeps Cloudflare 100s timeout alive; no heavy tick payload).
 * - Supports `Last-Event-ID` (and `?lastEventId=`) exact replay or `resync` + snapshot.
 * - Uses 1 MB backpressure -> `gap{resumeCursor}` instead of disconnecting slow subscribers (§6.6).
 */

import crypto from 'node:crypto';
import { EVENT_TYPES, envelopeWireData } from '../../core/events.js';
import { createSessionHub } from '../../core/session-hub.js';
import { createAdaptiveFollower } from '../../infra/fs/follower.js';
import { DAEMON_EPOCH, registerDiagnosticsProvider } from '../../infra/diagnostics.js';
import { latestTurn } from '../../runtime/turns.js';
import { listQueue } from '../../runtime/queue.js';
import { subscribeTurns } from '../../runtime/bus.js';
import { pendingAsk } from '../../ask/store.js';
import { liveStates } from '../../runtime/live.js';
import { normalizeTurnState } from '../../core/turn-fsm.js';
import { publicTurnView } from '../../core/session-actor.js';
import { errorBody } from '../../protocol/errors.js';

const PING_MS = 15_000;
const AUTH_CHECK_MS = 15_000;
const IDLE_HUB_TTL_MS = 5 * 60_000;
const MAX_IDLE_HUBS = 64;
const HOST_IDLE_DEBOUNCE_POLLS = 2;

/**
 * Per-session shared hub + follower pool (guarantees 16 subscribers = 1 disk reader, §13.3).
 * Idle hubs (0 subscribers, stopped follower = 0 timers) are retained for up to 5 min (bounded to
 * MAX_IDLE_HUBS, P12) so solo viewers reconnecting with Last-Event-ID replay cleanly from the ring buffer.
 *
 * @type {Map<string, { hub: ReturnType<typeof createSessionHub>, follower: ReturnType<typeof createAdaptiveFollower>, unsubBus: () => void, file: string, providerId: string, lastHost: 'idle' | 'busy' | 'waiting', hostStartedAt: number | null, idleMissCount: number, readHost: () => 'idle' | 'busy' | 'waiting', idleSince: number | null }>}
 */
const sharedSessions = new Map();

function sweepIdleHubs(now = Date.now()) {
  /** @type {Array<{ key: string, entry: any }>} */
  const idle = [];
  for (const [k, s] of sharedSessions) {
    if (s.hub.subscriberCount > 0 || s.idleSince == null) continue;
    if (now - s.idleSince >= IDLE_HUB_TTL_MS) {
      s.follower.stop();
      s.unsubBus();
      s.hub.closeAll();
      sharedSessions.delete(k);
    } else {
      idle.push({ key: k, entry: s });
    }
  }
  if (idle.length > MAX_IDLE_HUBS) {
    idle.sort((a, b) => (a.entry.idleSince ?? 0) - (b.entry.idleSince ?? 0));
    const dropCount = idle.length - MAX_IDLE_HUBS;
    for (let i = 0; i < dropCount; i += 1) {
      const { key: k, entry: s } = idle[i];
      s.follower.stop();
      s.unsubBus();
      s.hub.closeAll();
      sharedSessions.delete(k);
    }
  }
}

registerDiagnosticsProvider({
  getFollowers: () => {
    let active = 0;
    for (const s of sharedSessions.values()) {
      if (s.follower.mode !== 'stopped') active += 1;
    }
    return active;
  },
  getSseCount: () => {
    let total = 0;
    for (const s of sharedSessions.values()) total += s.hub.subscriberCount;
    return total;
  },
});

/** @returns {'idle' | 'busy' | 'waiting'} */
function readHostState(providerId, live = liveStates) {
  try {
    const h = live().get(providerId);
    if (h === 'busy' || h === 'waiting') return h;
  } catch {
    // ignore
  }
  return 'idle';
}

function buildTurnSnapshot(key, member, follower, {
  hostState = null, hostStartedAt = null, live = liveStates,
  latest = latestTurn, queue = listQueue, ask = pendingAsk,
} = {}) {
  const rawTurn = latest(key);
  const normTurn = normalizeTurnState(rawTurn);
  const queued = queue(key).map((q) => ({
    id: q.id,
    text: q.text,
    fork: Boolean(q.fork),
    queuedAt: q.queuedAt,
  }));
  const currentAsk = ask(key);
  const resolvedHost = hostState ?? readHostState(member.providerId, live);
  const active = Boolean(normTurn && normTurn.state !== 'ended');
  return {
    key,
    agent: member.agent,
    running: active || resolvedHost === 'busy',
    waiting: !active && resolvedHost === 'waiting',
    host: resolvedHost,
    hostStartedAt: resolvedHost === 'busy' ? (hostStartedAt ?? Date.now()) : null,
    turn: publicTurnView(normTurn),
    queued,
    queueLength: queued.length,
    pendingAsk: currentAsk,
    cursor: follower.cursor(),
  };
}

function getOrCreateShared(key, member, {
  epoch = DAEMON_EPOCH, maxStreams = 16, live = liveStates,
  latest = latestTurn, queue = listQueue, ask = pendingAsk,
} = {}) {
  sweepIdleHubs();
  const existing = sharedSessions.get(key);
  if (existing && existing.file === member.file) {
    existing.idleSince = null;
    existing.readHost = () => readHostState(member.providerId, live);
    return existing;
  }
  if (existing) {
    existing.follower.stop();
    existing.unsubBus();
    existing.hub.closeAll();
    sharedSessions.delete(key);
  }

  let follower = null;
  const initHost = readHostState(member.providerId, live);
  const entry = {
    hub: null,
    follower: null,
    unsubBus: () => {},
    file: member.file,
    providerId: member.providerId,
    lastHost: initHost,
    hostStartedAt: initHost === 'busy' ? Date.now() : null,
    idleMissCount: 0,
    readHost: () => readHostState(member.providerId, live),
    idleSince: null,
  };

  const hub = createSessionHub({
    key,
    epoch,
    maxSubscribers: maxStreams,
    onSubscriberCountChanged: (count) => {
      if (count === 0) {
        follower?.stop();
        entry.idleSince = Date.now();
        sweepIdleHubs();
      } else {
        entry.idleSince = null;
        const curTurn = latest(key);
        const active = curTurn?.status === 'running' || entry.lastHost === 'busy';
        follower?.sync({ active, subscribers: count });
      }
    },
  });

  follower = createAdaptiveFollower({
    member,
    onEvents: (events, cursor) => {
      hub.publish(EVENT_TYPES.TRANSCRIPT_EVENTS, { events }, { cursor });
    },
    onResync: (reason, cursor) => {
      hub.setCursor(cursor);
      hub.emitResync(reason, buildTurnSnapshot(key, member, follower, {
        hostState: entry.lastHost,
        hostStartedAt: entry.hostStartedAt,
        live,
        latest,
        queue,
        ask,
      }));
    },
    onPoll: () => {
      const observed = entry.readHost();
      if (observed === entry.lastHost) {
        entry.idleMissCount = 0;
        return;
      }
      // Hysteresis: transition to 'busy' immediately, but require consecutive non-busy polls
      // before leaving 'busy' so transient Windows file-write glitches never prematurely finish the UI.
      if (entry.lastHost === 'busy' && observed !== 'busy') {
        entry.idleMissCount += 1;
        if (entry.idleMissCount < HOST_IDLE_DEBOUNCE_POLLS) return;
      }
      entry.idleMissCount = 0;
      entry.lastHost = observed;
      entry.hostStartedAt = observed === 'busy' ? (entry.hostStartedAt ?? Date.now()) : null;
      hub.publish(EVENT_TYPES.HOST_CHANGED, { host: observed, hostStartedAt: entry.hostStartedAt });
      const curTurn = latest(key);
      follower?.sync({ active: curTurn?.status === 'running' || observed === 'busy', subscribers: hub.subscriberCount });
    },
  });

  const initCursor = follower.cursor();
  if (initCursor) hub.setCursor(initCursor);

  const unsubBus = subscribeTurns(key, ({ type, turn }) => {
    if (type === 'ask') {
      hub.publish(EVENT_TYPES.ASK_OPENED, { ask: turn });
    } else if (type === 'ask_end') {
      hub.publish(EVENT_TYPES.ASK_CLOSED, { askId: turn?.askId ?? null, reason: turn?.reason ?? 'closed' });
    } else if (type === 'queue') {
      const q = queue(key).map((i) => ({ id: i.id, text: i.text, fork: Boolean(i.fork), queuedAt: i.queuedAt }));
      hub.publish(EVENT_TYPES.QUEUE_CHANGED, { queueLength: q.length, queued: q });
    } else {
      const norm = normalizeTurnState(turn);
      hub.publish(EVENT_TYPES.TURN_CHANGED, { turn: publicTurnView(norm) });
      const active = Boolean(norm && norm.state !== 'ended') || entry.lastHost === 'busy';
      if (hub.subscriberCount > 0) follower.sync({ active, subscribers: hub.subscriberCount });
      const q = queue(key).map((i) => ({ id: i.id, text: i.text, fork: Boolean(i.fork), queuedAt: i.queuedAt }));
      hub.publish(EVENT_TYPES.QUEUE_CHANGED, { queueLength: q.length, queued: q });
    }
  });

  entry.hub = hub;
  entry.follower = follower;
  entry.unsubBus = unsubBus;
  sharedSessions.set(key, entry);
  return entry;
}

/** Notify active SSE v1 subscribers that a session was superseded by a newer chain member (Q9). */
export function notifySessionSuperseded(key, successorKey) {
  if (!key || !successorKey || key === successorKey) return false;
  const entry = sharedSessions.get(key);
  if (!entry) return false;
  entry.hub.emitSuperseded(successorKey);
  return true;
}

/**
 * Stream a session over SSE v1 (`GET /api/v1/sessions/:key/stream`).
 *
 * @param {any} repo
 * @param {string} key
 * @param {import('node:http').ServerResponse} res
 * @param {{
 *   lastEventId?: string | null,
 *   epoch?: string,
 *   maxStreams?: number,
 *   pingMs?: number,
 *   auth?: any,
 *   deviceId?: string | null,
 *   principalId?: string | null,
 *   live?: typeof liveStates,
 *   latest?: typeof latestTurn,
 *   queue?: typeof listQueue,
 *   ask?: typeof pendingAsk,
 * }} [opts]
 */
export function streamSessionV1(repo, key, res, {
  lastEventId = null,
  epoch = DAEMON_EPOCH,
  maxStreams = 16,
  pingMs = PING_MS,
  auth = null,
  deviceId = null,
  principalId = null,
  live = liveStates,
  latest = latestTurn,
  queue = listQueue,
  ask = pendingAsk,
} = {}) {
  const member = repo.getSession(key);
  if (!member) {
    return {
      status: 404,
      body: errorBody('unknown_session', `找不到会话 ${key}。`, '返回列表刷新一次。'),
    };
  }

  const shared = getOrCreateShared(key, member, { epoch, maxStreams, live, latest, queue, ask });
  if (shared.hub.subscriberCount >= maxStreams) {
    return {
      status: 429,
      body: errorBody('too_many_streams', '该会话的实时连接数已达到上限。', '关闭多余的标签页或客户端窗口后再试。'),
    };
  }

  const wasIdle = shared.hub.subscriberCount === 0;
  // Re-sync live host status when reactivating an idle hub (where the follower was stopped)
  // so both fresh snapshots and Last-Event-ID replay streams see transitions that happened while idle.
  const currentHost = shared.readHost();
  if (wasIdle && currentHost !== shared.lastHost) {
    shared.lastHost = currentHost;
    shared.idleMissCount = 0;
    shared.hostStartedAt = currentHost === 'busy' ? Date.now() : null;
    shared.hub.publish(EVENT_TYPES.HOST_CHANGED, { host: currentHost, hostStartedAt: shared.hostStartedAt });
  } else if (currentHost === 'busy' && shared.lastHost !== 'busy') {
    shared.lastHost = 'busy';
    shared.idleMissCount = 0;
    shared.hostStartedAt = Date.now();
    shared.hub.publish(EVENT_TYPES.HOST_CHANGED, { host: 'busy', hostStartedAt: shared.hostStartedAt });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Baton': '1',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  res.write(': open\n\n');

  let closed = false;
  const subId = crypto.randomUUID();
  let unsubHub = () => {};
  let unsubRevoke = () => {};
  let pingTimer = null;
  let authTimer = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (pingTimer) clearInterval(pingTimer);
    if (authTimer) clearInterval(authTimer);
    unsubRevoke();
    unsubHub();
    try { res.end(); } catch { /* already closed */ }
  };

  const subscriber = {
    id: subId,
    bufferedBytes: () => res.writableLength ?? 0,
    isValid: () => (!auth?.isSessionValid || auth.isSessionValid({ deviceId, principalId })),
    send(env) {
      if (closed || res.destroyed || res.writableEnded) return false;
      const data = JSON.stringify(envelopeWireData(env));
      const idLine = env.seq > 0 ? `id: ${String(env.id).replace(/[\r\n]/g, '')}\n` : '';
      res.write(`${idLine}event: ${env.type}\ndata: ${data}\n\n`);
      return true;
    },
    close() {
      cleanup();
      try { res.destroy?.(); } catch { /* ignore */ }
    },
  };

  const snapshot = buildTurnSnapshot(key, member, shared.follower, {
    hostState: shared.lastHost,
    hostStartedAt: shared.hostStartedAt,
    live,
    latest,
    queue,
    ask,
  });
  const subResult = shared.hub.subscribe(subscriber, { lastEventId, snapshot });
  if (!subResult.ok) {
    cleanup();
    return null;
  }
  unsubHub = subResult.unsubscribe;
  if (wasIdle) {
    queueMicrotask(() => {
      if (!closed && shared.hub.subscriberCount > 0) shared.follower.tick();
    });
  }

  pingTimer = setInterval(() => {
    if (closed || res.destroyed || res.writableEnded) {
      cleanup();
      return;
    }
    try {
      res.write(': ping\n\n');
    } catch {
      cleanup();
    }
  }, pingMs);
  pingTimer.unref?.();

  if (auth?.isSessionValid) {
    authTimer = setInterval(() => {
      if (closed) return;
      if (!auth.isSessionValid({ deviceId, principalId })) {
        subscriber.close();
      }
    }, AUTH_CHECK_MS);
    authTimer.unref?.();
  }

  if (auth?.onRevoke) {
    unsubRevoke = auth.onRevoke((ev) => {
      if (deviceId && ev?.deviceId === deviceId) subscriber.close();
    });
  }

  res.on('close', cleanup);
  return null;
}

/** Test helper to inspect active shared SSE v1 hubs/followers. */
export function sseV1Stats() {
  let subscribers = 0;
  let activeFollowers = 0;
  for (const s of sharedSessions.values()) {
    subscribers += s.hub.subscriberCount;
    if (s.follower.mode !== 'stopped') activeFollowers += 1;
  }
  return { hubs: sharedSessions.size, activeFollowers, subscribers };
}

/** Test helper to trigger a deterministic follower poll cycle without timers. */
export async function tickSseV1HubForTests(key) {
  const entry = sharedSessions.get(key);
  if (!entry) return false;
  await entry.follower.tick();
  return true;
}

/** Test helper to clear idle/active hubs cleanly between test cases. */
export function clearSseV1Hubs() {
  for (const s of sharedSessions.values()) {
    s.follower.stop();
    s.unsubBus();
    s.hub.closeAll();
  }
  sharedSessions.clear();
}
