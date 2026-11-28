import { BATON_DIR } from '../config.js';
import { getStoreRepos, MAX_RECEIPTS, RETRY_WINDOW_MS } from '../infra/store/repos.js';

export { RETRY_WINDOW_MS };

export function findReceipt(record, { dir = BATON_DIR, now = Date.now() } = {}) {
  if (!record?.request?.id) return null;
  const hit = getStoreRepos(dir).receipts.find({
    key: record.key,
    principalId: record.principalId ?? 'owner',
    principalGeneration: record.principalGeneration ?? null,
    requestId: record.request.id,
  }, { now });
  return hit ? { request: { signature: hit.request.signature }, queueId: hit.queueId, turnId: hit.turnId } : null;
}

export function withReceipt(record, write, { dir = BATON_DIR, now = Date.now(), limit = MAX_RECEIPTS } = {}) {
  if (!record?.request?.id) return write();
  const repos = getStoreRepos(dir);
  const kind = record.queueId || record.id ? 'queue' : 'turn';
  const refId = String(record.queueId ?? record.id ?? record.turnId ?? '');
  repos.receipts.put({
    key: record.key,
    principalId: record.principalId ?? 'owner',
    principalGeneration: record.principalGeneration ?? null,
    request: record.request,
    kind,
    refId,
  }, { now, limit });
  return write();
}

export function preserveReceipt(record, { dir = BATON_DIR, now = Date.now() } = {}) {
  if (!record?.request?.id || (record.queuedAt ?? record.startedAt) + RETRY_WINDOW_MS <= now) return;
  if (findReceipt(record, { dir, now })) return;
  withReceipt(record, () => {}, { dir, now });
}
