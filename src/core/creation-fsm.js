/**
 * Explicit Creation state machine (§5.4) shared across ALL agents.
 * Pure domain module: zero I/O imports, zero agent-name literals.
 */

import { IllegalTransitionError } from './turn-fsm.js';

export const CREATION_STATES = Object.freeze({
  REQUESTED: 'requested',
  SPAWNED: 'spawned',
  LANDED: 'landed',
  UNCONFIRMED: 'unconfirmed',
  FAILED: 'failed',
});

export const CREATION_TRANSITIONS = Object.freeze({
  requested: Object.freeze({
    spawned: 'spawned',
    fail: 'failed',
  }),
  spawned: Object.freeze({
    land: 'landed',
    unconfirm: 'unconfirmed',
    fail: 'failed',
  }),
  unconfirmed: Object.freeze({
    land: 'landed',
    fail: 'failed',
  }),
  landed: Object.freeze({}),
  failed: Object.freeze({}),
});

/**
 * @typedef {{
 *   id: string,
 *   agent: string,
 *   cwd: string,
 *   principalId: string,
 *   generation: string | null,
 *   state: 'requested' | 'spawned' | 'landed' | 'unconfirmed' | 'failed',
 *   delivery: string | null,
 *   providerId: string | null,
 *   key: string | null,
 *   ownerId: string | null,
 *   prompt: string | null,
 *   model: string | null,
 *   effort: string | null,
 *   evidence: Record<string, unknown> | null,
 *   error: string | null,
 *   createdAt: number,
 *   updatedAt: number,
 * }} CreationState
 */

/**
 * @param {{
 *   id: string,
 *   agent: string,
 *   cwd: string,
 *   principalId?: string,
 *   generation?: string | null,
 *   ownerId?: string | null,
 *   prompt?: string | null,
 *   model?: string | null,
 *   effort?: string | null,
 *   now?: number,
 * }} input
 * @returns {CreationState}
 */
export function createCreationState(input) {
  const now = input.now ?? Date.now();
  return {
    id: input.id,
    agent: input.agent,
    cwd: input.cwd,
    principalId: input.principalId ?? 'owner',
    generation: input.generation ?? null,
    state: 'requested',
    delivery: null,
    providerId: null,
    key: null,
    ownerId: input.ownerId ?? null,
    prompt: input.prompt ?? null,
    model: input.model ?? null,
    effort: input.effort ?? null,
    evidence: null,
    error: null,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * @param {CreationState | null | undefined} creation
 */
export function isTerminalCreation(creation) {
  return Boolean(creation && (creation.state === 'landed' || creation.state === 'failed'));
}

/**
 * Pure transition function for CreationState.
 *
 * @param {CreationState} state
 * @param {{
 *   type: 'spawned' | 'land' | 'unconfirm' | 'fail',
 *   delivery?: string | null,
 *   providerId?: string | null,
 *   key?: string | null,
 *   evidence?: Record<string, unknown> | null,
 *   error?: string | null,
 *   now?: number,
 * }} event
 * @returns {CreationState}
 */
export function transitionCreation(state, event) {
  if (!state || !Object.hasOwn(CREATION_TRANSITIONS, state.state)) {
    throw new IllegalTransitionError('creation', String(state?.state), String(event?.type), 'unknown state');
  }
  const table = CREATION_TRANSITIONS[state.state];
  const nextState = /** @type {any} */ (table)[event?.type];
  if (!nextState) {
    throw new IllegalTransitionError('creation', state.state, String(event?.type));
  }
  const now = event.now ?? Date.now();
  const mergedEvidence = event.evidence
    ? { ...state.evidence, ...event.evidence }
    : state.evidence;

  if (event.type === 'spawned') {
    return {
      ...state,
      state: 'spawned',
      delivery: event.delivery ?? state.delivery,
      providerId: event.providerId ?? state.providerId,
      evidence: mergedEvidence,
      updatedAt: now,
    };
  }
  if (event.type === 'land') {
    if (!event.key) {
      throw new IllegalTransitionError('creation', state.state, 'land', 'missing session key');
    }
    return {
      ...state,
      state: 'landed',
      delivery: event.delivery ?? state.delivery,
      providerId: event.providerId ?? state.providerId,
      key: event.key,
      evidence: mergedEvidence,
      error: null,
      updatedAt: now,
    };
  }
  if (event.type === 'unconfirm') {
    return {
      ...state,
      state: 'unconfirmed',
      delivery: event.delivery ?? state.delivery ?? 'unknown',
      providerId: event.providerId ?? state.providerId,
      evidence: mergedEvidence,
      updatedAt: now,
    };
  }
  return {
    ...state,
    state: 'failed',
    delivery: event.delivery ?? state.delivery,
    evidence: mergedEvidence,
    error: event.error ?? state.error ?? '创建会话失败。',
    updatedAt: now,
  };
}
