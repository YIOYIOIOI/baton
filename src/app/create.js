/**
 * Unified CreationRunner (§5.4) — handles session creation & fork across ALL agents.
 *
 * Key architectural improvements (fixing Q1, Q5, Q6⑤):
 * - Persists a Creation record (`requested → spawned → landed | unconfirmed | failed`)
 *   for EVERY agent, returning a `statusUrl` on every 202 acceptance.
 * - Uses single-path `expectedSession(plan, ev)` stat instead of 300ms full `listChains()` scans.
 * - Hands landed execution off to `actorRegistry.dispatch(key, { type: 'Adopt', turn, execution })`
 *   so first-turn completion runs through the exact same `TurnEnded` pipeline as normal sends.
 * - Routes `fork: true` through Creation so forked turns never occupy the parent session's busy state.
 * - Returns pure domain results (no HTTP `{ status, body }` tuples, Q2).
 */

import crypto from 'node:crypto';
import { createCreationState, transitionCreation } from '../core/creation-fsm.js';
import { createTurnState } from '../core/turn-fsm.js';

/**
 * @typedef {{
 *   agent: string,
 *   cwd: string,
 *   text: string,
 *   principal?: { id: string, generation?: string | null, roots?: string[] | null } | null,
 *   model?: string | null,
 *   effort?: string | null,
 *   forkFromKey?: string | null,
 *   ownerEpoch?: string | null,
 * }} CreateIntent
 */

/**
 * Create a unified CreationRunner bound to the store, actor registry, and repo.
 *
 * @param {{
 *   store: {
 *     saveCreation: (rec: any) => any,
 *     getCreation: (id: string) => any,
 *     insertTurn: (turn: any) => any,
 *   },
 *   actorRegistry: ReturnType<import('../core/actor-registry.js').createActorRegistry>,
 *   lookupSession: (locator: { key?: string, file?: string, providerId?: string, agent: string }) => any,
 *   setPrefs?: (key: string, prefs: { model?: string | null, effort?: string | null }) => void,
 *   onLandedHook?: (info: { agent: string, key: string, providerId: string, cwd: string, text: string }) => void,
 *   now?: () => number,
 * }} deps
 */
