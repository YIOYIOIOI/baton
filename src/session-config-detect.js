import fs from 'node:fs';
import { isEffort } from './agent/args.js';
import { cachedAntigravityCatalog } from './agent/catalog.js';
import { extractSettingsModel } from './antigravity.js';
import { claudeApp } from './titles.js';

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const NOT_SELECTABLE = new Set(['<synthetic>', 'codex-auto-review', 'none', 'auto']);
const TAIL_BYTES = 512 * 1024;
const HEAD_BYTES = 256 * 1024;

function cleanModelId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\[1m\]$/i, '');
  if (!trimmed || !MODEL_RE.test(trimmed) || NOT_SELECTABLE.has(trimmed)) return null;
  return trimmed;
}

function cleanEffort(raw) {
  if (typeof raw !== 'string') return null;
  const lower = raw.trim().toLowerCase();
  return isEffort(lower) ? lower : null;
}

function readSliceLines(file, offset, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const n = fs.readSync(fd, buf, 0, length, offset);
    if (n <= 0) return [];
    let slice = buf.subarray(0, n);
    if (offset > 0) {
      const firstNl = slice.indexOf(0x0a);
      if (firstNl >= 0) slice = slice.subarray(firstNl + 1);
    }
    return slice.toString('utf8').split(/\r?\n/).filter(Boolean);
  } finally {
    fs.closeSync(fd);
  }
}

function readTailLines(file, maxBytes = TAIL_BYTES) {
  const st = fs.statSync(file);
  if (st.size <= 0) return { lines: [], size: 0, mtimeMs: st.mtimeMs };
  const start = Math.max(0, st.size - maxBytes);
  return {
    lines: readSliceLines(file, start, st.size - start),
    size: st.size,
    mtimeMs: st.mtimeMs,
  };
}

function readHeadLines(file, maxBytes = HEAD_BYTES) {
  const st = fs.statSync(file);
  if (st.size <= 0) return [];
  return readSliceLines(file, 0, Math.min(st.size, maxBytes));
}

/**
 * Parse an Antigravity `<USER_SETTINGS_CHANGE>` model display label (e.g.
 * `"Gemini 4 Neon (XHigh)"` or `"GPT-OSS 120B (Medium)"`) into `{ model, effort }`.
 *
 * @param {string | null | undefined} label
 * @param {Array<{ id: string, name?: string | null, efforts?: string[] }>} [catalogModels]
 * @returns {{ model: string | null, effort: string | null }}
 */
export function parseAntigravityModelLabel(label, catalogModels = []) {
  const text = String(label ?? '').trim();
  if (!text) return { model: null, effort: null };
  const models = Array.isArray(catalogModels) ? catalogModels : [];
  const norm = (s) => String(s ?? '').trim().toLowerCase();

  // 1. Exact match first so fixed-effort models like "GPT-OSS 120B (Medium)" keep their exact ID.
  const exact = models.find((m) => norm(m?.name) === norm(text) || norm(m?.id) === norm(text));
  if (exact?.id) {
    return { model: cleanModelId(exact.id), effort: null };
  }

  // 2. Strip trailing "(Low|Medium|High|XHigh|Max)" thought level suffix.
  const suffix = /^(.*?)\s*\((low|medium|high|xhigh|max)\)\s*$/i.exec(text);
  const baseName = suffix ? suffix[1].trim() : text;
  const parsedEffort = suffix ? cleanEffort(suffix[2]) : null;

  const byBase = models.find((m) => norm(m?.name) === norm(baseName) || norm(m?.id) === norm(baseName));
  if (byBase?.id) {
    const id = cleanModelId(byBase.id);
    const supports = Array.isArray(byBase.efforts) && byBase.efforts.length > 0;
    const eff = parsedEffort && (!supports || byBase.efforts.includes(parsedEffort)) ? parsedEffort : null;
    return { model: id, effort: eff };
  }

  // 3. Fallback when catalog is not yet loaded: slugify if clearly an Antigravity model name.
  if (models.length === 0) {
    const slug = baseName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
    return { model: cleanModelId(slug), effort: parsedEffort };
  }
  return { model: null, effort: null };
}

