import fs from 'node:fs';
import path from 'node:path';
import { claudeRegistryRoots } from '../../titles.js';

// Claude Desktop session registry writer (moved from src/agent/registry.js per §4.2).
// Iron rule: ONLY write registry index files, NEVER touch transcripts.

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** @param {{ root?: string, roots?: string[] }} [opts] */
export function pickRegistryDir({ root, roots } = {}) {
  const found = [];
  const walk = (dir, depth) => {
    if (/\.backup-/.test(path.basename(dir))) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const files = entries
      .filter((e) => e.isFile() && e.name.startsWith('local_') && e.name.endsWith('.json'))
      .map((e) => e.name);
    if (files.length) found.push({ dir, files });
    if (depth < 3) {
      for (const e of entries) if (e.isDirectory()) walk(path.join(dir, e.name), depth + 1);
    }
  };
  for (const r of roots ?? (root !== undefined ? [root] : claudeRegistryRoots())) {
    walk(r, 0);
  }
  if (!found.length) return null;
  found.sort((a, b) => b.files.length - a.files.length);
  return found[0];
}

export function loadTemplate(picked) {
  if (!picked) return null;
  let fallback = null;
  for (const name of picked.files) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(picked.dir, name), 'utf8'));
      if (!raw.cliSessionId) continue;
      if (raw.isArchived !== true) return raw;
      fallback ??= raw;
    } catch {
      // skip corrupt entry
    }
  }
  return fallback;
}

export function buildRegistryEntry({ template, cliSessionId, cwd, title, now = Date.now() }) {
  if (!UUID.test(String(cliSessionId))) {
    throw new Error(`拒绝写注册项：cliSessionId 必须是标准 uuid（收到 ${JSON.stringify(cliSessionId)}）`);
  }
  const entry = { ...(template && typeof template === 'object' ? template : {}) };
  entry.sessionId = `local_${cliSessionId}`;
  entry.cliSessionId = cliSessionId;
  entry.cwd = cwd;
  entry.originCwd = cwd;
  entry.title = title;
  entry.titleSource = 'auto';
  entry.isArchived = false;
  entry.createdAt = now;
  entry.lastActivityAt = now;
  entry.lastFocusedAt = now;
  delete entry.forkedFromSessionId;
  delete entry.forkedAtMessageUuid;
  return entry;
}

export function writeRegistryEntry(entry, { dir }) {
  const file = path.join(dir, `local_${entry.cliSessionId}.json`);
  return writeAtomic(file, entry);
}

function writeAtomic(file, entry) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(entry, null, 1));
  fs.renameSync(tmp, file);
  return file;
}

/**
 * Re-title an existing registry entry by reading back from disk first (§16.3).
 * Respects user/tool renames (`titleSource === 'user' | 'tool'`).
 *
 * @param {string} file
 * @param {string} title
 * @returns {boolean}
 */
export function retitleRegistryEntry(file, title) {
  const next = String(title ?? '').trim();
  if (!file || !next) return false;
  let entry;
  try {
    entry = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  if (!entry?.cliSessionId) return false;
  if (entry.titleSource === 'user' || entry.titleSource === 'tool') return false;
  if (entry.title === next) return false;
  entry.title = next;
  entry.titleSource = 'auto';
  writeAtomic(file, entry);
  return true;
}
