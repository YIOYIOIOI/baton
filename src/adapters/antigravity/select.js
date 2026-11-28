/**
 * Explicit Antigravity execution channel selection table (§7.4).
 *
 * | Condition | Channel |
 * |---|---|
 * | product = `antigravity`, permission = default, no effort, no model override, desktop bridge online | `bridge` |
 * | desktop offline / `antigravity-ide` / non-default permission / explicit effort or model (and agy available) | `acp` |
 * | `antigravity-cli` session or explicit CLI args | `cli` |
 */

/**
 * Select the execution channel for an Antigravity turn.
 *
 * @param {{
 *   product?: 'antigravity' | 'antigravity-ide' | 'antigravity-cli',
 *   permissionMode?: string,
 *   model?: string | null,
 *   effort?: string | null,
 *   bridgeLive?: boolean,
 *   agyAvailable?: boolean,
 *   explicitCliArgs?: boolean,
 * }} input
 * @returns {{ channel: 'bridge' | 'acp' | 'cli' | null, reason: string }}
 */
export function selectAntigravityChannel({
  product = 'antigravity',
  permissionMode = 'default',
  model = null,
  effort = null,
  bridgeLive = false,
  agyAvailable = false,
  explicitCliArgs = false,
}) {
  const needsCliControls = (permissionMode && permissionMode !== 'default') || Boolean(model) || Boolean(effort);

  if (product === 'antigravity-cli' || explicitCliArgs) {
    if (agyAvailable) return { channel: 'cli', reason: product === 'antigravity-cli' ? 'cli_product' : 'explicit_args' };
    return { channel: null, reason: 'agy_cli_missing' };
  }

  if (product === 'antigravity' && !needsCliControls && bridgeLive) {
    return { channel: 'bridge', reason: 'desktop_bridge_online' };
  }

  if (agyAvailable) {
    return {
      channel: 'acp',
      reason: product === 'antigravity-ide'
        ? 'ide_product'
        : (needsCliControls ? 'explicit_turn_controls' : 'desktop_bridge_offline'),
    };
  }

  return {
    channel: null,
    reason: needsCliControls ? 'agy_required_for_controls' : 'bridge_and_cli_missing',
  };
}
