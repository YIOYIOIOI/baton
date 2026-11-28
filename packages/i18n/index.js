import { EN } from './en.js';
import { ZH } from './zh-CN.js';

export const SHARED_EN = EN;
export const SHARED_ZH = ZH;

export function detectSystemLocale() {
  try {
    const nav = globalThis.navigator;
    if (nav && typeof nav.language === 'string' && nav.language) return nav.language;
  } catch {
    // ignore
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale ?? null;
  } catch {
    return null;
  }
}

export function resolveLocale(pref = 'auto', systemLang) {
  if (pref === 'en' || pref === 'zh') return pref;
  const raw = systemLang !== undefined ? systemLang : detectSystemLocale();
  if (!raw || !String(raw).trim()) return 'zh';
  return /^zh\b/i.test(String(raw)) || String(raw).toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

export function formatMessage(template, vars) {
  if (!vars) return template;
  return String(template).replace(/\{(\w+)\}/g, (match, k) => (Object.hasOwn(vars, k) ? String(vars[k]) : match));
}

export function translate(locale, key, vars, tables = { en: EN, zh: ZH }) {
  const dict = locale === 'en' ? tables.en : tables.zh;
  const raw = (dict && Object.hasOwn(dict, key) ? dict[key] : undefined)
    ?? (tables.en && Object.hasOwn(tables.en, key) ? tables.en[key] : undefined)
    ?? key;
  return formatMessage(raw, vars);
}

export function createTranslator(extraEn = {}, extraZh = {}) {
  const tables = {
    en: { ...EN, ...extraEn },
    zh: { ...ZH, ...extraZh },
  };
  return {
    tables,
    t(locale, key, vars) {
      return translate(locale, key, vars, tables);
    },
  };
}
