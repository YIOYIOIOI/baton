import { BATON_DIR } from '../config.js';
import { emitTurn } from './bus.js';
import { currentInstanceId, executionHandle } from './instance.js';
import { processBirth } from './processIdentity.js';
import { runTransaction } from '../infra/store/db.js';
import { getStoreRepos, MAX_TURNS_PER_SESSION, TERMINAL_OUTCOMES } from '../infra/store/repos.js';
import { getAdapter } from '../adapters/registry.js';

// 每一轮都有终态记录。由统一的 baton.db（SQLite WAL + synchronous=FULL）持久化。

function tokenTotal(tokens) {
  if (!tokens || typeof tokens !== 'object') return 0;
  return Object.values(tokens).reduce((a, v) => a + (typeof v === 'number' ? v : 0), 0);
}

export function classifyOutcome({ status, eventCount }) {
  if (status === 'aborted') return 'aborted';
  if (status === 'failed') return 'failed';
  if (status === 'unconfirmed') return 'unconfirmed';
  if (status === 'handoff') return 'handoff';
  if (status === 'interrupted') return 'interrupted';
  if (status === 'detached') return 'detached';
  if ((eventCount ?? 0) === 0) return 'anomaly';
  return 'ok';
}

const running = new Set();
export const liveTurns = new Map();

export function registerTurnHandle(key, turnId, handle, { dir = BATON_DIR } = {}) {
  liveTurns.set(turnId, handle);
  const recordPid = (pid, birth = null) => updateTurnControl(key, turnId, {
    childPid: pid,
    ...(birth ? { childStarted: birth } : {}),
    ...(handle.detachedGroup ? { childGroup: pid } : {}),
  }, { dir });
  if (handle.canStop === false) {
    updateTurnControl(key, turnId, { canStop: false, subState: 'monitored', ...(handle.monitor ? { monitor: handle.monitor } : {}) }, { dir });
  } else if (handle.onPid) {
    handle.onPid(recordPid);
  } else if (Number.isInteger(handle.pid) && handle.pid > 0) {
    recordPid(handle.pid, handle.childStarted);
  }
  executionHandle(turnId, handle, () => {
    const cur = getStoreRepos(dir).turns.get(key, turnId);
    if (!cur?.stopReason) updateTurnControl(key, turnId, { stopReason: 'Baton 守护进程正在关闭，已请求停止本轮。' }, { dir });
  }, true);
}

export function runningKeys() {
  return running;
}

export function startTurn(
  { key, turnId, agent, prompt, request = null, queueId = null, principalId = null, principalGeneration = null, adoptedDesktop = null, channel = null },
  { dir = BATON_DIR, now = Date.now(), beforePublish = null } = {},
) {
  const repos = getStoreRepos(dir);
  const turn = repos.turns.insert({
    key,
    turnId,
    agent,
    prompt,
    request,
    queueId,
    principalId: principalId ?? 'owner',
    principalGeneration,
    channel,
    ownerId: adoptedDesktop ? adoptedDesktop.ownerId : currentInstanceId(),
    canStop: adoptedDesktop ? false : true,
    subState: adoptedDesktop ? 'adopted' : 'owned',
    ...(adoptedDesktop?.monitor ? { monitor: adoptedDesktop.monitor } : {}),
  }, { now });
  if (beforePublish) {
    try {
      beforePublish();
    } catch (error) {
      // Atomically roll back both the inserted turn and its receipt row if legacy beforePublish fails
      runTransaction(repos.db, (tx) => {
        tx.prepare('DELETE FROM turns WHERE id = ?').run(turnId);
        tx.prepare("DELETE FROM receipts WHERE kind = 'turn' AND ref_id = ?").run(turnId);
      });
      throw error;
    }
  }
  running.add(key);
  emitTurn(key, 'turn_start', turn);
  return turn;
}

export function updateTurnControl(key, turnId, fields, { dir = BATON_DIR } = {}) {
  const updated = getStoreRepos(dir).turns.updateControl(key, turnId, fields);
  if (!updated || updated.status !== 'running') return updated;
  emitTurn(key, 'turn_control', updated);
  return updated;
}

export function endTurn(
  { key, turnId, status, error, tokens, eventCount, derived = false },
  { dir = BATON_DIR, now = Date.now(), keep = MAX_TURNS_PER_SESSION } = {},
) {
  const repos = getStoreRepos(dir);
  const prev = repos.turns.get(key, turnId);
  if (prev && TERMINAL_OUTCOMES.has(prev.status)) return prev;
  const outcome = prev?.stopReason ? 'aborted' : classifyOutcome({ status, eventCount });
  const explain = outcome === 'anomaly'
    ? `本轮有 ${tokenTotal(tokens)} 个 token 产出但没有产生任何消息事件。`
      + '通常意味着 agent 被中途杀掉、输出 schema 变了，或写入 transcript 失败。'
      + '检查 docs/ops/agent-protocol.md 与该会话 transcript 的尾部。'
    : (prev?.stopReason ?? error ?? null);
  const { turn, alreadyEnded, hasRunning } = repos.turns.end(
    { key, turnId, outcome, error: explain, tokens, eventCount, derived },
    { now, keep },
  );
  if (alreadyEnded) return turn;
  if (!hasRunning) running.delete(key);
  emitTurn(key, 'turn_end', turn);
  return turn;
}

export function listTurns(key, { dir = BATON_DIR } = {}) {
  return getStoreRepos(dir).turns.list(key);
}

