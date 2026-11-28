import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BATON_DIR } from '../../config.js';
import { log } from '../log.js';
import { migration001 } from './migrations/001-import-v02.js';
import { migration002 } from './migrations/002-session-archives.js';

export const CURRENT_SCHEMA_VERSION = 2;

const MIGRATIONS = [
  migration001,
  migration002,
];

/** @type {Map<string, { db: DatabaseSync, dir: string, dbPath: string, lastGc: any }>} */
const pool = new Map();

function normalizeDir(dir) {
  return path.resolve(dir ?? process.env.BATON_DIR ?? BATON_DIR);
}

/**
 * Run `fn(db)` inside a `BEGIN IMMEDIATE` transaction (commits on success, rolls back on error).
 * Supports nested calls cleanly using SQLite SAVEPOINTs so callers can compose transactions.
 *
 * @template T
 * @param {DatabaseSync} db
 * @param {(db: DatabaseSync) => T} fn
 * @returns {T}
 */
export function runTransaction(db, fn) {
  const depth = /** @type {any} */ (db).__txDepth ?? 0;
  if (depth === 0) {
    db.exec('BEGIN IMMEDIATE');
    /** @type {any} */ (db).__txDepth = 1;
    try {
      const result = fn(db);
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw err;
    } finally {
      /** @type {any} */ (db).__txDepth = 0;
    }
  }
  const sp = `sp_${depth}`;
  db.exec(`SAVEPOINT ${sp}`);
  /** @type {any} */ (db).__txDepth = depth + 1;
  try {
    const result = fn(db);
    db.exec(`RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch (err) {
    try { db.exec(`ROLLBACK TO SAVEPOINT ${sp}`); db.exec(`RELEASE SAVEPOINT ${sp}`); } catch { /* ignore */ }
    throw err;
  } finally {
    /** @type {any} */ (db).__txDepth = depth;
  }
}

function configurePragmas(db) {
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = FULL;');
  db.exec('PRAGMA busy_timeout = 2000;');
  db.exec('PRAGMA foreign_keys = ON;');
}

function applyMigrations(db, dir) {
  const row = /** @type {{ user_version: number }} */ (db.prepare('PRAGMA user_version').get());
  let version = Number(row?.user_version ?? 0);
  if (version > CURRENT_SCHEMA_VERSION) {
    throw Object.assign(
      new Error(`baton.db 的架构版本（v${version}）高于当前 Baton 支持的版本（v${CURRENT_SCHEMA_VERSION}）。`),
      {
        code: 'unsupported_schema_version',
        fix: '请升级 Baton，或先用高版本执行 `baton migrate --export-v02` 后再降级。',
      },
    );
  }
  for (const m of MIGRATIONS) {
    if (m.version <= version) continue;
    const postActions = [];
    runTransaction(db, (tx) => {
      m.up(tx, { dir, onAfterCommit: (fn) => postActions.push(fn) });
      tx.prepare('INSERT OR REPLACE INTO schema_meta (version, name, applied_at) VALUES (?, ?, ?)').run(
        m.version,
        m.name,
        Date.now(),
      );
      tx.exec(`PRAGMA user_version = ${m.version};`);
    });
    for (const fn of postActions) {
      try {
        fn();
      } catch (err) {
        log.warn('store.migration_post_action_failed', { version: m.version, err });
      }
    }
    version = m.version;
    log.info('store.migrated', { version: m.version, name: m.name });
  }
}

/**
 * Open (or reuse) the unified `baton.db` SQLite store for `dir`, applying pending migrations.
 * If migration fails on a fresh database, removes the empty DB file and throws an actionable error.
 *
 * @param {string} [dir]
 */
export function openStore(dir) {
  const root = normalizeDir(dir);
  const existing = pool.get(root);
  if (existing) {
    // Detect if tests replaced/removed the directory or db file underneath us
    if (fs.existsSync(existing.dbPath)) {
      return existing;
    }
    try { existing.db.close(); } catch { /* ignore */ }
    pool.delete(root);
  }

  fs.mkdirSync(root, { recursive: true });
  const dbPath = path.join(root, 'baton.db');
  const existedBefore = fs.existsSync(dbPath);
  const db = new DatabaseSync(dbPath, { timeout: 2000 });
  try {
    configurePragmas(db);
    applyMigrations(db, root);
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    if (!existedBefore) {
      for (const suffix of ['', '-wal', '-shm']) {
        try { fs.rmSync(dbPath + suffix, { force: true }); } catch { /* ignore */ }
      }
    }
    throw err;
  }

  const handle = { db, dir: root, dbPath, lastGc: null };
  pool.set(root, handle);
  return handle;
}

export function closeStore(dir) {
  const root = normalizeDir(dir);
  const entry = pool.get(root);
  if (!entry) return;
  pool.delete(root);
  try { entry.db.close(); } catch { /* ignore */ }
}

export function closeAllStores() {
  for (const [root, entry] of pool) {
    pool.delete(root);
    try { entry.db.close(); } catch { /* ignore */ }
  }
}

export function storeStats(dir) {
  const root = normalizeDir(dir);
  const dbPath = path.join(root, 'baton.db');
  const entry = pool.get(root);
  let sizeBytes = 0;
  let present = false;
  try {
    sizeBytes = fs.statSync(dbPath).size;
    present = true;
  } catch {
    present = false;
  }
  return {
    present,
    sizeBytes,
    schemaVersion: present && entry ? CURRENT_SCHEMA_VERSION : null,
    lastGc: entry?.lastGc ?? null,
  };
}

// Ensure SQLite handles close cleanly on process exit so Windows temp dirs can be removed.
process.once('exit', () => {
  closeAllStores();
});
