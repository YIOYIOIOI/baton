import fs from 'node:fs';
import path from 'node:path';
import { BATON_DIR } from '../config.js';
import { assertModel, isEffort } from '../agent/args.js';
import { getStoreRepos } from '../infra/store/repos.js';

function safeSavedModel(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    return assertModel(raw);
  } catch {
    return null;
  }
}

/** 读取某会话完整的偏好记录（含是否显式覆盖为默认）。 */
export function getSessionPref(key, { dir = BATON_DIR } = {}) {
  const v = getStoreRepos(dir).prefs.get(key);
  const model = safeSavedModel(v?.model);
  const effort = isEffort(v?.effort) ? v.effort : null;
  const rawInvalidModel = Boolean(v?.model) && !model;
  const rawInvalidEffort = Boolean(v?.effort) && !effort;
  return {
    model,
    effort,
    modelExplicit: !rawInvalidModel && Boolean(v?.modelExplicit || model),
    effortExplicit: !rawInvalidEffort && Boolean(v?.effortExplicit || effort),
  };
}

/** 这个会话选的模型；没选过返回 null（保持原值，由调用方 assertModel / launchLocalTerminal 显式拒绝损坏模型名）。 */
export function getModel(key, { dir = BATON_DIR } = {}) {
  const v = getStoreRepos(dir).prefs.get(key);
  return typeof v?.model === 'string' && v.model ? v.model : null;
}

/** 传 null / '' 表示「清掉选择，回到 agent 默认」。explicit=true 记录用户主动切回默认。 */
export function setModel(key, model, { dir = BATON_DIR, now = Date.now(), explicit = false } = {}) {
  const clean = model || null;
  getStoreRepos(dir).prefs.patch(key, { model: clean, modelExplicit: Boolean(clean || explicit) }, { now });
  return clean;
}

/** 这个会话选的思考强度；没选过返回 null。 */
export function getEffort(key, { dir = BATON_DIR } = {}) {
  const v = getStoreRepos(dir).prefs.get(key);
  return isEffort(v?.effort) ? v.effort : null;
}

export function setEffort(key, effort, { dir = BATON_DIR, now = Date.now(), explicit = false } = {}) {
  const clean = effort || null;
  getStoreRepos(dir).prefs.patch(key, { effort: clean, effortExplicit: Boolean(clean || explicit) }, { now });
  return clean;
}

/** 读取 Baton 本地的会话归档覆写表（sessionKey -> boolean）。 */
export function getArchiveMap({ dir = BATON_DIR } = {}) {
  try {
    return getStoreRepos(dir).archives.all();
  } catch {
    return new Map();
  }
}

/** 设置某会话在 Baton 内的归档状态。 */
export function setArchiveOverride(key, archived, { dir = BATON_DIR, now = Date.now() } = {}) {
  return getStoreRepos(dir).archives.set(key, Boolean(archived), { now });
}

export function allModels({ dir = BATON_DIR } = {}) {
  const out = {};
  for (const row of getStoreRepos(dir).prefs.all()) {
    if (row.model) out[row.key] = row.model;
  }
  return out;
}

/** @param {{ repo: { getSession(key: string): unknown }, dir?: string }} opts */
export function reconcilePrefs({ repo, dir = BATON_DIR }) {
  const repos = getStoreRepos(dir);
  const dropped = [];
  for (const row of repos.prefs.all()) {
    if (!repo.getSession(row.key)) {
      repos.prefs.delete(row.key);
      dropped.push(row.key);
    }
  }
  return dropped;
}

// ── 整台电脑的默认强度（仍在人可手改的 config.json 里，见 §8.1 / §12.3）──

function readConfig(dir) {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    return o && typeof o === 'object' ? o : {};
  } catch {
    return {};
  }
}

export function getDefaultEffort(agent, { dir = BATON_DIR } = {}) {
  const v = readConfig(dir).defaultEffort?.[agent];
  return isEffort(v) ? v : null;
}

export function setDefaultEffort(agent, effort, { dir = BATON_DIR } = {}) {
  if (effort !== null && !isEffort(effort)) {
    throw new Error(`未知的思考强度：${JSON.stringify(effort)}（agent=${agent}）`);
  }
  const current = readConfig(dir);
  const next = { ...current.defaultEffort, [agent]: effort };
  if (!effort) delete next[agent];
  const out = { ...current, defaultEffort: next };
  if (!Object.keys(next).length) delete out.defaultEffort;
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'config.json');
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(out, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return effort;
}

export function effectiveEffort({ model, effort, fallback }) {
  if (effort) return effort;
  return model ? null : (fallback ?? null);
}
