/**
 * Per-session event hub (§6.3, §6.6).
 *
 * Guarantees:
 * - Single monotonic `seq` per session hub paired with daemon `epoch` (`id: epoch.seq`).
 * - Bounded ring buffer (default 2000 items or 4 MB, whichever hits first).
 * - Bounded subscribers (default max 16; returns 429 `too_many_streams` when full).
 * - Per-subscriber backpressure (default 1 MB): instead of disconnecting slow subscribers,
 *   transitions them into pull mode and sends a `gap{resumeCursor}` frame so they catch up
 *   via `GET /api/v1/sessions/:key/events?after=<cursor>`.
 * - `Last-Event-ID` exact replay when epoch matches and seq is still in ring buffer;
 *   otherwise emits `resync` carrying current snapshot.
 *
 * Pure domain module: zero I/O imports, zero agent-name literals.
 */

import { EVENT_TYPES, makeEnvelope, parseEventId } from './events.js';

export const DEFAULT_MAX_RING_ITEMS = 2000;
export const DEFAULT_MAX_RING_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_SUBSCRIBERS = 16;
export const DEFAULT_MAX_SUBSCRIBER_BYTES = 1024 * 1024;
const LOW_WATER_RATIO = 0.5;

function estimateBytes(obj) {
  try {
    return JSON.stringify(obj).length * 2;
  } catch {
    return 256;
  }
}

/**
 * @typedef {{
 *   id: string,
 *   send: (envelope: ReturnType<typeof makeEnvelope>) => boolean | void,
 *   bufferedBytes?: () => number,
 *   isValid?: () => boolean,
 *   close?: () => void,
 * }} HubSubscriber
 */

/**
 * @param {{
 *   key: string,
 *   epoch: string,
 *   maxRingItems?: number,
 *   maxRingBytes?: number,
 *   maxSubscribers?: number,
 *   maxSubscriberBytes?: number,
 *   onSubscriberCountChanged?: ((count: number) => void) | null,
 * }} opts
 */
