import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { setActiveLocale } from '../format';
import {
  applyDocumentLocale,
  formatUtcDateTime,
  persistLocale,
  resolveInitialLocale,
  translate,
  type Locale,
  type MessageKey,
  type TranslateParams,
} from '../core/messages';

export {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  applyDocumentLocale,
  formatUtcDateTime,
  isLocale,
  persistLocale,
  readStoredLocale,
  resolveInitialLocale,
  translate,
} from '../core/messages';
export type { Locale, MessageKey, TranslateParams } from '../core/messages';

type I18nContextValue = {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: (key: MessageKey, params?: TranslateParams) => string;
  formatDateTime: (value: string | number | Date) => string;
};

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocale] = useState<Locale>(resolveInitialLocale);

  useEffect(() => {
    applyDocumentLocale(locale);
    // Date formatting lives outside React (format.ts); one call keeps it on the same locale
    // as the copy around it instead of the browser's default.
    setActiveLocale(locale);
    persistLocale(locale);
  }, [locale]);

  const value = useMemo<I18nContextValue>(() => ({
    locale,
    setLocale,
    t: (key, params) => translate(locale, key, params),
    formatDateTime: (target) => formatUtcDateTime(locale, target),
  }), [locale]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext);
  if (!context) throw new Error('useI18n must be used inside <I18nProvider>');
  return context;
}

/** Convenience hook for components that only translate. */
export function useT(): I18nContextValue['t'] {
  return useI18n().t;
}
