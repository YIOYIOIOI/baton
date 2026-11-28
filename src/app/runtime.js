/**
 * Runtime container (§6) wiring ActorRegistry, HostMonitor, AdaptiveFollowers,
 * CreationRunner, and SQLite StoreRepos into one cohesive application runtime.
 *
 * Zero agent-name literal comparisons: delegates all agent behavior through injected ports.
 */

import { createActorRegistry } from '../core/actor-registry.js';
import { createHostMonitor } from '../core/host-monitor.js';
import { EVENT_TYPES } from '../core/events.js';
import { getStoreRepos } from '../infra/store/repos.js';
import { createAdaptiveFollower } from '../infra/fs/follower.js';
import { DAEMON_EPOCH, registerDiagnosticsProvider } from '../infra/diagnostics.js';
import { log } from '../infra/log.js';
import { createCreationRunner } from './create.js';

/**
 * Create the Phase 2 unified runtime container.
 *
 * @param {{
 *   repo: any,
 *   storeDir?: string,
 *   epoch?: string,
 *   ownerEpoch?: string | null,
 *   launcherFor?: (agent: string) => any,
 *   goalPortFor?: (agent: string) => any,
 *   hostProbes?: Array<() => Promise<Map<string, 'busy' | 'waiting'>> | Map<string, 'busy' | 'waiting'>>,
 *   pushPort?: { send: (info: any) => Promise<void> | void } | null,
 *   principalResolver?: ((id: string, generation?: string | null) => any) | null,
 *   normalize?: (member: any, records: any[], opts: any) => any[],
 *   setPrefs?: (key: string, prefs: { model?: string | null, effort?: string | null }) => void,
 *   onLandedHook?: (info: any) => void,
 *   hostTtlMs?: number,
 *   idleEvictMs?: number,
 *   registerDiagnostics?: boolean,
 * }} opts
 */
export function createRuntime({
  repo,
  storeDir,
  epoch = DAEMON_EPOCH,
  ownerEpoch = null,
  launcherFor = () => null,
  goalPortFor = () => null,
  hostProbes = [],
  pushPort = null,
  principalResolver = null,
  normalize,
  setPrefs = null,
  onLandedHook = null,
  hostTtlMs = 3_000,
  idleEvictMs = 5 * 60_000,
  registerDiagnostics = false,
}) {
  const repos = getStoreRepos(storeDir);
  /** @type {Map<string, ReturnType<typeof createAdaptiveFollower>>} */
  const followers = new Map();

  const storePort = {
    latestTurn: (key) => repos.turns.latest(key),
    listQueue: (key) => repos.queue.list(key),
    acceptTurnOrEnqueue: (input) => repos.atomic.acceptTurnOrEnqueue(input),
    endTurnAndPeekNext: (input) => repos.atomic.endTurnAndPeekNext(input),
    updateTurnControl: (key, turnId, fields) => repos.turns.updateControl(key, turnId, fields),
    removeQueued: (key, id) => repos.queue.remove(key, id),
    promoteQueued: (key, id) => repos.queue.promote(key, id),
  };

  function findSuccessor(key) {
    if (!repo?.listChains) return null;
    const chains = repo.listChains();
    for (const c of chains) {
      const idx = c.members.findIndex((m) => m.key === key);
      if (idx >= 0 && idx < c.members.length - 1) {
        return c.members[c.members.length - 1].key;
      }
    }
    return null;
  }

  const registry = createActorRegistry({
    epoch,
    ownerEpoch,
    idleEvictMs,
    createDeps: (key, { agent }) => {
      const member = repo?.getSession?.(key) ?? null;
      let follower = null;

      const followerController = member?.file
        ? {
          sync(state) {
            if (!follower && (state.active || state.subscribers > 0)) {
              const actor = registry.get(key);
              follower = createAdaptiveFollower({
                member,
                ...(normalize ? { normalize } : {}),
                onEvents: (events, cursor) => {
                  const target = registry.get(key);
                  target?.hub.publish(EVENT_TYPES.TRANSCRIPT_EVENTS, { events }, { cursor });
                },
                onResync: (reason, cursor) => {
                  const target = registry.get(key);
                  if (target) {
                    target.hub.setCursor(cursor);
                    target.hub.emitResync(reason, target.snapshot());
                  }
                },
              });
              followers.set(key, follower);
              const cur = follower.cursor();
              if (cur && actor) actor.hub.setCursor(cur);
            }
            follower?.sync(state);
            if (!state.active && state.subscribers === 0 && follower) {
              followers.delete(key);
              follower = null;
            }
          },
          getTurnEventCount: () => follower?.getTurnEventCount() ?? 0,
          resetTurnEventCount: () => follower?.resetTurnEventCount(),
          cursor: () => follower?.cursor() ?? null,
          stop: () => {
            follower?.stop();
            followers.delete(key);
            follower = null;
          },
        }
        : null;

      return {
        store: storePort,
        launcher: launcherFor(agent),
        goalPort: goalPortFor(agent),
        pushPort,
        lineagePort: { findSuccessor },
        principalResolver,
        followerController,
        onError: (ev, meta) => log.warn(ev, meta),
      };
    },
  });

  const hostMonitor = createHostMonitor({
    probes: hostProbes,
    ttlMs: hostTtlMs,
    onChange: async (changes) => {
      if (!repo?.listChains) return;
      const chains = repo.listChains();
      const byProvider = new Map();
      for (const c of chains) {
        for (const m of c.members) {
          byProvider.set(m.providerId, m);
        }
      }
      for (const ch of changes) {
        const m = byProvider.get(ch.providerId);
        if (!m) continue;
        // Dispatch HostChanged to existing actor OR if queue exists so queued messages drain immediately
        const hasActor = Boolean(registry.get(m.key));
        const hasQueue = repos.queue.list(m.key).length > 0;
        if (hasActor || hasQueue) {
          await registry.dispatch(m.key, { type: 'HostChanged', state: ch.next }, { agent: m.agent });
        }
      }
    },
  });

  const creationRunner = createCreationRunner({
    store: {
      saveCreation: (rec) => repos.creations.save(rec),
      getCreation: (id) => repos.creations.get(id),
      insertTurn: (turn) => repos.turns.insert(turn),
    },
    actorRegistry: registry,
    lookupSession: (locator) => {
      if (locator.key && repo?.getSession) {
        const direct = repo.getSession(locator.key);
        if (direct) return direct;
      }
      if (locator.providerId && repo?.listChains) {
        for (const c of repo.listChains()) {
          const hit = c.members.find((m) => m.providerId === locator.providerId);
          if (hit) return hit;
        }
      }
      return null;
    },
    setPrefs,
    onLandedHook,
  });

  if (registerDiagnostics) {
    registerDiagnosticsProvider({
      getActors: () => registry.stats().actors,
      getFollowers: () => followers.size,
      getSseCount: () => registry.stats().sseSubscribers,
      getQueues: () => registry.stats().queues,
    });
  }

  return {
    epoch,
    registry,
    hostMonitor,
    creationRunner,
    followers,
    start() {
      registry.startSweep();
      hostMonitor.start();
    },
    /** @param {{ policy?: 'kill' | 'detach' }} [shutdownOpts] */
    async shutdown({ policy = 'kill' } = {}) {
      hostMonitor.stop();
      await registry.shutdown({ policy });
      for (const f of followers.values()) f.stop();
      followers.clear();
    },
    stats() {
      return {
        ...registry.stats(),
        followers: followers.size,
        hostBusyCount: [...hostMonitor.snapshot().values()].filter((v) => v === 'busy').length,
      };
    },
  };
}
