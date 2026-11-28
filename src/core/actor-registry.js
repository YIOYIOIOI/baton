/**
 * ActorRegistry (§6.1) — single O(1) source of truth for active sessions, busy/waiting flags,
 * follower lifecycle, idle eviction (5 min, P12), and coordinated shutdown (§6.7).
 *
 * Pure domain module: zero I/O imports, zero agent-name literals.
 */

import { createSessionActor } from './session-actor.js';

export const DEFAULT_IDLE_EVICT_MS = 5 * 60_000;
export const DEFAULT_SWEEP_INTERVAL_MS = 60_000;

/**
 * @param {{
 *   epoch: string,
 *   ownerEpoch?: string | null,
 *   createDeps: (key: string, meta: { agent: string }) => Omit<import('./session-actor.js').SessionActorDeps, 'key' | 'agent' | 'epoch' | 'ownerEpoch'>,
 *   idleEvictMs?: number,
 *   sweepIntervalMs?: number,
 *   now?: () => number,
 * }} opts
 */
export function createActorRegistry({
  epoch,
  ownerEpoch = null,
  createDeps,
  idleEvictMs = DEFAULT_IDLE_EVICT_MS,
  sweepIntervalMs = DEFAULT_SWEEP_INTERVAL_MS,
  now = () => Date.now(),
}) {
  /** @type {Map<string, ReturnType<typeof createSessionActor>>} */
  const actors = new Map();
  let closing = false;
  /** @type {any} */
  let sweepTimer = null;

  function getOrCreate(key, meta) {
    const existing = actors.get(key);
    if (existing) return existing;
    const extra = createDeps(key, meta);
    const actor = createSessionActor({
      key,
      agent: meta.agent,
      epoch,
      ownerEpoch,
      now,
      ...extra,
    });
    actors.set(key, actor);
    return actor;
  }

  function get(key) {
    return actors.get(key) ?? null;
  }

  function snapshot(key) {
    return actors.get(key)?.snapshot() ?? null;
  }

  /** O(active actors) set of busy session keys (replaces 7 scattered sources, Q3). */
  function busyKeys() {
    /** @type {Set<string>} */
    const out = new Set();
    for (const [k, actor] of actors) {
      if (actor.isBusy) out.add(k);
    }
    return out;
  }

  /** O(active actors) set of waiting session keys. */
  function waitingKeys() {
    /** @type {Set<string>} */
    const out = new Set();
    for (const [k, actor] of actors) {
      if (actor.isWaiting) out.add(k);
    }
    return out;
  }

  function dispatch(key, cmd, meta) {
    if (closing && (cmd.type === 'Send' || cmd.type === 'Interrupt' || cmd.type === 'Promote')) {
      return Promise.resolve({
        kind: 'Rejected',
        code: 'shutting_down',
        httpStatus: 503,
        message: 'Baton 正在关闭。',
        fix: '重新连接后再试。',
      });
    }
    const actor = getOrCreate(key, meta);
    return actor.dispatch(cmd);
  }

  /** Evict idle actors with no turn, no queue, no subscribers past `idleEvictMs` (P12). */
  function sweepIdle(currentNow = now()) {
    let evicted = 0;
    for (const [k, actor] of Array.from(actors)) {
      if (actor.isIdle(currentNow, idleEvictMs)) {
        actor.dispose();
        actors.delete(k);
        evicted += 1;
      }
    }
    return evicted;
  }

  function startSweep() {
    if (sweepTimer || sweepIntervalMs <= 0) return;
    sweepTimer = setInterval(() => { sweepIdle(); }, sweepIntervalMs);
    sweepTimer.unref?.();
  }

  function stopSweep() {
    if (sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  /**
   * Coordinate daemon shutdown across all active actors (§6.7, ADR-9).
   * - `policy: 'kill'` (default): stop all owned turns and close SSE streams.
   * - `policy: 'detach'`: leave running child processes alive for next daemon orphan adoption; close SSE streams.
   *
   * @param {{ policy?: 'kill' | 'detach' }} [opts]
   */
  async function shutdown({ policy = 'kill' } = {}) {
    closing = true;
    stopSweep();
    const tasks = [];
    for (const actor of actors.values()) {
      const turn = actor.currentTurn;
      if (policy === 'kill' && turn && turn.state !== 'ended' && turn.canStop) {
        tasks.push(
          actor.dispatch({ type: 'Stop', turnId: turn.turnId, reason: 'Baton 守护进程正在关闭。' }).catch(() => null),
        );
      }
    }
    await Promise.all(tasks);
    for (const actor of actors.values()) {
      actor.dispose();
    }
    actors.clear();
  }

  function stats() {
    let busy = 0;
    let sseSubscribers = 0;
    /** @type {Record<string, number>} */
    const queues = {};
    for (const [k, actor] of actors) {
      if (actor.isBusy) busy += 1;
      sseSubscribers += actor.hub.subscriberCount;
      if (actor.queueLength > 0) queues[k] = actor.queueLength;
    }
    return {
      actors: actors.size,
      busy,
      sseSubscribers,
      queues,
    };
  }

  return {
    getOrCreate,
    get,
    snapshot,
    busyKeys,
    waitingKeys,
    dispatch,
    sweepIdle,
    startSweep,
    stopSweep,
    shutdown,
    stats,
    get isClosing() {
      return closing;
    },
    get size() {
      return actors.size;
    },
  };
}
