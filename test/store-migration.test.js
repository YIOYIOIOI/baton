import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { tmpDir } from './helpers.js';
import { openStore, closeStore } from '../src/infra/store/db.js';
import { getStoreRepos } from '../src/infra/store/repos.js';
import { exportToV02 } from '../src/infra/store/export-v02.js';
import { parseCliArgs } from '../src/cli-args.js';
import { listSessions, setSessionArchived } from '../src/http/handlers/sessions.js';

function seedLegacyV02Dir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const key = 'claude:cHJvai9zMS5qc29ubA';
  const turnId = crypto.randomUUID();
  const creationId = crypto.randomUUID();
  const intentId = crypto.randomUUID();

  // Human-edited files that must NOT be overwritten or moved
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port: 3002, allowSend: true }));
  fs.writeFileSync(path.join(dir, 'principals.json'), JSON.stringify({ guests: [{ id: 'friend', root: '/tmp/friend' }] }));
  fs.writeFileSync(path.join(dir, 'token'), 'a'.repeat(64));

  // runs/<key>/<turnId>.json
  const runDir = path.join(dir, 'runs', encodeURIComponent(key));
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, `${turnId}.json`), JSON.stringify({
    key, turnId, agent: 'claude', status: 'ok', startedAt: 1000, endedAt: 2000,
    tokens: { output_tokens: 42 }, eventCount: 3, principalId: 'owner',
  }));

  // queue/<key>.jsonl
  fs.mkdirSync(path.join(dir, 'queue'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'queue', `${encodeURIComponent(key)}.jsonl`),
    `${JSON.stringify({ id: 'q1', key, text: 'hello queued', fork: false, principalId: 'owner', queuedAt: 3000 })}\n`);

  // send-receipts.sqlite
  const rdb = new DatabaseSync(path.join(dir, 'send-receipts.sqlite'));
  rdb.exec('CREATE TABLE receipts (token TEXT PRIMARY KEY, signature TEXT NOT NULL, queueId TEXT, turnId TEXT, expires INTEGER NOT NULL)');
  rdb.prepare('INSERT INTO receipts VALUES (?, ?, ?, ?, ?)').run('tok-1', 'sig-1', null, turnId, Date.now() + 3600_000);
  rdb.close();

  // session-creations/<id>.json
  fs.mkdirSync(path.join(dir, 'session-creations'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'session-creations', `${creationId}.json`), JSON.stringify({
    turnId: creationId, agent: 'antigravity', cwd: '/tmp/ws', principalId: 'owner',
    status: 'identified', sessionId: 'conv-1', key, startedAt: 1500,
  }));

  // intents/<id>.json
  fs.mkdirSync(path.join(dir, 'intents'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'intents', `${intentId}.json`), JSON.stringify({
    id: intentId, key, type: 'stop', turnId, createdAt: 2500,
  }));

  // prefs.json
  fs.writeFileSync(path.join(dir, 'prefs.json'), JSON.stringify({
    [key]: { model: 'claude-sonnet-4-5', effort: 'high', updatedAt: 4000 },
  }));

  // devices.json + revoked.json
  fs.writeFileSync(path.join(dir, 'devices.json'), JSON.stringify({
    devices: {
      'dev-active': { id: 'dev-active', principalId: 'owner', label: 'iPhone · Safari', platform: 'iPhone', createdAt: 100, lastSeenAt: 200 },
      'dev-rev': { id: 'dev-rev', principalId: 'owner', label: 'Old Phone', platform: 'iPhone', createdAt: 100, lastSeenAt: 150 },
    },
  }));
  fs.writeFileSync(path.join(dir, 'revoked.json'), JSON.stringify({
    devices: { 'dev-rev': { principal: 'owner', at: '2026-11-01T00:00:00.000Z' } },
    legacy: [],
  }));

  // push.json
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const rawPub = publicKey.export({ type: 'spki', format: 'der' }).subarray(-65);
  fs.writeFileSync(path.join(dir, 'push.json'), JSON.stringify({
    publicKey: Buffer.from(rawPub).toString('base64url'),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    subscriptions: [{ endpoint: 'https://push.example/migrated', principalId: 'owner', deviceId: 'dev-active', bindingId: 'b1', addedAt: 500 }],
    latestByPrincipal: { owner: { key, title: 'Migrated', status: 'ok', at: 600 } },
  }));

  // principal-generations.sqlite
  const pdb = new DatabaseSync(path.join(dir, 'principal-generations.sqlite'));
  pdb.exec('CREATE TABLE guests (id TEXT PRIMARY KEY, identity TEXT NOT NULL, generation TEXT NOT NULL, legacy INTEGER NOT NULL, allow_send INTEGER); PRAGMA user_version=1;');
  pdb.prepare('INSERT INTO guests VALUES (?, ?, ?, ?, ?)').run('friend', 'ident-1', 'gen-1', 0, 1);
  pdb.close();

  // audit.log
  fs.writeFileSync(path.join(dir, 'audit.log'), `${JSON.stringify({ ts: '2026-11-01T00:00:00.000Z', type: 'pair_ok', principal: 'owner', deviceId: 'dev-active' })}\n`);

  return { key, turnId, creationId, intentId };
}

