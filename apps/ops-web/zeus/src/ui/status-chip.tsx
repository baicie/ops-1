import type { JSXValue } from '@zeus-js/zeus';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import type { IndicatorState } from '@opsweave/ui/display-types';
import { statusForCode } from '@opsweave/ui/status-tone';
import { t } from '../i18n';

/**
 * The one observational-state renderer of the candidate: text + shape + colour
 * via the shared `.status-indicator--<state>` rules. Colour never carries the
 * meaning alone, and the state is machine-readable through `data-indicator`.
 */
export const STATE_LABEL_KEYS: Record<IndicatorState, MessageKey> = {
  ready: 'state.ready',
  running: 'state.running',
  attention: 'state.attention',
  degraded: 'state.degraded',
  stopped: 'status.stopped',
  unreachable: 'state.unreachable',
  error: 'state.error',
  unknown: 'state.unknown',
  notConfigured: 'state.notConfigured',
  stale: 'state.stale',
  revoked: 'state.revoked',
  noData: 'state.noData',
  partial: 'state.partial',
  loading: 'state.loading',
  forbidden: 'state.forbidden',
  conflict: 'state.conflict',
  info: 'state.info',
};

/** One distinct glyph per state so shape (not hue alone) separates them. */
export const STATE_GLYPHS: Record<IndicatorState, string> = {
  ready: '✓',
  running: '↻',
  attention: '!',
  degraded: '▲',
  stopped: '■',
  unreachable: '✕',
  error: '✕',
  unknown: '?',
  notConfigured: '–',
  stale: '◌',
  revoked: '⊘',
  noData: '–',
  partial: '◐',
  loading: '…',
  forbidden: '⊘',
  conflict: '↔',
  info: 'i',
};

export interface StatusChipProps {
  state: IndicatorState;
  /** Protocol code shown verbatim when the shared status table does not localize it (parity with the React chip). */
  label?: string;
  testId?: string;
}

export function StatusChip(props: StatusChipProps): JSXValue {
  return (
    <span
      class={'status-indicator status-indicator--' + props.state}
      data-indicator={props.state}
      data-glyph={STATE_GLYPHS[props.state]}
      data-testid={props.testId}
    >
      <span aria-hidden="true">{STATE_GLYPHS[props.state]}</span>
      <span class="status-indicator-label">{props.label ?? t(STATE_LABEL_KEYS[props.state])}</span>
    </span>
  );
}

export interface ValueTokenProps {
  token: 'NO_DATA' | 'UNKNOWN';
  detail?: string;
  testId?: string;
}

/**
 * The two reserved absence tokens (NO_DATA / UNKNOWN): protocol vocabulary kept
 * verbatim in an aria-hidden span, with the localized meaning as its accessible name.
 */
export function ValueToken(props: ValueTokenProps): JSXValue {
  return (
    <span
      class={'value-token ' + (props.token === 'NO_DATA' ? 'value-token--no-data' : 'value-token--unknown')}
      data-value={props.token}
      title={props.detail}
      data-testid={props.testId}
    >
      <span aria-hidden="true">{props.token}</span>
      <span class="sr-only">{t(props.token === 'NO_DATA' ? 'state.noData' : 'state.unknown')}</span>
    </span>
  );
}

/** Wire code -> display state through the one shared status table (`@opsweave/ui/status-tone`). */
export function indicatorForCode(code?: string | null): IndicatorState {
  return statusForCode(code)?.state ?? 'unknown';
}
