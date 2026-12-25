import { IntlMessageFormat } from 'intl-messageformat';
import en from './locales/en.json';

/**
 * All interface text goes through translation files (IMPLEMENTATION_PLAN §5).
 * English only at launch; adding a locale means adding a JSON file.
 * Messages use ICU syntax (plurals, selects, numbers).
 */
export const DEFAULT_LOCALE = 'en';
export type MessageKey = keyof typeof en;
export type Catalogue = Record<MessageKey, string>;

const catalogues: Record<string, Partial<Catalogue>> = { en };
const cache = new Map<string, IntlMessageFormat>();

export function availableLocales(): string[] {
  return Object.keys(catalogues);
}

export function t(
  key: MessageKey,
  values?: Record<string, string | number>,
  locale: string = DEFAULT_LOCALE,
): string {
  const lang = catalogues[locale] ? locale : DEFAULT_LOCALE;
  const message = catalogues[lang]?.[key] ?? en[key];
  const cacheKey = `${lang}:${key}`;
  let fmt = cache.get(cacheKey);
  if (!fmt) {
    fmt = new IntlMessageFormat(message, lang);
    cache.set(cacheKey, fmt);
  }
  return String(fmt.format(values));
}
