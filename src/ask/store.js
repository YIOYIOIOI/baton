import crypto from 'node:crypto';
import { BATON_DIR } from '../config.js';
import { emitTurn } from '../runtime/bus.js';
import { getStoreRepos } from '../infra/store/repos.js';
import { ASK_TIMEOUT_MS, ASK_TIMEOUT_TEXT, ASK_CANCELLED_TEXT, formatAnswer } from './protocol.js';

/** key -> { ask, settle, timer } */
const pending = new Map();
/** 一次性令牌 -> { key, turnId }。只活在内存里：它的寿命就是这一轮进程的寿命。 */
const tokens = new Map();

export function mintAskToken({ key, turnId }) {
  const token = crypto.randomBytes(24).toString('hex');
  tokens.set(token, { key, turnId });
  return token;
}

export function resolveAskToken(token) {
  return (typeof token === 'string' && tokens.get(token)) || null;
}

export function revokeAskToken(token) {
  tokens.delete(token);
}

export function openAsk({
  key, turnId, question, options, multiSelect, header,
}, { dir = BATON_DIR, timeoutMs = ASK_TIMEOUT_MS } = {}) {
  cancelAsk(key, ASK_CANCELLED_TEXT, { dir });

  const ask = {
    askId: crypto.randomUUID(),
    key,
    turnId,
    question,
    options,
    multiSelect: multiSelect === true,
    header: header ?? null,
    openedAt: Date.now(),
    expiresAt: Date.now() + timeoutMs,
  };

  let settle;
  const promise = new Promise((resolve) => { settle = resolve; });

  const timer = setTimeout(() => {
    finish(key, ASK_TIMEOUT_TEXT, { dir, reason: 'timeout' });
  }, timeoutMs);
  timer.unref?.();

  pending.set(key, { ask, settle, timer });
  try {
    getStoreRepos(dir).asks.open(ask);
  } catch {
    // 落库失败不阻塞内存中的提问
  }
  emitTurn(key, 'ask', ask);
  return { ask, promise };
}

function finish(key, textForAgent, { dir = BATON_DIR, reason = 'answered' } = {}) {
  const entry = pending.get(key);
  if (!entry) return false;
  clearTimeout(entry.timer);
  pending.delete(key);
  try {
    getStoreRepos(dir).asks.close(entry.ask.askId, reason);
  } catch {
    // non-fatal
  }
  emitTurn(key, 'ask_end', { askId: entry.ask.askId, key, reason });
  entry.settle(textForAgent);
  return true;
}

export function answerAsk({ key, askId, picked, free }, { dir = BATON_DIR } = {}) {
  const entry = pending.get(key);
  if (!entry) return { ok: false, reason: 'no_pending' };
  if (askId && askId !== entry.ask.askId) return { ok: false, reason: 'stale' };

  const labels = new Set(entry.ask.options.map((o) => o.label));
  const chosen = (Array.isArray(picked) ? picked : []).filter((l) => labels.has(l));
  const written = typeof free === 'string' && free.trim() ? free.trim() : null;
  if (!chosen.length && !written) return { ok: false, reason: 'empty_answer' };
  if (!entry.ask.multiSelect && chosen.length > 1) return { ok: false, reason: 'single_only' };

  finish(key, formatAnswer({ question: entry.ask.question, picked: chosen, free: written }), {
    dir, reason: 'answered',
  });
  return { ok: true, picked: chosen, free: written };
}

export function cancelAsk(key, textForAgent = ASK_CANCELLED_TEXT, { dir = BATON_DIR } = {}) {
  return finish(key, textForAgent, { dir, reason: 'cancelled' });
}

export function pendingAsk(key) {
  return pending.get(key)?.ask ?? null;
}

export function reconcileAsks({ dir = BATON_DIR } = {}) {
  try {
    return getStoreRepos(dir).asks.closeAllOpen();
  } catch {
    return 0;
  }
}

export function pendingCount() {
  return pending.size;
}
