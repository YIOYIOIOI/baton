/**
 * Explicit Turn state machine (§5.2).
 * Pure domain module: zero I/O imports, zero agent-name literals.
 */

export const TURN_STATES = Object.freeze({
  DISPATCHING: 'dispatching',
  RUNNING: 'running',
  STOPPING: 'stopping',
  ORPHANED: 'orphaned',
  ENDED: 'ended',
});

export const RUNNING_SUBSTATES = Object.freeze({
  OWNED: 'owned',
  MONITORED: 'monitored',
  ADOPTED: 'adopted',
});

export const TURN_OUTCOMES = Object.freeze({
  OK: 'ok',
  FAILED: 'failed',
  ABORTED: 'aborted',
  ANOMALY: 'anomaly',
  HANDOFF: 'handoff',
  UNCONFIRMED: 'unconfirmed',
  INTERRUPTED: 'interrupted',
  DETACHED: 'detached',
});

/** @type {Set<string>} */
const VALID_OUTCOMES = new Set(Object.values(TURN_OUTCOMES));
/** @type {Set<string>} */
const VALID_SUBSTATES = new Set(Object.values(RUNNING_SUBSTATES));

/**
 * Explicit transition table: state -> { eventType -> targetState }.
 * Any transition not in this table throws IllegalTransitionError.
 */
export const TURN_TRANSITIONS = Object.freeze({
  dispatching: Object.freeze({
    started: 'running',
    stop: 'stopping',
    fail: 'ended',
    end: 'ended',
  }),
  running: Object.freeze({
    progress: 'running',
    stop: 'stopping',
    orphan: 'orphaned',
    end: 'ended',
  }),
  stopping: Object.freeze({
    progress: 'stopping',
    end: 'ended',
  }),
  orphaned: Object.freeze({
    stop: 'stopping',
    end: 'ended',
  }),
  ended: Object.freeze({}),
});

export class IllegalTransitionError extends Error {
  /**
   * @param {string} entity
   * @param {string} from
   * @param {string} event
   * @param {string} [detail]
   */
  constructor(entity, from, event, detail = '') {
    super(`Illegal ${entity} transition: ${from} --(${event})--> ?${detail ? ` (${detail})` : ''}`);
    this.name = 'IllegalTransitionError';
    this.code = 'illegal_transition';
    this.entity = entity;
    this.from = from;
    this.event = event;
  }
}

/**
 * @typedef {{
 *   turnId: string,
 *   key: string,
 *   agent: string,
 *   principalId: string,
 *   principalGeneration: string | null,
 *   state: 'dispatching' | 'running' | 'stopping' | 'orphaned' | 'ended',
 *   subState: 'owned' | 'monitored' | 'adopted' | null,
 *   outcome: string | null,
 *   derived: boolean,
 *   canStop: boolean,
 *   stopReason: string | null,
 *   channel: string | null,
 *   childPid: number | null,
 *   childStarted: string | null,
 *   childGroup: number | null,
 *   ownerId: string | null,
 *   prompt: string | null,
 *   queueId: string | null,
 *   request: { id: string, signature: string } | null,
 *   error: string | null,
 *   tokens: Record<string, unknown> | null,
 *   eventCount: number,
 *   evidence: Record<string, unknown> | null,
 *   startedAt: number,
 *   endedAt: number | null,
 * }} TurnState
 */

/**
 * @param {{
 *   turnId: string,
 *   key: string,
 *   agent: string,
 *   principalId?: string,
 *   principalGeneration?: string | null,
 *   ownerId?: string | null,
 *   prompt?: string | null,
 *   queueId?: string | null,
 *   request?: { id: string, signature: string } | null,
 *   channel?: string | null,
 *   now?: number,
 * }} input
 * @returns {TurnState}
 */
