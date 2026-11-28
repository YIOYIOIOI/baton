/**
 * Pure queue decision table (§5.5).
 * Pure domain module: zero I/O imports, zero agent-name literals.
 */

import { canStopTurn, isActiveTurn } from './turn-fsm.js';

/**
 * Decide how a Send command should be handled given the session's current runtime state.
 *
 * Matches §5.5 exactly:
 * - `waiting` NEVER blocks sending (only `host === 'busy'` blocks `when === 'auto'`).
 * - `Running(owned)` / stoppable `Orphaned`: `auto`/`now` -> enqueue; `interrupt` -> enqueue front + stop.
 * - `Running(monitored | adopted)` / unstoppable `Orphaned`: `auto`/`now` -> enqueue; `interrupt` -> 409 `stop_unavailable`.
 * - `host === 'busy'` (no Baton active turn): `auto` -> enqueue; `now`/`interrupt` -> start.
 * - latest turn outcome === `unconfirmed`: `auto` -> enqueue (auto-drain paused); `now`/`interrupt` -> start.
 * - Idle: start immediately.
 *
 * @param {{
 *   when?: 'auto' | 'now' | 'interrupt',
 *   turn?: import('./turn-fsm.js').TurnState | null,
 *   host?: 'idle' | 'busy' | 'waiting' | 'unknown' | null,
 * }} input
 * @returns {
 *   | { action: 'start' }
 *   | { action: 'enqueue', front: false, reason: 'turn_running' | 'host_busy' | 'unconfirmed' }
 *   | { action: 'interrupt_enqueue_front', front: true, reason: 'interrupt' }
 *   | { action: 'reject', code: 'stop_unavailable', httpStatus: 409 }
 * }
 */
export function decideSendPolicy({ when = 'auto', turn = null, host = 'idle' }) {
  const active = isActiveTurn(turn);

  if (active && turn) {
    if (when === 'interrupt') {
      if (!canStopTurn(turn)) {
        return { action: 'reject', code: 'stop_unavailable', httpStatus: 409 };
      }
      return { action: 'interrupt_enqueue_front', front: true, reason: 'interrupt' };
    }
    return { action: 'enqueue', front: false, reason: 'turn_running' };
  }

  // No Baton active turn: check desktop host busy and unconfirmed outcome.
  // Note: host === 'waiting' intentionally does NOT block sending (§5.5).
  if (when === 'auto') {
    if (turn?.state === 'ended' && turn.outcome === 'unconfirmed') {
      return { action: 'enqueue', front: false, reason: 'unconfirmed' };
    }
    if (host === 'busy') {
      return { action: 'enqueue', front: false, reason: 'host_busy' };
    }
  }

  return { action: 'start' };
}