test('Phase 1: imports full v0.2 directory into baton.db, archives legacy-v0.2 + MANIFEST, preserves human files', () => {
  const dir = tmpDir();
  const seeded = seedLegacyV02Dir(dir);

  try {
    const handle = openStore(dir);
    assert.ok(fs.existsSync(handle.dbPath));
    // Human-edited files stay untouched in root
    assert.ok(fs.existsSync(path.join(dir, 'config.json')));
    assert.ok(fs.existsSync(path.join(dir, 'principals.json')));
    assert.ok(fs.existsSync(path.join(dir, 'token')));
    // VAPID private key stored separately (0600 file, §16.3)
    assert.ok(fs.existsSync(path.join(dir, 'vapid.key')));
    // Legacy files moved into legacy-v0.2/ with MANIFEST.json
    const manifestPath = path.join(dir, 'legacy-v0.2', 'MANIFEST.json');
    assert.ok(fs.existsSync(manifestPath));
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.fromVersion, '0.2');
    assert.equal(manifest.counts.turns, 1);
    assert.equal(manifest.counts.queueItems, 1);
    assert.equal(manifest.counts.devices, 2);
    assert.equal(manifest.counts.revocations, 1);
    assert.equal(manifest.counts.pushSubscriptions, 1);
    assert.equal(manifest.counts.principalGenerations, 1);
    assert.equal(manifest.counts.audit, 1);

    // Verify queried data via repos
    const repos = getStoreRepos(dir);
    assert.equal(repos.turns.list(seeded.key).length, 1);
    assert.equal(repos.turns.list(seeded.key)[0].turnId, seeded.turnId);
    assert.equal(repos.queue.list(seeded.key)[0].text, 'hello queued');
    assert.equal(repos.prefs.get(seeded.key)?.model, 'claude-sonnet-4-5');
    assert.equal(repos.devices.get('dev-active')?.label, 'iPhone · Safari');
    assert.equal(repos.devices.isRevoked('dev-rev'), true);
    assert.equal(repos.devices.isRevoked('dev-active'), false);
    assert.equal(repos.push.listSubscriptions().length, 1);
    assert.equal(repos.push.getLatest('owner')?.title, 'Migrated');
    assert.equal(repos.principals.get('friend')?.generation, 'gen-1');
    assert.equal(repos.audit.exportAll().length, 1);
  } finally {
    closeStore(dir);
  }
});

test('Phase 1: corrupted legacy file aborts migration cleanly without mutating old files', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'revoked.json'), '{ corrupted json');
  assert.throws(() => openStore(dir));
  assert.equal(fs.existsSync(path.join(dir, 'baton.db')), false, 'fresh baton.db must be cleaned up on failed migration');
  assert.equal(fs.existsSync(path.join(dir, 'legacy-v0.2')), false, 'legacy files must remain untouched');
  assert.equal(fs.readFileSync(path.join(dir, 'revoked.json'), 'utf8'), '{ corrupted json');
});

