import { BATON_DIR } from '../config.js';
import { createdConversationObserver, sameDesktopWorkspace } from '../agent/antigravityRun.js';
import { scopedPath, scopeRepo } from '../scope.js';
import { currentInstanceId } from './instance.js';
import { decodeKey, encodeKey } from '../providers.js';
import { listTurns, startTurn } from './turns.js';
import { setEffort, setModel } from './prefs.js';
import { getStoreRepos, CREATION_RETENTION_MS } from '../infra/store/repos.js';

export { CREATION_RETENTION_MS };

const validId = (id) => typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);

function boundDirectory(record, dir) {
  if (record.directory === '' || record.directory === 'antigravity') return record.directory;
  if (record.status !== 'identified' || !record.key) return null;
  try {
    const { relPath } = decodeKey(record.key, { antigravity: dir });
    const match = /^(?:(antigravity)\/)?brain\/([^/]+)\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/.exec(relPath);
    return match?.[2] === record.sessionId ? match[1] ?? '' : null;
  } catch { return null; }
}

function indexed(record, dir) {
  if (record.status !== 'identified' || record.directory !== undefined) return record;
  return { ...record, directory: boundDirectory(record, dir) };
}

function desktopKeys(directory, sessionId) {
  if ((directory !== 'antigravity' && directory !== '') || typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId)) return [];
  const prefix = (directory ? directory + '/' : '') + 'brain/' + sessionId + '/.system_generated/logs/';
  return ['transcript_full.jsonl', 'transcript.jsonl'].map((name) => encodeKey('antigravity', prefix + name));
}

export function boundCreationKey(receipt, repo, dir = BATON_DIR) {
  if (receipt.agent && receipt.agent !== 'antigravity') {
    return receipt.key && repo.getSession(receipt.key) ? receipt.key : null;
  }
  const directory = boundDirectory(receipt, dir);
  const keys = [receipt.key, ...desktopKeys(directory, receipt.sessionId)];
  const cwd = receipt.workspace?.path ?? receipt.cwd;
  for (const key of new Set(keys)) {
    if (key && sameDesktopWorkspace(cwd, repo.getSession(key)?.cwd, receipt.workspace)) return key;
  }
  return null;
}

export function saveCreation(record, dir = BATON_DIR) {
  const id = record.turnId ?? record.id;
  if (!validId(id)) throw new Error('新建回执标识无效');
  const stamped = { updatedAt: Date.now(), ...record, turnId: id };
  return getStoreRepos(dir).creations.save(stamped);
}

export function readCreation(id, dir = BATON_DIR) {
  if (!validId(id)) return null;
  return getStoreRepos(dir).creations.get(id);
}

export function settleCreation(record, fields, dir = BATON_DIR) {
  const { evidence: _evidence, prompt: _prompt, reservation: _reservation, ...receipt } = record;
  return saveCreation({
    ...receipt,
    ...(_evidence?.workspace ? { workspace: _evidence.workspace } : {}),
    ...fields,
    updatedAt: Date.now(),
  }, dir);
}

export function pruneCreations({ dir = BATON_DIR, now = Date.now(), maxAgeMs = CREATION_RETENTION_MS } = {}) {
  return getStoreRepos(dir).creations.prune({ now, maxAgeMs });
}

export function mayClaimCreation(receipt, match, dir = BATON_DIR) {
  if (!receipt || !match) return false;
  const requested = receipt.evidence?.cwd ?? receipt.cwd;
  if (!sameDesktopWorkspace(requested, match.cwd, receipt.evidence?.workspace)) return false;
  const owns = (identity) => identity?.sessionId === match.id && identity.directory === match.directory;
  if (receipt.reservation && !owns(receipt.reservation)) return false;
  if (receipt.evidence?.claimedId && receipt.evidence.claimedId !== match.id) return false;
  const text = (s) => String(s ?? '').trim().replaceAll('\r\n', '\n');
  for (const raw of getStoreRepos(dir).creations.listAll()) {
    const other = indexed(raw, dir);
    if (other.turnId === receipt.turnId) continue;
    if (other.key === match.key || owns(other) || owns(other.reservation)) return false;
    if (receipt.reservation) continue;
    const evidence = other.evidence;
    const cwd = evidence?.cwd ?? other.cwd;
    if (other.status !== 'unconfirmed' || !evidence || text(other.prompt) !== text(receipt.prompt)
      || !sameDesktopWorkspace(cwd, match.cwd, evidence.workspace)) continue;
    if (evidence.projectId && match.projectId && evidence.projectId !== match.projectId) continue;
    if (evidence.baseline.some(([directory, ids]) => directory === match.directory && ids.includes(match.id))) continue;
    if (evidence.claimedId ? evidence.claimedId === match.id : !receipt.evidence?.claimedId) return false;
  }
  return true;
}

