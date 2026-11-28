import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BATON_DIR } from '../config.js';

const MAX_LOG_BYTES = 10 * 1024 * 1024;
const MAX_LOG_FILES = 5;
const MAX_RECENT_ERRORS = 50;

const SENSITIVE_KEY_RE = /^(?:text|message|prompt|body|content|token|authorization|cookie|set-cookie|secret|password|privatekey|privatekeypem|bearer|code|pairingcode|keys|apikey|api_key|auth)$/i;
const PATH_KEY_RE = /^(?:cwd|file|filepath|path|root|dir|transcript|directory)$/i;

const SECRET_VALUE_PATTERNS = [
  /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-(?:proj|svcacct|live|test)-[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bd[12]\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
];

const ENV_SNAPSHOT_KEYS = [
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CONFIG_DIR',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_HOME',
  'GEMINI_API_KEY',
  'AGY_BIN',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'BATON_DIR',
  'BATON_PORT',
  'BATON_HOST',
  'BATON_WATCHDOG_MANAGED',
  'BATON_CODEX_LOGIN_ENV',
];

/**
 * Redact a filesystem path into `<8-char-sha256>/<basename>` so logs never leak home dirs or usernames.
 * @param {unknown} value
 */
export function redactPath(value) {
  if (typeof value !== 'string' || !value) return null;
  const hash = crypto.createHash('sha256').update(value).digest('hex').slice(0, 8);
  const base = path.basename(value.replace(/[\\/]+$/, '')) || 'root';
  return `${hash}/${base}`;
}

/**
 * Scrub secret patterns from an arbitrary log string.
 * @param {string} str
 */
export function redactString(str) {
  let out = String(str);
  for (const re of SECRET_VALUE_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, '[REDACTED]');
  }
  // Redact absolute user home path segments if embedded in error messages
  out = out.replace(/(?:[A-Za-z]:\\+Users\\+|\/Users\/|\/home\/)[^\s\\/:;"'<>|]+/g, '<HOME>');
  return out;
}

/**
 * Recursively redact sensitive fields, paths, and embedded secrets from structured log payloads.
 * @param {unknown} value
 * @param {number} [depth]
 * @returns {unknown}
 */
export function redactFields(value, depth = 0) {
  if (depth > 5) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value.length > 500 ? `${value.slice(0, 500)}…` : value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      code: /** @type {any} */ (value).code ?? undefined,
      message: redactString(value.message || ''),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactFields(item, depth + 1));
  }
  if (typeof value === 'object') {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else if (PATH_KEY_RE.test(k)) {
        out[k] = typeof v === 'string' ? redactPath(v) : null;
      } else {
        out[k] = redactFields(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

/**
 * Capture presence-only snapshot of startup environment variables (NEVER values).
 * @param {NodeJS.ProcessEnv} [env]
 */
export function captureEnvSnapshot(env = process.env) {
  /** @type {Record<string, boolean>} */
  const vars = {};
  for (const key of ENV_SNAPSHOT_KEYS) {
    const lower = key.toLowerCase();
    const present = Boolean(env[key] || env[lower]);
    vars[key] = present;
  }
  return {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    vars,
  };
}

function dateStamp(ms) {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

function listLogFiles(logsDir) {
  try {
    return fs.readdirSync(logsDir)
      .filter((name) => /^baton-\d{8}(?:\.\d+)?\.jsonl$/.test(name))
      .map((name) => {
        const file = path.join(logsDir, name);
        try {
          const st = fs.statSync(file);
          return { name, file, mtimeMs: st.mtimeMs, size: st.size };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

/**
 * Create a structured JSONL logger writing to `<dir>/logs/baton-YYYYMMDD.jsonl` with rotation and redaction.
 * @param {{ dir?: () => string, maxBytes?: number, maxFiles?: number, now?: () => number }} [opts]
 */
export function createLogger({
  dir = () => process.env.BATON_DIR ?? BATON_DIR,
  maxBytes = MAX_LOG_BYTES,
  maxFiles = MAX_LOG_FILES,
  now = () => Date.now(),
} = {}) {
  /** @type {Array<{ ts: string, code: string, event: string, reqId: string | null }>} */
  const recentErrors = [];

  function pruneOldLogs(logsDir) {
    const files = listLogFiles(logsDir);
    if (files.length <= maxFiles) return;
    const excess = files.slice(0, files.length - maxFiles);
    for (const f of excess) {
      try {
        fs.unlinkSync(f.file);
      } catch {
        // Non-fatal
      }
    }
  }

  function targetFile(logsDir, tsMs) {
    const base = `baton-${dateStamp(tsMs)}`;
    const primary = path.join(logsDir, `${base}.jsonl`);
    let rotated = false;
    try {
      const st = fs.statSync(primary);
      if (st.size < maxBytes) return { file: primary, rotated: false };
      // Rotate current daily file to baton-YYYYMMDD.<n>.jsonl
      let idx = 1;
      while (fs.existsSync(path.join(logsDir, `${base}.${idx}.jsonl`))) idx += 1;
      fs.renameSync(primary, path.join(logsDir, `${base}.${idx}.jsonl`));
      rotated = true;
    } catch {
      // Does not exist yet
    }
    return { file: primary, rotated };
  }

  function recordErrorCode(ts, event, fields) {
    const code = typeof fields?.code === 'string' && fields.code
      ? fields.code
      : (typeof fields?.err?.code === 'string' && fields.err.code ? fields.err.code : event);
    const reqId = typeof fields?.reqId === 'string' ? fields.reqId : null;
    recentErrors.push({ ts, code: String(code).slice(0, 64), event: String(event).slice(0, 64), reqId });
    if (recentErrors.length > MAX_RECENT_ERRORS) {
      recentErrors.splice(0, recentErrors.length - MAX_RECENT_ERRORS);
    }
  }

  let lastPrunedFile = null;

  function write(level, event, fields = {}) {
    const tsMs = now();
    const ts = new Date(tsMs).toISOString();
    const safeFields = fields && typeof fields === 'object' ? /** @type {Record<string, unknown>} */ (redactFields(fields)) : {};
    if (level === 'error') {
      recordErrorCode(ts, event, fields);
    }
    const line = JSON.stringify({ ts, level, event, ...safeFields });
    try {
      const logsDir = path.join(dir(), 'logs');
      fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      const { file, rotated } = targetFile(logsDir, tsMs);
      fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
      if (rotated || file !== lastPrunedFile) {
        lastPrunedFile = file;
        pruneOldLogs(logsDir);
      }
    } catch {
      // Logging failure must never crash the daemon
    }
    return line;
  }

  return {
    debug(event, fields) { return write('debug', event, fields); },
    info(event, fields) { return write('info', event, fields); },
    warn(event, fields) { return write('warn', event, fields); },
    error(event, fields) { return write('error', event, fields); },
    recordError(code, event, reqId = null) {
      recordErrorCode(new Date(now()).toISOString(), event, { code, reqId });
    },
    recentErrors() {
      return [...recentErrors];
    },
    clearRecentErrors() {
      recentErrors.length = 0;
    },
  };
}

/**
 * Read the most recent `limit` redacted log entries from `<dir>/logs/baton-*.jsonl`.
 * @param {number} [limit]
 * @param {{ dir?: string }} [opts]
 */
export function readRecentLogs(limit = 1000, { dir = process.env.BATON_DIR ?? BATON_DIR } = {}) {
  const logsDir = path.join(dir, 'logs');
  const files = listLogFiles(logsDir).reverse(); // newest first
  const lines = [];
  for (const f of files) {
    if (lines.length >= limit) break;
    try {
      const raw = fs.readFileSync(f.file, 'utf8');
      const entries = raw.split('\n').filter((l) => l.trim());
      for (let i = entries.length - 1; i >= 0 && lines.length < limit; i -= 1) {
        try {
          lines.push(JSON.parse(entries[i]));
        } catch {
          lines.push({ raw: redactString(entries[i].slice(0, 500)) });
        }
      }
    } catch {
      // ignore unreadable log file
    }
  }
  return lines.reverse();
}

export const log = createLogger();
export const STARTUP_ENV_SNAPSHOT = captureEnvSnapshot();
