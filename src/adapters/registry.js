/**
 * AgentAdapter registry (§7.1, §7.3, §7.5).
 *
 * Single source of truth for registered agents, permission tables, capabilities,
 * and CLI version fingerprinting. Contains ZERO hardcoded agent-name literals.
 * Unknown agents ALWAYS throw `unknown_agent` (fixing Q8: never silently fall back).
 */

/** @type {Map<string, any>} */
const registry = new Map();

/**
 * Extract a semver-like version string (e.g. `2.1.322`, `0.164.0`) from CLI `--version` output.
 * @param {string | null | undefined} raw
 * @returns {string | null}
 */
export function extractVersionToken(raw) {
  if (typeof raw !== 'string') return null;
  const m = /\b(\d+\.\d+(?:\.\d+)?)\b/.exec(raw);
  return m ? m[1] : null;
}

/**
 * Compare a detected CLI version string against an adapter's declared `testedVersions` prefixes (§7.5).
 * Returns `null` when version matches a tested prefix (or when CLI is absent), or
 * `'untested_version:<ver>'` when the installed version has not been validated yet.
 *
 * @param {string | null | undefined} detectedRaw
 * @param {readonly string[]} testedVersions
 * @returns {{ version: string | null, degraded: string | null }}
 */
export function checkVersionFingerprint(detectedRaw, testedVersions = []) {
  const version = extractVersionToken(detectedRaw);
  if (!version) return { version: null, degraded: null };
  if (!Array.isArray(testedVersions) || testedVersions.length === 0) {
    return { version, degraded: null };
  }
  const matched = testedVersions.some((prefix) => version === prefix || version.startsWith(prefix));
  return {
    version,
    degraded: matched ? null : `untested_version:${version}`,
  };
}

/**
 * Register an AgentAdapter instance.
 * @param {any} adapter
 */
export function registerAdapter(adapter) {
  if (!adapter || typeof adapter.id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(adapter.id)) {
    throw Object.assign(new Error(`Invalid adapter id: ${JSON.stringify(adapter?.id)}`), {
      code: 'invalid_adapter',
    });
  }
  registry.set(adapter.id, adapter);
  return adapter;
}

/**
 * Remove a registered adapter (primarily for tests).
 * @param {string} id
 */
export function unregisterAdapter(id) {
  return registry.delete(id);
}

/**
 * Look up an adapter by id; returns null if not registered.
 * @param {string} id
 */
export function getAdapter(id) {
  return typeof id === 'string' ? (registry.get(id) ?? null) : null;
}

/**
 * Look up an adapter by id; throws actionable `unknown_agent` error if not registered (Q8).
 * Never falls back to any default agent.
 *
 * @param {string} id
 */
export function requireAdapter(id) {
  const adapter = getAdapter(id);
  if (!adapter) {
    const known = agentIds().join('、');
    throw Object.assign(
      new Error(`不支持的 agent：${String(id ?? '')}`),
      {
        code: 'unknown_agent',
        httpStatus: 400,
        fix: known ? `请使用已注册的 agent：${known}。` : '请检查适配器注册表。',
      },
    );
  }
  return adapter;
}

/** Return all registered adapters in registration order. */
export function listAdapters() {
  return Array.from(registry.values());
}

/** Return registered agent IDs. */
export function agentIds() {
  return Array.from(registry.keys());
}

/**
 * Return closed-set permission modes for an agent (flags stripped for API safety, P5).
 * @param {string} id
 */
export function listPermissionModes(id) {
  const adapter = getAdapter(id);
  if (!adapter?.permissions) return [];
  return adapter.permissions.map(({ id: modeId, label, body, danger, needsSandbox }) => ({
    id: modeId,
    label,
    body,
    danger: Boolean(danger),
    needsSandbox: Boolean(needsSandbox),
  }));
}

/**
 * Check whether `mode` is a declared permission mode for `id`.
 * @param {string} id
 * @param {unknown} mode
 */
export function isPermissionMode(id, mode) {
  const adapter = getAdapter(id);
  if (!adapter?.permissions || typeof mode !== 'string') return false;
  return adapter.permissions.some((m) => m.id === mode);
}

/**
 * Look up closed-set CLI flags for `(id, mode)`. Never interpolates external strings.
 * @param {string} id
 * @param {string} mode
 * @returns {string[]}
 */
export function permissionFlags(id, mode) {
  const adapter = getAdapter(id);
  if (!adapter?.permissions) return [];
  const hit = adapter.permissions.find((m) => m.id === mode) ?? adapter.permissions[0];
  return hit?.flags ? [...hit.flags] : [];
}

/**
 * Aggregate capability declarations across all registered adapters for `GET /api/v1/capabilities` (§7.2, §9.5).
 * @param {{ degradedByAgent?: Record<string, string | null>, availableByAgent?: Record<string, boolean> }} [opts]
 */
export function allCapabilities({ degradedByAgent = {}, availableByAgent = {} } = {}) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const adapter of registry.values()) {
    const caps = typeof adapter.capabilities === 'function' ? adapter.capabilities() : adapter.capabilities;
    out[adapter.id] = {
      id: adapter.id,
      displayName: adapter.displayName ?? adapter.id,
      available: availableByAgent[adapter.id] ?? true,
      degraded: degradedByAgent[adapter.id] ?? null,
      ...caps,
      permissionModes: (adapter.permissions ?? []).map((p) => p.id),
    };
  }
  return out;
}
