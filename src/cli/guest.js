/**
 * `baton guest add|remove|list` (§8.2, §16.3).
 *
 * Manages guest declarations in `~/.baton/principals.json` with idempotent workspace creation.
 */

import fs from 'node:fs';
import path from 'node:path';
import { BATON_DIR, loadConfig } from '../config.js';
import { OWNER_ID } from '../principals.js';

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function readPrincipalsFile(dir) {
  const file = path.join(dir, 'principals.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(raw?.guests)) return { file, guests: raw.guests };
  } catch (err) {
    if (/** @type {any} */ (err)?.code !== 'ENOENT') throw err;
  }
  return { file, guests: [] };
}

function writePrincipalsFile(file, guests) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ guests }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Execute `baton guest list | add <id> [--root <abs>] [--name <name>] [--read-only] | remove <id>`.
 *
 * @param {string[]} args
 * @param {{ dir?: string, workspacesRoot?: string }} [opts]
 */
export function runGuestCommand(args = [], { dir = BATON_DIR, workspacesRoot } = {}) {
  const sub = args[0] ?? 'list';
  const cfg = loadConfig({ dir });
  const wsRoot = workspacesRoot ?? cfg.workspacesRoot;
  const { file, guests } = readPrincipalsFile(dir);

  if (sub === 'list') {
    return {
      ok: true,
      action: 'list',
      guests: guests.map((g) => ({
        id: g.id,
        name: g.name ?? g.id,
        root: g.root ?? path.join(wsRoot, g.id),
        allowSend: g.allowSend ?? null,
      })),
    };
  }

  if (sub === 'add') {
    const id = args[1] ?? '';
    if (!ID_RE.test(id) || id === OWNER_ID) {
      return {
        ok: false,
        error: `无效的访客 id：${JSON.stringify(id)}`,
        fix: '使用 1–32 位小写字母、数字、下划线或短横线（且不能为 owner）。',
      };
    }
    let customRoot = null;
    let name = null;
    let readOnly = false;
    for (let i = 2; i < args.length; i += 1) {
      if (args[i] === '--root' && args[i + 1]) { customRoot = args[++i]; }
      else if (args[i] === '--name' && args[i + 1]) { name = args[++i]; }
      else if (args[i] === '--read-only') { readOnly = true; }
    }
    if (customRoot && !path.isAbsolute(customRoot)) {
      return {
        ok: false,
        error: `工作区目录必须是绝对路径：${customRoot}`,
        fix: '传入绝对路径，或省略 --root 使用默认目录。',
      };
    }
    const targetRoot = customRoot ?? path.join(wsRoot, id);
    // Idempotent workspace creation (§16.3)
    fs.mkdirSync(targetRoot, { recursive: true });

    const existingIdx = guests.findIndex((g) => g.id === id);
    const entry = {
      id,
      ...(name ? { name } : {}),
      ...(customRoot ? { root: customRoot } : {}),
      ...(readOnly ? { allowSend: false } : {}),
    };
    const next = [...guests];
    const updated = existingIdx >= 0;
    if (updated) next[existingIdx] = { ...next[existingIdx], ...entry };
    else next.push(entry);

    writePrincipalsFile(file, next);
    return { ok: true, action: 'add', id, root: targetRoot, updated };
  }

  if (sub === 'remove') {
    const id = args[1] ?? '';
    const next = guests.filter((g) => g.id !== id);
    const removed = next.length < guests.length;
    if (removed) writePrincipalsFile(file, next);
    return { ok: true, action: 'remove', id, removed };
  }

  return {
    ok: false,
    error: `未知的 guest 子命令：${sub}`,
    fix: '用法：baton guest list | add <id> [--root <path>] [--name <name>] [--read-only] | remove <id>',
  };
}
