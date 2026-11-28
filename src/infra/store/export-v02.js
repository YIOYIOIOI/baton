import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BATON_DIR } from '../../config.js';
import { openStore } from './db.js';

/**
 * Reverse-export current `baton.db` state back into the v0.2 directory layout (§8.5).
 * Ensures post-migration writes (especially device revocations, queued messages, and running turns)
 * are never lost during a downgrade.
 *
 * @param {{ dir?: string, outDir?: string }} [opts]
 */
export function exportToV02({ dir = BATON_DIR, outDir = dir } = {}) {
  const { db } = openStore(dir);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const counts = {
    devices: 0,
    revoked: 0,
    turns: 0,
    queueItems: 0,
    prefs: 0,
    pushSubscriptions: 0,
    principalGenerations: 0,
    receipts: 0,
  };

  // 1. devices.json + revoked.json
  const devicesObj = {};
  const revokedDevices = {};
  for (const row of db.prepare('SELECT * FROM devices').all()) {
    if (row.revoked_at != null) {
      revokedDevices[String(row.device_id)] = {
        principal: String(row.principal_id),
        at: new Date(Number(row.revoked_at)).toISOString(),
      };
      counts.revoked += 1;
    } else {
      devicesObj[String(row.device_id)] = {
        id: String(row.device_id),
        principalId: String(row.principal_id),
        ...(row.generation ? { generation: String(row.generation) } : {}),
        label: String(row.label),
        platform: String(row.platform),
        createdAt: Number(row.created_at),
        lastSeenAt: Number(row.last_seen_at),
      };
      counts.devices += 1;
    }
  }
  fs.writeFileSync(path.join(outDir, 'devices.json'), `${JSON.stringify({ devices: devicesObj }, null, 2)}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(outDir, 'revoked.json'), `${JSON.stringify({ devices: revokedDevices, legacy: [] }, null, 2)}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(outDir, 'revoked.json.initialized'), '1\n', { mode: 0o600 });

  // 2. runs/<encodedKey>/<turnId>.json
  for (const row of db.prepare('SELECT * FROM turns ORDER BY started_at ASC').all()) {
    const key = String(row.session_key);
    const turnDir = path.join(outDir, 'runs', encodeURIComponent(key));
    fs.mkdirSync(turnDir, { recursive: true });
    const evidence = row.evidence_json ? JSON.parse(String(row.evidence_json)) : null;
    const status = row.state === 'ended' ? String(row.outcome ?? 'failed') : 'running';
    const legacy = {
      key,
      turnId: String(row.id),
      agent: row.agent ?? null,
      status,
      ...(row.owner_epoch ? { ownerId: String(row.owner_epoch) } : {}),
      ...(row.can_stop === 0 ? { canStop: false } : {}),
      ...(row.pid ? { childPid: Number(row.pid) } : {}),
      ...(row.pid_birth ? { childStarted: String(row.pid_birth) } : {}),
      ...(row.pgid ? { childGroup: Number(row.pgid) } : {}),
      ...(row.stop_reason ? { stopReason: String(row.stop_reason) } : {}),
      ...(evidence?.monitor ? { monitor: evidence.monitor } : {}),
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
    fs.writeFileSync(path.join(turnDir, `${row.id}.json`), JSON.stringify(legacy, null, 1));
    counts.turns += 1;
  }

  // 3. queue/<encodedKey>.jsonl
  /** @type {Map<string, any[]>} */
  const queuesByKey = new Map();
  for (const row of db.prepare('SELECT * FROM queue_items ORDER BY position ASC, created_at ASC').all()) {
    const key = String(row.session_key);
    const list = queuesByKey.get(key) ?? [];
    list.push({
      id: String(row.id),
      key,
      text: String(row.text),
      fork: row.fork === 1,
      principalId: String(row.principal_id),
      queuedAt: Number(row.created_at),
      ...(row.generation ? { principalGeneration: String(row.generation) } : {}),
      ...(row.request_id ? { request: { id: String(row.request_id), signature: String(row.request_sig ?? '') } } : {}),
    });
    queuesByKey.set(key, list);
    counts.queueItems += 1;
  }
  if (queuesByKey.size > 0) {
    const qDir = path.join(outDir, 'queue');
    fs.mkdirSync(qDir, { recursive: true });
    for (const [key, items] of queuesByKey) {
      fs.writeFileSync(
        path.join(qDir, `${encodeURIComponent(key)}.jsonl`),
        `${items.map((i) => JSON.stringify(i)).join('\n')}\n`,
      );
    }
  }

  // 4. prefs.json
  const prefsObj = {};
  for (const row of db.prepare('SELECT * FROM session_prefs').all()) {
    prefsObj[String(row.session_key)] = {
      ...(row.model ? { model: String(row.model) } : {}),
      ...(row.effort ? { effort: String(row.effort) } : {}),
      updatedAt: Number(row.updated_at),
    };
    counts.prefs += 1;
  }
  if (counts.prefs > 0) {
    fs.writeFileSync(path.join(outDir, 'prefs.json'), `${JSON.stringify(prefsObj, null, 2)}\n`);
  }

  // 5. push.json
  const pubRow = db.prepare('SELECT value FROM push_meta WHERE key = ?').get('publicKey');
  const vapidKeyPath = path.join(dir, 'vapid.key');
  if (pubRow?.value && fs.existsSync(vapidKeyPath)) {
    const privateKeyPem = fs.readFileSync(vapidKeyPath, 'utf8');
    const subscriptions = db.prepare('SELECT * FROM push_subscriptions').all().map((s) => ({
      endpoint: String(s.endpoint),
      principalId: String(s.principal_id),
      deviceId: String(s.device_id),
      generation: s.generation ?? null,
      bindingId: String(s.binding_id),
      addedAt: Number(s.created_at),
    }));
    counts.pushSubscriptions = subscriptions.length;
    const latestByPrincipal = {};
    for (const m of db.prepare("SELECT key, value FROM push_meta WHERE key LIKE 'latest:%'").all()) {
      const pid = String(m.key).slice('latest:'.length);
      try { latestByPrincipal[pid] = JSON.parse(String(m.value)); } catch { /* ignore */ }
    }
    fs.writeFileSync(
      path.join(outDir, 'push.json'),
      `${JSON.stringify({ publicKey: String(pubRow.value), privateKeyPem, subscriptions, latestByPrincipal }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }

  // 6. principal-generations.sqlite (v0.2 guests table excludes owner)
  const pgRows = db.prepare("SELECT * FROM principal_generations WHERE id != 'owner'").all();
  if (pgRows.length > 0) {
    const pgFile = path.join(outDir, 'principal-generations.sqlite');
    const pdb = new DatabaseSync(pgFile);
    try {
      pdb.exec('CREATE TABLE IF NOT EXISTS guests (id TEXT PRIMARY KEY, identity TEXT NOT NULL, generation TEXT NOT NULL, legacy INTEGER NOT NULL, allow_send INTEGER); PRAGMA user_version=1;');
      const ins = pdb.prepare('INSERT OR REPLACE INTO guests VALUES (?, ?, ?, ?, ?)');
      for (const r of pgRows) {
        ins.run(String(r.id), String(r.identity), String(r.generation), Number(r.legacy), r.allow_send);
        counts.principalGenerations += 1;
      }
    } finally {
      pdb.close();
    }
    fs.writeFileSync(path.join(outDir, 'principal-generations.ready'), '1\n', { mode: 0o600 });
  }

  // 7. send-receipts.sqlite
  const receiptRows = db.prepare('SELECT * FROM receipts').all();
  if (receiptRows.length > 0) {
    const rFile = path.join(outDir, 'send-receipts.sqlite');
    const rdb = new DatabaseSync(rFile);
    try {
      rdb.exec('CREATE TABLE IF NOT EXISTS receipts (token TEXT PRIMARY KEY, signature TEXT NOT NULL, queueId TEXT, turnId TEXT, expires INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS expiry ON receipts(expires);');
      const ins = rdb.prepare('INSERT OR REPLACE INTO receipts VALUES (?, ?, ?, ?, ?)');
      for (const r of receiptRows) {
        ins.run(
          String(r.token),
          String(r.signature),
          r.kind === 'queue' ? String(r.ref_id) : null,
          r.kind === 'turn' ? String(r.ref_id) : null,
          Number(r.expires_at),
        );
        counts.receipts += 1;
      }
    } finally {
      rdb.close();
    }
  }

  return { ok: true, outDir, counts };
}