export function createSessionHub({
  key,
  epoch,
  maxRingItems = DEFAULT_MAX_RING_ITEMS,
  maxRingBytes = DEFAULT_MAX_RING_BYTES,
  maxSubscribers = DEFAULT_MAX_SUBSCRIBERS,
  maxSubscriberBytes = DEFAULT_MAX_SUBSCRIBER_BYTES,
  onSubscriberCountChanged = null,
}) {
  let seq = 0;
  let ringBytes = 0;
  /** @type {Array<{ env: ReturnType<typeof makeEnvelope>, bytes: number }>} */
  const ring = [];
  /** @type {{ fileId: string, offset: number } | null} */
  let lastCursor = null;

  /** @type {Map<string, { sub: HubSubscriber, pulling: boolean, gapSent: boolean, lastCursor: { fileId: string, offset: number } | null }>} */
  const subscribers = new Map();

  function notifyCount() {
    try {
      onSubscriberCountChanged?.(subscribers.size);
    } catch {
      // non-fatal
    }
  }

  function pushRing(env) {
    const bytes = estimateBytes(env);
    ring.push({ env, bytes });
    ringBytes += bytes;
    while (ring.length > maxRingItems || (ring.length > 1 && ringBytes > maxRingBytes)) {
      const evicted = ring.shift();
      if (evicted) ringBytes -= evicted.bytes;
    }
  }

  /**
   * @param {{ sub: HubSubscriber, pulling: boolean, gapSent: boolean, lastCursor: { fileId: string, offset: number } | null }} entry
   * @param {ReturnType<typeof makeEnvelope>} env
   * @param {{ fileId: string, offset: number } | null} [prevCursor]
   */
  function deliver(entry, env, prevCursor = null) {
    const buffered = entry.sub.bufferedBytes ? entry.sub.bufferedBytes() : 0;
    if (entry.pulling) {
      // Resume push automatically once socket drains below low-water mark
      if (buffered <= maxSubscriberBytes * LOW_WATER_RATIO) {
        entry.pulling = false;
        entry.gapSent = false;
      } else {
        return;
      }
    }
    if (buffered > maxSubscriberBytes) {
      entry.pulling = true;
      if (!entry.gapSent) {
        entry.gapSent = true;
        const gapEnv = makeEnvelope({
          epoch,
          seq,
          type: EVENT_TYPES.GAP,
          payload: {
            reason: 'backpressure',
            // Emit the subscriber's last delivered (pre-drop) cursor so catch-up replays dropped events.
            resumeCursor: entry.lastCursor ?? prevCursor ?? null,
          },
        });
        try { entry.sub.send(gapEnv); } catch { /* ignore */ }
      }
      return;
    }
    try {
      const sent = entry.sub.send(env);
      if (sent !== false) {
        if (env.cursor) entry.lastCursor = env.cursor;
        else if (env.type === EVENT_TYPES.SNAPSHOT || env.type === EVENT_TYPES.RESYNC) {
          const snap = /** @type {{ cursor?: { fileId: string, offset: number } } | undefined} */ (env.payload?.snapshot);
          if (snap?.cursor) entry.lastCursor = snap.cursor;
        }
      }
    } catch {
      unsubscribe(entry.sub.id);
    }
  }

  /**
   * Publish a live event into the hub, append to ring buffer, and fan out to subscribers.
   *
   * @param {string} type
   * @param {Record<string, unknown>} payload
   * @param {{ cursor?: { fileId: string, offset: number } | null }} [opts]
   */
  function publish(type, payload, { cursor = null } = {}) {
    seq += 1;
    const prevCursor = lastCursor;
    if (cursor) lastCursor = cursor;
    const env = makeEnvelope({ epoch, seq, type, payload, cursor });
    pushRing(env);
    for (const entry of Array.from(subscribers.values())) {
      deliver(entry, env, prevCursor);
    }
    return env;
  }

  /**
   * Subscribe a client stream to this session hub.
   *
   * @param {HubSubscriber} sub
   * @param {{ lastEventId?: string | null, snapshot: Record<string, unknown> }} opts
   */
  function subscribe(sub, { lastEventId = null, snapshot }) {
    if (subscribers.size >= maxSubscribers) {
      return {
        ok: false,
        code: 'too_many_streams',
        httpStatus: 429,
        message: '该会话的实时连接数已达到上限。',
        fix: '关闭多余的标签页或客户端窗口后再试。',
      };
    }

    const snapCursor = /** @type {{ fileId: string, offset: number } | null} */ (snapshot?.cursor ?? null);
    if (snapCursor && !lastCursor) lastCursor = snapCursor;
    const entry = { sub, pulling: false, gapSent: false, lastCursor: snapCursor ?? lastCursor };
    subscribers.set(sub.id, entry);
    notifyCount();

    const parsed = parseEventId(lastEventId);
    if (!parsed) {
      // Fresh connection: always deliver snapshot first (§9.3)
      const snapEnv = makeEnvelope({
        epoch,
        seq,
        type: EVENT_TYPES.SNAPSHOT,
        payload: { snapshot },
      });
      deliver(entry, snapEnv, entry.lastCursor);
      return { ok: true, mode: 'snapshot', replayed: 0, unsubscribe: () => unsubscribe(sub.id) };
    }

    const oldestSeq = ring.length > 0 ? ring[0].env.seq : seq + 1;
    const epochMatches = parsed.epoch === epoch;
    const canReplay = epochMatches && parsed.seq <= seq && (parsed.seq === seq || parsed.seq >= oldestSeq - 1);

    if (canReplay) {
      let replayed = 0;
      for (const item of ring) {
        if (item.env.seq > parsed.seq) {
          deliver(entry, item.env, entry.lastCursor);
          replayed += 1;
        }
      }
      return { ok: true, mode: 'replay', replayed, unsubscribe: () => unsubscribe(sub.id) };
    }

    // Epoch mismatch or evicted history -> emit resync with full current snapshot (§6.3)
    const reason = !epochMatches ? 'epoch_mismatch' : 'history_evicted';
    const resyncEnv = makeEnvelope({
      epoch,
      seq,
      type: EVENT_TYPES.RESYNC,
      payload: { reason, snapshot },
    });
    deliver(entry, resyncEnv, entry.lastCursor);
    return { ok: true, mode: 'resync', reason, replayed: 0, unsubscribe: () => unsubscribe(sub.id) };
  }

  function unsubscribe(subId) {
    const entry = subscribers.get(subId);
    if (!entry) return false;
    subscribers.delete(subId);
    notifyCount();
    return true;
  }

  /**
   * Broadcast a resync event to all active subscribers (e.g. file truncated or fileId changed).
   * @param {string} reason
   * @param {Record<string, unknown>} snapshot
   */
  function emitResync(reason, snapshot) {
    return publish(EVENT_TYPES.RESYNC, { reason, snapshot });
  }

  /**
   * Notify all subscribers that this session file was superseded by a newer chain member (Q9).
   * @param {string} successorKey
   */
  function emitSuperseded(successorKey) {
    return publish(EVENT_TYPES.SESSION_SUPERSEDED, { key, successorKey });
  }

  /**
   * Re-verify subscriber authorization (invoked by actor's 15s Tick, §6.1).
   */
  function recheckAuth() {
    let closed = 0;
    for (const [id, entry] of Array.from(subscribers)) {
      if (entry.sub.isValid && !entry.sub.isValid()) {
        subscribers.delete(id);
        closed += 1;
        try { entry.sub.close?.(); } catch { /* ignore */ }
      }
    }
    if (closed > 0) notifyCount();
    return closed;
  }

  function closeAll() {
    for (const [id, entry] of Array.from(subscribers)) {
      subscribers.delete(id);
      try { entry.sub.close?.(); } catch { /* ignore */ }
    }
    notifyCount();
  }

  return {
    key,
    epoch,
    publish,
    subscribe,
    unsubscribe,
    emitResync,
    emitSuperseded,
    recheckAuth,
    closeAll,
    get subscriberCount() {
      return subscribers.size;
    },
    get currentSeq() {
      return seq;
    },
    get cursor() {
      return lastCursor;
    },
    setCursor(cursor) {
      lastCursor = cursor;
    },
    stats() {
      return {
        subscribers: subscribers.size,
        seq,
        ringItems: ring.length,
        ringBytes,
      };
    },
  };
}
