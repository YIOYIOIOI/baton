/**
 * Unified SSE / Hub event envelope constructors (§6.3, §9.3).
 * Pure domain module: zero I/O imports, zero agent-name literals.
 */

export const PROTOCOL_VERSION = 1;

export const EVENT_TYPES = Object.freeze({
  SNAPSHOT: 'snapshot',
  TRANSCRIPT_EVENTS: 'transcript.events',
  TURN_CHANGED: 'turn.changed',
  QUEUE_CHANGED: 'queue.changed',
  ASK_OPENED: 'ask.opened',
  ASK_CLOSED: 'ask.closed',
  HOST_CHANGED: 'host.changed',
  SESSION_SUPERSEDED: 'session.superseded',
  RESYNC: 'resync',
  GAP: 'gap',
});

/**
 * Format an SSE `id:` value (`<epoch>.<seq>`).
 * @param {string} epoch
 * @param {number} seq
 */
export function formatEventId(epoch, seq) {
  return `${epoch}.${seq}`;
}

/**
 * Parse a `Last-Event-ID` header/query value (`<epoch>.<seq>`).
 * Returns null if malformed.
 *
 * @param {unknown} raw
 * @returns {{ epoch: string, seq: number } | null}
 */
export function parseEventId(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  const dot = s.lastIndexOf('.');
  if (dot <= 0 || dot >= s.length - 1) return null;
  const epoch = s.slice(0, dot);
  const seqStr = s.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(epoch)) return null;
  if (!/^\d+$/.test(seqStr)) return null;
  const seq = Number(seqStr);
  if (!Number.isSafeInteger(seq) || seq < 0) return null;
  return { epoch, seq };
}

/**
 * Construct a v1 wire envelope.
 *
 * @param {{
 *   epoch: string,
 *   seq: number,
 *   type: string,
 *   payload: Record<string, unknown>,
 *   cursor?: { fileId: string, offset: number } | null,
 * }} input
 */
export function makeEnvelope({ epoch, seq, type, payload, cursor = null }) {
  return {
    v: PROTOCOL_VERSION,
    id: formatEventId(epoch, seq),
    epoch,
    seq,
    type,
    ...(cursor ? { cursor } : {}),
    payload,
  };
}

/**
 * Convert an internal envelope into the compact SSE `data:` JSON object (§9.3).
 * @param {ReturnType<typeof makeEnvelope>} env
 */
export function envelopeWireData(env) {
  return {
    v: env.v,
    seq: env.seq,
    ...(env.cursor ? { cursor: env.cursor } : {}),
    ...env.payload,
  };
}
