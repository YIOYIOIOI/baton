/**
 * Built-in AgentAdapter registration entrypoint (§7.3).
 * Single canonical agent list for the entire Baton server.
 */

import { registerDiagnosticsProvider } from '../infra/diagnostics.js';
import {
  registerAdapter,
  unregisterAdapter,
  getAdapter,
  requireAdapter,
  listAdapters,
  agentIds,
  allCapabilities,
  listPermissionModes,
  isPermissionMode,
  permissionFlags,
  checkVersionFingerprint,
  extractVersionToken,
} from './registry.js';
import { createClaudeAdapter } from './claude/index.js';
import { createCodexAdapter } from './codex/index.js';
import { createAntigravityAdapter } from './antigravity/index.js';

// Register the three built-in adapters once on module load
registerAdapter(createClaudeAdapter());
registerAdapter(createCodexAdapter());
registerAdapter(createAntigravityAdapter());

/** @type {Record<string, { available: boolean, version: string | null, degraded: string | null }>} */
let lastAdapterHealth = {};

/**
 * Refresh cached adapter version fingerprints & degraded flags (§7.5).
 * Safe to run asynchronously on startup without blocking listen().
 */
export async function refreshAdapterHealth({ force = false, probe = null } = {}) {
  if (!probe && process.env.BATON_NO_CLI_PROBES === '1') {
    return {};
  }
  /** @type {Record<string, any>} */
  const next = {};
  for (const adapter of listAdapters()) {
    if (typeof adapter.doctor === 'function') {
      try {
        const res = await adapter.doctor({ force, probe });
        next[adapter.id] = {
          available: Boolean(res?.available),
          version: res?.version ?? null,
          degraded: res?.degraded ?? null,
        };
      } catch {
        next[adapter.id] = { available: false, version: null, degraded: null };
      }
    }
  }
  lastAdapterHealth = next;
  return next;
}

export function getAdapterHealth() {
  return { ...lastAdapterHealth };
}

registerDiagnosticsProvider({
  getAdapters: () => {
    /** @type {Record<string, any>} */
    const out = {};
    for (const adapter of listAdapters()) {
      const h = lastAdapterHealth[adapter.id] ?? null;
      out[adapter.id] = {
        displayName: adapter.displayName,
        testedVersions: adapter.testedVersions ?? [],
        available: h?.available ?? null,
        version: h?.version ?? null,
        degraded: h?.degraded ?? null,
      };
    }
    return out;
  },
});

export {
  registerAdapter,
  unregisterAdapter,
  getAdapter,
  requireAdapter,
  listAdapters,
  agentIds,
  allCapabilities,
  listPermissionModes,
  isPermissionMode,
  permissionFlags,
  checkVersionFingerprint,
  extractVersionToken,
};