export function reserveCreation(receipt, match, dir = BATON_DIR) {
  if (!mayClaimCreation(receipt, match, dir)) return null;
  const key = receipt.reservation?.key ?? match.key;
  if (!desktopKeys(match.directory, match.id).includes(key)) return null;
  return receipt.reservation?.key
    ? receipt
    : saveCreation({ ...receipt, reservation: { sessionId: match.id, directory: match.directory, key } }, dir);
}

export function unboundCreationRecovery(repo, { dir = BATON_DIR, onBound = (_turn) => {}, geminiRoot = undefined, principalOf = null } = {}) {
  const pending = new Map();
  let initialized = false;
  return () => {
    if (!initialized) {
      try {
        for (const receipt of getStoreRepos(dir).creations.listAll()) {
          if (receipt.status === 'unconfirmed' && receipt.evidence && !(receipt.ownerId && receipt.ownerId === currentInstanceId())) {
            pending.set(receipt.turnId, null);
          }
        }
        initialized = true;
      } catch { return 1; }
    }
    for (const [id, previous] of pending) {
      try {
        const receipt = readCreation(id, dir);
        if (receipt?.status !== 'unconfirmed' || !receipt.evidence) { pending.delete(id); continue; }
        const principal = principalOf?.(receipt.principalId);
        if (receipt.principalId !== 'owner' && (!principal || (principal.generation ?? null) !== receipt.generation)) { pending.delete(id); continue; }
        if (!scopedPath(receipt.cwd, principal)) continue;
        const evidence = { ...receipt.evidence, cwd: receipt.evidence.cwd ?? receipt.cwd };
        const observe = previous ?? createdConversationObserver(evidence, receipt.prompt, geminiRoot, (match) => mayClaimCreation(receipt, match, dir));
        pending.set(id, observe);
        const { match } = observe();
        if (!match) continue;
        const member = scopeRepo(repo, principal).getSession(match.key);
        if (!member) continue;
        const keys = desktopKeys(match.directory, match.id);
        const search = new Set([receipt.reservation?.key, match.key, ...keys]);
        let existing = null;
        for (const key of search) {
          if (!keys.includes(key)) continue;
          existing = listTurns(key, { dir }).find((entry) => entry.turnId === id && entry.key === key);
          if (existing) break;
        }
        const reserved = reserveCreation(receipt, { ...match, cwd: member.cwd, key: existing?.key ?? match.key }, dir);
        if (!reserved) continue;
        const monitor = { conversationId: match.id, directory: match.directory, baselineStep: -1, sawRunning: false, awaitingIdle: false };
        const turn = existing ?? startTurn({
          key: reserved.reservation.key, turnId: id, agent: 'antigravity', prompt: receipt.prompt,
          principalId: receipt.principalId, principalGeneration: receipt.generation,
          adoptedDesktop: { ownerId: receipt.ownerId, monitor },
        }, { dir, now: receipt.startedAt });
        if (receipt.model) setModel(turn.key, receipt.model, { dir });
        if (receipt.effort) setEffort(turn.key, receipt.effort, { dir });
        if (turn.status === 'running') onBound(turn);
        settleCreation(reserved, { status: 'identified', sessionId: match.id, directory: match.directory, key: turn.key }, dir);
        pending.delete(id);
      } catch { /* Retry transient summary, transcript or storage errors on the following observation. */ }
    }
    return pending.size;
  };
}
