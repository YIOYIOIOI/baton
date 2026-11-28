/**
 * Global HostMonitor (§6.5) — polls adapter host probes on a TTL (default 3s)
 * and dispatches `HostChanged` ONLY for sessions whose desktop host state actually changed.
 *
 * Replaces per-request `liveStates()` disk scans and 5s `watchQueues` global sweeps.
 * Pure domain module: zero I/O imports, zero agent-name literals.
 */

export const DEFAULT_HOST_TTL_MS = 3_000;

const RANK = { idle: 0, waiting: 1, busy: 2 };

/**
 * @param {{
 *   probes?: Array<() => Promise<Map<string, 'busy' | 'waiting'>> | Map<string, 'busy' | 'waiting'>>,
 *   onChange?: ((changes: Array<{ providerId: string, prev: string, next: 'idle' | 'busy' | 'waiting' }>) => void | Promise<void>) | null,
 *   ttlMs?: number,
 *   now?: () => number,
 * }} [opts]
 */
export function createHostMonitor({
  probes = [],
  onChange = null,
  ttlMs = DEFAULT_HOST_TTL_MS,
  now = () => Date.now(),
} = {}) {
  /** @type {Map<string, 'busy' | 'waiting'>} */
  let current = new Map();
  let lastPollAt = 0;
  let polling = false;
  /** @type {any} */
  let timer = null;

  async function poll({ force = false } = {}) {
    if (polling) return current;
    const t = now();
    if (!force && lastPollAt > 0 && t - lastPollAt < ttlMs) return current;
    polling = true;
    try {
      /** @type {Map<string, 'busy' | 'waiting'>} */
      const next = new Map();
      for (const probe of probes) {
        try {
          const res = await probe();
          if (!res) continue;
          for (const [id, st] of res) {
            if (st !== 'busy' && st !== 'waiting') continue;
            const prev = next.get(id);
            if (!prev || RANK[st] > RANK[prev]) next.set(id, st);
          }
        } catch {
          // One adapter probe failing never stalls other probes
        }
      }

      /** @type {Array<{ providerId: string, prev: string, next: 'idle' | 'busy' | 'waiting' }>} */
      const changes = [];
      for (const [id, st] of next) {
        const prev = current.get(id) ?? 'idle';
        if (prev !== st) changes.push({ providerId: id, prev, next: st });
      }
      for (const [id, prev] of current) {
        if (!next.has(id)) changes.push({ providerId: id, prev, next: 'idle' });
      }

      current = next;
      lastPollAt = now();

      if (changes.length > 0 && onChange) {
        await onChange(changes);
      }
      return current;
    } finally {
      polling = false;
    }
  }

  function start() {
    if (timer || ttlMs <= 0) return;
    void poll({ force: true });
    timer = setInterval(() => { void poll({ force: true }); }, ttlMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  /** O(1) lookup without touching disk. */
  function stateOf(providerId) {
    return current.get(providerId) ?? 'idle';
  }

  /** O(1) snapshot copy for listSessions. */
  function snapshot() {
    return new Map(current);
  }

  return {
    poll,
    start,
    stop,
    stateOf,
    snapshot,
    get lastPollAt() {
      return lastPollAt;
    },
  };
}
