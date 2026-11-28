/**
 * Send-intent idempotency, retry window, and pagination helpers (§11.1).
 * Shared by web/ and app/ — eliminates cross-package relative imports.
 */

export function sendIntent(previous, message, fork, when) {
  if (previous?.message === message && previous.fork === fork && previous.when === when) return previous;
  const id = globalThis.crypto?.randomUUID?.() ?? `w${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return { id, message, fork, when, startedAt: Date.now() };
}

export function isSendAccepted(value) {
  if (!value || typeof value !== 'object') return false;
  const id = value.queued === true ? value.queueId : value.queued === false ? value.turnId : null;
  return typeof id === 'string' && id.trim().length > 0;
}

/** The server retains an accepted request ID for at least 24 hours. */
export function canRetrySend(startedAt, now = Date.now()) {
  return typeof startedAt === 'number' && Number.isFinite(startedAt)
    && now >= startedAt && now - startedAt < 24 * 60 * 60 * 1000;
}

/** A capped SSE replay needs the missing pages as well as the newest page's resume cursor. */
export async function historyAfter(from, read, active) {
  let page = await read();
  const endOffset = page.endOffset;
  const pages = [page.events];
  while (active() && page.nextBefore !== null && page.nextBefore > from) {
    const before = page.nextBefore;
    page = await read(before);
    if (page.nextBefore !== null && page.nextBefore >= before) throw new Error('Invalid history cursor');
    pages.push(page.events);
  }
  const events = pages.reverse().flat().filter((e) => e.offset >= from);
  return { events, endOffset };
}
