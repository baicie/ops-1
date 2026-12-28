import type { JobList, JobView, PipelineDetail, PipelineList, PipelineSummary } from '@opsweave/platform-client/contracts';
import { validId } from './nodes/model';

export const PIPELINES = '/api/v1/pipelines';
export const validPipelineId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9-]{2,63}$/.test(value);
const instant = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const natural = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const revision = (n: unknown): n is number => natural(n) && n > 0 && n <= 0xffffffff;
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const distinct = (keys: unknown[]) => keys.length === new Set(keys).size;

function summary(value: unknown): value is PipelineSummary {
  return record(value) && validPipelineId(value.pipelineId) && typeof value.name === 'string' && natural(value.latestRevision)
    && instant(value.createdAt) && instant(value.updatedAt);
}

export function pipelineList(value: unknown): PipelineList | null {
  if (!record(value) || !Array.isArray(value.items) || value.items.length > 20 || !value.items.every(summary)
    || !distinct(value.items.map(row => row.pipelineId))) return null;
  const nextCursor = value.nextCursor;
  if (nextCursor != null && (typeof nextCursor !== 'string' || !nextCursor.length)) return null;
  return { items: value.items, nextCursor };
}

function validRevision(value: unknown) {
  return record(value) && revision(value.revision) && typeof value.status === 'string' && instant(value.publishedAt)
    && typeof value.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(value.digest);
}

/** Presentation checks only. Publication and graph execution remain server decisions. */
export function pipelineDetail(value: unknown, path: string): PipelineDetail | null {
  if (!record(value) || !summary(value) || path !== PIPELINES + '/' + value.pipelineId
    || !Array.isArray(value.revisions) || value.revisions.length > 20 || !value.revisions.every(validRevision)
    || !distinct(value.revisions.map(item => item.revision))) return null;
  if (value.latest != null) {
    const latest = value.latest;
    if (!record(latest) || !validRevision(latest) || latest.pipelineId !== value.pipelineId
      || latest.revision !== value.latestRevision || !record(latest.definition)) return null;
    const definition = latest.definition;
    if (definition.pipelineId !== value.pipelineId || definition.revision !== latest.revision
      || definition.digest !== latest.digest || typeof definition.name !== 'string'
      || (definition.status !== latest.status && !(latest.status === 'PUBLISHED' && definition.status === 'DRAFT'))
      || !Array.isArray(definition.nodes) || definition.nodes.length > 64 || !definition.nodes.every(node =>
        record(node) && validId(node.nodeId) && typeof node.type === 'string' && revision(node.typeVersion))
      || !distinct(definition.nodes.map(node => node.nodeId))
      || !Array.isArray(definition.edges) || definition.edges.length > 128 || !definition.edges.every(edge =>
        record(edge) && validId(edge.fromNode) && validId(edge.toNode))) return null;
    const matching = value.revisions.find(item => item.revision === latest.revision);
    if (matching && (matching.digest !== latest.digest || matching.status !== latest.status)) return null;
  }
  return value as unknown as PipelineDetail;
}

export function published(detail: PipelineDetail | null) {
  // Older create responses could report a published row with a draft definition.
  // Keep it inspectable but never offer that known draft for execution.
  return detail?.revisions.filter(row => row.status === 'PUBLISHED'
    && (row.revision !== detail.latest?.revision || detail.latest.definition.status === 'PUBLISHED')) ?? [];
}

export const jobsPath = (id: string) => '/api/v1/jobs?pipelineId=' + encodeURIComponent(id) + '&limit=5';

export function isJob(row: unknown, id: string): row is JobView {
  return record(row) && validId(row.jobId) && row.pipelineId === id && revision(row.pipelineRevision)
    && typeof row.status === 'string' && instant(row.createdAt);
}

export function recentJobs(value: unknown, path: string): JobList | null {
  if (!record(value) || !Array.isArray(value.items) || value.items.length > 5
    || !value.items.every(item => record(item) && validPipelineId(item.pipelineId)
      && jobsPath(item.pipelineId) === path && isJob(item, item.pipelineId))
    || !distinct(value.items.map(item => item.jobId))) return null;
  return { items: value.items };
}
