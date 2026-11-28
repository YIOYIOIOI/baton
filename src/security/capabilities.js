/**
 * Centralized authorization capabilities (§10.3).
 *
 * Replaces scattered `config.allowSend` / `principal.roots === null` checks across handlers.
 * Notice per ADR-10 (§10.1): guest is strictly a workspace-view convenience for trusted users,
 * NOT a security sandbox boundary.
 */

export const CAPABILITIES = Object.freeze({
  SESSION_READ: 'session.read',
  SESSION_SEND: 'session.send',
  SESSION_CREATE: 'session.create',
  SESSION_STOP: 'session.stop',
  FILES_WRITE: 'files.write',
  DIRS_CREATE: 'dirs.create',
  DEVICES_MANAGE: 'devices.manage',
  OWNER_PAIR: 'owner.pair',
  OWNER_PERMISSION: 'owner.permission',
  OWNER_USAGE: 'owner.usage',
  OWNER_DIAGNOSTICS: 'owner.diagnostics',
  OWNER_TERMINAL: 'owner.terminal',
});

/**
 * Determine whether `principal` is the machine owner.
 * Criterion matches existing invariant: `roots === null` AND `id === 'owner'`.
 *
 * @param {{ id?: string, roots?: string[] | null } | null | undefined} principal
 */
export function isOwnerPrincipal(principal) {
  return Boolean(principal && (principal.roots ?? null) === null && (principal.id ?? 'owner') === 'owner');
}

/**
 * Compute the complete list of capability strings granted to `(principal, config, { isLocal })`.
 *
 * @param {{ id?: string, roots?: string[] | null, allowSend?: boolean | null } | null | undefined} principal
 * @param {{ allowSend?: boolean }} config
 * @param {{ isLocal?: boolean }} [ctx]
 * @returns {string[]}
 */
export function principalCapabilities(principal, config, { isLocal = false } = {}) {
  if (!principal) return [];
  const owner = isOwnerPrincipal(principal);
  const canWrite = config?.allowSend === true && (principal.allowSend ?? true);

  /** @type {string[]} */
  const caps = [
    CAPABILITIES.SESSION_READ,
    CAPABILITIES.DEVICES_MANAGE,
  ];
  if (canWrite) {
    caps.push(
      CAPABILITIES.SESSION_SEND,
      CAPABILITIES.SESSION_CREATE,
      CAPABILITIES.SESSION_STOP,
      CAPABILITIES.FILES_WRITE,
      CAPABILITIES.DIRS_CREATE,
    );
  }
  if (owner) {
    caps.push(
      CAPABILITIES.OWNER_PAIR,
      CAPABILITIES.OWNER_PERMISSION,
      CAPABILITIES.OWNER_USAGE,
      CAPABILITIES.OWNER_DIAGNOSTICS,
    );
    if (isLocal) caps.push(CAPABILITIES.OWNER_TERMINAL);
  }
  return caps;
}

/**
 * Check whether `(principal, config, ctx)` holds `capability`.
 *
 * @param {{ id?: string, roots?: string[] | null, allowSend?: boolean | null } | null | undefined} principal
 * @param {{ allowSend?: boolean }} config
 * @param {string} capability
 * @param {{ isLocal?: boolean }} [ctx]
 */
export function hasCapability(principal, config, capability, ctx = {}) {
  return principalCapabilities(principal, config, ctx).includes(capability);
}
