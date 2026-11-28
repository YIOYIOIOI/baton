import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { BATON_DIR } from '../config.js';
import { VERSION } from '../version.js';
import { UPLOAD_DIR } from '../scope.js';
import { log, STARTUP_ENV_SNAPSHOT, redactPath } from './log.js';
import { queuedKeys, listQueue } from '../runtime/queue.js';
import { runningKeys } from '../runtime/turns.js';

/** Process-scoped epoch regenerated on every daemon start. */
export const DAEMON_EPOCH = crypto.randomBytes(4).toString('hex');
const DAEMON_STARTED_AT = Date.now();

const MAX_UNKNOWN_AGENTS = 32;
const MAX_UNKNOWN_KEYS_PER_AGENT = 100;

/** @type {Map<string, Map<string, number>>} */
const unknownRecords = new Map();

/**
 * Record an unknown transcript record type encountered by an agent normalizer (§7.5 runtime sentinel).
 * Bounded per P12: at most MAX_UNKNOWN_AGENTS agents and MAX_UNKNOWN_KEYS_PER_AGENT distinct keys per agent.
 * @param {string} agent
 * @param {unknown} recordType
 */
export function recordUnknownRecord(agent, recordType) {
  if (!agent) return;
  const type = typeof recordType === 'string' && recordType ? recordType.slice(0, 64) : '(missing)';
  let map = unknownRecords.get(agent);
  if (!map) {
    if (unknownRecords.size >= MAX_UNKNOWN_AGENTS) return;
    map = new Map();
    unknownRecords.set(agent, map);
  }
  const bucket = map.has(type) || map.size < MAX_UNKNOWN_KEYS_PER_AGENT ? type : '(other)';
  map.set(bucket, (map.get(bucket) ?? 0) + 1);
}

/** @returns {Record<string, Record<string, number>>} */
export function getUnknownRecordCounts() {
  /** @type {Record<string, Record<string, number>>} */
  const out = {};
  for (const [agent, map] of unknownRecords) {
    out[agent] = Object.fromEntries(map.entries());
  }
  return out;
}

export function resetUnknownRecordCounts() {
  unknownRecords.clear();
}

/**
 * Report `.baton-uploads/` disk footprint across known workspaces without deleting anything (§16.3).
 * @param {any} repo
 */
export function scanUploadUsage(repo) {
  const seen = new Set();
  let dirs = 0;
  let files = 0;
  let totalBytes = 0;
  try {
    for (const chain of repo?.listChains?.() ?? []) {
      for (const m of chain.members ?? []) {
        if (!m.cwd || seen.has(m.cwd)) continue;
        seen.add(m.cwd);
        const uploadDir = path.join(m.cwd, UPLOAD_DIR);
        let entries;
        try {
          entries = fs.readdirSync(uploadDir, { withFileTypes: true });
        } catch {
          continue;
        }
        dirs += 1;
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          try {
            const st = fs.statSync(path.join(uploadDir, entry.name));
            files += 1;
            totalBytes += st.size;
          } catch {
            // ignore transient file
          }
        }
      }
    }
  } catch {
    // non-fatal
  }
  return { dirs, files, totalBytes };
}

function collectQueueLengths(dir) {
  /** @type {Record<string, number>} */
  const out = {};
  try {
    for (const key of queuedKeys({ dir })) {
      const n = listQueue(key, { dir }).length;
      if (n > 0) out[key] = n;
    }
  } catch {
    // ignore
  }
  return out;
}

function dbFileStats(dir) {
  const dbPath = path.join(dir, 'baton.db');
  try {
    const st = fs.statSync(dbPath);
    return { present: true, sizeBytes: st.size };
  } catch {
    return { present: false, sizeBytes: 0 };
  }
}

/** @type {{ getSseCount?: () => number, getFollowers?: () => number, getActors?: () => number, getActorStats?: () => { actors: number, followers: number }, getStoreStats?: () => any, getAdapters?: () => any }} */
const providers = {};

export function registerDiagnosticsProvider(patch) {
  Object.assign(providers, patch);
}

/**
 * Collect a redacted operational diagnostics snapshot (§12.2).
 * @param {{ repo?: any, dir?: string, config?: any, startedAt?: number, epoch?: string }} [opts]
 */
export function collectDiagnostics({
  repo = null,
  dir = process.env.BATON_DIR ?? BATON_DIR,
  config = null,
  startedAt = DAEMON_STARTED_AT,
  epoch = DAEMON_EPOCH,
} = {}) {
  const now = Date.now();
  const actorStats = providers.getActorStats?.() ?? {
    actors: providers.getActors?.() ?? runningKeys().size,
    followers: providers.getFollowers?.() ?? 0,
  };
  const storeStats = providers.getStoreStats?.() ?? { ...dbFileStats(dir), lastGc: null };
  const adapters = providers.getAdapters?.() ?? {};
  return {
    version: VERSION,
    epoch,
    uptimeSec: Math.max(0, Math.floor((now - startedAt) / 1000)),
    actorCount: actorStats.actors,
    followerCount: actorStats.followers,
    sseConnections: providers.getSseCount?.() ?? 0,
    runningSessions: runningKeys().size,
    queueLengths: collectQueueLengths(dir),
    recentErrors: log.recentErrors(),
    adapters,
    unknownRecordCounts: getUnknownRecordCounts(),
    db: storeStats,
    repoStats: repo?.stats?.() ?? null,
    uploads: repo ? scanUploadUsage(repo) : null,
    dataDir: redactPath(dir),
    allowSend: config?.allowSend ?? null,
    envSnapshot: STARTUP_ENV_SNAPSHOT,
    memory: {
      rssBytes: process.memoryUsage().rss,
      heapUsedBytes: process.memoryUsage().heapUsed,
    },
  };
}