export function createTurnState(input) {
  return {
    turnId: input.turnId,
    key: input.key,
    agent: input.agent,
    principalId: input.principalId ?? 'owner',
    principalGeneration: input.principalGeneration ?? null,
    state: 'dispatching',
    subState: 'owned',
    outcome: null,
    derived: false,
    canStop: true,
    stopReason: null,
    channel: input.channel ?? null,
    childPid: null,
    childStarted: null,
    childGroup: null,
    ownerId: input.ownerId ?? null,
    prompt: input.prompt ?? null,
    queueId: input.queueId ?? null,
    request: input.request ?? null,
    error: null,
    tokens: null,
    eventCount: 0,
    evidence: null,
    startedAt: input.now ?? Date.now(),
    endedAt: null,
  };
}

/**
 * Normalize an existing stored turn record into a TurnState.
 * @param {any} record
 * @returns {TurnState | null}
 */
export function normalizeTurnState(record) {
  if (!record) return null;
  const rawState = record.state
    ?? (record.status === 'running' ? 'running' : 'ended');
  const resolvedState = rawState === 'running' && record.stopReason ? 'stopping' : rawState;
  const state = Object.hasOwn(TURN_TRANSITIONS, resolvedState) ? resolvedState : 'ended';
  const subState = state === 'ended'
    ? null
    : (record.subState ?? (record.canStop === false ? 'monitored' : 'owned'));
  return {
    turnId: String(record.turnId ?? record.id),
    key: String(record.key ?? record.session_key),
    agent: String(record.agent ?? ''),
    principalId: String(record.principalId ?? 'owner'),
    principalGeneration: record.principalGeneration ?? null,
    state,
    subState,
    outcome: state === 'ended' ? String(record.outcome ?? record.status ?? 'failed') : null,
    derived: Boolean(record.derived),
    canStop: record.canStop !== false,
    stopReason: record.stopReason ?? null,
    channel: record.channel ?? null,
    childPid: Number.isInteger(record.childPid) ? record.childPid : null,
    childStarted: record.childStarted ?? null,
    childGroup: Number.isInteger(record.childGroup) ? record.childGroup : null,
    ownerId: record.ownerId ?? null,
    prompt: record.prompt ?? null,
    queueId: record.queueId ?? null,
    request: record.request ?? null,
    error: record.error ?? null,
    tokens: record.tokens ?? null,
    eventCount: Number.isFinite(record.eventCount) ? Number(record.eventCount) : 0,
    evidence: record.evidence ?? (record.monitor ? { monitor: record.monitor } : null),
    startedAt: Number.isFinite(record.startedAt) ? Number(record.startedAt) : Date.now(),
    endedAt: Number.isFinite(record.endedAt) ? Number(record.endedAt) : null,
  };
}

/**
 * @param {TurnState | null | undefined} turn
 */
export function isActiveTurn(turn) {
  return Boolean(turn && turn.state !== 'ended');
}

/**
 * @param {TurnState | null | undefined} turn
 */
export function isTerminalTurn(turn) {
  return Boolean(turn && turn.state === 'ended');
}

/**
 * Whether this turn can be stopped by Baton.
 * Owned turns are always stoppable; orphaned turns are stoppable when process identity is verified;
 * monitored / adopted desktop turns cannot be stopped from Baton.
 *
 * @param {TurnState | null | undefined} turn
 */
export function canStopTurn(turn) {
  if (!turn || turn.state === 'ended') return false;
  if (turn.canStop === false) return false;
  if (turn.subState === 'monitored' || turn.subState === 'adopted') return false;
  if (turn.state === 'orphaned') {
    return Number.isInteger(turn.childPid) && Boolean(turn.childStarted);
  }
  return true;
}

/**
 * Classify raw runner outcome into canonical TurnOutcome (preserving anomaly detection).
 *
 * @param {{ status?: string | null, tokens?: Record<string, any> | null, eventCount?: number }} input
 * @returns {string}
 */
export function classifyTurnOutcome({ status, eventCount = 0 }) {
  const s = status && VALID_OUTCOMES.has(status) ? status : 'failed';
  if (s === 'ok' && (eventCount ?? 0) === 0) return 'anomaly';
  return s;
}

