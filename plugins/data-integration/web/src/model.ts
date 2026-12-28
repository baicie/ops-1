export const ID = 'opsweave.data-integration';
export const ROOT = '/api/data-integration';
export const SOURCES = ROOT + '/sources';
export const RUNS = ROOT + '/ingestion-runs';
export const mappingExample = JSON.stringify([
  { sourcePath: 'id', targetField: 'id', required: true, errorPolicy: 'REJECT_RECORD' },
  { sourcePath: 'name', targetField: 'name', required: false, errorPolicy: 'SET_NULL', castTo: 'string' },
  { sourcePath: 'observed_at', targetField: 'observed_at', required: false, errorPolicy: 'SET_NULL', castTo: 'timestamp' },
], null, 2);

export type Source = { sourceId: string; name: string; connectorType: string; endpoint: string; status: string };
export type Run = {
  runId: string; specId: string; status: string; sourceBatchKey: string;
  inputCount?: number; accepted?: number; rejected?: number; unknown?: number;
};
export type Probe = 'test' | 'discover' | 'preview';
export type Report = 'quality' | 'lineage';

export const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export const uuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v);
const count = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const valid = (v: unknown, values: string[]) => typeof v === 'string' && values.includes(v);

function mapping(value: unknown) {
  return record(value) && Object.keys(value).every(key =>
    ['sourcePath', 'targetField', 'required', 'castTo', 'defaultValue', 'errorPolicy'].includes(key))
    && typeof value.sourcePath === 'string' && value.sourcePath.length > 0 && value.sourcePath.length <= 512
    && typeof value.targetField === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value.targetField)
    && typeof value.required === 'boolean'
    && (value.castTo === undefined || valid(value.castTo, ['string', 'integer', 'number', 'boolean', 'timestamp', 'json']))
    && valid(value.errorPolicy, ['REJECT_RECORD', 'SET_NULL', 'USE_DEFAULT']);
}

export function mappings(text: string): unknown[] | null {
  try {
    const input: unknown = JSON.parse(text);
    if (Array.isArray(input) && input.length > 0 && input.length <= 256 && input.every(mapping)) return input;
  } catch { /* Keep malformed JSON local, without echoing its contents. */ }
  return null;
}

// JSONB can reorder object properties. Mapping order, however, remains significant.
const canonical = (v: unknown) => JSON.stringify(v, (_, value) =>
  record(value) ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);

export function published(v: unknown, source: string, dataset: string, rows: unknown[]) {
  return record(v) && uuid(v.specId) && v.sourceId === source && v.targetDatasetId === dataset
    && v.mode === 'MANUAL' && v.sourceRevision === 1 && v.schemaRevision === 1
    && canonical(rows) === canonical(v.mappings) ? v.specId : undefined;
}

export function endpoint(text: string) {
  try {
    const url = new URL(text);
    if (/^https?:\/\//.test(text) && !url.username && !url.password && !url.hash) return url.origin + url.pathname;
  } catch { /* The caller reports a translated validation error. */ }
  return undefined;
}

export function source(v: unknown): v is Source {
  return record(v) && uuid(v.sourceId) && typeof v.name === 'string' && v.name.length > 0 && v.name.length <= 128
    && v.connectorType === 'http-json' && typeof v.endpoint === 'string'
    && valid(v.status, ['UNVERIFIED', 'READY', 'DEGRADED', 'UNAVAILABLE']);
}

export function run(v: unknown): v is Run {
  return record(v) && uuid(v.runId) && uuid(v.specId)
    && valid(v.status, ['QUEUED', 'RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'UNKNOWN'])
    && typeof v.sourceBatchKey === 'string' && v.sourceBatchKey.length >= 16 && v.sourceBatchKey.length <= 128
    && [v.inputCount, v.accepted, v.rejected, v.unknown].every(n => n === undefined || count(n));
}

export function list<T>(data: unknown, check: (v: unknown) => v is T, id: keyof T): T[] | null {
  if (!Array.isArray(data) || data.length > 100 || !data.every(check)) return null;
  return new Set(data.map(item => item[id])).size === data.length ? data : null;
}

export function sample(kind: Probe, id: string, v: unknown) {
  if (!record(v) || v.sourceId !== id || 'code' in v) return;
  if (kind === 'test') {
    if (v.status !== 'OK' || !count(v.latencyMs)) return;
    return { sourceId: id, status: v.status, latencyMs: v.latencyMs, checkedAt: v.checkedAt };
  }
  const snapshot = v.snapshot;
  if (!record(snapshot) || snapshot.sourceId !== id || snapshot.sourceRevision !== 1) return;
  if (kind === 'discover' && Array.isArray(v.fields) && v.fields.length <= 256
    && v.fields.every(field => record(field) && typeof field.path === 'string')) {
    return { sourceId: id, snapshot, fields: v.fields, discoveredAt: v.discoveredAt };
  }
  if (kind === 'preview' && v.readOnly === true && Array.isArray(v.records) && v.records.length <= 5
    && v.records.every(row => record(row) && Object.keys(row).length <= 256)) {
    return { sourceId: id, snapshot, records: v.records, truncated: v.truncated, readOnly: true };
  }
}

export function report(kind: Report, row: Run, v: unknown) {
  if (!record(v) || row.runId !== v.runId || 'code' in v) return;
  if (kind === 'quality' && [v.total, v.missing, v.validationRejected, v.unknown].every(count)) {
    const { runId, total, missing, validationRejected, unknown, sampleLimit, computedAt } = v;
    return { runId, total, missing, validationRejected, unknown, sampleLimit, computedAt };
  }
  if (kind === 'lineage' && v.sourceBatchKey === row.sourceBatchKey && record(v.counts)
    && uuid(v.datasetId) && uuid(v.sourceId) && [v.counts.accepted, v.counts.rejected, v.counts.unknown].every(count)) {
    const { runId, sourceId, sourceRevision, sourceBatchKey, datasetId, schemaRevision, counts } = v;
    return { runId, sourceId, sourceRevision, sourceBatchKey, datasetId, schemaRevision, counts };
  }
}

export function json(value: unknown) {
  return JSON.stringify(value, (key, item) =>
    /credential|password|authorization|secret|token|api[_-]?key|cookie|private[_-]?key/i.test(key) ? '•••' : item, 2);
}
