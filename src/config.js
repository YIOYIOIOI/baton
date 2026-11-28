import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { validateConfigObject, envConfigOverrides, HOT_RELOAD_KEYS } from './protocol/config-schema.js';

export { HOT_RELOAD_KEYS };

export const BATON_DIR = process.env.BATON_DIR ?? path.join(os.homedir(), '.baton');

export function defaultWorkspacesRoot(platform = process.platform, home = os.homedir()) {
  if (platform === 'win32') {
    return path.win32.join(path.win32.parse(home).root || 'C:\\', 'BatonWorkspaces');
  }
  return path.posix.join(home, 'BatonWorkspaces');
}

const DEFAULT_WORKSPACES_ROOT = defaultWorkspacesRoot();

const DEFAULTS = {
  host: '127.0.0.1',
  port: 3002,
  allowSend: true,
  devCorsOrigin: null,
  publicUrl: null,
  workspacesRoot: DEFAULT_WORKSPACES_ROOT,
  auditRetentionDays: 180,
  shutdownPolicy: 'kill',
};

/**
 * Load effective configuration with precedence: `BATON_* env > config.json > defaults` (§12.3).
 * CLI flags applied by `cli.js` take highest precedence over this result.
 */
export function loadConfig({ dir = BATON_DIR, env = process.env } = {}) {
  let file = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) file = parsed;
  } catch {
    // Missing or malformed config falls back to defaults for helper callers
  }
  return { ...DEFAULTS, ...file, ...envConfigOverrides(env) };
}

/**
 * Strict startup config loader (§12.3): warns on unknown keys, rejects invalid values with P4 fix.
 */
export function loadConfigValidated({ dir = BATON_DIR, env = process.env } = {}) {
  const filePath = path.join(dir, 'config.json');
  let raw = {};
  if (fs.existsSync(filePath)) {
    try {
      raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      return {
        ok: false,
        config: { ...DEFAULTS, ...envConfigOverrides(env) },
        warnings: [],
        errors: [{
          key: '$',
          message: `无法解析 ${filePath}：${err instanceof Error ? err.message : String(err)}`,
          fix: '修复 ~/.baton/config.json 的 JSON 语法后重新启动 Baton。',
        }],
      };
    }
  }
  const validation = validateConfigObject(raw);
  return {
    ok: validation.ok,
    config: { ...DEFAULTS, ...(typeof raw === 'object' && raw && !Array.isArray(raw) ? raw : {}), ...envConfigOverrides(env) },
    warnings: validation.warnings,
    errors: validation.errors,
  };
}

export function ensureToken({ dir = BATON_DIR } = {}) {
  const file = path.join(dir, 'token');
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{64}$/.test(existing)) return existing;
  } catch {
    // Generate new token
  }
  fs.mkdirSync(dir, { recursive: true });
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, token, { mode: 0o600 });
  return token;
}
