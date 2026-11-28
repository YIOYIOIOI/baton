/**
 * SessionActor (§6.1, §6.2) — per-session single writer with a strict serial async mailbox.
 *
 * Enforces P10 by construction: at most one command mutates a session's turn/queue/ask state
 * at a time. All TurnEnded sources (normal finish, recovery finish, adopted creation finish)
 * flow through the single `handleTurnEnded` pipeline.
 *
 * Pure domain module: zero I/O imports, zero agent-name literals.
 */

import { EVENT_TYPES } from './events.js';
import { decideSendPolicy } from './queue-policy.js';
import { createSessionHub } from './session-hub.js';
import {
  canStopTurn,
  isActiveTurn,
  normalizeTurnState,
  transitionTurn,
} from './turn-fsm.js';

export const MAX_GOAL_RUNS = 30;
export const GOAL_CONTINUE_PROMPT = '<baton_goal_continue>继续推进目标</baton_goal_continue>';
export const BASE_RETRY_DELAY_MS = 2_000;
export const MAX_RETRY_DELAY_MS = 60_000;
export const AUTH_RECHECK_MS = 15_000;

/**
 * Strip internal fields from TurnState for wire snapshots/events.
 * @param {import('./turn-fsm.js').TurnState | null} turn
 */
export function publicTurnView(turn) {
  if (!turn) return null;
  return {
    id: turn.turnId,
    turnId: turn.turnId,
    key: turn.key,
    agent: turn.agent,
    status: turn.state === 'ended' ? (turn.outcome ?? 'failed') : 'running',
    state: turn.state,
    sub: turn.subState,
    subState: turn.subState,
    outcome: turn.outcome,
    derived: turn.derived,
    canStop: canStopTurn(turn),
    stopping: turn.state === 'stopping',
    ...(turn.channel ? { channel: turn.channel } : {}),
    ...(turn.stopReason ? { stopReason: turn.stopReason } : {}),
    ...(turn.prompt ? { prompt: turn.prompt } : {}),
    ...(turn.error ? { error: turn.error } : {}),
    ...(turn.tokens ? { tokens: turn.tokens } : {}),
    eventCount: turn.eventCount,
    startedAt: turn.startedAt,
    endedAt: turn.endedAt,
  };
}

/**
 * @typedef {{
 *   key: string,
 *   agent: string,
 *   epoch: string,
 *   ownerEpoch?: string | null,
 *   store: {
 *     latestTurn: (key: string) => any,
 *     listQueue: (key: string) => any[],
 *     acceptTurnOrEnqueue: (input: any) => any,
 *     endTurnAndPeekNext: (input: any) => any,
 *     updateTurnControl: (key: string, turnId: string, fields: any) => any,
 *     removeQueued: (key: string, id: string) => any,
 *     promoteQueued: (key: string, id: string) => any,
 *   },
 *   launcher?: {
 *     preflight?: (intent: any) => { ok: true } | { ok: false, code: string, httpStatus: number, message: string, fix: string, transient?: boolean },
 *     launch: (intent: any) => Promise<{
 *       identity?: Promise<{ pid?: number, birth?: string, pgid?: number } | null>,
 *       events?: AsyncIterable<any>,
 *       stop: (reason: string) => Promise<{ ok: boolean, code?: string }>,
 *       done: Promise<{ outcome?: string, status?: string, error?: string | null, tokens?: any, eventCount?: number, derived?: boolean }>,
 *       channel?: string | null,
 *       canStop?: boolean,
 *     }>,
 *     killOrphan?: (turn: import('./turn-fsm.js').TurnState) => Promise<{ ok: boolean, reason?: string }> | { ok: boolean, reason?: string },
 *   } | null,
 *   goalPort?: {
 *     driver: 'agent' | 'baton',
 *     read: (key: string) => Promise<{ status: string } | null>,
 *     set?: (key: string, objective: string) => Promise<void>,
 *     clear?: (key: string) => Promise<void>,
 *   } | null,
 *   pushPort?: {
 *     send: (info: { key: string, turn: any, principalId: string }) => Promise<void> | void,
 *   } | null,
 *   lineagePort?: {
 *     findSuccessor: (key: string) => string | null,
 *   } | null,
 *   principalResolver?: ((id: string, generation?: string | null) => any) | null,
 *   followerController?: {
 *     sync: (state: { active: boolean, subscribers: number }) => void,
 *     getTurnEventCount?: () => number,
 *     resetTurnEventCount?: () => void,
 *     cursor?: () => { fileId: string, offset: number } | null,
 *     stop?: () => void,
 *   } | null,
 *   onError?: (event: string, meta: Record<string, unknown>) => void,
 *   now?: () => number,
 *   setTimer?: typeof setTimeout,
 *   clearTimer?: typeof clearTimeout,
 * }} SessionActorDeps
 */

