import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BATON_DIR } from '../../config.js';
import { openStore, runTransaction } from './db.js';
import { log } from '../log.js';

export const RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MAX_RECEIPTS = 10_000;
export const MAX_TURNS_PER_SESSION = 50;
export const MAX_QUEUE_ITEMS = 50;
export const MAX_QUEUE_BYTES = 2 * 1024 * 1024;
export const CREATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const INTENT_RETENTION_MS = 24 * 60 * 60 * 1000;
export const ASK_RETENTION_MS = 24 * 60 * 60 * 1000;
export const MISSING_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const DEFAULT_AUDIT_RETENTION_DAYS = 180;

export const TERMINAL_OUTCOMES = new Set([
  'ok', 'failed', 'anomaly', 'aborted', 'handoff', 'unconfirmed', 'interrupted', 'detached',
]);

export function receiptToken({ key, principalId, principalGeneration = null, requestId }) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([key, principalId ?? 'owner', principalGeneration ?? null, requestId]))
    .digest('hex');
}

function rowToTurn(row) {
  if (!row) return null;
  const evidence = row.evidence_json ? JSON.parse(String(row.evidence_json)) : null;
  const isRunning = row.state !== 'ended';
  const status = isRunning ? 'running' : String(row.outcome ?? 'failed');
  return {
    key: String(row.session_key),
    turnId: String(row.id),
    agent: row.agent ?? null,
    status,
    state: String(row.state),
    subState: row.sub_state ?? null,
    outcome: row.outcome ?? null,
    derived: row.derived === 1,
    channel: row.channel ?? null,
    ...(row.owner_epoch ? { ownerId: String(row.owner_epoch) } : {}),
    ...(row.can_stop === 0 ? { canStop: false } : { canStop: true }),
    ...(row.pid != null ? { childPid: Number(row.pid) } : {}),
    ...(row.pid_birth ? { childStarted: String(row.pid_birth) } : {}),
    ...(row.pgid != null ? { childGroup: Number(row.pgid) } : {}),
    ...(row.stop_reason ? { stopReason: String(row.stop_reason) } : {}),
    ...(evidence?.monitor ? { monitor: evidence.monitor } : {}),
    ...(evidence ? { evidence } : {}),
    startedAt: Number(row.started_at),
    endedAt: row.ended_at != null ? Number(row.ended_at) : null,
    error: row.error_json ? JSON.parse(String(row.error_json)) : null,
    tokens: row.tokens_json ? JSON.parse(String(row.tokens_json)) : null,
    eventCount: Number(row.event_count ?? 0),
    ...(row.prompt ? { prompt: String(row.prompt) } : {}),
    ...(row.request_id ? { request: { id: String(row.request_id), signature: String(row.request_sig ?? '') } } : {}),
    ...(row.queue_id ? { queueId: String(row.queue_id) } : {}),
    ...(row.principal_id ? { principalId: String(row.principal_id) } : {}),
    ...(row.generation ? { principalGeneration: String(row.generation) } : {}),
  };
}

function rowToQueueItem(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    key: String(row.session_key),
    text: String(row.text),
    fork: row.fork === 1,
    principalId: String(row.principal_id ?? 'owner'),
    queuedAt: Number(row.created_at),
    ...(row.generation ? { principalGeneration: String(row.generation) } : {}),
    ...(row.attachments_json ? { attachments: JSON.parse(String(row.attachments_json)) } : {}),
    ...(row.request_id ? { request: { id: String(row.request_id), signature: String(row.request_sig ?? '') } } : {}),
  };
}

