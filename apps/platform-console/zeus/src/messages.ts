import { createSignal } from '@zeus-js/zeus';
import {
  applyDocumentLocale, persistLocale, resolveInitialLocale, translate,
  type Locale, type MessageKey, type TranslateParams,
} from '@opsweave/platform-client/core/messages';

export const [locale, setLocale] = createSignal<Locale>(resolveInitialLocale());
export function t(key: MessageKey, params?: TranslateParams) {
  return translate(locale(), key, params);
}

export function updateLocale(next: Locale, persist = true) {
  if (persist) persistLocale(next);
  applyDocumentLocale(next);
  setLocale(next);
  document.title = [t('surface.admin.name'), t('app.brand')].join(' · ');
}

function initialTheme() {
  try {
    const value = localStorage.getItem('opsweave-theme');
    if (value === 'dark' || value === 'light') return value;
  } catch { /* Storage is optional. */ }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export const [theme, setTheme] = createSignal<'dark' | 'light'>(initialTheme());
export function toggleTheme() {
  setTheme(theme() === 'light' ? 'dark' : 'light');
  document.documentElement.dataset.theme = theme();
  try { localStorage.setItem('opsweave-theme', theme()); } catch { /* Keep this tab usable. */ }
}
