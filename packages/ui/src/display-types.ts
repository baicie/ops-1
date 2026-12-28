/** Display states shared by the status map and both applications. */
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