/**
 * Create a SessionActor for a single session key.
 * @param {SessionActorDeps} deps
 */
export function createSessionActor(deps) {
  const {
    key,
    agent,
    epoch,
    ownerEpoch = null,
    store,
    launcher = null,
    goalPort = null,
    pushPort = null,
    lineagePort = null,
    principalResolver = null,
    followerController = null,
    onError = null,
    now = () => Date.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = deps;

  /** @type {import('./turn-fsm.js').TurnState | null} */
  let turn = normalizeTurnState(store.latestTurn(key));
  /** @type {any[]} */
  let queue = store.listQueue(key) ?? [];
  /** @type {any} */
  let execution = null;
  /** @type {'idle' | 'busy' | 'waiting' | 'unknown'} */
  let host = 'idle';
  /** @type {any} */
  let pendingAsk = null;
  let goalRuns = 0;
  let lastActiveAt = now();
  let disposed = false;

  // Backoff retry state for transient drain failures (§6.1)
  let retryDelayMs = 0;
  /** @type {any} */
  let retryTimer = null;
  /** @type {any} */
  let authTimer = null;

  const hub = createSessionHub({
    key,
    epoch,
    onSubscriberCountChanged: (count) => {
      syncFollower();
      syncAuthTimer(count);
    },
  });

  function syncFollower() {
    followerController?.sync({
      active: isActiveTurn(turn) || host === 'busy',
      subscribers: hub.subscriberCount,
    });
  }

  function syncAuthTimer(subscriberCount) {
    if (subscriberCount > 0 && !authTimer && !disposed) {
      authTimer = setTimer(() => {
        authTimer = null;
        if (!disposed && hub.subscriberCount > 0) {
          void dispatch({ type: 'Tick', reason: 'auth_recheck' });
          syncAuthTimer(hub.subscriberCount);
        }
      }, AUTH_RECHECK_MS);
      authTimer?.unref?.();
    } else if (subscriberCount === 0 && authTimer) {
      clearTimer(authTimer);
      authTimer = null;
    }
  }

  function cancelRetryTimer() {
    if (retryTimer) {
      clearTimer(retryTimer);
      retryTimer = null;
    }
    retryDelayMs = 0;
  }

  function scheduleRetryTick() {
    if (disposed || retryTimer) return;
    retryDelayMs = retryDelayMs === 0
      ? BASE_RETRY_DELAY_MS
      : Math.min(retryDelayMs * 2, MAX_RETRY_DELAY_MS);
    retryTimer = setTimer(() => {
      retryTimer = null;
      if (!disposed) void dispatch({ type: 'Tick', reason: 'retry_drain' });
    }, retryDelayMs);
    retryTimer?.unref?.();
  }

  function refreshQueue() {
    queue = store.listQueue(key) ?? [];
    return queue;
  }

  function buildSnapshot() {
    const cursor = followerController?.cursor?.() ?? hub.cursor;
    return {
      key,
      agent,
      running: isActiveTurn(turn) || host === 'busy',
      waiting: !isActiveTurn(turn) && host === 'waiting',
      host,
      turn: publicTurnView(turn),
      queued: queue.map((q) => ({
        id: q.id,
        text: q.text,
        fork: Boolean(q.fork),
        queuedAt: q.queuedAt,
      })),
      queueLength: queue.length,
      pendingAsk: pendingAsk ? { ...pendingAsk } : null,
      cursor,
    };
  }

  function checkLineageSuperseded() {
    if (!lineagePort) return;
    try {
      const successorKey = lineagePort.findSuccessor(key);
      if (successorKey && successorKey !== key) {
        hub.emitSuperseded(successorKey);
      }
    } catch (err) {
      onError?.('actor.lineage_check_failed', { key, err });
    }
  }

  /**
   * Wire an Execution handle (either newly launched or adopted from CreationRunner)
   * so its identity, events, and done promise flow back into the actor's mailbox.
   */
  function attachExecution(turnId, exec) {
    execution = exec;
    followerController?.resetTurnEventCount?.();
    syncFollower();

    if (exec.identity) {
      Promise.resolve(exec.identity)
        .then((identity) => {
          if (identity && !disposed) {
            void dispatch({
              type: 'ExecutionEvent',
              turnId,
              event: {
                type: 'started',
                identity,
                channel: exec.channel ?? null,
                canStop: exec.canStop,
              },
            });
          }
        })
        .catch((err) => onError?.('actor.identity_failed', { key, turnId, err }));
    }

    if (exec.events) {
      (async () => {
        try {
          for await (const ev of exec.events) {
            if (disposed) break;
            await dispatch({ type: 'ExecutionEvent', turnId, event: ev });
          }
        } catch (err) {
          onError?.('actor.event_stream_failed', { key, turnId, err });
        }
      })();
    }

    Promise.resolve(exec.done)
      .then((res) => {
        if (disposed) return;
        const followerEvents = followerController?.getTurnEventCount?.() ?? 0;
        const eventCount = Math.max(Number(res?.eventCount ?? 0), followerEvents);
        void dispatch({
          type: 'ExecutionExited',
          turnId,
          outcome: res?.outcome ?? res?.status ?? 'ok',
          error: res?.error ?? null,
          tokens: res?.tokens ?? null,
          eventCount,
          derived: Boolean(res?.derived),
        });
      })
      .catch((err) => {
        if (disposed) return;
        void dispatch({
          type: 'ExecutionExited',
          turnId,
          outcome: 'failed',
          error: err instanceof Error ? err.message : String(err),
          tokens: null,
          eventCount: followerController?.getTurnEventCount?.() ?? 0,
          derived: false,
        });
      });
  }

  /**
   * Launch an already-persisted Turn (`dispatching`) via `launcher`.
   * If launch fails immediately, transitions turn to `ended(failed)` via the unified TurnEnded pipeline.
   */
  async function launchPersistedTurn(turnRecord, intent) {
    if (!launcher) return;
    try {
      const exec = await launcher.launch({
        key,
        agent,
        turnId: turnRecord.turnId,
        text: intent.text,
        fork: Boolean(intent.fork),
        internal: Boolean(intent.internal),
        principal: intent.principal ?? null,
      });
      // Immediately move dispatching -> running (owned or monitored)
      if (turn && turn.turnId === turnRecord.turnId && turn.state === 'dispatching') {
        const subState = exec.canStop === false ? 'monitored' : 'owned';
        turn = transitionTurn(turn, {
          type: 'started',
          subState,
          canStop: exec.canStop !== false,
          channel: exec.channel ?? null,
        });
        store.updateTurnControl(key, turn.turnId, {
          state: turn.state,
          subState: turn.subState,
          canStop: turn.canStop,
          channel: turn.channel,
        });
        hub.publish(EVENT_TYPES.TURN_CHANGED, { turn: publicTurnView(turn) });
      }
      attachExecution(turnRecord.turnId, exec);
    } catch (err) {
        await handleTurnEnded({
          turnId: turnRecord.turnId,
          outcome: 'failed',
          error: err instanceof Error ? err.message : String(err),
          tokens: null,
          eventCount: 0,
          derived: false,
        });
    }
  }

  async function tryDrainNext(nextQueued) {
    if (!nextQueued) return false;
    const who = nextQueued.principalId ?? 'owner';
    if (principalResolver) {
      const current = principalResolver(who, nextQueued.principalGeneration ?? null);
      if (current === undefined) {
        // Temporarily unresolvable (e.g. ledger unavailable) -> keep item and retry with backoff
        scheduleRetryTick();
        return false;
      }
      const sameGen = !nextQueued.principalGeneration
        || current?.generation === nextQueued.principalGeneration;
      if (!current || !sameGen || current.allowSend === false) {
        // Confirmed revoked: remove item and try next
        store.removeQueued(key, nextQueued.id);
        refreshQueue();
        hub.publish(EVENT_TYPES.QUEUE_CHANGED, { queueLength: queue.length, queued: buildSnapshot().queued });
        if (queue.length > 0) return tryDrainNext(queue[0]);
        return false;
      }
    }

    if (launcher?.preflight) {
      const check = launcher.preflight({
        key,
        agent,
        text: nextQueued.text,
        fork: Boolean(nextQueued.fork),
        principalId: who,
      });
      if (check.ok === false) {
        if (check.transient !== false) scheduleRetryTick();
        return false;
      }
    }

    const tx = store.acceptTurnOrEnqueue({
      key,
      agent,
      principalId: who,
      principalGeneration: nextQueued.principalGeneration ?? null,
      text: nextQueued.text,
      fork: Boolean(nextQueued.fork),
      request: nextQueued.request ?? null,
      mode: 'start',
      queuedItemId: nextQueued.id,
      prompt: nextQueued.text,
      ownerId: ownerEpoch,
      now: now(),
    });
    if (tx.kind !== 'started') {
      refreshQueue();
      return false;
    }

    cancelRetryTimer();
    turn = normalizeTurnState(tx.turn);
    refreshQueue();
    hub.publish(EVENT_TYPES.TURN_CHANGED, { turn: publicTurnView(turn) });
    hub.publish(EVENT_TYPES.QUEUE_CHANGED, { queueLength: queue.length, queued: buildSnapshot().queued });
    syncFollower();
    await launchPersistedTurn(turn, {
      text: nextQueued.text,
      fork: Boolean(nextQueued.fork),
      internal: false,
      principal: { id: who, generation: nextQueued.principalGeneration ?? null },
    });
    return true;
  }

  /**
   * Unified TurnEnded pipeline (§6.2):
   * 1. Atomic endTurnAndPeekNext in DB + FSM transition -> ended.
   * 2. Emit turn.changed + check lineage for session.superseded.
   * 3. If outcome === 'unconfirmed', stop here (auto-drain paused).
   * 4. Else if queued item exists (and host !== 'busy'), dequeue and launch next.
   * 5. Else if goalPort?.driver === 'baton' && outcome === 'ok' && goal active && goalRuns < 30, continue goal.
   * 6. Else send completion push notification.
   */
  /**
   * @param {{ turnId: string, outcome: string, error?: string | null, tokens?: any, eventCount?: number, derived?: boolean }} info
   */
  async function handleTurnEnded({ turnId, outcome, error = null, tokens = null, eventCount = 0, derived = false }) {
    if (!turn || turn.turnId !== turnId || turn.state === 'ended') {
      return { alreadyEnded: true };
    }

    const endedTurn = transitionTurn(turn, {
      type: 'end',
      outcome,
      derived,
      error,
      tokens,
      eventCount,
      now: now(),
    });

    const tx = store.endTurnAndPeekNext({
      key,
      turnId,
      outcome: endedTurn.outcome,
      error: endedTurn.error,
      tokens: endedTurn.tokens,
      eventCount: endedTurn.eventCount,
      derived: endedTurn.derived,
      agent,
      principalId: endedTurn.principalId,
      now: endedTurn.endedAt,
    });

    turn = endedTurn;
    execution = null;
    if (pendingAsk && pendingAsk.turnId === turnId) {
      const closedAsk = pendingAsk;
      pendingAsk = null;
      hub.publish(EVENT_TYPES.ASK_CLOSED, { askId: closedAsk.askId, reason: 'turn_ended' });
    }
    refreshQueue();
    hub.publish(EVENT_TYPES.TURN_CHANGED, { turn: publicTurnView(turn) });
    syncFollower();
    checkLineageSuperseded();

    // Step 2: unconfirmed blocks auto-drain (§6.2)
    if (endedTurn.outcome === 'unconfirmed') {
      return { alreadyEnded: false, action: 'paused_unconfirmed' };
    }

    // Step 3: drain next queued item if host is not busy
    if (tx.nextQueued && host !== 'busy') {
      const started = await tryDrainNext(tx.nextQueued);
      if (started) return { alreadyEnded: false, action: 'drained_queue' };
    }

    // Step 4: Baton-driven goal continuation (e.g. Codex, §6.2)
    if (
      goalPort
      && goalPort.driver === 'baton'
      && endedTurn.outcome === 'ok'
      && queue.length === 0
      && host !== 'busy'
      && goalRuns < MAX_GOAL_RUNS
    ) {
      try {
        const goal = await goalPort.read(key);
        if (goal?.status === 'active') {
          goalRuns += 1;
          const nextTx = store.acceptTurnOrEnqueue({
            key,
            agent,
            principalId: endedTurn.principalId,
            principalGeneration: endedTurn.principalGeneration,
            text: GOAL_CONTINUE_PROMPT,
            fork: false,
            request: null,
            mode: 'start',
            prompt: null,
            ownerId: ownerEpoch,
            now: now(),
          });
          if (nextTx.kind === 'started') {
            turn = normalizeTurnState(nextTx.turn);
            hub.publish(EVENT_TYPES.TURN_CHANGED, { turn: publicTurnView(turn) });
            syncFollower();
            await launchPersistedTurn(turn, {
              text: GOAL_CONTINUE_PROMPT,
              fork: false,
              internal: true,
              principal: { id: endedTurn.principalId, generation: endedTurn.principalGeneration },
            });
            return { alreadyEnded: false, action: 'continued_goal', goalRuns };
          }
        } else {
          goalRuns = 0;
        }
      } catch (err) {
        onError?.('actor.goal_continue_failed', { key, err });
      }
    }

    // Step 5: notify owner/principal once queue is drained
    if (queue.length === 0 && !isActiveTurn(turn) && pushPort) {
      try {
        await pushPort.send({
          key,
          turn: publicTurnView(turn),
          principalId: endedTurn.principalId,
        });
      } catch (err) {
        onError?.('actor.push_failed', { key, err });
      }
    }

    return { alreadyEnded: false, action: 'idle' };
  }

  async function handleStop({ turnId, reason = '用户停止了这一轮。' }) {
    if (!turn || (turnId && turn.turnId !== turnId)) {
      return { kind: 'Rejected', code: 'unknown_turn', httpStatus: 404, message: '未找到要停止的轮次。', fix: '刷新会话状态后再试。' };
    }
    if (turn.state === 'ended') {
      return { kind: 'Ok', stopped: false, stopping: false, note: '这一轮已经结束。' };
    }
    if (!canStopTurn(turn)) {
      return {
        kind: 'Rejected',
        code: 'stop_unavailable',
        httpStatus: 409,
        message: '当前轮次由桌面端控制，Baton 无法直接停止。',
        fix: '请在桌面端停止，或选择普通排队等待本轮结束。',
      };
    }

    if (execution) {
      const ack = await execution.stop(reason);
      if (ack && ack.ok === false) {
        return {
          kind: 'Rejected',
          code: ack.code ?? 'stop_unavailable',
          httpStatus: 409,
          message: '当前执行通道不支持停止。',
          fix: '请在桌面端查看进度或停止本轮。',
        };
      }
      if (turn.state !== 'stopping') {
        turn = transitionTurn(turn, { type: 'stop', reason });
        store.updateTurnControl(key, turn.turnId, { state: 'stopping', stopReason: turn.stopReason });
        hub.publish(EVENT_TYPES.TURN_CHANGED, { turn: publicTurnView(turn) });
      }
      if (pendingAsk && pendingAsk.turnId === turn.turnId) {
        const closedAsk = pendingAsk;
        pendingAsk = null;
        hub.publish(EVENT_TYPES.ASK_CLOSED, { askId: closedAsk.askId, reason: 'stopped' });
      }
      return { kind: 'Accepted', stopped: false, stopping: true };
    }

    if (turn.state !== 'stopping') {
      turn = transitionTurn(turn, { type: 'stop', reason });
      store.updateTurnControl(key, turn.turnId, { state: 'stopping', stopReason: turn.stopReason });
      hub.publish(EVENT_TYPES.TURN_CHANGED, { turn: publicTurnView(turn) });
    }

    if (pendingAsk && pendingAsk.turnId === turn.turnId) {
      const closedAsk = pendingAsk;
      pendingAsk = null;
      hub.publish(EVENT_TYPES.ASK_CLOSED, { askId: closedAsk.askId, reason: 'stopped' });
    }

    // Verified orphaned process stop (Q6②)
    if (launcher?.killOrphan) {
      const killed = await launcher.killOrphan(turn);
      return { kind: 'Accepted', stopped: false, stopping: Boolean(killed?.ok), orphan: true };
    }

    return { kind: 'Accepted', stopped: false, stopping: false };
  }

  async function handleSend(cmd) {
    const when = cmd.type === 'Interrupt' ? 'interrupt' : (cmd.when ?? 'auto');
    if (!cmd.internal) goalRuns = 0;

    const who = cmd.principal?.id ?? cmd.principalId ?? 'owner';
    const principalGeneration = cmd.principal?.generation ?? cmd.principalGeneration ?? null;

    if (launcher?.preflight) {
      const check = launcher.preflight({
        key,
        agent,
        text: cmd.text,
        fork: Boolean(cmd.fork),
        principalId: who,
      });
      if (check.ok === false) {
        return {
          kind: 'Rejected',
          code: check.code,
          httpStatus: check.httpStatus,
          message: check.message,
          fix: check.fix,
        };
      }
    }

    const decision = decideSendPolicy({ when, turn, host });
    if (decision.action === 'reject') {
      return {
        kind: 'Rejected',
        code: decision.code,
        httpStatus: decision.httpStatus,
        message: '当前轮次无法由 Baton 直接停止。',
        fix: '可以选择普通排队，等这轮结束后发送。',
      };
    }

    const mode = decision.action === 'start'
      ? 'start'
      : (decision.action === 'interrupt_enqueue_front' ? 'enqueue_front' : 'enqueue');

    const tx = store.acceptTurnOrEnqueue({
      key,
      agent,
      principalId: who,
      principalGeneration,
      text: cmd.text,
      fork: Boolean(cmd.fork),
      request: cmd.request ?? null,
      mode,
      prompt: cmd.internal ? null : cmd.text,
      ownerId: ownerEpoch,
      now: now(),
    });

    if (tx.kind === 'conflict') {
      return {
        kind: 'Conflict',
        code: tx.code,
        httpStatus: 409,
        message: '这条发送标识已经用于不同的消息。',
        fix: '新消息请使用新的请求标识。',
      };
    }
    if (tx.kind === 'replayed') {
      return {
        kind: 'Replayed',
        queued: Boolean(tx.queueId),
        ...(tx.queueId ? { queueId: tx.queueId } : { turnId: tx.turnId }),
        replayed: true,
      };
    }

    if (tx.kind === 'queued') {
      refreshQueue();
      hub.publish(EVENT_TYPES.QUEUE_CHANGED, {
        queueLength: queue.length,
        queued: buildSnapshot().queued,
      });
      let interrupting = false;
      if (decision.action === 'interrupt_enqueue_front' && turn) {
        const stopRes = await handleStop({ turnId: turn.turnId, reason: '插队：停下这一轮，先发新的那条。' });
        interrupting = Boolean(stopRes.stopping);
      }
      return {
        kind: 'Accepted',
        queued: true,
        queueId: tx.item.id,
        afterTurnId: isActiveTurn(turn) ? turn?.turnId ?? null : null,
        queueLength: queue.length,
        ...(decision.action === 'interrupt_enqueue_front' ? { interrupting } : {}),
        reason: decision.reason,
      };
    }

    // Started immediately
    cancelRetryTimer();
    turn = normalizeTurnState(tx.turn);
    hub.publish(EVENT_TYPES.TURN_CHANGED, { turn: publicTurnView(turn) });
    syncFollower();
    await launchPersistedTurn(turn, {
      text: cmd.text,
      fork: Boolean(cmd.fork),
      internal: Boolean(cmd.internal),
      principal: cmd.principal ?? { id: who, generation: principalGeneration },
    });
    return {
      kind: 'Accepted',
      queued: false,
      turnId: turn?.turnId ?? tx.turn.turnId,
    };
  }

  async function processCommand(cmd) {
    lastActiveAt = now();
    switch (cmd.type) {
      case 'Send':
      case 'Interrupt':
        return handleSend(cmd);

      case 'Stop':
        return handleStop(cmd);

      case 'CancelQueued': {
        const removed = store.removeQueued(key, cmd.queueId);
        if (!removed) {
          return { kind: 'Rejected', code: 'queue_item_not_found', httpStatus: 404, message: '这条排队消息已经不存在。', fix: '刷新会话状态。' };
        }
        refreshQueue();
        hub.publish(EVENT_TYPES.QUEUE_CHANGED, { queueLength: queue.length, queued: buildSnapshot().queued });
        return { kind: 'Ok', cancelled: true, id: removed.id, queueLength: queue.length };
      }

      case 'Promote': {
        refreshQueue();
        const item = queue.find((q) => q.id === cmd.queueId);
        if (!item) {
          return { kind: 'Rejected', code: 'queue_item_not_found', httpStatus: 404, message: '这条排队消息已经不存在。', fix: '刷新会话状态。' };
        }
        if (isActiveTurn(turn) && turn) {
          if (!canStopTurn(turn)) {
            return { kind: 'Rejected', code: 'stop_unavailable', httpStatus: 409, message: '当前轮次由桌面端控制，无法插队停止。', fix: '请在桌面端停止或等待当前轮次结束。' };
          }
          store.promoteQueued(key, cmd.queueId);
          refreshQueue();
          hub.publish(EVENT_TYPES.QUEUE_CHANGED, { queueLength: queue.length, queued: buildSnapshot().queued });
          const stopRes = await handleStop({ turnId: turn.turnId, reason: '提前发送：停下这一轮，先发指定消息。' });
          return { kind: 'Accepted', queued: true, queueId: item.id, interrupting: Boolean(stopRes.stopping) };
        }
        // Idle: start the promoted item immediately
        const started = await tryDrainNext(item);
        if (!started) {
          return { kind: 'Rejected', code: 'promote_unavailable', httpStatus: 503, message: '当前暂时无法启动这条排队消息。', fix: '检查凭据与工作目录后重试。' };
        }
        return { kind: 'Accepted', queued: false, turnId: turn?.turnId ?? null };
      }

      case 'Adopt': {
        const adopted = normalizeTurnState(cmd.turn);
        if (!adopted) return { kind: 'Rejected', code: 'invalid_turn', httpStatus: 400, message: '无效的接管轮次。', fix: '重试。' };
        turn = adopted;
        hub.publish(EVENT_TYPES.TURN_CHANGED, { turn: publicTurnView(turn) });
        if (cmd.execution) attachExecution(turn.turnId, cmd.execution);
        syncFollower();
        return { kind: 'Ok', turnId: turn.turnId };
      }

      case 'OpenAsk': {
        pendingAsk = cmd.ask;
        hub.publish(EVENT_TYPES.ASK_OPENED, { ask: pendingAsk });
        return { kind: 'Ok', askId: pendingAsk.askId };
      }

      case 'Answer': {
        if (!pendingAsk) {
          return { kind: 'Rejected', code: 'no_pending_ask', httpStatus: 404, message: '当前没有待回答的问题。', fix: '无需操作。' };
        }
        if (cmd.askId && cmd.askId !== pendingAsk.askId) {
          return { kind: 'Rejected', code: 'stale_ask', httpStatus: 409, message: '该问题已过期。', fix: '刷新查看最新问题。' };
        }
        const closed = pendingAsk;
        pendingAsk = null;
        hub.publish(EVENT_TYPES.ASK_CLOSED, { askId: closed.askId, reason: 'answered' });
        return { kind: 'Ok', askId: closed.askId };
      }

      case 'SetGoal': {
        goalRuns = 0;
        if (cmd.clear && goalPort?.clear) {
          await goalPort.clear(key);
          return { kind: 'Ok', cleared: true };
        }
        if (goalPort?.set) {
          await goalPort.set(key, cmd.objective);
          return { kind: 'Ok', objective: cmd.objective };
        }
        return { kind: 'Rejected', code: 'goal_unsupported', httpStatus: 400, message: '该 agent 不支持结构化目标接口。', fix: '请直接发送 /goal 消息。' };
      }

      case 'HostChanged': {
        const prev = host;
        host = cmd.state ?? 'idle';
        if (prev !== host) {
          hub.publish(EVENT_TYPES.HOST_CHANGED, { host });
          syncFollower();
          checkLineageSuperseded();
          if (prev === 'busy' && host !== 'busy' && !isActiveTurn(turn)) {
            refreshQueue();
            if (queue.length > 0 && turn?.outcome !== 'unconfirmed') {
              await tryDrainNext(queue[0]);
            }
          }
        }
        return { kind: 'Ok', host };
      }

      case 'ExecutionEvent': {
        if (!turn || turn.turnId !== cmd.turnId || turn.state === 'ended') return { kind: 'Ok', ignored: true };
        const ev = cmd.event;
        if (ev?.type === 'started') {
          const eventType = turn.state === 'dispatching' ? 'started' : 'progress';
          turn = transitionTurn(turn, {
            type: eventType,
            subState: ev.subState,
            canStop: ev.canStop,
            channel: ev.channel,
            identity: ev.identity ?? null,
            evidence: ev.evidence ?? null,
          });
          store.updateTurnControl(key, turn.turnId, {
            state: turn.state,
            subState: turn.subState,
            canStop: turn.canStop,
            channel: turn.channel,
            childPid: turn.childPid,
            childStarted: turn.childStarted,
            childGroup: turn.childGroup,
            evidence: turn.evidence,
          });
          hub.publish(EVENT_TYPES.TURN_CHANGED, { turn: publicTurnView(turn) });
        } else if (ev?.type === 'progress') {
          turn = transitionTurn(turn, {
            type: 'progress',
            subState: ev.subState,
            canStop: ev.canStop,
            evidence: ev.evidence ?? null,
          });
          store.updateTurnControl(key, turn.turnId, {
            subState: turn.subState,
            canStop: turn.canStop,
            evidence: turn.evidence,
          });
          hub.publish(EVENT_TYPES.TURN_CHANGED, { turn: publicTurnView(turn) });
        } else if (ev?.type === 'ask' && ev.ask) {
          pendingAsk = ev.ask;
          hub.publish(EVENT_TYPES.ASK_OPENED, { ask: pendingAsk });
        }
        return { kind: 'Ok' };
      }

      case 'ExecutionExited':
      case 'Recovered':
        return handleTurnEnded({
          turnId: cmd.turnId,
          outcome: cmd.outcome,
          error: cmd.error ?? null,
          tokens: cmd.tokens ?? null,
          eventCount: cmd.eventCount ?? 0,
          derived: cmd.type === 'Recovered' ? true : Boolean(cmd.derived),
        });

      case 'Tick': {
        if (cmd.reason === 'auth_recheck') {
          const closed = hub.recheckAuth();
          return { kind: 'Ok', closed };
        }
        if (cmd.reason === 'retry_drain' && !isActiveTurn(turn) && host !== 'busy') {
          refreshQueue();
          if (queue.length > 0 && turn?.outcome !== 'unconfirmed') {
            const drained = await tryDrainNext(queue[0]);
            return { kind: 'Ok', drained };
          }
        }
        return { kind: 'Ok' };
      }

      default:
        return { kind: 'Rejected', code: 'unknown_command', httpStatus: 400, message: `未知命令：${cmd.type}`, fix: '内部调用错误。' };
    }
  }

  // Serial async mailbox (§6.1, P10)
  /** @type {Array<{ cmd: any, resolve: (v: any) => void, reject: (e: any) => void }>} */
  const mailbox = [];
  let draining = false;

  async function drainMailbox() {
    if (draining) return;
    draining = true;
    try {
      while (mailbox.length > 0) {
        const job = mailbox.shift();
        if (!job) break;
        try {
          const result = await processCommand(job.cmd);
          job.resolve(result);
        } catch (err) {
          job.reject(err);
        }
      }
    } finally {
      draining = false;
    }
  }

  function dispatch(cmd) {
    if (disposed) {
      return Promise.reject(Object.assign(new Error('SessionActor 已释放。'), { code: 'actor_disposed' }));
    }
    return new Promise((resolve, reject) => {
      mailbox.push({ cmd, resolve, reject });
      void drainMailbox();
    });
  }

  function isIdle(currentNow = now(), idleMs = 5 * 60_000) {
    return (
      !draining
      && mailbox.length === 0
      && !isActiveTurn(turn)
      && queue.length === 0
      && hub.subscriberCount === 0
      && pendingAsk === null
      && currentNow - lastActiveAt >= idleMs
    );
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelRetryTimer();
    if (authTimer) {
      clearTimer(authTimer);
      authTimer = null;
    }
    followerController?.stop?.();
    hub.closeAll();
  }

  return {
    key,
    agent,
    hub,
    dispatch,
    snapshot: buildSnapshot,
    isIdle,
    dispose,
    get isBusy() {
      return isActiveTurn(turn) || host === 'busy';
    },
    get isWaiting() {
      return !isActiveTurn(turn) && host === 'waiting';
    },
    get currentTurn() {
      return turn;
    },
    get queueLength() {
      return queue.length;
    },
    get hostState() {
      return host;
    },
    get goalRuns() {
      return goalRuns;
    },
  };
}
