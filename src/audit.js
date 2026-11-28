import { BATON_DIR } from './config.js';
import { getStoreRepos } from './infra/store/repos.js';

/**
 * Append a structured audit event into `baton.db` (`audit` table, §8.3).
 * @param {Record<string, unknown>} event
 * @param {{ dir?: string }} [opts]
 */
export function appendAuditEvent(event, { dir = BATON_DIR } = {}) {
  const { ts, type, principal, deviceId, key, ...rest } = event;
  getStoreRepos(dir).audit.append({
    ts: typeof ts === 'string' ? ts : new Date().toISOString(),
    type: typeof type === 'string' ? type : String(rest.status ?? 'event'),
    principalId: typeof principal === 'string' ? principal : null,
    deviceId: typeof deviceId === 'string' ? deviceId : null,
    sessionKey: typeof key === 'string' ? key : null,
    payload: rest,
  });
}

// Legacy helper preserving 80-char preview format without storing full user prompts.
export function appendAudit(
  { key, agent, message, turnId, status, principal },
  { dir = BATON_DIR } = {},
) {
  const text = String(message ?? '');
  appendAuditEvent({
    type: status === 'started' ? 'turn.started' : `turn.${status ?? 'event'}`,
    principal: principal ?? 'owner',
    key,
    agent,
    turnId,
    status,
    length: text.length,
    preview: text.replace(/\s+/g, ' ').slice(0, 80),
  }, { dir });
}

/** Export audit log rows as JSONL entries (`baton audit export`, §8.3). */
export function exportAuditEvents({ dir = BATON_DIR, limit = null } = {}) {
  return getStoreRepos(dir).audit.exportAll({ limit });
}
