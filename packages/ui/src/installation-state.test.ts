import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  GLYPH_BY_KIND, INDICATOR_STATE_BY_KIND, LABEL_KEY_BY_KIND, TONE_BY_KIND, deriveInstallationState,
  type InstallationKind,
} from '@opsweave/platform-client/installation-state';
import { STATUS_MAP, glyphForEntry, statusForCode, type StatusTone } from './status-tone';

describe('one vocabulary across both render paths', () => {
  it('gives the same label key whether a surface passes a kind or a wire code', () => {
    const pairs: Array<[string, Parameters<typeof deriveInstallationState>[0]]> = [
      ['ACTIVE', { state: 'ACTIVE' }],
      ['INSTALLED', { state: 'INSTALLED' }],
      ['STAGED', { state: 'STAGED' }],
      ['FAILED', { state: 'FAILED' }],
      ['DEGRADED', { state: 'DEGRADED' }],
      ['DISABLED', { state: 'DISABLED' }],
      ['UNINSTALLED', { state: 'UNINSTALLED' }],
    ];
    for (const [code, input] of pairs) {
      const viaKind = LABEL_KEY_BY_KIND[deriveInstallationState(input).kind];
      const viaCode = STATUS_MAP[code].labelKey;
      expect(viaKind, code).toBe(viaCode);
    }
  });

  it('covers every kind with a label, a tone, a glyph and an indicator state', () => {
    expectTypeOf(TONE_BY_KIND).toExtend<Record<InstallationKind, StatusTone>>();
    for (const kind of Object.keys(LABEL_KEY_BY_KIND) as (keyof typeof LABEL_KEY_BY_KIND)[]) {
      expect(LABEL_KEY_BY_KIND[kind], kind).toBeTruthy();
      expect(TONE_BY_KIND[kind], kind).toBeTruthy();
      expect(GLYPH_BY_KIND[kind], kind).toBeTruthy();
      expect(INDICATOR_STATE_BY_KIND[kind], kind).toBeTruthy();
    }
  });

  it('gives kinds that share a tone different glyphs', () => {
    type Kind = keyof typeof TONE_BY_KIND;
    const byTone = new Map<string, Kind[]>();
    for (const kind of Object.keys(TONE_BY_KIND) as (keyof typeof TONE_BY_KIND)[]) {
      const list = byTone.get(TONE_BY_KIND[kind]) ?? [];
      list.push(kind);
      byTone.set(TONE_BY_KIND[kind], list);
    }
    for (const [tone, kinds] of byTone) {
      const glyphs = kinds.map((k) => GLYPH_BY_KIND[k]);
      expect(new Set(glyphs).size, `tone ${tone} must not reuse a glyph: ${glyphs.join(',')}`).toBe(glyphs.length);
    }
  });
});

describe('accepted is not confirmed', () => {
  it('does not paint "we recorded the request" with the same green as "it happened"', () => {
    const accepted = statusForCode('ACCEPTED')!;
    const confirmed = statusForCode('CONFIRMED')!;
    expect(accepted.tone).not.toBe(confirmed.tone);
    // Same colour AND same shape is what made the two states indistinguishable on screen.
    expect(glyphForEntry(accepted)).not.toBe(glyphForEntry(confirmed));
    expect(confirmed.tone).toBe('ok');
    expect(accepted.tone).toBe('neutral');
  });
});
