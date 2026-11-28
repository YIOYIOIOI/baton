import { BATON_DIR } from '../config.js';
import { endTurn, listTurns } from './turns.js';
import { getStoreRepos } from '../infra/store/repos.js';

export function writeIntent({ key, type, turnId }, { dir = BATON_DIR, now = Date.now() } = {}) {
  return getStoreRepos(dir).intents.write({ key, type, turnId }, { now }).id;
}

export function pendingIntents({ dir = BATON_DIR } = {}) {
  return getStoreRepos(dir).intents.pending();
}

export function consumeIntent(intent, { dir = BATON_DIR, now = Date.now() } = {}) {
  const id = typeof intent === 'string' ? intent : intent?.id;
  if (id) getStoreRepos(dir).intents.consume(id, { now });
}

/** @param {{ dir?: string, isAlive: (turnId: string, turn?: any) => boolean, now?: number }} opts */
export function reconcileOrphans({ dir = BATON_DIR, isAlive, now = Date.now() }) {
  const fixed = [];
  for (const intent of pendingIntents({ dir })) {
    if (intent.type !== 'stop') continue;
    let turn;
    try { turn = listTurns(intent.key, { dir }).find((t) => t.turnId === intent.turnId); } catch { continue; }
    if (isAlive(intent.turnId, turn)) continue;
    if (turn && turn.status === 'running') {
      fixed.push(endTurn({
        key: intent.key,
        turnId: intent.turnId,
        status: 'aborted',
        error: '本轮被用户请求停止，且执行进程已不存在（守护进程重启或进程已退出）。',
        tokens: turn.tokens,
        eventCount: turn.eventCount,
      }, { dir, now }));
    }
    consumeIntent(intent, { dir, now });
  }
  return fixed;
}
