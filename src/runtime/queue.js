import { BATON_DIR } from '../config.js';
import { getStoreRepos, MAX_QUEUE_ITEMS, MAX_QUEUE_BYTES } from '../infra/store/repos.js';
import { emitTurn } from './bus.js';

export class QueueFullError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QueueFullError';
    this.code = 'QUEUE_FULL';
  }
}

export function enqueue(
  { key, text, fork = false, principalId = 'owner', principalGeneration = null, request = null, attachments = null, front = false },
  { dir = BATON_DIR, now = Date.now(), maxItems = MAX_QUEUE_ITEMS, maxBytes = MAX_QUEUE_BYTES } = {},
) {
  try {
    const item = getStoreRepos(dir).queue.enqueue(
      { key, text, fork, principalId, principalGeneration, request, attachments, front },
      { now, maxItems, maxBytes },
    );
    emitTurn(key, 'queue', null);
    return item;
  } catch (err) {
    if (err?.code === 'QUEUE_FULL') throw new QueueFullError(err.message);
    throw err;
  }
}

export function listQueue(key, { dir = BATON_DIR } = {}) {
  return getStoreRepos(dir).queue.list(key);
}

export function takeNext(key, { dir = BATON_DIR } = {}) {
  const item = getStoreRepos(dir).queue.takeNext(key);
  if (item) emitTurn(key, 'queue', null);
  return item;
}

export function promoteQueueItem(key, id, { dir = BATON_DIR, position = 0 } = {}) {
  const res = getStoreRepos(dir).queue.promote(key, id, { position });
  if (res) emitTurn(key, 'queue', null);
  return res;
}

export function restoreQueueItem(item, { dir = BATON_DIR, position = 0 } = {}) {
  const res = getStoreRepos(dir).queue.restore(item, { position });
  if (item?.key) emitTurn(item.key, 'queue', null);
  return res;
}

export function removeQueued(key, id, { dir = BATON_DIR } = {}) {
  const gone = getStoreRepos(dir).queue.remove(key, id);
  if (gone) emitTurn(key, 'queue', null);
  return gone ? { id: gone.id, text: gone.text } : null;
}

export function dropQueue(key, { dir = BATON_DIR } = {}) {
  const n = getStoreRepos(dir).queue.drop(key);
  if (n > 0) emitTurn(key, 'queue', null);
  return n;
}

export function queuedKeys({ dir = BATON_DIR } = {}) {
  return getStoreRepos(dir).queue.keys();
}
