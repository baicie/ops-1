export const DATASETS = '/api/data-catalog/datasets';
export const PLUGIN = 'opsweave.data-catalog';
export const templates = {
  REQUIRED_FIELD: { field: 'name' },
  NULL_RATE: { field: 'name', threshold: 0.5 },
  UNIQUE_KEY: { fields: ['id'] },
  RECORD_COUNT: { min: 1, max: 10000 },
};
export const levels = ['LOW', 'MEDIUM', 'HIGH'];
export const starter = [
  { name: 'id', type: 'string', nullable: false, ordinal: 0, semanticTags: ['identifier'] },
  { name: 'name', type: 'string', nullable: true, ordinal: 1 },
  { name: 'observed_at', type: 'timestamp', nullable: true, ordinal: 2 },
];
export interface Dataset { datasetId: string; name: string; ownerPluginId: string; schemaRevision: number; updatedAt: string }
export interface Schema { schemaRevision: number; status: string; fields: unknown[]; digest: string }
export interface Rule { ruleId: string; ruleType: string; enabled: boolean; severity: string; schemaRevision: number; version: number }
export interface Run {
  runId: string; schemaRevision: number; status: string; recordsExamined: number; recordsFailed: number;
  startedAt: string | null; ruleSetDigest: string;
  results: { ruleId: string; ruleVersion: number; status: string; summary: unknown }[];
}
export interface Lineage {
  lineageId: string; sourceIdentity: string | null; sourceBatchKey: string; metadataStatus: string;
  pipeline: { pipelineId: string; revision: number } | null; job: { jobId: string } | null;
  accepted: number; rejected: number; occurredAt: string;
}
export interface Batch { items: Lineage[]; nextCursor: string | null }
export type Decode<T> = (data: unknown) => T | null;
export function parse(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}
export const json = (value: unknown) => JSON.stringify(value, null, 2);
export const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const uuid = (value: unknown) => text(value) && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(value);
const date = (value: unknown) => text(value) && Number.isFinite(Date.parse(value));
const nat = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const revision = (value: unknown) => nat(value) && value > 0;
const distinct = (values: unknown[]) => new Set(values).size === values.length;

export function fields(value: unknown): value is unknown[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 512 && value.every(row =>
    record(row) && text(row.name) && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(row.name)
      && text(row.type) && ['string', 'integer', 'number', 'boolean', 'timestamp', 'json'].includes(row.type)
      && typeof row.nullable === 'boolean' && nat(row.ordinal) && row.ordinal <= 1023)
      && distinct(value.map(row => row.name)) && distinct(value.map(row => row.ordinal));
}

export const dataset: Decode<Dataset> = value => record(value) && uuid(value.datasetId) && text(value.name)
  && text(value.ownerPluginId) && revision(value.schemaRevision) && date(value.updatedAt) ? value as unknown as Dataset : null;
export const schema: Decode<Schema> = value => record(value) && revision(value.schemaRevision) && fields(value.fields)
  && text(value.digest) && text(value.status) && ['DRAFT', 'PUBLISHED', 'RETIRED'].includes(value.status)
  ? value as unknown as Schema : null;
export const schemas: Decode<Schema[]> = value => Array.isArray(value) && value.every(schema)
  && distinct(value.map(row => row.schemaRevision)) ? value : null;
export const records: Decode<unknown[]> = value => record(value) && Array.isArray(value.items)
  && value.items.length <= 100 && value.items.every(record) ? value.items : null;

export function items<T>(decode: Decode<T>, id: keyof T, limit: number): Decode<T[]> {
  return value => {
    if (!record(value) || !Array.isArray(value.items) || value.items.length > limit) return null;
    const rows = value.items.map(decode);
    return rows.every((item): item is T => item !== null) && distinct(rows.map(row => row[id])) ? rows : null;
  };
}
export const rule = (id: string): Decode<Rule> => value => record(value) && value.datasetId === id && uuid(value.ruleId)
  && revision(value.schemaRevision) && revision(value.version) && typeof value.enabled === 'boolean'
  && text(value.ruleType) && Object.hasOwn(templates, value.ruleType) && text(value.severity) && levels.includes(value.severity)
  ? value as unknown as Rule : null;
export const run = (id: string): Decode<Run> => value => record(value) && value.datasetId === id && uuid(value.runId)
  && revision(value.schemaRevision) && nat(value.recordsExamined) && nat(value.recordsFailed) && text(value.ruleSetDigest)
  && (value.startedAt == null || date(value.startedAt)) && text(value.status)
  && ['PENDING', 'RUNNING', 'PASSED', 'FAILED', 'ERROR', 'CANCELLED'].includes(value.status)
  && Array.isArray(value.results) && value.results.every(item => record(item) && uuid(item.ruleId)
    && revision(item.ruleVersion) && text(item.status) && record(item.summary))
  ? value as unknown as Run : null;
export const lineage = (id: string): Decode<Lineage> => value =>
  record(value) && uuid(value.lineageId) && record(value.dataset) && value.dataset.datasetId === id
  && (value.sourceIdentity == null || text(value.sourceIdentity)) && text(value.sourceBatchKey)
  && (value.pipeline == null || (record(value.pipeline) && text(value.pipeline.pipelineId)
    && (value.pipeline.revision == null || revision(value.pipeline.revision))))
  && (value.job == null || (record(value.job) && uuid(value.job.jobId))) && text(value.metadataStatus)
  && nat(value.accepted) && nat(value.rejected) && date(value.occurredAt) ? value as unknown as Lineage : null;
export const batch = (id: string): Decode<Batch> => value => {
  const rows = items(lineage(id), 'lineageId', 50)(value);
  if (!rows || !record(value) || (value.nextCursor != null && !text(value.nextCursor))) return null;
  return { items: rows, nextCursor: value.nextCursor ?? null };
};
