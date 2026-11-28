/**
 * Unified Connection State Machine (§11.4).
 *
 * Explicit states: online | reconnecting | resyncing | unauthorized | unreachable | intercepted.
 * Exposes `getSnapshot()` and `subscribe(listener)` compatible with both
 * React `useSyncExternalStore` and Zustand adapters.
 */

export const CONNECTION_STATES = Object.freeze({
  ONLINE: 'online',
  RECONNECTING: 'reconnecting',
  RESYNCING: 'resyncing',
  UNAUTHORIZED: 'unauthorized',
  UNREACHABLE: 'unreachable',
  INTERCEPTED: 'intercepted',
});

export function createConnectionMachine(initialState = CONNECTION_STATES.ONLINE) {
  let snapshot = Object.freeze({
    state: initialState,
    lastHeardAt: 0,
    reason: null,
    attempt: 0,
  });
  const listeners = new Set();

  function emit(next) {
    if (
      next.state === snapshot.state
      && next.lastHeardAt === snapshot.lastHeardAt
      && next.reason === snapshot.reason
      && next.attempt === snapshot.attempt
    ) {
      return snapshot;
    }
    snapshot = Object.freeze(next);
    for (const fn of listeners) {
      try { fn(snapshot); } catch { /* listener error isolated */ }
    }
    return snapshot;
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    markOnline(now = Date.now()) {
      return emit({ state: CONNECTION_STATES.ONLINE, lastHeardAt: now, reason: null, attempt: 0 });
    },
    markHeard(now = Date.now()) {
      const nextState = snapshot.state === CONNECTION_STATES.RECONNECTING || snapshot.state === CONNECTION_STATES.UNREACHABLE
        ? CONNECTION_STATES.ONLINE
        : snapshot.state;
      return emit({ ...snapshot, state: nextState, lastHeardAt: now });
    },
    markReconnecting(reason = null) {
      return emit({
        ...snapshot,
        state: CONNECTION_STATES.RECONNECTING,
        reason,
        attempt: snapshot.attempt + 1,
      });
    },
    markResyncing(reason = null) {
      return emit({ ...snapshot, state: CONNECTION_STATES.RESYNCING, reason });
    },
    markUnauthorized(reason = null) {
      return emit({ ...snapshot, state: CONNECTION_STATES.UNAUTHORIZED, reason });
    },
    markUnreachable(reason = null) {
      return emit({ ...snapshot, state: CONNECTION_STATES.UNREACHABLE, reason });
    },
    markIntercepted(reason = null) {
      return emit({ ...snapshot, state: CONNECTION_STATES.INTERCEPTED, reason });
    },
    applyLink(link, reason = null) {
      switch (link) {
        case 'ok': return this.markOnline();
        case 'retrying': return this.markReconnecting(reason);
        case 'intercepted': return this.markIntercepted(reason);
        case 'offline':
        case 'origin':
          return this.markUnreachable(reason ?? link);
        default:
          return snapshot;
      }
    },
  };
}