test('Phase 1: rollback drill via exportToV02 preserves post-migration revocations, queue, and turns', () => {
  const dir = tmpDir();
  const outDir = tmpDir();
  const seeded = seedLegacyV02Dir(dir);

  try {
    const repos = getStoreRepos(dir);
    // Perform post-migration writes: revoke previously active device + enqueue a new message
    repos.devices.revoke('dev-active', 'owner');
    repos.queue.enqueue({ key: seeded.key, text: 'post-migration message', principalId: 'owner' });

    const exported = exportToV02({ dir, outDir });
    assert.equal(exported.ok, true);
    const revoked = JSON.parse(fs.readFileSync(path.join(outDir, 'revoked.json'), 'utf8'));
    assert.ok(revoked.devices['dev-active'], 'post-migration device revocation must survive rollback export');
    assert.ok(revoked.devices['dev-rev']);
    const queueLines = fs.readFileSync(path.join(outDir, 'queue', `${encodeURIComponent(seeded.key)}.jsonl`), 'utf8')
      .trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(queueLines.map((q) => q.text), ['hello queued', 'post-migration message']);
    assert.ok(fs.existsSync(path.join(outDir, 'push.json')));
    assert.ok(fs.existsSync(path.join(outDir, 'principal-generations.sqlite')));
  } finally {
    closeStore(dir);
  }
});

test('Phase 1: atomic single-transaction dequeue + startTurn + receipt + audit, and endTurnAndPeekNext', () => {
  const dir = tmpDir();
  const key = 'claude:atomic-tx';
  try {
    const repos = getStoreRepos(dir);
    const req1 = { id: 'req-1', signature: 'sig-a' };
    const q = repos.atomic.acceptTurnOrEnqueue({
      key, agent: 'claude', text: 'first queued', mode: 'enqueue', request: req1,
    });
    assert.equal(q.kind, 'queued');

    // Duplicate requestId replays cleanly
    const replay = repos.atomic.acceptTurnOrEnqueue({
      key, agent: 'claude', text: 'first queued', mode: 'start', request: req1,
    });
    assert.equal(replay.kind, 'replayed');
    assert.equal(replay.queueId, q.item.id);

    // Different payload with same requestId -> conflict
    const conflict = repos.atomic.acceptTurnOrEnqueue({
      key, agent: 'claude', text: 'different text', mode: 'start', request: { id: 'req-1', signature: 'sig-b' },
    });
    assert.equal(conflict.kind, 'conflict');

    // Atomic dequeue + start turn
    const started = repos.atomic.acceptTurnOrEnqueue({
      key, agent: 'claude', text: q.item.text, mode: 'start', queuedItemId: q.item.id, request: req1,
    });
    assert.equal(started.kind, 'started');
    assert.equal(repos.queue.list(key).length, 0);
    assert.equal(repos.turns.list(key).length, 1);

    // Enqueue second item and atomically end turn + peek next
    const q2 = repos.queue.enqueue({ key, text: 'second queued', principalId: 'owner' });
    const ended = repos.atomic.endTurnAndPeekNext({
      key, turnId: started.turn.turnId, outcome: 'ok', error: null, tokens: null, eventCount: 2, agent: 'claude',
    });
    assert.equal(ended.turn.outcome, 'ok');
    assert.equal(ended.nextQueued?.id, q2.id);
    assert.equal(ended.queueLength, 1);
  } finally {
    closeStore(dir);
  }
});