export function createCreationRunner({
  store,
  actorRegistry,
  lookupSession,
  setPrefs = null,
  onLandedHook = null,
  now = () => Date.now(),
}) {
  /**
   * Execute a creation using an adapter-provided launcher and `expectedSession` locator.
   *
   * @param {CreateIntent} intent
   * @param {{
   *   plan: any,
   *   launch: () => Promise<{
   *     identity?: Promise<any>,
   *     events?: AsyncIterable<any>,
   *     stop: (reason: string) => Promise<any>,
   *     done: Promise<any>,
   *     channel?: string | null,
   *     canStop?: boolean,
   *   }>,
   *   expectedSession?: (plan: any, ev?: any) => { key?: string, file?: string, providerId?: string, agent: string } | null,
   *   landWaitMs?: number,
   *   pollMs?: number,
   * }} runnerPort
   */
  async function startCreation(intent, runnerPort) {
    const id = crypto.randomUUID();
    const who = intent.principal?.id ?? 'owner';
    const generation = intent.principal?.generation ?? null;
    const statusUrl = `/api/v1/creations/${id}`;

    // Step 1: persist `requested` before any irreversible side effect (§5.4)
    let state = createCreationState({
      id,
      agent: intent.agent,
      cwd: intent.cwd,
      principalId: who,
      generation,
      ownerId: intent.ownerEpoch ?? null,
      prompt: intent.text,
      model: intent.model ?? null,
      effort: intent.effort ?? null,
      now: now(),
    });
    store.saveCreation(state);

    let execution;
    try {
      execution = await runnerPort.launch();
    } catch (err) {
      state = transitionCreation(state, {
        type: 'fail',
        error: err instanceof Error ? err.message : String(err),
        now: now(),
      });
      store.saveCreation(state);
      return {
        kind: 'Rejected',
        code: 'creation_launch_failed',
        httpStatus: 503,
        creationId: id,
        statusUrl,
        message: state.error,
        fix: '检查 agent CLI 安装与凭据配置后重试。',
      };
    }

    const initialLocator = runnerPort.expectedSession?.(runnerPort.plan, null) ?? null;
    state = transitionCreation(state, {
      type: 'spawned',
      delivery: execution.channel ?? 'cli',
      providerId: initialLocator?.providerId ?? null,
      now: now(),
    });
    store.saveCreation(state);

    const landRes = Promise.withResolvers();
    let currentLocator = initialLocator;
    let adopted = false;
    let exitedBeforeLand = false;

    const tryLand = () => {
      if (adopted || exitedBeforeLand || !currentLocator) return false;
      const member = lookupSession(currentLocator);
      if (!member) return false;

      adopted = true;
      const key = member.key;
      const providerId = member.providerId ?? currentLocator.providerId ?? null;

      if (setPrefs && (intent.model || intent.effort)) {
        try {
          setPrefs(key, { model: intent.model ?? null, effort: intent.effort ?? null });
        } catch {
          // non-fatal
        }
      }

      const turn = createTurnState({
        turnId: id,
        key,
        agent: intent.agent,
        principalId: who,
        principalGeneration: generation,
        ownerId: intent.ownerEpoch ?? null,
        prompt: intent.text,
        channel: execution.channel ?? null,
        now: state.createdAt,
      });
      turn.state = 'running';
      turn.subState = execution.canStop === false ? 'monitored' : 'owned';
      turn.canStop = execution.canStop !== false;

      store.insertTurn(turn);
      state = transitionCreation(state, {
        type: 'land',
        providerId,
        key,
        now: now(),
      });
      store.saveCreation(state);

      // Hand off to SessionActor so subsequent events & TurnEnded pipeline are unified (§5.4)
      void actorRegistry.dispatch(key, { type: 'Adopt', turn, execution }, { agent: intent.agent });

      if (onLandedHook) {
        try {
          onLandedHook({ agent: intent.agent, key, providerId: String(providerId ?? ''), cwd: intent.cwd, text: intent.text });
        } catch {
          // Side-channel hook (e.g. Claude desktop registry / title generation) must never fail creation (§16.3)
        }
      }

      landRes.resolve({ landed: true, key, providerId });
      return true;
    };

    // Consume events until landed (watching for expectedSession discovery, e.g. Codex thread.started)
    if (execution.events) {
      (async () => {
        try {
          for await (const ev of execution.events) {
            if (adopted) break;
            if (ev?.type === 'unconfirmed') {
              if (state.state === 'spawned') {
                state = transitionCreation(state, {
                  type: 'unconfirm',
                  delivery: ev.delivery ?? 'unknown',
                  evidence: ev.evidence ?? null,
                  now: now(),
                });
                store.saveCreation(state);
                landRes.resolve({ landed: false, unconfirmed: true });
              }
              continue;
            }
            const nextLoc = runnerPort.expectedSession?.(runnerPort.plan, ev);
            if (nextLoc) {
              currentLocator = nextLoc;
              tryLand();
            }
          }
        } catch {
          // Handled via execution.done
        }
      })();
    }

    const pollMs = runnerPort.pollMs ?? 150;
    const pollTimer = setInterval(() => {
      if (adopted || exitedBeforeLand) {
        clearInterval(pollTimer);
        return;
      }
      if (tryLand()) clearInterval(pollTimer);
    }, pollMs);
    pollTimer.unref?.();

    const landWaitMs = runnerPort.landWaitMs ?? 15_000;
    const waitTimer = setTimeout(() => {
      if (!adopted && !exitedBeforeLand) {
        landRes.resolve({ landed: false, pending: true });
      }
    }, landWaitMs);
    waitTimer.unref?.();

    Promise.resolve(execution.done).then((res) => {
      clearInterval(pollTimer);
      clearTimeout(waitTimer);
      if (adopted) return;
      if (tryLand()) return;
      exitedBeforeLand = true;
      if (state.state === 'spawned' || state.state === 'requested') {
        state = transitionCreation(state, {
          type: 'fail',
          error: res?.error ?? '会话文件落地前进程已退出。',
          now: now(),
        });
        store.saveCreation(state);
      }
      landRes.resolve({ landed: false, failed: true, error: state.error });
    }).catch((err) => {
      clearInterval(pollTimer);
      clearTimeout(waitTimer);
      if (adopted) return;
      exitedBeforeLand = true;
      if (state.state === 'spawned' || state.state === 'requested') {
        state = transitionCreation(state, {
          type: 'fail',
          error: err instanceof Error ? err.message : String(err),
          now: now(),
        });
        store.saveCreation(state);
      }
      landRes.resolve({ landed: false, failed: true, error: state.error });
    });

    tryLand();
    const outcome = await landRes.promise;
    clearTimeout(waitTimer);
    if (outcome.landed) {
      clearInterval(pollTimer);
      return {
        kind: 'Accepted',
        creationId: id,
        turnId: id,
        status: 'landed',
        key: outcome.key,
        sessionId: outcome.providerId,
        statusUrl,
      };
    }
    if (outcome.failed) {
      return {
        kind: 'Rejected',
        code: 'creation_failed',
        httpStatus: 500,
        creationId: id,
        status: 'failed',
        statusUrl,
        message: outcome.error ?? '新建会话失败。',
        fix: '检查 agent CLI 日志或重试。',
      };
    }
    return {
      kind: 'Accepted',
      creationId: id,
      turnId: id,
      status: state.state,
      key: state.key,
      sessionId: state.providerId,
      statusUrl,
    };
  }

  function getStatus(id, principal = null) {
    const rec = store.getCreation(id);
    if (!rec) {
      return { kind: 'Rejected', code: 'creation_not_found', httpStatus: 404, message: '未找到这次新建请求。', fix: '请检查创建时返回的查询地址。' };
    }
    const who = principal?.id ?? 'owner';
    if (who !== 'owner' && (rec.principalId !== who || (rec.generation ?? null) !== (principal?.generation ?? null))) {
      return { kind: 'Rejected', code: 'creation_not_found', httpStatus: 404, message: '未找到这次新建请求。', fix: '请使用原身份查询。' };
    }
    return {
      kind: 'Ok',
      creation: {
        id: rec.id ?? rec.turnId,
        turnId: rec.turnId ?? rec.id,
        agent: rec.agent,
        status: rec.state ?? rec.status,
        delivery: rec.delivery ?? null,
        sessionId: rec.providerId ?? rec.sessionId ?? null,
        key: rec.key ?? null,
        statusUrl: `/api/v1/creations/${rec.id ?? rec.turnId}`,
        ...(rec.error ? { error: rec.error } : {}),
      },
    };
  }

  return {
    startCreation,
    getStatus,
  };
}
