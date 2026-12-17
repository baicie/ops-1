/**
 * First-paint document preferences for the Zeus candidate shell.
 *
 * Theme follows the product rule in `packages/ui/src/surface-chrome.tsx`: the
 * stored `opsweave-theme` choice wins, else the OS preference. Locale now lives
 * in `core/messages` (see `../i18n.ts`), so this module only keeps the theme
 * half and applies it before the first render.
 */
export const THEME_STORAGE_KEY = 'opsweave-theme';

export type Theme = 'light' | 'dark';

function readStoredTheme(): Theme | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return stored === 'dark' || stored === 'light' ? stored : null;
  } catch {
    return null;
  }
}

export function systemTheme(): Theme {
  try {
    return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light';
  } catch {
    return 'light';
  }
}

export function resolveInitialTheme(): Theme {
  return readStoredTheme() ?? systemTheme();
}

export function applyDocumentTheme(theme: Theme): void {
  if (typeof document !== 'undefined') document.documentElement.dataset.theme = theme;
}

/** Apply the theme before the first render, like the React entry does. */
export function applyInitialTheme(): void {
  applyDocumentTheme(resolveInitialTheme());
}
