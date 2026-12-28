import type { PipelineDraft, PipelinePreview, PipelineValidation } from '@opsweave/platform-client/contracts';
import { isUuid } from '../jobs/model';
import { definition, distinct, identifier, natural, positive, record } from './scope';

const digest = (s: unknown) => typeof s === 'string' && /^sha256:[a-f0-9]{64}$/.test(s);
const instant = (s: unknown) => typeof s === 'string' && Number.isFinite(Date.parse(s));

export function isDraft(v: unknown, id: string, draftId?: string): v is PipelineDraft {
  return record(v) && v.pipelineId === id && isUuid(v.draftId) && (!draftId || draftId === v.draftId)
    && (v.status === 'DRAFT' || v.status === 'PUBLISHED') && positive(v.version)
    && positive(v.baseRevision) && definition(v.definition, id) && v.definition.status === 'DRAFT'
    && v.definition.revision === v.baseRevision && digest(v.definitionDigest) && v.definition.digest === v.definitionDigest
    && instant(v.updatedAt) && instant(v.createdAt) && isUuid(v.createdBy) && isUuid(v.updatedBy);
}

export function isDraftList(v: unknown, id: string): v is PipelineDraft[] {
  return Array.isArray(v) && v.every(row => isDraft(row, id)) && distinct(v.map(row => row.draftId));
}

// The publish receipt carries the plan but no publishedAt. Check the returned
// definition against its envelope instead of treating it as a list revision.
export function isPublication(v: unknown, id: string, base: number) {
  return record(v) && v.pipelineId === id && positive(v.revision) && v.revision > base
    && v.status === 'PUBLISHED' && definition(v.definition, id) && v.definition.status === 'PUBLISHED'
    && v.definition.revision === v.revision && digest(v.digest) && v.definition.digest === v.digest && record(v.plan);
}

function issues(v: unknown) {
  return Array.isArray(v) && v.every(row => record(row) && identifier(row.code)
    && (row.nodeId == null || identifier(row.nodeId)) && (row.port == null || identifier(row.port)));
}

export function isValidation(v: unknown, ids: string[]): v is PipelineValidation {
  if (!record(v) || !issues(v.errors) || !issues(v.warnings) || !Array.isArray(v.errors)
    || !Array.isArray(v.canonicalOrder) || !v.canonicalOrder.every(node => ids.includes(node))
    || !distinct(v.canonicalOrder)) return false;
  return v.valid === true ? !v.errors.length && v.canonicalOrder.length === ids.length && digest(v.planDigest)
    && digest(v.digest) : v.valid === false && v.errors.length > 0;
}

export function isPreview(v: unknown, ids: string[]): v is PipelinePreview {
  return record(v) && isUuid(v.previewId) && (v.status === 'COMPLETED' || v.status === 'INVALID' || v.status === 'FAILED')
    && natural(v.processedRecords) && v.processedRecords <= 50 && natural(v.elapsedMs) && typeof v.truncated === 'boolean'
    && issues(v.errors) && Array.isArray(v.errors) && (v.status === 'COMPLETED' ? !v.errors.length : !!v.errors.length)
    && Array.isArray(v.nodeOutputs) && v.nodeOutputs.length <= 64 && v.nodeOutputs.every(n =>
      record(n) && identifier(n.nodeId) && ids.includes(n.nodeId) && identifier(n.nodeType)
      && natural(n.inputCount) && natural(n.outputCount) && natural(n.durationMs) && issues(n.errors)
      && Array.isArray(n.sampleRows) && n.sampleRows.length <= 10 && n.sampleRows.every(record))
    && distinct(v.nodeOutputs.map(n => n.nodeId));
}