export function latestTurn(key, { dir = BATON_DIR } = {}) {
  return getStoreRepos(dir).turns.latest(key);
}

const INTERRUPTED = '这一轮还没跑完，Baton 守护进程就退出了（重启、崩溃或关机）。';

export function ownedProcessAlive(pid, turn, { platform = process.platform, probe = process.kill.bind(process), birthOf = processBirth } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const exists = (target) => {
    try { probe(target, 0); return true; } catch (err) { return err.code === 'EPERM'; }
  };
  if (exists(pid)) {
    if (!turn?.childStarted) return true;
    const birth = birthOf(pid);
    return !birth || birth === turn.childStarted;
  }
  return platform !== 'win32' && turn?.childGroup === pid && exists(-pid);
}

export function recoverTurn(turn, { dir = BATON_DIR, now = Date.now(), alive = ownedProcessAlive, inspectMonitor = (_turn) => null } = {}) {
  if (turn.ownerId && turn.ownerId === currentInstanceId()) return null;
  const observed = turn.canStop === false ? inspectMonitor(turn) : null;
  if (turn.canStop === false ? !observed : turn.childPid && alive(turn.childPid, turn)) {
    running.add(turn.key);
    return null;
  }
  return endTurn({
    key: turn.key,
    turnId: turn.turnId,
    status: 'failed',
    error: INTERRUPTED,
    tokens: turn.tokens,
    eventCount: turn.eventCount,
    ...observed,
  }, { dir, now });
}

const DETACHED_NOTE = '守护进程重启期间子进程已在后台产出回复（无法确认是否完整结束，请核对最新消息）。';

/**
 * Evidence-based async turn recovery using `AgentAdapter.runner.recover()` (§5.3).
 * Used by daemon startup & recovery polling when a non-monitored child is no longer alive.
 */
export async function recoverTurnWithAdapter(turn, {
  repo = null,
  dir = BATON_DIR,
  now = Date.now(),
  alive = ownedProcessAlive,
  inspectMonitor = (_turn) => null,
} = {}) {
  if (turn.ownerId && turn.ownerId === currentInstanceId()) return null;
  const observed = turn.canStop === false ? inspectMonitor(turn) : null;
  if (turn.canStop === false ? !observed : turn.childPid && alive(turn.childPid, turn)) {
    running.add(turn.key);
    return null;
  }
  if (observed) {
    return endTurn({
      key: turn.key,
      turnId: turn.turnId,
      status: 'failed',
      error: INTERRUPTED,
      tokens: turn.tokens,
      eventCount: turn.eventCount,
      ...observed,
    }, { dir, now });
  }
  let adapter = turn.agent ? getAdapter(turn.agent) : null;
  if (turn.agent && !adapter) {
    try {
      await import('../adapters/index.js');
      adapter = getAdapter(turn.agent);
    } catch {
      adapter = null;
    }
  }
  const member = repo?.getSession?.(turn.key) ?? null;
  if (adapter?.runner?.recover) {
    try {
      const verdict = await adapter.runner.recover({
        ...turn,
        file: member?.file ?? null,
        providerId: member?.providerId ?? null,
      });
      const outcome = verdict?.outcome ?? 'interrupted';
      const error = outcome === 'ok' ? null : (outcome === 'detached' ? DETACHED_NOTE : INTERRUPTED);
      return endTurn({
        key: turn.key,
        turnId: turn.turnId,
        status: outcome,
        derived: Boolean(verdict?.derived),
        error,
        tokens: verdict?.tokens ?? turn.tokens,
        eventCount: verdict?.eventCount ?? turn.eventCount,
      }, { dir, now });
    } catch {
      // Fall back to interrupted if transcript inspection fails transiently
    }
  }
  return endTurn({
    key: turn.key,
    turnId: turn.turnId,
    status: 'interrupted',
    derived: true,
    error: INTERRUPTED,
    tokens: turn.tokens,
    eventCount: turn.eventCount,
  }, { dir, now });
}

export async function reconcileRunningWithAdapters({
  repo = null,
  dir = BATON_DIR,
  key: onlyKey = null,
  now = Date.now(),
  alive = ownedProcessAlive,
  inspectMonitor = (_turn) => null,
  onRetained = (_turn) => {},
  onScanError = (_key) => {},
} = {}) {
  let records;
  try {
    records = getStoreRepos(dir).turns.listRunning(onlyKey);
  } catch {
    onScanError(onlyKey);
    return [];
  }
  const fixed = [];
  for (const t of records) {
    let ended = null;
    try {
      ended = await recoverTurnWithAdapter(t, { repo, dir, now, alive, inspectMonitor });
    } catch {
      running.add(t.key);
    }
    if (ended) fixed.push(ended);
    else onRetained(t);
  }
  return fixed;
}

export function reconcileRunning({ dir = BATON_DIR, key: onlyKey = null, now = Date.now(), alive = ownedProcessAlive,
  inspectMonitor = (_turn) => null, onRetained = (_turn) => {}, onScanError = (_key) => {} } = {}) {
  let records;
  try {
    records = getStoreRepos(dir).turns.listRunning(onlyKey);
  } catch {
    onScanError(onlyKey);
    return [];
  }
  const fixed = [];
  for (const t of records) {
    let ended;
    try {
      ended = recoverTurn(t, { dir, now, alive, inspectMonitor });
    } catch {
      running.add(t.key);
    }
    if (ended) fixed.push(ended);
    else onRetained(t);
  }
  return fixed;
}