function rowToCreation(row) {
  if (!row) return null;
  const ev = row.evidence_json ? JSON.parse(String(row.evidence_json)) : {};
  return {
    turnId: String(row.id),
    id: String(row.id),
    agent: String(row.agent),
    cwd: String(row.cwd),
    principalId: String(row.principal_id),
    generation: row.generation ?? null,
    status: String(row.state),
    state: String(row.state),
    delivery: row.delivery ?? null,
    sessionId: row.provider_id ?? null,
    providerId: row.provider_id ?? null,
    key: row.session_key ?? null,
    ownerId: row.owner_id ?? null,
    ...(row.prompt != null ? { prompt: String(row.prompt) } : {}),
    model: row.model ?? null,
    effort: row.effort ?? null,
    ...(ev.evidence ? { evidence: ev.evidence } : {}),
    ...(ev.reservation ? { reservation: ev.reservation } : {}),
    ...(ev.workspace ? { workspace: ev.workspace } : {}),
    ...(ev.directory !== undefined ? { directory: ev.directory } : {}),
    ...(row.error ? { error: String(row.error) } : {}),
    startedAt: Number(row.created_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Create repository facade bound to `baton.db` in `dir`.
 * @param {string} [dir]
 */
export function getStoreRepos(dir = BATON_DIR) {
  const handle = openStore(dir);
  const { db } = handle;

  function insertReceiptInTx(tx, { key, principalId, principalGeneration = null, request, kind, refId, now = Date.now(), limit = MAX_RECEIPTS }) {
    if (!request?.id) return;
    tx.prepare('DELETE FROM receipts WHERE expires_at <= ?').run(now);
    const token = receiptToken({ key, principalId, principalGeneration, requestId: request.id });
    const existing = tx.prepare('SELECT token FROM receipts WHERE token = ?').get(token);
    if (existing) {
      // Preserve the original acceptance kind/ref_id so retries always return the same queueId/turnId.
      tx.prepare('UPDATE receipts SET expires_at = MAX(expires_at, ?) WHERE token = ?')
        .run(now + RETRY_WINDOW_MS, token);
      return;
    }
    const { n } = /** @type {{ n: number }} */ (tx.prepare('SELECT COUNT(*) AS n FROM receipts').get());
    if (Number(n) >= limit) {
      throw Object.assign(new Error('发送回执暂时已满，请稍后重试。'), { code: 'request_history_full' });
    }
    tx.prepare('INSERT INTO receipts (token, kind, ref_id, signature, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(token, kind, refId, String(request.signature ?? ''), now + RETRY_WINDOW_MS);
  }

  function findReceiptInTx(tx, { key, principalId, principalGeneration = null, requestId, now = Date.now() }) {
    if (!requestId) return null;
    const token = receiptToken({ key, principalId, principalGeneration, requestId });
    const row = tx.prepare('SELECT kind, ref_id, signature FROM receipts WHERE token = ? AND expires_at > ?').get(token, now);
    if (!row) return null;
    return {
      kind: String(row.kind),
      refId: String(row.ref_id),
      queueId: row.kind === 'queue' ? String(row.ref_id) : null,
      turnId: row.kind === 'turn' ? String(row.ref_id) : null,
      request: { id: requestId, signature: String(row.signature) },
    };
  }

  function appendAuditInTx(tx, { ts = new Date().toISOString(), type = 'event', principalId = null, deviceId = null, sessionKey = null, payload = {} }) {
    tx.prepare('INSERT INTO audit (ts, type, principal_id, device_id, session_key, payload_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(ts, String(type), principalId, deviceId, sessionKey, JSON.stringify(payload));
  }

  function pruneSessionTurnsInTx(tx, key, keep = MAX_TURNS_PER_SESSION) {
    if (!Number.isFinite(keep) || keep < 1) return 0;
    const rows = tx.prepare("SELECT id FROM turns WHERE session_key = ? AND state = 'ended' ORDER BY started_at ASC").all(key);
    const excess = rows.length - keep;
    if (excess <= 0) return 0;
    const del = tx.prepare('DELETE FROM turns WHERE id = ?');
    for (const r of rows.slice(0, excess)) del.run(r.id);
    return excess;
  }

  return {
    db,
    dir: handle.dir,

    // ── Turns ──
    turns: {
      insert(record, { now = Date.now(), limit = MAX_RECEIPTS } = {}) {
        return runTransaction(db, (tx) => {
          const state = record.state ?? 'running';
          const subState = record.subState ?? (record.canStop === false ? 'monitored' : 'owned');
          const evidence = record.evidence ?? (record.monitor ? { monitor: record.monitor } : null);
          tx.prepare(`
            INSERT INTO turns (
              id, session_key, agent, principal_id, generation, state, sub_state, outcome, derived,
              channel, pid, pid_birth, pgid, owner_epoch, can_stop, stop_reason, prompt,
              request_id, request_sig, queue_id, tokens_json, error_json, evidence_json,
              event_count, started_at, ended_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, 0, ?, NULL)
          `).run(
            record.turnId,
            record.key,
            record.agent ?? null,
            record.principalId ?? 'owner',
            record.principalGeneration ?? null,
            state,
            subState,
            record.channel ?? null,
            record.childPid ?? null,
            record.childStarted ?? null,
            record.childGroup ?? null,
            record.ownerId ?? null,
            record.canStop === false ? 0 : 1,
            record.stopReason ?? null,
            typeof record.prompt === 'string' && record.prompt ? record.prompt : null,
            record.request?.id ?? null,
            record.request?.signature ?? null,
            record.queueId ?? null,
            evidence ? JSON.stringify(evidence) : null,
            now,
          );
          if (record.request) {
            insertReceiptInTx(tx, {
              key: record.key,
              principalId: record.principalId ?? 'owner',
              principalGeneration: record.principalGeneration ?? null,
              request: record.request,
              kind: 'turn',
              refId: record.turnId,
              now,
              limit,
            });
          }
          return rowToTurn(tx.prepare('SELECT * FROM turns WHERE id = ?').get(record.turnId));
        });
      },

      get(key, turnId) {
        const row = db.prepare('SELECT * FROM turns WHERE id = ? AND session_key = ?').get(turnId, key);
        return rowToTurn(row);
      },

      updateControl(key, turnId, fields) {
        return runTransaction(db, (tx) => {
          const row = tx.prepare('SELECT * FROM turns WHERE id = ? AND session_key = ?').get(turnId, key);
          if (!row || row.state === 'ended') return rowToTurn(row);
          const prevEvidence = row.evidence_json ? JSON.parse(String(row.evidence_json)) : {};
          const nextEvidence = fields.monitor !== undefined
            ? { ...prevEvidence, monitor: fields.monitor }
            : (fields.evidence !== undefined ? { ...prevEvidence, ...fields.evidence } : prevEvidence);
          const hasEvidence = Object.keys(nextEvidence).length > 0;
          tx.prepare(`
            UPDATE turns SET
              state = COALESCE(?, state),
              sub_state = COALESCE(?, sub_state),
              channel = COALESCE(?, channel),
              pid = COALESCE(?, pid),
              pid_birth = COALESCE(?, pid_birth),
              pgid = COALESCE(?, pgid),
              can_stop = COALESCE(?, can_stop),
              stop_reason = COALESCE(?, stop_reason),
              evidence_json = ?
            WHERE id = ? AND session_key = ?
          `).run(
            fields.state ?? (fields.stopReason ? 'stopping' : null),
            fields.subState ?? null,
            fields.channel ?? null,
            Number.isInteger(fields.childPid) ? fields.childPid : null,
            fields.childStarted ?? null,
            Number.isInteger(fields.childGroup) ? fields.childGroup : null,
            fields.canStop === undefined ? null : (fields.canStop ? 1 : 0),
            fields.stopReason ?? null,
            hasEvidence ? JSON.stringify(nextEvidence) : null,
            turnId,
            key,
          );
          return rowToTurn(tx.prepare('SELECT * FROM turns WHERE id = ?').get(turnId));
        });
      },

      end({ key, turnId, outcome, error, tokens, eventCount, derived = false }, { now = Date.now(), keep = MAX_TURNS_PER_SESSION } = {}) {
        return runTransaction(db, (tx) => {
          const existing = tx.prepare('SELECT * FROM turns WHERE id = ? AND session_key = ?').get(turnId, key);
          if (existing?.state === 'ended') return { turn: rowToTurn(existing), alreadyEnded: true, hasRunning: false };
          if (!existing) {
            tx.prepare(`
              INSERT INTO turns (
                id, session_key, agent, principal_id, state, outcome, derived,
                tokens_json, error_json, event_count, started_at, ended_at
              ) VALUES (?, ?, NULL, 'owner', 'ended', ?, ?, ?, ?, ?, ?, ?)
            `).run(
              turnId, key, outcome, derived ? 1 : 0,
              tokens ? JSON.stringify(tokens) : null,
              error != null ? JSON.stringify(error) : null,
              eventCount ?? 0, now, now,
            );
          } else {
            tx.prepare(`
              UPDATE turns SET
                state = 'ended',
                outcome = ?,
                derived = ?,
                tokens_json = ?,
                error_json = ?,
                event_count = ?,
                ended_at = ?
              WHERE id = ? AND session_key = ?
            `).run(
              outcome,
              derived ? 1 : 0,
              tokens ? JSON.stringify(tokens) : null,
              error != null ? JSON.stringify(error) : null,
              eventCount ?? 0,
              now,
              turnId,
              key,
            );
          }
          const updated = rowToTurn(tx.prepare('SELECT * FROM turns WHERE id = ?').get(turnId));
          pruneSessionTurnsInTx(tx, key, keep);
          const stillRunning = Boolean(tx.prepare("SELECT 1 FROM turns WHERE session_key = ? AND state != 'ended' LIMIT 1").get(key));
          return { turn: updated, alreadyEnded: false, hasRunning: stillRunning };
        });
      },

      list(key) {
        return db.prepare('SELECT * FROM turns WHERE session_key = ? ORDER BY started_at ASC').all(key).map(rowToTurn);
      },

      latest(key) {
        const running = db.prepare("SELECT * FROM turns WHERE session_key = ? AND state != 'ended' ORDER BY started_at DESC LIMIT 1").get(key);
        if (running) return rowToTurn(running);
        const last = db.prepare('SELECT * FROM turns WHERE session_key = ? ORDER BY started_at DESC LIMIT 1').get(key);
        return rowToTurn(last);
      },

      listRunning(onlyKey = null) {
        const rows = onlyKey == null
          ? db.prepare("SELECT * FROM turns WHERE state != 'ended' ORDER BY started_at ASC").all()
          : db.prepare("SELECT * FROM turns WHERE session_key = ? AND state != 'ended' ORDER BY started_at ASC").all(onlyKey);
        return rows.map(rowToTurn);
      },
    },

    // ── Queue ──
    queue: {
      enqueue({ key, text, fork = false, principalId = 'owner', principalGeneration = null, request = null, attachments = null, front = false },
        { now = Date.now(), maxItems = MAX_QUEUE_ITEMS, maxBytes = MAX_QUEUE_BYTES, limit = MAX_RECEIPTS } = {}) {
        return runTransaction(db, (tx) => {
          const rows = tx.prepare('SELECT id, text, position FROM queue_items WHERE session_key = ? ORDER BY position ASC, created_at ASC').all(key);
          if (rows.length >= maxItems) {
            throw Object.assign(new Error(`排队消息数量已达上限（${maxItems} 条）。`), { code: 'QUEUE_FULL' });
          }
          const existingBytes = rows.reduce((sum, r) => sum + Buffer.byteLength(String(r.text), 'utf8') + 128, 0);
          if (existingBytes + Buffer.byteLength(String(text), 'utf8') + 128 > maxBytes) {
            throw Object.assign(new Error('排队消息总字节数已达上限，请等待当前消息发出或撤回部分排队消息。'), { code: 'QUEUE_FULL' });
          }
          let position;
          if (rows.length === 0) position = 1000;
          else if (front) position = Number(rows[0].position) - 1000;
          else position = Number(rows.at(-1).position) + 1000;

          const id = crypto.randomUUID();
          tx.prepare(`
            INSERT INTO queue_items (
              id, session_key, position, principal_id, generation, text, fork,
              attachments_json, request_id, request_sig, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            id, key, position, principalId, principalGeneration, text, fork ? 1 : 0,
            attachments ? JSON.stringify(attachments) : null,
            request?.id ?? null, request?.signature ?? null, now,
          );
          if (request) {
            insertReceiptInTx(tx, { key, principalId, principalGeneration, request, kind: 'queue', refId: id, now, limit });
          }
          return rowToQueueItem(tx.prepare('SELECT * FROM queue_items WHERE id = ?').get(id));
        });
      },

      list(key) {
        return db.prepare('SELECT * FROM queue_items WHERE session_key = ? ORDER BY position ASC, created_at ASC').all(key).map(rowToQueueItem);
      },

      takeNext(key) {
        return runTransaction(db, (tx) => {
          const row = tx.prepare('SELECT * FROM queue_items WHERE session_key = ? ORDER BY position ASC, created_at ASC LIMIT 1').get(key);
          if (!row) return null;
          tx.prepare('DELETE FROM queue_items WHERE id = ?').run(row.id);
          return rowToQueueItem(row);
        });
      },

      remove(key, id, { now = Date.now(), limit = MAX_RECEIPTS } = {}) {
        return runTransaction(db, (tx) => {
          const row = tx.prepare('SELECT * FROM queue_items WHERE session_key = ? AND id = ?').get(key, id);
          if (!row) return null;
          if (row.request_id) {
            insertReceiptInTx(tx, {
              key,
              principalId: String(row.principal_id ?? 'owner'),
              principalGeneration: row.generation ?? null,
              request: { id: String(row.request_id), signature: String(row.request_sig ?? '') },
              kind: 'queue',
              refId: String(row.id),
              now,
              limit,
            });
          }
          tx.prepare('DELETE FROM queue_items WHERE id = ?').run(row.id);
          return rowToQueueItem(row);
        });
      },

      promote(key, id, { position = 0 } = {}) {
        return runTransaction(db, (tx) => {
          const rows = tx.prepare('SELECT * FROM queue_items WHERE session_key = ? ORDER BY position ASC, created_at ASC').all(key);
          const idx = rows.findIndex((r) => r.id === id);
          if (idx < 0) return null;
          if (idx !== position) {
            const [item] = rows.splice(idx, 1);
            rows.splice(Math.max(0, Math.min(position, rows.length)), 0, item);
            const upd = tx.prepare('UPDATE queue_items SET position = ? WHERE id = ?');
            rows.forEach((r, i) => upd.run((i + 1) * 1000, r.id));
          }
          return rowToQueueItem(tx.prepare('SELECT * FROM queue_items WHERE id = ?').get(id));
        });
      },

      restore(item, { position = 0 } = {}) {
        return runTransaction(db, (tx) => {
          if (tx.prepare('SELECT 1 FROM queue_items WHERE id = ?').get(item.id)) return;
          const rows = tx.prepare('SELECT id, position FROM queue_items WHERE session_key = ? ORDER BY position ASC, created_at ASC').all(item.key);
          let pos = 1000;
          if (rows.length > 0) {
            if (position <= 0) pos = Number(rows[0].position) - 1000;
            else if (position >= rows.length) pos = Number(rows.at(-1).position) + 1000;
            else pos = (Number(rows[position - 1].position) + Number(rows[position].position)) / 2;
          }
          tx.prepare(`
            INSERT INTO queue_items (
              id, session_key, position, principal_id, generation, text, fork,
              attachments_json, request_id, request_sig, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            item.id, item.key, pos, item.principalId ?? 'owner', item.principalGeneration ?? null,
            item.text, item.fork ? 1 : 0, item.attachments ? JSON.stringify(item.attachments) : null,
            item.request?.id ?? null, item.request?.signature ?? null, item.queuedAt ?? Date.now(),
          );
        });
      },

      drop(key) {
        return runTransaction(db, (tx) => {
          const info = tx.prepare('DELETE FROM queue_items WHERE session_key = ?').run(key);
          return Number(info.changes ?? 0);
        });
      },

      keys() {
        return db.prepare('SELECT DISTINCT session_key FROM queue_items').all().map((r) => String(r.session_key));
      },
    },

    // ── Atomic cross-entity operations (§8.3 key transactions, fixing Q7) ──
    atomic: {
      /**
       * Single `BEGIN IMMEDIATE` transaction:
       * check receipt → (if dequeue: remove queue item) → create turn OR enqueue → write receipt → write audit.
       * Eliminates compensation hacks (`beforePublish`, `pendingRepair`, `restoreQueueItem`).
       */
      acceptTurnOrEnqueue({
        key, agent, principalId = 'owner', principalGeneration = null, text, fork = false,
        request = null, mode, queuedItemId = null, selectedId = null,
        prompt = null, ownerId = null, now = Date.now(),
        maxItems = MAX_QUEUE_ITEMS, maxBytes = MAX_QUEUE_BYTES, limit = MAX_RECEIPTS,
      }) {
        return runTransaction(db, (tx) => {
          if (request?.id && !queuedItemId) {
            const hit = findReceiptInTx(tx, { key, principalId, principalGeneration, requestId: request.id, now });
            if (hit) {
              if (hit.request.signature !== request.signature) {
                return { kind: 'conflict', code: 'request_id_conflict' };
              }
              return { kind: 'replayed', queueId: hit.queueId, turnId: hit.turnId };
            }
          }

          if (mode === 'enqueue' || mode === 'enqueue_front') {
            const rows = tx.prepare('SELECT id, text, position FROM queue_items WHERE session_key = ? ORDER BY position ASC, created_at ASC').all(key);
            if (rows.length >= maxItems) {
              throw Object.assign(new Error(`排队消息数量已达上限（${maxItems} 条）。`), { code: 'QUEUE_FULL' });
            }
            const existingBytes = rows.reduce((sum, r) => sum + Buffer.byteLength(String(r.text), 'utf8') + 128, 0);
            if (existingBytes + Buffer.byteLength(String(text), 'utf8') + 128 > maxBytes) {
              throw Object.assign(new Error('排队消息总字节数已达上限，请等待当前消息发出或撤回部分排队消息。'), { code: 'QUEUE_FULL' });
            }
            const pos = rows.length === 0 ? 1000 : (mode === 'enqueue_front' ? Number(rows[0].position) - 1000 : Number(rows.at(-1).position) + 1000);
            const queueId = crypto.randomUUID();
            tx.prepare(`
              INSERT INTO queue_items (
                id, session_key, position, principal_id, generation, text, fork,
                attachments_json, request_id, request_sig, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
            `).run(queueId, key, pos, principalId, principalGeneration, text, fork ? 1 : 0, request?.id ?? null, request?.signature ?? null, now);
            if (request) {
              insertReceiptInTx(tx, { key, principalId, principalGeneration, request, kind: 'queue', refId: queueId, now, limit });
            }
            appendAuditInTx(tx, {
              type: mode === 'enqueue_front' ? 'queued:interrupt' : 'queued',
              principalId,
              sessionKey: key,
              payload: { agent, queueId, length: text.length, preview: text.replace(/\s+/g, ' ').slice(0, 80) },
            });
            return { kind: 'queued', item: rowToQueueItem(tx.prepare('SELECT * FROM queue_items WHERE id = ?').get(queueId)), queueLength: rows.length + 1 };
          }

          // Start turn (optionally consuming queuedItemId atomically)
          if (queuedItemId) {
            const rows = tx.prepare('SELECT id FROM queue_items WHERE session_key = ? ORDER BY position ASC, created_at ASC').all(key);
            const idx = rows.findIndex((r) => r.id === queuedItemId);
            if (idx < 0 || (!selectedId && idx !== 0)) {
              return { kind: 'conflict', code: 'queue_changed' };
            }
            tx.prepare('DELETE FROM queue_items WHERE id = ?').run(queuedItemId);
          }

          const turnId = crypto.randomUUID();
          tx.prepare(`
            INSERT INTO turns (
              id, session_key, agent, principal_id, generation, state, sub_state, outcome, derived,
              owner_epoch, can_stop, prompt, request_id, request_sig, queue_id, event_count, started_at
            ) VALUES (?, ?, ?, ?, ?, 'dispatching', 'owned', NULL, 0, ?, 1, ?, ?, ?, ?, 0, ?)
          `).run(
            turnId, key, agent, principalId, principalGeneration, ownerId,
            prompt, request?.id ?? null, request?.signature ?? null, queuedItemId ?? null, now,
          );
          if (request) {
            insertReceiptInTx(tx, { key, principalId, principalGeneration, request, kind: 'turn', refId: turnId, now, limit });
          }
          appendAuditInTx(tx, {
            type: 'turn.started',
            principalId,
            sessionKey: key,
            payload: { agent, turnId, length: text.length, preview: text.replace(/\s+/g, ' ').slice(0, 80) },
          });
          return { kind: 'started', turn: rowToTurn(tx.prepare('SELECT * FROM turns WHERE id = ?').get(turnId)) };
        });
      },

      /**
       * Single `BEGIN IMMEDIATE` transaction:
       * transition Turn to ended + record audit + peek next QueueItem (unless outcome === 'unconfirmed').
       */
      endTurnAndPeekNext({ key, turnId, outcome, error, tokens, eventCount, derived = false, agent = null, principalId = 'owner' }, { now = Date.now(), keep = MAX_TURNS_PER_SESSION } = {}) {
        return runTransaction(db, (tx) => {
          const existing = tx.prepare('SELECT * FROM turns WHERE id = ? AND session_key = ?').get(turnId, key);
          if (existing?.state === 'ended') {
            return { turn: rowToTurn(existing), alreadyEnded: true, nextQueued: null, queueLength: 0 };
          }
          tx.prepare(`
            UPDATE turns SET
              state = 'ended',
              outcome = ?,
              derived = ?,
              tokens_json = ?,
              error_json = ?,
              event_count = ?,
              ended_at = ?
            WHERE id = ? AND session_key = ?
          `).run(
            outcome, derived ? 1 : 0,
            tokens ? JSON.stringify(tokens) : null,
            error != null ? JSON.stringify(error) : null,
            eventCount ?? 0, now, turnId, key,
          );
          appendAuditInTx(tx, {
            type: 'turn.ended',
            principalId,
            sessionKey: key,
            payload: { agent, turnId, status: outcome },
          });
          pruneSessionTurnsInTx(tx, key, keep);
          const nextRow = outcome === 'unconfirmed'
            ? null
            : tx.prepare('SELECT * FROM queue_items WHERE session_key = ? ORDER BY position ASC, created_at ASC LIMIT 1').get(key);
          const { n } = /** @type {{ n: number }} */ (tx.prepare('SELECT COUNT(*) AS n FROM queue_items WHERE session_key = ?').get(key));
          return {
            turn: rowToTurn(tx.prepare('SELECT * FROM turns WHERE id = ?').get(turnId)),
            alreadyEnded: false,
            nextQueued: rowToQueueItem(nextRow),
            queueLength: Number(n),
          };
        });
      },
    },

    // ── Receipts ──
    receipts: {
      find({ key, principalId, principalGeneration = null, requestId }, { now = Date.now() } = {}) {
        return findReceiptInTx(db, { key, principalId, principalGeneration, requestId, now });
      },
      put({ key, principalId, principalGeneration = null, request, kind, refId }, { now = Date.now(), limit = MAX_RECEIPTS } = {}) {
        return runTransaction(db, (tx) => {
          insertReceiptInTx(tx, { key, principalId, principalGeneration, request, kind, refId, now, limit });
        });
      },
    },

    // ── Creations ──
    creations: {
      save(record) {
        return runTransaction(db, (tx) => {
          const evObj = {
            ...(record.evidence ? { evidence: record.evidence } : {}),
            ...(record.reservation ? { reservation: record.reservation } : {}),
            ...(record.workspace ? { workspace: record.workspace } : {}),
            ...(record.directory !== undefined ? { directory: record.directory } : {}),
          };
          const created = Number.isFinite(record.startedAt ?? record.createdAt) ? (record.startedAt ?? record.createdAt) : Date.now();
          const updated = Number.isFinite(record.updatedAt) ? record.updatedAt : Date.now();
          tx.prepare(`
            INSERT OR REPLACE INTO creations (
              id, agent, cwd, principal_id, generation, state, delivery, provider_id,
              session_key, owner_id, prompt, model, effort, evidence_json, error, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            record.turnId ?? record.id,
            record.agent ?? 'antigravity',
            record.cwd ?? '',
            record.principalId ?? 'owner',
            record.generation ?? null,
            record.status ?? record.state ?? 'requested',
            record.delivery ?? null,
            record.sessionId ?? record.providerId ?? null,
            record.key ?? null,
            record.ownerId ?? null,
            record.prompt ?? null,
            record.model ?? null,
            record.effort ?? null,
            Object.keys(evObj).length ? JSON.stringify(evObj) : null,
            record.error ?? null,
            created,
            updated,
          );
          return rowToCreation(tx.prepare('SELECT * FROM creations WHERE id = ?').get(record.turnId ?? record.id));
        });
      },
      get(id) {
        return rowToCreation(db.prepare('SELECT * FROM creations WHERE id = ?').get(id));
      },
      listAll() {
        return db.prepare('SELECT * FROM creations ORDER BY created_at ASC').all().map(rowToCreation);
      },
      prune({ now = Date.now(), maxAgeMs = CREATION_RETENTION_MS } = {}) {
        return runTransaction(db, (tx) => {
          const info = tx.prepare("DELETE FROM creations WHERE state NOT IN ('requested', 'spawned', 'unconfirmed') AND updated_at <= ?")
            .run(now - maxAgeMs);
          return Number(info.changes ?? 0);
        });
      },
    },

    // ── Intents ──
    intents: {
      write({ key, type, turnId }, { now = Date.now() } = {}) {
        const id = crypto.randomUUID();
        runTransaction(db, (tx) => {
          tx.prepare('INSERT INTO intents (id, session_key, turn_id, kind, created_at, consumed_at) VALUES (?, ?, ?, ?, ?, NULL)')
            .run(id, key, turnId, type, now);
        });
        return { id, key, type, turnId, createdAt: now };
      },
      pending() {
        return db.prepare('SELECT * FROM intents WHERE consumed_at IS NULL ORDER BY created_at ASC').all().map((r) => ({
          id: String(r.id),
          key: String(r.session_key),
          type: String(r.kind),
          turnId: String(r.turn_id),
          createdAt: Number(r.created_at),
        }));
      },
      consume(id, { now = Date.now() } = {}) {
        runTransaction(db, (tx) => {
          tx.prepare('UPDATE intents SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL').run(now, id);
        });
      },
    },

    // ── Asks ──
    asks: {
      open(ask) {
        runTransaction(db, (tx) => {
          tx.prepare(`
            INSERT OR REPLACE INTO asks (id, turn_id, session_key, state, payload_json, expires_at, created_at, closed_at)
            VALUES (?, ?, ?, 'open', ?, ?, ?, NULL)
          `).run(ask.askId, ask.turnId ?? null, ask.key, JSON.stringify(ask), ask.expiresAt, ask.openedAt);
        });
      },
      close(askId, state, { now = Date.now() } = {}) {
        runTransaction(db, (tx) => {
          tx.prepare('UPDATE asks SET state = ?, closed_at = ? WHERE id = ?').run(state, now, askId);
        });
      },
      closeAllOpen({ now = Date.now() } = {}) {
        return runTransaction(db, (tx) => {
          const info = tx.prepare("UPDATE asks SET state = 'cancelled', closed_at = ? WHERE state = 'open'").run(now);
          return Number(info.changes ?? 0);
        });
      },
    },

    // ── Session Prefs ──
    prefs: {
      get(key) {
        const row = db.prepare(
          'SELECT model, effort, model_explicit, effort_explicit, updated_at FROM session_prefs WHERE session_key = ?',
        ).get(key);
        return row
          ? {
            model: row.model ?? null,
            effort: row.effort ?? null,
            modelExplicit: Number(row.model_explicit ?? 0) === 1,
            effortExplicit: Number(row.effort_explicit ?? 0) === 1,
            updatedAt: Number(row.updated_at),
          }
          : null;
      },
      patch(key, fields, { now = Date.now() } = {}) {
        return runTransaction(db, (tx) => {
          const cur = tx.prepare(
            'SELECT model, effort, model_explicit, effort_explicit FROM session_prefs WHERE session_key = ?',
          ).get(key);
          const model = 'model' in fields ? (fields.model || null) : (cur?.model ?? null);
          const effort = 'effort' in fields ? (fields.effort || null) : (cur?.effort ?? null);
          const modelExplicit = 'modelExplicit' in fields
            ? (fields.modelExplicit ? 1 : 0)
            : ('model' in fields ? (model ? 1 : 0) : Number(cur?.model_explicit ?? 0));
          const effortExplicit = 'effortExplicit' in fields
            ? (fields.effortExplicit ? 1 : 0)
            : ('effort' in fields ? (effort ? 1 : 0) : Number(cur?.effort_explicit ?? 0));
          if (!model && !effort && !modelExplicit && !effortExplicit) {
            tx.prepare('DELETE FROM session_prefs WHERE session_key = ?').run(key);
            return null;
          }
          tx.prepare(
            'INSERT OR REPLACE INTO session_prefs (session_key, model, effort, model_explicit, effort_explicit, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          ).run(key, model, effort, modelExplicit, effortExplicit, now);
          return {
            model,
            effort,
            modelExplicit: modelExplicit === 1,
            effortExplicit: effortExplicit === 1,
            updatedAt: now,
          };
        });
      },
      all() {
        return db.prepare(
          'SELECT session_key, model, effort, model_explicit, effort_explicit, updated_at FROM session_prefs',
        ).all().map((r) => ({
          key: String(r.session_key),
          model: r.model ?? null,
          effort: r.effort ?? null,
          modelExplicit: Number(r.model_explicit ?? 0) === 1,
          effortExplicit: Number(r.effort_explicit ?? 0) === 1,
          updatedAt: Number(r.updated_at),
        }));
      },
      delete(key) {
        runTransaction(db, (tx) => {
          tx.prepare('DELETE FROM session_prefs WHERE session_key = ?').run(key);
        });
      },
    },

    // ── Session Archives (Baton-level archive overrides across all agents) ──
    archives: {
      get(key) {
        const row = db.prepare('SELECT archived FROM session_archives WHERE session_key = ?').get(key);
        return row ? Number(row.archived) === 1 : null;
      },
      all() {
        /** @type {Map<string, boolean>} */
        const map = new Map();
        for (const r of db.prepare('SELECT session_key, archived FROM session_archives').all()) {
          map.set(String(r.session_key), Number(r.archived) === 1);
        }
        return map;
      },
      set(key, archived, { now = Date.now() } = {}) {
        const val = archived ? 1 : 0;
        runTransaction(db, (tx) => {
          tx.prepare('INSERT OR REPLACE INTO session_archives (session_key, archived, updated_at) VALUES (?, ?, ?)')
            .run(key, val, now);
        });
        return val === 1;
      },
      delete(key) {
        runTransaction(db, (tx) => {
          tx.prepare('DELETE FROM session_archives WHERE session_key = ?').run(key);
        });
      },
    },

    // ── Devices & Revocations (unified devices table) ──
    devices: {
      register({ deviceId, principalId, generation = null, label, platform, userAgent = null, now = Date.now() }) {
        return runTransaction(db, (tx) => {
          tx.prepare(`
            INSERT OR REPLACE INTO devices (
              device_id, principal_id, generation, label, platform, user_agent, created_at, last_seen_at, revoked_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
          `).run(deviceId, String(principalId), generation, label, platform, userAgent, now, now);
          return { id: deviceId, principalId: String(principalId), ...(generation ? { generation } : {}), label, platform, createdAt: now, lastSeenAt: now };
        });
      },
      touch(deviceId, now = Date.now(), intervalMs = 60_000) {
        const row = db.prepare('SELECT last_seen_at, revoked_at FROM devices WHERE device_id = ?').get(deviceId);
        if (!row || row.revoked_at != null || now - Number(row.last_seen_at) < intervalMs) return false;
        runTransaction(db, (tx) => {
          tx.prepare('UPDATE devices SET last_seen_at = ? WHERE device_id = ? AND revoked_at IS NULL AND ? - last_seen_at >= ?')
            .run(now, deviceId, now, intervalMs);
        });
        return true;
      },
      get(deviceId) {
        const row = db.prepare('SELECT * FROM devices WHERE device_id = ? AND revoked_at IS NULL').get(deviceId);
        if (!row) return null;
        return {
          id: String(row.device_id),
          principalId: String(row.principal_id),
          ...(row.generation ? { generation: String(row.generation) } : {}),
          label: String(row.label),
          platform: String(row.platform),
          createdAt: Number(row.created_at),
          lastSeenAt: Number(row.last_seen_at),
        };
      },
      list({ principalId = null } = {}) {
        const rows = principalId
          ? db.prepare('SELECT * FROM devices WHERE principal_id = ? AND revoked_at IS NULL ORDER BY last_seen_at DESC').all(principalId)
          : db.prepare('SELECT * FROM devices WHERE revoked_at IS NULL ORDER BY last_seen_at DESC').all();
        return rows.map((row) => ({
          id: String(row.device_id),
          principalId: String(row.principal_id),
          ...(row.generation ? { generation: String(row.generation) } : {}),
          label: String(row.label),
          platform: String(row.platform),
          createdAt: Number(row.created_at),
          lastSeenAt: Number(row.last_seen_at),
        }));
      },
      isRevoked(deviceId) {
        const row = db.prepare('SELECT revoked_at FROM devices WHERE device_id = ?').get(deviceId);
        return Boolean(row && row.revoked_at != null);
      },
      revoke(deviceId, principalId = 'owner', now = Date.now()) {
        return runTransaction(db, (tx) => {
          const existing = tx.prepare('SELECT revoked_at FROM devices WHERE device_id = ?').get(deviceId);
          if (existing?.revoked_at != null) return false;
          if (existing) {
            tx.prepare('UPDATE devices SET revoked_at = ? WHERE device_id = ?').run(now, deviceId);
          } else {
            tx.prepare(`
              INSERT INTO devices (device_id, principal_id, generation, label, platform, created_at, last_seen_at, revoked_at)
              VALUES (?, ?, NULL, 'Revoked Device', 'Unknown', ?, ?, ?)
            `).run(deviceId, String(principalId), now, now, now);
          }
          tx.prepare('DELETE FROM push_subscriptions WHERE device_id = ?').run(deviceId);
          return true;
        });
      },
      remove(deviceId) {
        return runTransaction(db, (tx) => {
          const info = tx.prepare('DELETE FROM devices WHERE device_id = ? AND revoked_at IS NULL').run(deviceId);
          return Number(info.changes ?? 0) > 0;
        });
      },
    },

    // ── Push (publicKey + subscriptions in SQLite, private key in 0600 vapid.key per §16.3) ──
    push: {
      ensureKeys() {
        const keyFile = path.join(handle.dir, 'vapid.key');
        const pubRow = db.prepare('SELECT value FROM push_meta WHERE key = ?').get('publicKey');
        if (pubRow?.value && fs.existsSync(keyFile)) {
          return { publicKey: String(pubRow.value), privateKeyPem: fs.readFileSync(keyFile, 'utf8') };
        }
        return runTransaction(db, (tx) => {
          const recheck = tx.prepare('SELECT value FROM push_meta WHERE key = ?').get('publicKey');
          if (recheck?.value && fs.existsSync(keyFile)) {
            return { publicKey: String(recheck.value), privateKeyPem: fs.readFileSync(keyFile, 'utf8') };
          }
          const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
          const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-65);
          const pubB64 = Buffer.from(raw).toString('base64url');
          const privateKeyPem = String(privateKey.export({ type: 'pkcs8', format: 'pem' }));
          const tmp = `${keyFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
          fs.writeFileSync(tmp, privateKeyPem, { flag: 'wx', mode: 0o600, flush: true });
          fs.renameSync(tmp, keyFile);
          tx.prepare('INSERT OR REPLACE INTO push_meta (key, value) VALUES (?, ?)').run('publicKey', pubB64);
          return { publicKey: pubB64, privateKeyPem };
        });
      },
      listSubscriptions() {
        return db.prepare('SELECT * FROM push_subscriptions ORDER BY created_at ASC').all().map((s) => ({
          endpoint: String(s.endpoint),
          principalId: String(s.principal_id),
          generation: s.generation ?? null,
          deviceId: String(s.device_id),
          bindingId: String(s.binding_id),
          addedAt: Number(s.created_at),
        }));
      },
      subscribe({ endpoint, principalId, deviceId, generation = null, maxSubscriptions = 32, now = Date.now(), isValidDevice }) {
        return runTransaction(db, (tx) => {
          if (!deviceId || (isValidDevice && !isValidDevice(deviceId))) {
            throw Object.assign(new Error('请使用已配对的设备启用推送。'), { code: 'paired_device_required' });
          }
          // Prune stale generation rows for this principal
          tx.prepare('DELETE FROM push_subscriptions WHERE principal_id = ? AND COALESCE(generation, \'\') != COALESCE(?, \'\')')
            .run(principalId, generation);
          const existing = tx.prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?').get(endpoint);
          if (existing && (existing.principal_id !== principalId || existing.device_id !== deviceId)) {
            throw new Error('该推送订阅已归属其他身份或设备。');
          }
          const { n } = /** @type {{ n: number }} */ (
            tx.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE principal_id = ?').get(principalId)
          );
          if (existing) return Number(n);
          if (Number(n) >= maxSubscriptions) {
            throw Object.assign(new Error(`这个身份已达到 ${maxSubscriptions} 个推送订阅的上限。`), { code: 'push_subscription_limit' });
          }
          tx.prepare(`
            INSERT INTO push_subscriptions (endpoint, principal_id, generation, device_id, binding_id, keys_json, created_at)
            VALUES (?, ?, ?, ?, ?, NULL, ?)
          `).run(endpoint, principalId, generation, deviceId, crypto.randomUUID(), now);
          return Number(n) + 1;
        });
      },
      removeByDevice(deviceId) {
        return runTransaction(db, (tx) => Number(tx.prepare('DELETE FROM push_subscriptions WHERE device_id = ?').run(deviceId).changes ?? 0));
      },
      removeByBindingIds(ids) {
        if (!ids.length) return 0;
        return runTransaction(db, (tx) => {
          const del = tx.prepare('DELETE FROM push_subscriptions WHERE binding_id = ?');
          let total = 0;
          for (const id of ids) total += Number(del.run(id).changes ?? 0);
          return total;
        });
      },
      unsubscribe(endpoint, principalId = null, deviceId = null) {
        return runTransaction(db, (tx) => {
          if (principalId === null) {
            tx.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
            return Number(/** @type {{ n: number }} */ (tx.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get()).n);
          }
          if (deviceId) {
            tx.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND principal_id = ? AND device_id = ?')
              .run(endpoint, principalId, deviceId);
          }
          return Number(/** @type {{ n: number }} */ (
            tx.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE principal_id = ?').get(principalId)
          ).n);
        });
      },
      setLatest(principalId, latest) {
        const stamped = { ...latest, at: latest.at ?? Date.now() };
        runTransaction(db, (tx) => {
          tx.prepare('INSERT OR REPLACE INTO push_meta (key, value) VALUES (?, ?)')
            .run(`latest:${principalId}`, JSON.stringify(stamped));
        });
        return stamped;
      },
      getLatest(principalId) {
        const row = db.prepare('SELECT value FROM push_meta WHERE key = ?').get(`latest:${principalId}`);
        if (!row?.value) return null;
        try { return JSON.parse(String(row.value)); } catch { return null; }
      },
    },

    // ── Principal Generations ──
    principals: {
      ensureOwnerGeneration() {
        return runTransaction(db, (tx) => {
          const row = tx.prepare('SELECT generation FROM principal_generations WHERE id = ?').get('owner');
          if (row?.generation) return String(row.generation);
          const gen = crypto.randomUUID();
          tx.prepare('INSERT INTO principal_generations (id, identity, generation, legacy, allow_send) VALUES (?, ?, ?, 0, NULL)')
            .run('owner', 'owner', gen);
          return gen;
        });
      },
      getAll() {
        return db.prepare('SELECT * FROM principal_generations').all();
      },
      get(id) {
        return db.prepare('SELECT * FROM principal_generations WHERE id = ?').get(id) ?? null;
      },
      upsert({ id, identity, generation, legacy = 0, allowSend = null }) {
        runTransaction(db, (tx) => {
          tx.prepare('INSERT OR REPLACE INTO principal_generations (id, identity, generation, legacy, allow_send) VALUES (?, ?, ?, ?, ?)')
            .run(id, identity, generation, legacy, allowSend);
        });
      },
      suspend(id) {
        runTransaction(db, (tx) => {
          tx.prepare('UPDATE principal_generations SET allow_send = -1 WHERE id = ?').run(id);
        });
      },
      delete(id) {
        runTransaction(db, (tx) => {
          tx.prepare('DELETE FROM principal_generations WHERE id = ?').run(id);
        });
      },
    },

    // ── Audit ──
    audit: {
      append({ ts = new Date().toISOString(), type = 'event', principalId = null, deviceId = null, sessionKey = null, payload = {} }) {
        runTransaction(db, (tx) => appendAuditInTx(tx, { ts, type, principalId, deviceId, sessionKey, payload }));
      },
      exportAll({ limit = null } = {}) {
        const rows = limit
          ? db.prepare('SELECT * FROM audit ORDER BY seq ASC LIMIT ?').all(limit)
          : db.prepare('SELECT * FROM audit ORDER BY seq ASC').all();
        return rows.map((r) => {
          let payload = {};
          try { payload = r.payload_json ? JSON.parse(String(r.payload_json)) : {}; } catch { /* ignore */ }
          return {
            seq: Number(r.seq),
            ts: String(r.ts),
            type: String(r.type),
            ...(r.principal_id ? { principal: String(r.principal_id) } : {}),
            ...(r.device_id ? { deviceId: String(r.device_id) } : {}),
            ...(r.session_key ? { key: String(r.session_key) } : {}),
            ...payload,
          };
        });
      },
    },

    // ── Retention GC (§8.4) ──
    runRetentionGc({ now = Date.now(), repo = null, auditRetentionDays = DEFAULT_AUDIT_RETENTION_DAYS } = {}) {
      const stats = runTransaction(db, (tx) => {
        const removed = {
          turnsPruned: 0,
          missingSessionTurns: 0,
          receipts: 0,
          creations: 0,
          intents: 0,
          asks: 0,
          audit: 0,
        };

        // 1. Turns: keep last 50 per session; delete entire group if session missing > 30 days
        const sessionKeys = tx.prepare('SELECT DISTINCT session_key FROM turns').all().map((r) => String(r.session_key));
        for (const key of sessionKeys) {
          removed.turnsPruned += pruneSessionTurnsInTx(tx, key, MAX_TURNS_PER_SESSION);
          if (repo) {
            const exists = Boolean(repo.getSession?.(key));
            if (exists) {
              tx.prepare('INSERT OR REPLACE INTO session_seen (session_key, last_seen_at, missing_since) VALUES (?, ?, NULL)').run(key, now);
            } else {
              const seen = tx.prepare('SELECT missing_since FROM session_seen WHERE session_key = ?').get(key);
              if (!seen) {
                tx.prepare('INSERT INTO session_seen (session_key, last_seen_at, missing_since) VALUES (?, ?, ?)').run(key, now, now);
              } else if (seen.missing_since == null) {
                tx.prepare('UPDATE session_seen SET missing_since = ? WHERE session_key = ?').run(now, key);
              } else if (now - Number(seen.missing_since) >= MISSING_SESSION_RETENTION_MS) {
                const del = tx.prepare("DELETE FROM turns WHERE session_key = ? AND state = 'ended'").run(key);
                removed.missingSessionTurns += Number(del.changes ?? 0);
                if (!tx.prepare('SELECT 1 FROM turns WHERE session_key = ? LIMIT 1').get(key)) {
                  tx.prepare('DELETE FROM session_seen WHERE session_key = ?').run(key);
                }
              }
            }
          }
        }

        // 2. Receipts: delete expired, cap at 10k
        removed.receipts += Number(tx.prepare('DELETE FROM receipts WHERE expires_at <= ?').run(now).changes ?? 0);
        const { n: rCount } = /** @type {{ n: number }} */ (tx.prepare('SELECT COUNT(*) AS n FROM receipts').get());
        if (Number(rCount) > MAX_RECEIPTS) {
          const excess = Number(rCount) - MAX_RECEIPTS;
          removed.receipts += Number(tx.prepare('DELETE FROM receipts WHERE token IN (SELECT token FROM receipts ORDER BY expires_at ASC LIMIT ?)').run(excess).changes ?? 0);
        }

        // 3. Creations: terminal > 7 days
        removed.creations = Number(
          tx.prepare("DELETE FROM creations WHERE state NOT IN ('requested', 'spawned', 'unconfirmed') AND updated_at <= ?")
            .run(now - CREATION_RETENTION_MS).changes ?? 0,
        );

        // 4. Intents: consumed > 24h
        removed.intents = Number(
          tx.prepare('DELETE FROM intents WHERE consumed_at IS NOT NULL AND consumed_at <= ?')
            .run(now - INTENT_RETENTION_MS).changes ?? 0,
        );

        // 5. Asks: closed > 24h
        removed.asks = Number(
          tx.prepare("DELETE FROM asks WHERE state != 'open' AND COALESCE(closed_at, expires_at) <= ?")
            .run(now - ASK_RETENTION_MS).changes ?? 0,
        );

        // 6. Audit: older than auditRetentionDays
        if (Number.isFinite(auditRetentionDays) && auditRetentionDays > 0) {
          const cutoffIso = new Date(now - auditRetentionDays * 24 * 60 * 60 * 1000).toISOString();
          removed.audit = Number(tx.prepare('DELETE FROM audit WHERE ts < ?').run(cutoffIso).changes ?? 0);
        }

        // 7. Session archives: prune overrides whose session has disappeared
        if (repo) {
          const archiveKeys = tx.prepare('SELECT session_key FROM session_archives').all().map((r) => String(r.session_key));
          for (const key of archiveKeys) {
            if (!repo.getSession?.(key)) {
              tx.prepare('DELETE FROM session_archives WHERE session_key = ?').run(key);
            }
          }
        }

        return removed;
      });

      handle.lastGc = { ranAt: new Date(now).toISOString(), ...stats };
      log.info('store.gc_completed', stats);
      return stats;
    },
  };
}