/**
 * Transition a TurnState given a domain event. Pure function; never mutates input.
 *
 * @param {TurnState} state
 * @param {{
 *   type: 'started' | 'progress' | 'stop' | 'orphan' | 'fail' | 'end',
 *   subState?: 'owned' | 'monitored' | 'adopted',
 *   canStop?: boolean,
 *   channel?: string | null,
 *   identity?: { pid?: number | null, birth?: string | null, pgid?: number | null } | null,
 *   evidence?: Record<string, unknown> | null,
 *   reason?: string | null,
 *   outcome?: string,
 *   derived?: boolean,
 *   error?: string | null,
 *   tokens?: Record<string, unknown> | null,
 *   eventCount?: number,
 *   now?: number,
 * }} event
 * @returns {TurnState}
 */
export function transitionTurn(state, event) {
  if (!state || !Object.hasOwn(TURN_TRANSITIONS, state.state)) {
    throw new IllegalTransitionError('turn', String(state?.state), String(event?.type), 'unknown state');
  }
  const table = TURN_TRANSITIONS[state.state];
  const nextState = /** @type {any} */ (table)[event?.type];
  if (!nextState) {
    throw new IllegalTransitionError('turn', state.state, String(event?.type));
  }

  if (event.type === 'started') {
    const sub = event.subState ?? (event.canStop === false ? 'monitored' : 'owned');
    if (!VALID_SUBSTATES.has(sub)) {
      throw new IllegalTransitionError('turn', state.state, 'started', `invalid subState ${sub}`);
    }
    const stoppable = event.canStop !== undefined ? Boolean(event.canStop) : sub === 'owned';
    return {
      ...state,
      state: 'running',
      subState: sub,
      canStop: stoppable,
      channel: event.channel ?? state.channel,
      childPid: event.identity?.pid ?? state.childPid,
      childStarted: event.identity?.birth ?? state.childStarted,
      childGroup: event.identity?.pgid ?? state.childGroup,
      evidence: event.evidence ? { ...state.evidence, ...event.evidence } : state.evidence,
    };
  }

  if (event.type === 'progress') {
    const sub = event.subState && VALID_SUBSTATES.has(event.subState) ? event.subState : state.subState;
    const stoppable = event.canStop !== undefined ? Boolean(event.canStop) : state.canStop;
    return {
      ...state,
      subState: sub,
      canStop: stoppable,
      channel: event.channel ?? state.channel,
      childPid: event.identity?.pid ?? state.childPid,
      childStarted: event.identity?.birth ?? state.childStarted,
      childGroup: event.identity?.pgid ?? state.childGroup,
      evidence: event.evidence ? { ...state.evidence, ...event.evidence } : state.evidence,
    };
  }

  if (event.type === 'stop') {
    if (!canStopTurn(state)) {
      throw new IllegalTransitionError('turn', state.state, 'stop', 'turn is not stoppable');
    }
    return {
      ...state,
      state: 'stopping',
      stopReason: event.reason ?? state.stopReason ?? '用户停止了这一轮。',
    };
  }

  if (event.type === 'orphan') {
    return {
      ...state,
      state: 'orphaned',
      canStop: Number.isInteger(state.childPid) && Boolean(state.childStarted),
    };
  }

  // fail or end
  const rawOutcome = event.type === 'fail'
    ? 'failed'
    : (state.state === 'stopping' && (!event.outcome || event.outcome === 'failed' || event.outcome === 'aborted')
      ? 'aborted'
      : (event.outcome ?? 'failed'));
  const outcome = event.derived
    ? (VALID_OUTCOMES.has(rawOutcome) ? rawOutcome : 'detached')
    : classifyTurnOutcome({ status: rawOutcome, tokens: event.tokens ?? null, eventCount: event.eventCount ?? state.eventCount });

  return {
    ...state,
    state: 'ended',
    subState: null,
    outcome,
    derived: Boolean(event.derived),
    canStop: false,
    error: event.error ?? (outcome === 'aborted' ? state.stopReason : null),
    tokens: event.tokens ?? state.tokens,
    eventCount: event.eventCount ?? state.eventCount,
    endedAt: event.now ?? Date.now(),
  };
}
