/**
 * Config schema validation, hot-reload whitelist, and BATON_* env var precedence (§12.3).
 *
 * Precedence order: CLI args > BATON_* env vars > config.json > defaults.
 * Unknown keys emit warnings (non-fatal); invalid values return actionable P4 errors.
 */

export const HOT_RELOAD_KEYS = Object.freeze(['permissionMode', 'defaultEffort']);

const KNOWN_KEYS = new Set([
  'host',
  'port',
  'allowSend',
  'devCorsOrigin',
  'publicUrl',
  'workspacesRoot',
  'auditRetentionDays',
  'shutdownPolicy',
  'permissionMode',
  'defaultEffort',
  'tunnelShortcut',
  'tunnelProcessPattern',
]);

/**
 * Validate a raw `config.json` object.
 *
 * @param {unknown} raw
 * @returns {{ ok: boolean, errors: Array<{ key: string, message: string, fix: string }>, warnings: string[] }}
 */
export function validateConfigObject(raw) {
  /** @type {Array<{ key: string, message: string, fix: string }>} */
  const errors = [];
  /** @type {string[]} */
  const warnings = [];

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      errors: [{
        key: '$',
        message: 'config.json 顶层必须是 JSON 对象。',
        fix: '修复 ~/.baton/config.json 为合法对象（例如 {"port":3002,"allowSend":true}）。',
      }],
      warnings,
    };
  }

  const obj = /** @type {Record<string, unknown>} */ (raw);
  for (const key of Object.keys(obj)) {
    if (!KNOWN_KEYS.has(key)) {
      warnings.push(`config.json 包含未知配置键 "${key}"（已忽略）。`);
    }
  }

  if (obj.host !== undefined && (typeof obj.host !== 'string' || !obj.host.trim())) {
    errors.push({ key: 'host', message: 'host 必须是非空字符串。', fix: '设为 "127.0.0.1" 或 "0.0.0.0"。' });
  }
  if (obj.port !== undefined) {
    if (typeof obj.port !== 'number' || !Number.isInteger(obj.port) || obj.port < 0 || obj.port > 65535) {
      errors.push({ key: 'port', message: `port 无效：${JSON.stringify(obj.port)}。`, fix: '设为 1–65535 之间的整数（默认 3002）。' });
    }
  }
  if (obj.allowSend !== undefined && typeof obj.allowSend !== 'boolean') {
    errors.push({ key: 'allowSend', message: 'allowSend 必须是布尔值。', fix: '设为 true 或 false。' });
  }
  if (obj.devCorsOrigin !== undefined && obj.devCorsOrigin !== null) {
    if (typeof obj.devCorsOrigin !== 'string' || obj.devCorsOrigin === '*') {
      errors.push({
        key: 'devCorsOrigin',
        message: 'devCorsOrigin 必须是精确的单一来源 URL 或 null，不允许通配符 "*"。',
        fix: '设为如 "http://localhost:5173" 或删除该键。',
      });
    }
  }
  if (obj.publicUrl !== undefined && obj.publicUrl !== null) {
    if (typeof obj.publicUrl !== 'string' || !/^https?:\/\//i.test(obj.publicUrl)) {
      errors.push({
        key: 'publicUrl',
        message: `publicUrl 必须以 http:// 或 https:// 开头（收到 ${JSON.stringify(obj.publicUrl)}）。`,
        fix: '设为完整 URL（如 "https://baton.example.com"）或 null。',
      });
    }
  }
  if (obj.workspacesRoot !== undefined && (typeof obj.workspacesRoot !== 'string' || !obj.workspacesRoot.trim())) {
    errors.push({ key: 'workspacesRoot', message: 'workspacesRoot 必须是非空绝对路径字符串。', fix: '填写有效的绝对目录路径或删除该键使用默认值。' });
  }
  if (obj.auditRetentionDays !== undefined) {
    if (typeof obj.auditRetentionDays !== 'number' || !Number.isInteger(obj.auditRetentionDays) || obj.auditRetentionDays < 1) {
      errors.push({ key: 'auditRetentionDays', message: 'auditRetentionDays 必须是正整数。', fix: '设为正整数天数（默认 180）。' });
    }
  }
  if (obj.shutdownPolicy !== undefined && obj.shutdownPolicy !== 'kill' && obj.shutdownPolicy !== 'detach') {
    errors.push({
      key: 'shutdownPolicy',
      message: `shutdownPolicy 无效：${JSON.stringify(obj.shutdownPolicy)}。`,
      fix: '设为 "kill"（默认）或 "detach"。',
    });
  }

  return { ok: errors.length === 0, errors, warnings };
}

/**
 * Extract recognized `BATON_*` environment overrides (§12.3).
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, unknown>}
 */
export function envConfigOverrides(env = process.env) {
  /** @type {Record<string, unknown>} */
  const out = {};
  if (env.BATON_HOST && env.BATON_HOST.trim()) out.host = env.BATON_HOST.trim();
  if (env.BATON_PORT && /^\d+$/.test(env.BATON_PORT.trim())) out.port = Number(env.BATON_PORT.trim());
  if (env.BATON_ALLOW_SEND === '1' || env.BATON_ALLOW_SEND === 'true') out.allowSend = true;
  if (env.BATON_ALLOW_SEND === '0' || env.BATON_ALLOW_SEND === 'false') out.allowSend = false;
  if (env.BATON_PUBLIC_URL && env.BATON_PUBLIC_URL.trim()) out.publicUrl = env.BATON_PUBLIC_URL.trim();
  if (env.BATON_WORKSPACES_ROOT && env.BATON_WORKSPACES_ROOT.trim()) out.workspacesRoot = env.BATON_WORKSPACES_ROOT.trim();
  if (env.BATON_SHUTDOWN_POLICY === 'kill' || env.BATON_SHUTDOWN_POLICY === 'detach') {
    out.shutdownPolicy = env.BATON_SHUTDOWN_POLICY;
  }
  if (env.BATON_AUDIT_RETENTION_DAYS && /^\d+$/.test(env.BATON_AUDIT_RETENTION_DAYS.trim())) {
    out.auditRetentionDays = Number(env.BATON_AUDIT_RETENTION_DAYS.trim());
  }
  return out;
}
