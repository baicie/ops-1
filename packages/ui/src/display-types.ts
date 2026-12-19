/**
 * Pure display vocabulary shared by the design system and any renderer.
 *
 * These are the names of *display states*, not wire codes: `apps/ops-web/src/observability-model.ts`
 * maps an entity's observation state onto `IndicatorState` without importing a React module, so
 * the same pure model can drive the Zeus candidate (ADR-038) and the React pages.
 *
 * This module is the ONE definition: `status-tone.ts` imports/re-exports `StatusState` and
 * `status-indicator.tsx` imports/re-exports `IndicatorState`, so the pure table and the React
 * chip cannot drift from the candidate's state names.
 */
export type StatusState =
  | 'ready'
  | 'running'
  | 'attention'
  | 'degraded'
  | 'stopped'
  | 'unreachable'
  | 'error'
  | 'unknown'
  | 'notConfigured';

export type IndicatorState =
  | StatusState
  | 'stale'
  | 'revoked'
  | 'noData'
  | 'partial'
  | 'loading'
  | 'forbidden'
  | 'conflict'
  | 'info';
