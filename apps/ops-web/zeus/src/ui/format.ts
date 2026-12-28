import { formatUtcDateTime, type MessageKey } from '@opsweave/platform-client/core/messages';
import { formatBytes as sharedFormatBytes } from '@opsweave/platform-client/format';
import { locale, t } from '../i18n';
import type { ReadFailure } from '../resources/read-port';

const percentages = new Map<ReturnType<typeof locale>, Intl.NumberFormat>();

/** A ratio as a localized percentage (Intl, so zh-CN does not read an English unit). */
export function percent(value: number): string {
  const language = locale();
  let formatter = percentages.get(language);
  if (!formatter) {
    formatter = new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: 0 });
    percentages.set(language, formatter);
  }
  return formatter.format(value);
}

export function formatBytes(value?: number | null): string | null {
  return sharedFormatBytes(value);
}

/** The catalog key for a read failure; the server sentence is never shown. */
export function failureKey(failure: ReadFailure): MessageKey {
  if (failure.kind === 'timeout') return 'web.error.timeout';
  if (failure.kind === 'offline') return 'ui.error.unreachable';
  if (failure.kind === 'invalid') return 'web.error.invalid';
  if (failure.kind !== 'http') return 'ui.error.rejected';
  const { status, code } = failure;
  if (code === 'TRY_LATER') return 'web.error.tryLater';
  if (status === 401) return 'ui.error.sessionExpired';
  if (status === 403) return 'web.error.forbidden';
  if (status === 404) return 'ui.error.missing';
  if (status === 409) return 'ui.error.conflict';
  if (status === 429) return 'ui.error.rateLimited';
  if (status >= 500) return 'ui.error.serverFault';
  return 'ui.error.rejected';
}

/** Localized reason a read failed; reads `locale()` so the binding is reactive. */
export function failureText(failure: ReadFailure): string {
  return t(failureKey(failure));
}

/** UTC wall time for a sample timestamp (the catalog's own UTC rendering). */
export function utcTime(value: string | number | Date): string {
  return formatUtcDateTime(locale(), value);
}

/** A compact age from the shared catalog ladder; reads `locale()` so it stays reactive. */
export function age(value?: string | null, nowMs: number = Date.now()): string {
  if (!value) return t('time.never');
  const at = Date.parse(value);
  if (Number.isNaN(at)) return t('time.never');
  const seconds = Math.max(0, Math.round((nowMs - at) / 1000));
  if (seconds < 45) return t('time.justNow');
  if (seconds < 3600) return t('time.minutesAgo', { count: Math.round(seconds / 60) });
  if (seconds < 86_400) return t('time.hoursAgo', { count: Math.round(seconds / 3600) });
  return t('time.daysAgo', { count: Math.round(seconds / 86_400) });
}
