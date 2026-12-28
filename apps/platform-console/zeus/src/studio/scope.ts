import type { PipelineDefinition } from '@opsweave/platform-client/contracts';
import { isUuid } from '../jobs/model';
import { PIPELINES, validPipelineId } from '../pipelines-model';

export const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export const natural = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
export const positive = (n: unknown): n is number => natural(n) && n > 0;
export const identifier = (s: unknown): s is string => typeof s === 'string' && /^[a-z0-9_.:-]{1,128}$/i.test(s);
export const distinct = (values: string[]) => new Set(values).size === values.length;

function ports(value: unknown) {
  return Array.isArray(value) && value.every(p => record(p) && identifier(p.name) && identifier(p.dataType))
    && distinct(value.map(p => p.name));
}

export function definition(v: unknown, id: string): v is PipelineDefinition {
  return record(v) && Object.keys(v).length === 9 && v.schemaVersion === 'pipeline.opsweave.io/v1' && v.pipelineId === id && validPipelineId(id)
    && typeof v.name === 'string' && typeof v.createdAt === 'string' && positive(v.revision)
    && (v.status === 'DRAFT' || v.status === 'PUBLISHED') && typeof v.digest === 'string'
    && Array.isArray(v.nodes) && v.nodes.length <= 64 && v.nodes.every(n => record(n) && identifier(n.nodeId)
      && identifier(n.type) && positive(n.typeVersion) && ports(n.inputs) && ports(n.outputs) && record(n.config))
    && distinct(v.nodes.map(n => n.nodeId))
    && Array.isArray(v.edges) && v.edges.length <= 128 && v.edges.every(e => record(e)
      && [e.fromNode, e.fromPort, e.toNode, e.toPort, e.dataType].every(identifier))
    && distinct(v.edges.map(e => e.fromNode + ':' + e.fromPort + '->' + e.toNode + ':' + e.toPort));
}

export function sampleAllowed(sample: unknown) {
  return (record(sample) || (Array.isArray(sample) && sample.every(record)))
    && new TextEncoder().encode(JSON.stringify(sample)).length <= 262_144;
}

export function studioScope(path: string, init: RequestInit & { draftVersion?: number }) {
  const { method, body, draftVersion } = init;
  if (!path.startsWith(PIPELINES + '/') || typeof body !== 'string') return null;
  let payload: unknown;
  try { payload = JSON.parse(body); } catch { return null; }
  if (!record(payload)) return null;
  const size = Object.keys(payload).length;
  const segments = path.slice(PIPELINES.length + 1).split('/');
  if (segments.length === 1 && method === 'POST' && draftVersion === undefined) {
    const preview = segments[0] === 'preview';
    if (preview ? size !== 3 || payload.maxRecords !== 50 || !sampleAllowed(payload.sampleInput)
      : segments[0] !== 'validate') return null;
    const value = preview ? payload.definition : payload;
    if (!record(value) || !validPipelineId(value.pipelineId) || !definition(value, value.pipelineId)
      || value.status !== 'DRAFT' || value.digest !== '') return null;
    return { key: PIPELINES + '/' + value.pipelineId, keyed: true };
  }
  const [id, resource, draft, action] = segments;
  if (!validPipelineId(id) || resource !== 'drafts') return null;
  const key = PIPELINES + '/' + id;
  if (segments.length === 2 && method === 'POST' && size === 1 && draftVersion === undefined
    && positive(payload.baseRevision) && payload.baseRevision <= 0x7fffffff) return { key, keyed: true };
  if (!isUuid(draft) || !positive(draftVersion)) return null;
  if (segments.length === 3 && method === 'PUT' && size === 1 && definition(payload.definition, id)
    && payload.definition.status === 'DRAFT'
    && payload.definition.digest === '') return { key, keyed: false, ifMatch: draftVersion };
  if (segments.length === 4 && action === 'publish' && method === 'POST' && size === 0) {
    return { key, keyed: true, ifMatch: draftVersion };
  }
  return null;
}