function detectClaude(member, { claudeAppFn = claudeApp } = {}) {
  let txModel = null;
  let txEffort = null;
  let txMtime = 0;

  if (member?.file) {
    try {
      const { lines, mtimeMs } = readTailLines(member.file);
      txMtime = mtimeMs;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i];
        if (!line.includes('"assistant"')) continue;
        let r;
        try { r = JSON.parse(line); } catch { continue; }
        if (r?.type !== 'assistant' || r?.isSidechain === true) continue;
        if (!txModel) txModel = cleanModelId(r?.message?.model);
        if (!txEffort) txEffort = cleanEffort(r?.effort ?? r?.message?.effort);
        if (txModel && txEffort) break;
      }
    } catch {
      // Unreadable or synthetic test path
    }
  }

  let regModel = null;
  let regEffort = null;
  let regMtime = 0;
  try {
    const app = claudeAppFn();
    const entry = app?.sessions?.get(member.providerId) ?? app?.lineage?.get(member.providerId);
    if (entry) {
      regModel = cleanModelId(entry.model);
      regEffort = cleanEffort(entry.effort);
      if (entry.file) {
        try { regMtime = fs.statSync(entry.file).mtimeMs; } catch { /* ignore */ }
      }
    }
  } catch {
    // Registry unavailable
  }

  // Prefer registry if it was updated at least as recently as the transcript (Desktop UI updates
  // registry immediately when user changes dropdown), otherwise prefer transcript model and use
  // registry effort as fallback since Claude transcript assistant records often omit effort.
  const preferReg = Boolean(regModel) && (!txModel || regMtime >= txMtime - 2000);
  const model = preferReg ? regModel : (txModel ?? regModel ?? null);
  const effort = (preferReg ? (regEffort ?? txEffort) : (txEffort ?? regEffort)) ?? null;
  return { model, effort };
}

function detectCodex(member) {
  if (!member?.file) return { model: null, effort: null };
  try {
    const { lines } = readTailLines(member.file);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line.includes('"turn_context"')) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (r?.type !== 'turn_context') continue;
      const p = r.payload ?? {};
      const model = cleanModelId(p.model);
      const effort = cleanEffort(p.effort ?? p.collaboration_mode?.settings?.reasoning_effort);
      if (model || effort) return { model, effort };
    }
  } catch {
    // ignore
  }
  return { model: null, effort: null };
}

function detectAntigravity(member, { agCatalogFn = cachedAntigravityCatalog } = {}) {
  if (!member?.file) return { model: null, effort: null };
  const findInLines = (lines) => {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line.includes('USER_SETTINGS_CHANGE')) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (r?.type !== 'USER_INPUT' || typeof r.content !== 'string') continue;
      const label = extractSettingsModel(r.content);
      if (label) return label;
    }
    return null;
  };
  try {
    const { lines, size } = readTailLines(member.file);
    let label = findInLines(lines);
    if (!label && size > TAIL_BYTES) {
      label = findInLines(readHeadLines(member.file));
    }
    if (!label) return { model: null, effort: null };
    const cat = typeof agCatalogFn === 'function' ? agCatalogFn() : agCatalogFn;
    return parseAntigravityModelLabel(label, cat?.models ?? []);
  } catch {
    return { model: null, effort: null };
  }
}

/**
 * Detect the model and effort actually last used in an existing agent session.
 * Bounded O(1) disk I/O (tail/head slices only). Never throws.
 *
 * @param {{ agent?: string, providerId?: string, file?: string } | null | undefined} member
 * @param {{ claudeAppFn?: typeof claudeApp, agCatalogFn?: typeof cachedAntigravityCatalog }} [opts]
 * @returns {{ model: string | null, effort: string | null }}
 */
export function detectSessionConfig(member, opts = {}) {
  if (!member || typeof member !== 'object') return { model: null, effort: null };
  if (member.agent === 'claude') return detectClaude(member, opts);
  if (member.agent === 'codex') return detectCodex(member);
  if (member.agent === 'antigravity') return detectAntigravity(member, opts);
  return { model: null, effort: null };
}
