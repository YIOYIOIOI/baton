import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  agent TEXT,
  principal_id TEXT,
  generation TEXT,
  state TEXT NOT NULL,
  sub_state TEXT,
  outcome TEXT,
  derived INTEGER NOT NULL DEFAULT 0,
  channel TEXT,
  pid INTEGER,
  pid_birth TEXT,
  pgid INTEGER,
  owner_epoch TEXT,
  can_stop INTEGER NOT NULL DEFAULT 1,
  stop_reason TEXT,
  prompt TEXT,
  request_id TEXT,
  request_sig TEXT,
  queue_id TEXT,
  tokens_json TEXT,
  error_json TEXT,
  evidence_json TEXT,
  event_count INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_turns_session_started ON turns(session_key, started_at);
CREATE INDEX IF NOT EXISTS idx_turns_state ON turns(state);
CREATE INDEX IF NOT EXISTS idx_turns_queue ON turns(queue_id);

CREATE TABLE IF NOT EXISTS queue_items (
  id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  position REAL NOT NULL,
  principal_id TEXT NOT NULL,
  generation TEXT,
  text TEXT NOT NULL,
  fork INTEGER NOT NULL DEFAULT 0,
  attachments_json TEXT,
  request_id TEXT,
  request_sig TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_queue_session_pos ON queue_items(session_key, position, created_at);

CREATE TABLE IF NOT EXISTS receipts (
  token TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  signature TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_receipts_expires ON receipts(expires_at);

CREATE TABLE IF NOT EXISTS creations (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  cwd TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  generation TEXT,
  state TEXT NOT NULL,
  delivery TEXT,
  provider_id TEXT,
  session_key TEXT,
  owner_id TEXT,
  prompt TEXT,
  model TEXT,
  effort TEXT,
  evidence_json TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_creations_state ON creations(state, updated_at);

CREATE TABLE IF NOT EXISTS intents (
  id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_intents_pending ON intents(consumed_at, created_at);

CREATE TABLE IF NOT EXISTS asks (
  id TEXT PRIMARY KEY,
  turn_id TEXT,
  session_key TEXT NOT NULL,
  state TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_asks_session ON asks(session_key, state);

CREATE TABLE IF NOT EXISTS session_prefs (
  session_key TEXT PRIMARY KEY,
  model TEXT,
  effort TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  generation TEXT,
  label TEXT NOT NULL,
  platform TEXT NOT NULL,
  user_agent TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_devices_principal ON devices(principal_id);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  principal_id TEXT NOT NULL,
  generation TEXT,
  device_id TEXT NOT NULL,
  binding_id TEXT NOT NULL,
  keys_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_principal ON push_subscriptions(principal_id);
CREATE INDEX IF NOT EXISTS idx_push_device ON push_subscriptions(device_id);

CREATE TABLE IF NOT EXISTS push_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS principal_generations (
  id TEXT PRIMARY KEY,
  identity TEXT NOT NULL,
  generation TEXT NOT NULL,
  legacy INTEGER NOT NULL DEFAULT 0,
  allow_send INTEGER
);

CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  principal_id TEXT,
  device_id TEXT,
  session_key TEXT,
  payload_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit(ts);

CREATE TABLE IF NOT EXISTS session_seen (
  session_key TEXT PRIMARY KEY,
  last_seen_at INTEGER NOT NULL,
  missing_since INTEGER
);
`;

const LEGACY_ITEMS = [
  'runs',
  'queue',
  'send-receipts.sqlite',
  'send-receipts.sqlite-wal',
  'send-receipts.sqlite-shm',
  'session-creations',
  'intents',
  'asks',
  'prefs.json',
  'devices.json',
  'devices.json.lock.sqlite',
  'revoked.json',
  'revoked.json.initialized',
  'revoked.json.lock.sqlite',
  'push.json',
  'push.json.lock.sqlite',
  'principal-generations.sqlite',
  'principal-generations.sqlite-wal',
  'principal-generations.sqlite-shm',
  'principal-generations.ready',
  'audit.log',
  'audit.log.1',
];

function safeReadJson(file) {
  const raw = fs.readFileSync(file, 'utf8');
  return JSON.parse(raw);
}

function legacyTurnToRow(t) {
  const running = t.status === 'running';
  const state = running ? 'running' : 'ended';
  const subState = running ? (t.canStop === false ? 'monitored' : 'owned') : null;
  const outcome = running ? null : String(t.status ?? 'failed');
  const evidence = t.monitor ? { monitor: t.monitor } : null;
  return {
    id: String(t.turnId),
    session_key: String(t.key),
    agent: t.agent ?? null,
    principal_id: t.principalId ?? 'owner',
    generation: t.principalGeneration ?? null,
    state,
    sub_state: subState,
    outcome,
    derived: t.derived ? 1 : 0,
    channel: t.channel ?? null,
    pid: Number.isInteger(t.childPid) ? t.childPid : null,
    pid_birth: t.childStarted ?? null,
    pgid: Number.isInteger(t.childGroup) ? t.childGroup : null,
    owner_epoch: t.ownerId ?? null,
    can_stop: t.canStop === false ? 0 : 1,
    stop_reason: t.stopReason ?? null,
    prompt: typeof t.prompt === 'string' ? t.prompt : null,
    request_id: t.request?.id ?? null,
    request_sig: t.request?.signature ?? null,
    queue_id: t.queueId ?? null,
    tokens_json: t.tokens ? JSON.stringify(t.tokens) : null,
    error_json: t.error != null ? JSON.stringify(t.error) : null,
    evidence_json: evidence ? JSON.stringify(evidence) : null,
    event_count: Number.isFinite(t.eventCount) ? t.eventCount : 0,
    started_at: Number.isFinite(t.startedAt) ? t.startedAt : Date.now(),
    ended_at: Number.isFinite(t.endedAt) ? t.endedAt : null,
  };
}

function importV02IntoTx(db, dir) {
  const counts = {
    turns: 0,
    queueItems: 0,
    receipts: 0,
    creations: 0,
    intents: 0,
    asks: 0,
    prefs: 0,
    devices: 0,
    revocations: 0,
    pushSubscriptions: 0,
    principalGenerations: 0,
    audit: 0,
  };
  const presentLegacy = LEGACY_ITEMS.filter((name) => fs.existsSync(path.join(dir, name)));
  if (presentLegacy.length === 0) return { imported: false, counts, moved: [] };

  // 1. runs/<encodedKey>/<turnId>.json
  const runsDir = path.join(dir, 'runs');
  if (fs.existsSync(runsDir)) {
    const insertTurn = db.prepare(`
      INSERT OR IGNORE INTO turns (
        id, session_key, agent, principal_id, generation, state, sub_state, outcome, derived,
        channel, pid, pid_birth, pgid, owner_epoch, can_stop, stop_reason, prompt,
        request_id, request_sig, queue_id, tokens_json, error_json, evidence_json,
        event_count, started_at, ended_at
      ) VALUES (
        @id, @session_key, @agent, @principal_id, @generation, @state, @sub_state, @outcome, @derived,
        @channel, @pid, @pid_birth, @pgid, @owner_epoch, @can_stop, @stop_reason, @prompt,
        @request_id, @request_sig, @queue_id, @tokens_json, @error_json, @evidence_json,
        @event_count, @started_at, @ended_at
      )
    `);
    for (const keyEntry of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (!keyEntry.isDirectory()) continue;
      const subDir = path.join(runsDir, keyEntry.name);
      for (const f of fs.readdirSync(subDir)) {
        if (!f.endsWith('.json')) continue;
        const turn = safeReadJson(path.join(subDir, f));
        if (!turn?.turnId || !turn?.key) continue;
        insertTurn.run(legacyTurnToRow(turn));
        counts.turns += 1;
      }
    }
  }

  // 2. queue/<encodedKey>.jsonl
  const queueDir = path.join(dir, 'queue');
  if (fs.existsSync(queueDir)) {
    const insertQ = db.prepare(`
      INSERT OR IGNORE INTO queue_items (
        id, session_key, position, principal_id, generation, text, fork,
        attachments_json, request_id, request_sig, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const f of fs.readdirSync(queueDir)) {
      if (!f.endsWith('.jsonl')) continue;
      let key;
      try { key = decodeURIComponent(f.slice(0, -6)); } catch { continue; }
      const raw = fs.readFileSync(path.join(queueDir, f), 'utf8');
      let pos = 1000;
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        let item;
        try { item = JSON.parse(line); } catch { continue; }
        insertQ.run(
          String(item.id ?? crypto.randomUUID()),
          String(item.key ?? key),
          pos,
          String(item.principalId ?? 'owner'),
          item.principalGeneration ?? null,
          String(item.text ?? ''),
          item.fork ? 1 : 0,
          item.attachments ? JSON.stringify(item.attachments) : null,
          item.request?.id ?? null,
          item.request?.signature ?? null,
          Number.isFinite(item.queuedAt) ? item.queuedAt : Date.now(),
        );
        pos += 1000;
        counts.queueItems += 1;
      }
    }
  }

  // 3. send-receipts.sqlite
  const receiptsPath = path.join(dir, 'send-receipts.sqlite');
  if (fs.existsSync(receiptsPath)) {
    const rdb = new DatabaseSync(receiptsPath, { readOnly: true });
    try {
      const hasTable = rdb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='receipts'").get();
      if (hasTable) {
        const insertReceipt = db.prepare(`
          INSERT OR IGNORE INTO receipts (token, kind, ref_id, signature, expires_at)
          VALUES (?, ?, ?, ?, ?)
        `);
        for (const row of rdb.prepare('SELECT token, signature, queueId, turnId, expires FROM receipts').all()) {
          const kind = row.queueId ? 'queue' : 'turn';
          const refId = String(row.queueId ?? row.turnId ?? '');
          insertReceipt.run(String(row.token), kind, refId, String(row.signature), Number(row.expires));
          counts.receipts += 1;
        }
      }
    } finally {
      rdb.close();
    }
  }

  // 4. session-creations/*.json
  const creationsDir = path.join(dir, 'session-creations');
  if (fs.existsSync(creationsDir)) {
    const insertCreation = db.prepare(`
      INSERT OR IGNORE INTO creations (
        id, agent, cwd, principal_id, generation, state, delivery, provider_id,
        session_key, owner_id, prompt, model, effort, evidence_json, error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const f of fs.readdirSync(creationsDir)) {
      if (!f.endsWith('.json')) continue;
      const rec = safeReadJson(path.join(creationsDir, f));
      if (!rec?.turnId) continue;
      const evObj = {
        ...(rec.evidence ? { evidence: rec.evidence } : {}),
        ...(rec.reservation ? { reservation: rec.reservation } : {}),
        ...(rec.workspace ? { workspace: rec.workspace } : {}),
        ...(rec.directory !== undefined ? { directory: rec.directory } : {}),
      };
      const created = Number.isFinite(rec.startedAt) ? rec.startedAt : Date.now();
      const updated = Number.isFinite(rec.updatedAt) ? rec.updatedAt : created;
      insertCreation.run(
        String(rec.turnId),
        String(rec.agent ?? 'antigravity'),
        String(rec.cwd ?? ''),
        String(rec.principalId ?? 'owner'),
        rec.generation ?? null,
        String(rec.status ?? 'unconfirmed'),
        rec.delivery ?? null,
        rec.sessionId ?? null,
        rec.key ?? null,
        rec.ownerId ?? null,
        rec.prompt ?? null,
        rec.model ?? null,
        rec.effort ?? null,
        Object.keys(evObj).length ? JSON.stringify(evObj) : null,
        rec.error ?? null,
        created,
        updated,
      );
      counts.creations += 1;
    }
  }

  // 5. intents/*.json
  const intentsDir = path.join(dir, 'intents');
  if (fs.existsSync(intentsDir)) {
    const insertIntent = db.prepare(`
      INSERT OR IGNORE INTO intents (id, session_key, turn_id, kind, created_at, consumed_at)
      VALUES (?, ?, ?, ?, ?, NULL)
    `);
    for (const f of fs.readdirSync(intentsDir)) {
      if (!f.endsWith('.json')) continue;
      const item = safeReadJson(path.join(intentsDir, f));
      if (!item?.id || !item?.key || !item?.turnId) continue;
      insertIntent.run(
        String(item.id),
        String(item.key),
        String(item.turnId),
        String(item.type ?? 'stop'),
        Number.isFinite(item.createdAt) ? item.createdAt : Date.now(),
      );
      counts.intents += 1;
    }
  }

  // 6. asks/*.json (archived as closed on migration since daemon restarted)
  const asksDir = path.join(dir, 'asks');
  if (fs.existsSync(asksDir)) {
    const insertAsk = db.prepare(`
      INSERT OR IGNORE INTO asks (id, turn_id, session_key, state, payload_json, expires_at, created_at, closed_at)
      VALUES (?, ?, ?, 'cancelled', ?, ?, ?, ?)
    `);
    const now = Date.now();
    for (const f of fs.readdirSync(asksDir)) {
      if (!f.endsWith('.json')) continue;
      const ask = safeReadJson(path.join(asksDir, f));
      if (!ask?.askId || !ask?.key) continue;
      insertAsk.run(
        String(ask.askId),
        ask.turnId ?? null,
        String(ask.key),
        JSON.stringify(ask),
        Number.isFinite(ask.expiresAt) ? ask.expiresAt : now,
        Number.isFinite(ask.openedAt) ? ask.openedAt : now,
        now,
      );
      counts.asks += 1;
    }
  }

  // 7. prefs.json
  const prefsFile = path.join(dir, 'prefs.json');
  if (fs.existsSync(prefsFile)) {
    let prefs = null;
    try { prefs = safeReadJson(prefsFile); } catch { prefs = null; }
    if (prefs && typeof prefs === 'object') {
      const insertPref = db.prepare(`
        INSERT OR REPLACE INTO session_prefs (session_key, model, effort, updated_at)
        VALUES (?, ?, ?, ?)
      `);
      for (const [key, v] of Object.entries(prefs)) {
        if (!v || typeof v !== 'object') continue;
        if (!v.model && !v.effort) continue;
        insertPref.run(key, v.model ?? null, v.effort ?? null, Number.isFinite(v.updatedAt) ? v.updatedAt : Date.now());
        counts.prefs += 1;
      }
    }
  }

  // 8. devices.json + revoked.json -> unified devices table
  const devicesFile = path.join(dir, 'devices.json');
  const revokedFile = path.join(dir, 'revoked.json');
  const insertDev = db.prepare(`
    INSERT OR REPLACE INTO devices (
      device_id, principal_id, generation, label, platform, user_agent, created_at, last_seen_at, revoked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const deviceMap = new Map();
  if (fs.existsSync(devicesFile)) {
    const data = safeReadJson(devicesFile);
    if (!data?.devices || typeof data.devices !== 'object' || Array.isArray(data.devices)) {
      throw new Error('旧版 devices.json 格式无效，拒绝迁移。请先修复或备份 devices.json。');
    }
    for (const [id, d] of Object.entries(data.devices)) {
      deviceMap.set(id, {
        device_id: id,
        principal_id: String(d.principalId ?? 'owner'),
        generation: d.generation ?? null,
        label: String(d.label ?? 'Paired Device'),
        platform: String(d.platform ?? 'Unknown'),
        user_agent: null,
        created_at: Number.isFinite(d.createdAt) ? d.createdAt : Date.now(),
        last_seen_at: Number.isFinite(d.lastSeenAt) ? d.lastSeenAt : Date.now(),
        revoked_at: null,
      });
    }
  }
  if (fs.existsSync(revokedFile)) {
    const rev = safeReadJson(revokedFile);
    if (!rev?.devices || typeof rev.devices !== 'object' || Array.isArray(rev.devices)) {
      throw new Error('旧版 revoked.json 格式无效，拒绝迁移。请先修复或恢复 revoked.json。');
    }
    for (const [id, entry] of Object.entries(rev.devices)) {
      const atMs = Date.parse(entry?.at ?? '') || Date.now();
      const existing = deviceMap.get(id);
      if (existing) {
        existing.revoked_at = atMs;
      } else {
        deviceMap.set(id, {
          device_id: id,
          principal_id: String(entry?.principal ?? 'owner'),
          generation: null,
          label: 'Revoked Device',
          platform: 'Unknown',
          user_agent: null,
          created_at: atMs,
          last_seen_at: atMs,
          revoked_at: atMs,
        });
      }
      counts.revocations += 1;
    }
  }
  for (const row of deviceMap.values()) {
    insertDev.run(
      row.device_id, row.principal_id, row.generation, row.label, row.platform,
      row.user_agent, row.created_at, row.last_seen_at, row.revoked_at,
    );
    counts.devices += 1;
  }

  // 9. push.json -> push_subscriptions + push_meta + separate 0600 vapid.key (§16.3)
  const pushFile = path.join(dir, 'push.json');
  let vapidPrivateKeyToWrite = null;
  if (fs.existsSync(pushFile)) {
    const state = safeReadJson(pushFile);
    if (!state?.publicKey || !state.privateKeyPem || !Array.isArray(state.subscriptions)) {
      throw new Error('旧版 push.json 格式损坏，拒绝迁移。请先修复或备份 push.json。');
    }
    db.prepare('INSERT OR REPLACE INTO push_meta (key, value) VALUES (?, ?)').run('publicKey', String(state.publicKey));
    vapidPrivateKeyToWrite = String(state.privateKeyPem);
    const insertSub = db.prepare(`
      INSERT OR REPLACE INTO push_subscriptions (
        endpoint, principal_id, generation, device_id, binding_id, keys_json, created_at
      ) VALUES (?, ?, ?, ?, ?, NULL, ?)
    `);
    for (const sub of state.subscriptions) {
      if (!sub?.endpoint || !sub?.deviceId) continue;
      insertSub.run(
        String(sub.endpoint),
        String(sub.principalId ?? 'owner'),
        sub.generation ?? null,
        String(sub.deviceId),
        String(sub.bindingId ?? crypto.randomUUID()),
        Number.isFinite(sub.addedAt) ? sub.addedAt : Date.now(),
      );
      counts.pushSubscriptions += 1;
    }
    if (state.latestByPrincipal && typeof state.latestByPrincipal === 'object') {
      const insertMeta = db.prepare('INSERT OR REPLACE INTO push_meta (key, value) VALUES (?, ?)');
      for (const [pid, latest] of Object.entries(state.latestByPrincipal)) {
        insertMeta.run(`latest:${pid}`, JSON.stringify(latest));
      }
    }
  }

  // 10. principal-generations.sqlite
  const pgPath = path.join(dir, 'principal-generations.sqlite');
  if (fs.existsSync(pgPath)) {
    const pdb = new DatabaseSync(pgPath, { readOnly: true });
    try {
      const hasTable = pdb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guests'").get();
      if (hasTable) {
        const insertPg = db.prepare(`
          INSERT OR REPLACE INTO principal_generations (id, identity, generation, legacy, allow_send)
          VALUES (?, ?, ?, ?, ?)
        `);
        for (const row of pdb.prepare('SELECT id, identity, generation, legacy, allow_send FROM guests').all()) {
          insertPg.run(String(row.id), String(row.identity), String(row.generation), Number(row.legacy), row.allow_send);
          counts.principalGenerations += 1;
        }
      }
    } finally {
      pdb.close();
    }
  }

  // 11. audit.log(.1)
  const insertAudit = db.prepare(`
    INSERT INTO audit (ts, type, principal_id, device_id, session_key, payload_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const name of ['audit.log.1', 'audit.log']) {
    const f = path.join(dir, name);
    if (!fs.existsSync(f)) continue;
    const raw = fs.readFileSync(f, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      const { ts, type, principal, deviceId, key, ...rest } = ev;
      insertAudit.run(
        String(ts ?? new Date().toISOString()),
        String(type ?? rest.status ?? 'turn'),
        principal ?? null,
        deviceId ?? null,
        key ?? null,
        JSON.stringify(rest),
      );
      counts.audit += 1;
    }
  }

  return { imported: true, counts, presentLegacy, vapidPrivateKeyToWrite };
}

function archiveLegacyFiles(dir, presentLegacy, counts) {
  const legacyDir = path.join(dir, 'legacy-v0.2');
  fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
  const moved = [];
  for (const name of presentLegacy) {
    const src = path.join(dir, name);
    if (!fs.existsSync(src)) continue;
    const dest = path.join(legacyDir, name);
    if (fs.existsSync(dest)) continue;
    fs.renameSync(src, dest);
    moved.push(name);
  }
  const manifest = {
    migratedAt: new Date().toISOString(),
    fromVersion: '0.2',
    toSchemaVersion: 1,
    moved,
    counts,
    preservedInRoot: ['config.json', 'principals.json', 'token'],
    rollbackCommand: 'baton migrate --export-v02',
  };
  fs.writeFileSync(path.join(legacyDir, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
}

export const migration001 = {
  version: 1,
  name: '001-import-v02',
  up(db, { dir, onAfterCommit }) {
    db.exec(SCHEMA_SQL);
    const result = importV02IntoTx(db, dir);
    if (result.vapidPrivateKeyToWrite) {
      const keyData = result.vapidPrivateKeyToWrite;
      onAfterCommit(() => {
        const keyFile = path.join(dir, 'vapid.key');
        if (!fs.existsSync(keyFile)) {
          fs.writeFileSync(keyFile, keyData, { mode: 0o600, flush: true });
        }
      });
    }
    if (result.imported) {
      onAfterCommit(() => archiveLegacyFiles(dir, result.presentLegacy, result.counts));
    }
  },
};
