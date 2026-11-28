export type Locale = 'en' | 'zh';
export type LocalePref = 'auto' | Locale;

export declare const SHARED_EN: Record<string, string>;
export declare const SHARED_ZH: Record<string, string>;

export declare function detectSystemLocale(): string | null;
export declare function resolveLocale(pref?: LocalePref, systemLang?: string | null): Locale;
export declare function formatMessage(template: string, vars?: Record<string, string | number>): string;
export declare function translate(
  locale: Locale,
  key: string,
  vars?: Record<string, string | number>,
  tables?: { en: Record<string, string>; zh: Record<string, string> },
): string;

export declare function createTranslator<T extends Record<string, string>>(
  extraEn: T,
  extraZh: Record<keyof T, string>,
): {
  tables: { en: Record<string, string>; zh: Record<string, string> };
  t(locale: Locale, key: keyof T | string, vars?: Record<string, string | number>): string;
};
