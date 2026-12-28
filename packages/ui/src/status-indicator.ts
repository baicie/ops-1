import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { statusForCode } from './status-tone';
import type { IndicatorState } from './display-types';

export type { IndicatorState };

const LABEL_KEYS: Record<IndicatorState, MessageKey> = {
  ready: 'state.ready',
  // In flight: admitted and being worked on, which is not the same promise as READY.
  running: 'state.running',
  degraded: 'state.degraded',
  attention: 'state.attention',
  stale: 'state.stale',
  unreachable: 'state.unreachable',
  revoked: 'state.revoked',
  // The label for a deliberately stopped process already exists in both catalogs as the
  // per-code vocabulary shared with status-tone.ts; reusing it keeps one wording for
  // STOPPED instead of a second copy that could drift.
  stopped: 'status.stopped',
  unknown: 'state.unknown',
  noData: 'state.noData',
  partial: 'state.partial',
  loading: 'state.loading',
  error: 'state.error',
  forbidden: 'state.forbidden',
  conflict: 'state.conflict',
  info: 'state.info',
  notConfigured: 'state.notConfigured',
};

/** One glyph per state, distinct within the four node states the spec singles out. */
const GLYPHS: Record<IndicatorState, string> = {
  ready: 'check',
  running: 'refresh',
  degraded: 'warning',
  attention: 'alert',
  stale: 'clock',
  unreachable: 'stop',
  revoked: 'key',
  // A square pause, not a stop sign and not a gear: parked is neither broken nor unconfigured.
  stopped: 'pause',
  // Not a clock: a clock says "we are waiting for this to finish", and UNKNOWN means we may
  // never find out. The arrow keeps it apart from every "in progress" state.
  unknown: 'rotate',
  noData: 'file',
  partial: 'filter',
  loading: 'refresh',
  error: 'warning',
  forbidden: 'access',
  conflict: 'copy',
  info: 'info',
  // An empty outline, not a sliders/equals pair: "not set up" must not read as "adjusted".
  notConfigured: 'circleDashed',
};

/**
 * Effective state of an observed row.
 *
 * Priority: revocation, then a terminal failure the source already named (UNREACHABLE), then
 * staleness, then the stored code — a node that stopped reporting must never look READY
 * (docs/09 §9.5), and a node the Kernel already calls UNREACHABLE keeps that name.
 * The code → state lookup is delegated to the single table in status-tone.ts.
 */
export function indicatorStateForCode(code?: string | null, flags?: { stale?: boolean; revoked?: boolean }): IndicatorState {
  if (flags?.revoked) return 'revoked';
  if (!code) return flags?.stale ? 'stale' : 'unknown';
  const state = statusForCode(code)?.state ?? 'unknown';
  if (state === 'unreachable') return state;
  if (flags?.stale) return 'stale';
  return state;
}

/** The glyph the chip draws for a state; exported so tests can prove the shapes stay distinct. */
export function glyphForState(state: IndicatorState): string {
  return GLYPHS[state];
}

/** The localized label a chip falls back to when the caller does not print the wire code. */
export function labelKeyForState(state: IndicatorState): MessageKey {
  return LABEL_KEYS[state];
}
