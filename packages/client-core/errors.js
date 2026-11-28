/**
 * Shared HTTP / transport error classification & heartbeat liveness (§11.1, §11.4).
 * Zero React / RN / DOM dependencies.
 */

export class BatonApiError extends Error {
  constructor(status, code, message, fix = '', retryable = false) {
    super(message || `HTTP ${status}`);
    this.name = 'BatonApiError';
    this.status = status;
    this.code = code || 'unknown';
    this.fix = fix || '';
    this.retryable = Boolean(retryable);
  }
}

export class BatonLinkError extends Error {
  constructor(link, message) {
    super(message);
    this.name = 'BatonLinkError';
    this.link = link;
  }
}

const ORIGIN_DOWN = new Set([502, 521, 522, 523, 524, 530]);

export function classifyProbe(p) {
  if (p.networkError) return 'offline';
  if (p.type === 'opaqueredirect') return 'intercepted';
  if (p.status >= 300 && p.status < 400) return 'intercepted';
  const isBaton = p.header('x-baton') === '1';
  if (isBaton) return 'ok';
  const cfRay = p.header('cf-ray');
  if (ORIGIN_DOWN.has(p.status)) {
    return cfRay ? 'origin' : 'intercepted';
  }
  if (p.status >= 200 && p.status < 300) return 'intercepted';
  return 'retrying';
}

export function probeOf(res) {
  return {
    status: res.status,
    header: (n) => res.headers.get(n),
    type: res.type,
  };
}

export const HEARTBEAT_MS = 15_000;
export const STALE_AFTER_MS = HEARTBEAT_MS * 2;

export function isStopwatchStale(lastHeardAt, now = Date.now()) {
  return now - lastHeardAt > STALE_AFTER_MS;
}

/** Map legacy LinkAxis + auth state into unified v0.3 ConnectionState (§11.4). */
export function linkToConnectionState(link, { authorized = true, resyncing = false } = {}) {
  if (!authorized) return 'unauthorized';
  if (resyncing) return 'resyncing';
  switch (link) {
    case 'ok': return 'online';
    case 'retrying': return 'reconnecting';
    case 'intercepted': return 'intercepted';
    case 'offline':
    case 'origin':
    default:
      return 'unreachable';
  }
}