test('Phase 1: retention GC cleans expired turns, receipts, creations, intents, asks, and audit', () => {
  const dir = tmpDir();
  const key = 'claude:gc-test';
  const now = Date.UTC(2026, 11, 1);
  const oldTs = now - 40 * 24 * 60 * 60 * 1000;
  const oldAuditIso = new Date(now - 200 * 24 * 60 * 60 * 1000).toISOString();

  try {
    const repos = getStoreRepos(dir);
    // 55 ended turns -> should prune 5
    for (let i = 0; i < 55; i += 1) {
      const id = `t-${i}`;
      repos.turns.insert({ key, turnId: id, agent: 'claude' }, { now: oldTs + i });
      repos.turns.end({ key, turnId: id, outcome: 'ok', error: null, tokens: null, eventCount: 1 }, { now: oldTs + i + 1, keep: 100 });
    }
    repos.receipts.put({ key, principalId: 'owner', request: { id: 'old-r', signature: 's' }, kind: 'turn', refId: 't-0' }, { now: oldTs });
    repos.creations.save({ id: crypto.randomUUID(), agent: 'claude', cwd: '/tmp/a', state: 'landed', createdAt: oldTs, updatedAt: oldTs });
    const intent = repos.intents.write({ key, type: 'stop', turnId: 't-0' }, { now: oldTs });
    repos.intents.consume(intent.id, { now: oldTs + 1000 });
    repos.asks.open({ askId: 'ask-old', key, turnId: 't-0', question: 'q?', options: [], openedAt: oldTs, expiresAt: oldTs + 1000 });
    repos.asks.close('ask-old', 'answered', { now: oldTs + 500 });
    repos.audit.append({ ts: oldAuditIso, type: 'old_event', payload: {} });
    repos.audit.append({ ts: new Date(now).toISOString(), type: 'fresh_event', payload: {} });

    const stats = repos.runRetentionGc({ now, repo: { getSession: () => ({ key }) }, auditRetentionDays: 180 });
    assert.equal(stats.turnsPruned, 5);
    assert.equal(stats.receipts, 1);
    assert.equal(stats.creations, 1);
    assert.equal(stats.intents, 1);
    assert.equal(stats.asks, 1);
    assert.equal(stats.audit, 1);
    assert.equal(repos.audit.exportAll().length, 1);
  } finally {
    closeStore(dir);
  }
});

test('Phase 1 CLI args: baton migrate --export-v02 and baton audit export parse cleanly', () => {
  const m = parseCliArgs(['migrate', '--export-v02', '--out', '/tmp/export']);
  assert.deepEqual(m, { ok: true, cmd: 'migrate', exportV02: true, outDir: '/tmp/export' });
  const a = parseCliArgs(['audit', 'export', '--limit', '100']);
  assert.deepEqual(a, { ok: true, cmd: 'audit', action: 'export', limit: 100 });
});

test('Migration 002: session_archives overrides listSessions isArchived and session_prefs tracks explicit flags', () => {
  const dir = tmpDir();
  const key = 'claude:archive-demo';
  const member = {
    key,
    agent: 'claude',
    title: 'Archive me',
    cwd: dir,
    isArchived: false,
    providerId: 'p-arch',
    mtimeMs: 1000,
    file: path.join(dir, 's.jsonl'),
  };
  const repo = {
    listChains: () => [{ chainKey: 'p-arch', agent: 'claude', lastActivityMs: 1000, members: [member] }],
    getSession: (k) => (k === key ? member : null),
  };

  try {
    const repos = getStoreRepos(dir);
    // Explicit null override in session_prefs persists modelExplicit/effortExplicit
    repos.prefs.patch(key, { model: null, modelExplicit: true, effort: 'high', effortExplicit: true });
    const pref = repos.prefs.get(key);
    assert.equal(pref?.model, null);
    assert.equal(pref?.modelExplicit, true);
    assert.equal(pref?.effort, 'high');
    assert.equal(pref?.effortExplicit, true);

    // Read-only config cannot archive
    assert.equal(setSessionArchived({ repo, config: { allowSend: false }, key, archived: true, storeDir: dir }).status, 403);

    // Archive and unarchive via handler
    const archRes = setSessionArchived({ repo, config: { allowSend: true }, key, archived: true, storeDir: dir });
    assert.equal(archRes.status, 200);
    assert.equal(archRes.body.archived, true);

    const listedArchived = listSessions(repo, { running: new Set(), live: new Map(), archives: repos.archives.all() });
    assert.equal(listedArchived.chains[0].members[0].isArchived, true);

    const unarchRes = setSessionArchived({ repo, config: { allowSend: true }, key, archived: false, storeDir: dir });
    assert.equal(unarchRes.status, 200);
    assert.equal(unarchRes.body.archived, false);

    const listedRestored = listSessions(repo, { running: new Set(), live: new Map(), archives: repos.archives.all() });
    assert.equal(listedRestored.chains[0].members[0].isArchived, false);
  } finally {
    closeStore(dir);
  }
});
