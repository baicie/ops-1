import { afterEach, describe, expect, it } from 'vitest';
import en from '@opsweave/platform-client/i18n/catalogs/en.json';
import zhCN from '@opsweave/platform-client/i18n/catalogs/zh-CN.json';
import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  SUPPORTED_LOCALES,
  applyDocumentLocale,
  formatUtcDateTime,
  persistLocale,
  readStoredLocale,
  resolveInitialLocale,
  translate,
  type MessageKey,
} from '@opsweave/platform-client/core/messages';

describe('Z08 pure message catalogs', () => {
  it('ships the same key set in en and zh-CN with no empty message', () => {
    const enKeys = Object.keys(en).sort();
    const zhKeys = Object.keys(zhCN).sort();
    expect(zhKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThan(2000);
    for (const key of enKeys) {
      expect(typeof (en as Record<string, string>)[key], key).toBe('string');
      expect((en as Record<string, string>)[key].length, key).toBeGreaterThan(0);
      expect(typeof (zhCN as Record<string, string>)[key], key).toBe('string');
      expect((zhCN as Record<string, string>)[key].length, key).toBeGreaterThan(0);
    }
    expect(SUPPORTED_LOCALES).toEqual(['en', 'zh-CN']);
    expect(DEFAULT_LOCALE).toBe('zh-CN');
  });

  it('interpolates named placeholders in both locales', () => {
    expect(translate('en', 'api.requestFailed', { status: 503 })).toBe('Request failed (503)');
    expect(translate('zh-CN', 'api.requestFailed', { status: 503 })).toBe('请求失败（503）');
    expect(translate('en', 'access.action.menu', { name: 'Ops' })).toBe('Actions for Ops');
    expect(translate('zh-CN', 'access.action.menu', { name: 'Ops' })).toBe('Ops 的操作');
    expect(translate('en', 'access.toast.userCreated.detail', { email: 'a@example.invalid', role: 'viewer' }))
      .toBe('a@example.invalid can now sign in as viewer');
    expect(translate('zh-CN', 'access.toast.userCreated.detail', { email: 'a@example.invalid', role: 'viewer' }))
      .toBe('a@example.invalid 现在可以以 viewer 身份登录');
  });

  it('keeps an unfilled placeholder and falls back to the key when the catalog lacks it', () => {
    expect(translate('en', 'api.requestFailed')).toBe('Request failed ({status})');
    expect(translate('zh-CN', 'api.requestFailed')).toBe('请求失败（{status}）');
    expect(translate('en', 'api.requestFailed', { other: 'x' })).toBe('Request failed ({status})');
    expect(translate('en', 'not.a.real.key' as MessageKey)).toBe('not.a.real.key');
  });

  it('formats UTC timestamps identically in both locales via Intl', () => {
    for (const locale of ['en', 'zh-CN'] as const) {
      expect(formatUtcDateTime(locale, '2026-12-17T21:59:55Z')).toBe('2026-12-17 21:59 UTC');
      expect(formatUtcDateTime(locale, new Date('2026-01-02T03:04:05Z'))).toBe('2026-01-02 03:04 UTC');
      expect(formatUtcDateTime(locale, Date.UTC(2026, 11, 17, 21, 59))).toBe('2026-12-17 21:59 UTC');
      expect(formatUtcDateTime(locale, 'not-a-date')).toBe('not-a-date');
    }
  });

  it('reads and writes the shared opsweave-locale preference', () => {
    const previous = (globalThis as unknown as { window?: unknown }).window;
    const values = new Map<string, string>();
    (globalThis as unknown as { window?: unknown }).window = {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => { values.set(key, value); },
      },
    };
    try {
      expect(LOCALE_STORAGE_KEY).toBe('opsweave-locale');
      expect(resolveInitialLocale()).toBe('zh-CN');
      values.set('opsweave-locale', 'en');
      expect(readStoredLocale()).toBe('en');
      expect(resolveInitialLocale()).toBe('en');
      values.set('opsweave-locale', 'fr');
      expect(resolveInitialLocale()).toBe('zh-CN');
      persistLocale('en');
      expect(values.get('opsweave-locale')).toBe('en');
      persistLocale('zh-CN');
      expect(values.get('opsweave-locale')).toBe('zh-CN');
    } finally {
      (globalThis as unknown as { window?: unknown }).window = previous;
    }
  });

  it('tolerates unavailable storage and updates the document language when present', () => {
    const previousWindow = (globalThis as unknown as { window?: unknown }).window;
    const previousDocument = (globalThis as unknown as { document?: unknown }).document;
    (globalThis as unknown as { window?: unknown }).window = {
      localStorage: {
        getItem: () => { throw new Error('blocked'); },
        setItem: () => { throw new Error('blocked'); },
      },
    };
    (globalThis as unknown as { document?: unknown }).document = { documentElement: { lang: '' } };
    try {
      expect(resolveInitialLocale()).toBe('zh-CN');
      expect(() => persistLocale('en')).not.toThrow();
      applyDocumentLocale('zh-CN');
      expect((globalThis as unknown as { document: { documentElement: { lang: string } } }).document.documentElement.lang).toBe('zh-CN');
      applyDocumentLocale('en');
      expect((globalThis as unknown as { document: { documentElement: { lang: string } } }).document.documentElement.lang).toBe('en');
    } finally {
      (globalThis as unknown as { window?: unknown }).window = previousWindow;
      (globalThis as unknown as { document?: unknown }).document = previousDocument;
    }
    (globalThis as unknown as { window?: unknown }).window = undefined;
    expect(resolveInitialLocale()).toBe('zh-CN');
    expect(() => persistLocale('en')).not.toThrow();
  });
});
