import { createSignal } from '@zeus-js/zeus';
import {
  applyDocumentLocale,
  persistLocale,
  resolveInitialLocale,
  translate,
  type Locale,
  type MessageKey,
  type TranslateParams,
} from '@opsweave/platform-client/core/messages';
import { setActiveLocale } from '@opsweave/platform-client/format';

/**
 * Candidate copy comes only from the shared catalog (`core/messages`), never from
 * a literal in this tree. `locale()` is a signal so every `t(...)` read inside a
 * JSX binding re-renders when the language changes; the preference key is the
 * product's `opsweave-locale`.
 */
const [locale, setLocaleSignal] = createSignal<Locale>(resolveInitialLocale());

export { locale };

/** Apply the stored preference to `<html lang>` before the first paint. */
export function applyInitialLocale(): void {
  applyDocumentLocale(locale());
  setActiveLocale(locale());
}

export function setLocale(next: Locale): void {
  if (next === locale()) return;
  persistLocale(next);
  applyDocumentLocale(next);
  setActiveLocale(next);
  setLocaleSignal(next);
}

export function t(key: MessageKey, params?: TranslateParams): string {
  return translate(locale(), key, params);
}
