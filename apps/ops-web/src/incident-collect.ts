const STALE_AFTER_MS = 15 * 60 * 1000;

export type CollectSourceStatus = 'idle' | 'loading' | 'ready' | 'empty' | 'forbidden' | 'unavailable';

export interface CollectSource {
  sourceId: string;
  workspaceId: string;
  name: string;
  endpoint: string;
  status: string;
  lastProbe?: { outcome: string; observedAt: string };
  budget?: Record<string, number>;
}

export interface CollectHost {
  hostId: string;
  name: string;
  available: 'AVAILABLE' | 'UNAVAILABLE' | 'UNKNOWN';
}

export interface CollectItem {
  itemId: string;
  key: string;
  name?: string;
  unit?: string | null;
  valueType: 'FLOAT' | 'INTEGER' | 'TEXT' | 'UNSUPPORTED';
}

export interface CollectSeries {
  itemId: string;
  outcome: string;
  samples: { occurredAt: string; value: number | null; absenceReason?: string | null }[];
}

export interface CollectSnapshot {
  maxBytes: number;
  originalBytes: number;
  truncated: boolean;
  reason: string;
  requestedSamples: number;
  returnedSamples: number;
  droppedSeries: number;
}

export interface CollectionResult {
  collectionId: string;
  sourceId: string;
  outcome: 'OK' | 'EMPTY' | 'NO_DATA' | 'PARTIAL' | 'UNKNOWN' | 'UNAVAILABLE' | 'TIMEOUT';
  requestedItems: number;
  answeredItems: number;
  clamped: string[];
  series: CollectSeries[];
  observedAt: string;
  errorCode?: string | null;
  contentRef: string;
  snapshot?: CollectSnapshot;
}

export type CollectState =
  | 'initial'
  | 'loading'
  | 'ready'
  | 'noSources'
  | 'empty'
  | 'noData'
  | 'partial'
  | 'timeout'
  | 'unavailable'
  | 'unknown'
  | 'forbidden'
  | 'stale'
  | 'submitPending'
  | 'submitConflict'
  | 'saved'
  | 'cancelled';

export interface CollectStateInput {
  sourceStatus: CollectSourceStatus;
  collection: CollectionResult | null;
  submit: 'idle' | 'pending' | 'conflict' | 'saved';
  cancelled: boolean;
  now: number;
}

export function isStale(observedAt: string, now: number): boolean {
  const at = Date.parse(observedAt);
  return Number.isFinite(at) && now - at > STALE_AFTER_MS;
}

/** One derivation, used by both the renderer and the tests. */
export function collectState(input: CollectStateInput): CollectState {
  if (input.cancelled) return 'cancelled';
  if (input.submit === 'saved') return 'saved';
  if (input.submit === 'conflict') return 'submitConflict';
  if (input.submit === 'pending') return 'submitPending';
  if (input.sourceStatus === 'forbidden') return 'forbidden';
  if (input.sourceStatus === 'loading') return 'loading';
  if (input.sourceStatus === 'unavailable') return 'unavailable';
  if (input.sourceStatus === 'empty') return 'noSources';
  if (input.collection) {
    if (input.collection.outcome === 'UNAVAILABLE') return 'unavailable';
    if (input.collection.outcome === 'TIMEOUT') return 'timeout';
    if (input.collection.outcome === 'UNKNOWN') return 'unknown';
    if (input.collection.outcome === 'NO_DATA') return 'noData';
    if (input.collection.outcome === 'EMPTY') return 'empty';
    if (input.collection.outcome === 'PARTIAL') return 'partial';
    if (isStale(input.collection.observedAt, input.now)) return 'stale';
    return 'ready';
  }
  return 'initial';
}

/** A collection that produced an observation may be filed; one that produced no
 *  answer (timeout, unavailable, unknown) may not be dressed as evidence. */
export function canSave(collection: CollectionResult | null): boolean {
  return Boolean(
    collection &&
      ['OK', 'EMPTY', 'NO_DATA', 'PARTIAL'].includes(collection.outcome),
  );
}


/** Wire outcomes rendered as catalog copy; never as raw enum text (docs/standards/06-ui-ux.md). */
export type OutcomeKey =
  | 'incidents.collect.outcome.ok'
  | 'incidents.collect.outcome.empty'
  | 'incidents.collect.outcome.noData'
  | 'incidents.collect.outcome.partial'
  | 'incidents.collect.outcome.unknown'
  | 'incidents.collect.outcome.unavailable'
  | 'incidents.collect.outcome.timeout';

export function outcomeKey(outcome: string): OutcomeKey {
  switch (outcome) {
    case 'OK': return 'incidents.collect.outcome.ok';
    case 'EMPTY': return 'incidents.collect.outcome.empty';
    case 'NO_DATA': return 'incidents.collect.outcome.noData';
    case 'PARTIAL': return 'incidents.collect.outcome.partial';
    case 'UNKNOWN': return 'incidents.collect.outcome.unknown';
    case 'UNAVAILABLE': return 'incidents.collect.outcome.unavailable';
    case 'TIMEOUT': return 'incidents.collect.outcome.timeout';
    default: return 'incidents.collect.outcome.unknown';
  }
}

export type AvailabilityKey =
  | 'incidents.collect.availability.available'
  | 'incidents.collect.availability.unavailable'
  | 'incidents.collect.availability.unknown';

export function availabilityKey(availability: string): AvailabilityKey {
  switch (availability) {
    case 'AVAILABLE': return 'incidents.collect.availability.available';
    case 'UNAVAILABLE': return 'incidents.collect.availability.unavailable';
    default: return 'incidents.collect.availability.unknown';
  }
}
