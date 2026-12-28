import type { NodeView } from '@opsweave/platform-client/contracts';
import { identityDisambiguator } from '@opsweave/platform-client/identity';
import { statusForCode } from '@opsweave/ui/status-tone';
import { parseAudit } from '../activity-model';
import { locale, t } from '../messages';

export const NODES = '/api/v1/nodes';
export const states = ['all', 'ready', 'stale', 'unreachable', 'revoked'] as const;
export type Filter = typeof states[number];
export type Snapshot = NonNullable<NodeView['resourceSnapshot']>;
export interface Sample extends Snapshot {
  observedAt: string;
  nodeId: string;
  generation: number;
  generationChanges?: number | null;
}

export interface Instance {
  id: string;
  pluginId: string;
  version: string;
  slot: number;
  state: string;
  observedAt?: string | null;
  containerId?: string | null;
  restartCount: number;
}

// Keep at most one set of formatters. Locale changes invalidate it, polls do not.
type Formats = { language: string; integer?: Intl.NumberFormat; date?: Intl.DateTimeFormat; percent?: Intl.NumberFormat };
let active: Formats | undefined;
function formats(): Formats {
  const language = locale();
  if (active?.language !== language) active = { language };
  return active;
}

export function number(value: number) {
  const current = formats();
  return (current.integer ??= new Intl.NumberFormat(current.language)).format(value);
}
export function at(value?: string | null) {
  if (!value || !validDate(value)) return t('state.noData');
  const current = formats();
  const formatter = current.date ??= new Intl.DateTimeFormat(current.language, {
    dateStyle: 'medium', timeStyle: 'long', timeZone: 'UTC',
  });
  return formatter.format(new Date(value));
}

export function nodeState(node: NodeView, outdated = false) {
  if (node.revokedAt) return 'revoked';
  const stored = statusForCode(node.status)?.state ?? 'unknown';
  if (stored === 'unreachable') return stored;
  return node.stale || outdated ? 'stale' : stored;
}

export function ratio(used?: number | null, total?: number | null) {
  return typeof used === 'number' && Number.isFinite(used) && typeof total === 'number'
    && Number.isFinite(total) && total > 0 && used >= 0 && used <= total ? used / total : null;
}

export function percent(value: number | null) {
  if (value === null) return t('state.noData');
  const current = formats();
  return (current.percent ??= new Intl.NumberFormat(current.language, { style: 'percent' })).format(value);
}

export function label(node: NodeView, count: number) {
  return identityDisambiguator(node.id, count);
}

export function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value);
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const validDate = (value: unknown): value is string =>
  typeof value === 'string' && Number.isFinite(Date.parse(value));
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function validNode(value: unknown): value is NodeView {
  return record(value) && validId(value.id) && typeof value.name === 'string'
    && typeof value.status === 'string' && typeof value.stale === 'boolean'
    && typeof value.os === 'string' && typeof value.arch === 'string'
    && count(value.generation) && count(value.instancesReady) && count(value.instancesTotal)
    && value.instancesReady <= value.instancesTotal && validDate(value.enrolledAt)
    && (value.revokedAt == null || validDate(value.revokedAt))
    && (value.lastSeenAt == null || validDate(value.lastSeenAt))
    && (value.dataEndpoint == null || typeof value.dataEndpoint === 'string')
    && (value.runtimeAdapterVersion == null || typeof value.runtimeAdapterVersion === 'string')
    && record(value.labels) && Object.values(value.labels).every(item => typeof item === 'string')
    && Array.isArray(value.capabilities) && value.capabilities.every(item => typeof item === 'string')
    && (value.resourceSnapshot == null || (record(value.resourceSnapshot) && validDate(value.resourceSnapshot.sampledAt)));
}

export function nodeList(value: unknown): NodeView[] | null {
  if (!Array.isArray(value) || !value.every(validNode)) return null;
  return new Set(value.map(node => node.id)).size === value.length ? value : null;
}

export function nodeDetail(value: unknown, path: string) {
  return validNode(value) && NODES + '/' + value.id === path ? value : null;
}

export function instances(value: unknown): Instance[] | null {
  if (!Array.isArray(value) || !value.every(item => record(item) && validId(item.id)
    && typeof item.state === 'string' && typeof item.pluginId === 'string' && typeof item.version === 'string'
    && count(item.slot) && count(item.restartCount)
    && (item.containerId == null || typeof item.containerId === 'string')
    && (item.observedAt == null || validDate(item.observedAt)))) return null;
  return value;
}

export function historyPath(id: string, hours: number) {
  const from = new Date(Date.now() - hours * 3600_000).toISOString();
  return NODES + '/' + id + '/resource-history?limit=100&resolution=' + (hours === 1 ? 'raw' : 'hour')
    + '&from=' + encodeURIComponent(from);
}

export function samples(value: unknown, path: string): Sample[] | null {
  if (!Array.isArray(value) || value.length > 100) return null;
  const expected = path.split('/')[4];
  return value.every(item => record(item) && item.nodeId === expected && count(item.generation)
    && validDate(item.observedAt) && validDate(item.sampledAt)) ? value : null;
}

export function audit(value: unknown, path: string) {
  const id = new URLSearchParams(path.split('?')[1]).get('subjectId');
  const response = parseAudit(value, 'node');
  return response && response.events.length <= 20 && response.events.every(event => event.subjectId === id)
    ? response : null;
}

// Preserve missing samples and generation boundaries. Hourly aggregates get a
// separate gap threshold so adjacent buckets are not treated as missing hours.
export function segments(history: Sample[], hours: number) {
  const ordered = [...history].sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));
  const lines: string[][] = [];
  if (!ordered.length) return lines;
  const start = Date.parse(ordered[0].observedAt);
  const span = Math.max(1, Date.parse(ordered[ordered.length - 1].observedAt) - start);
  let previous: Sample | null = null;
  for (const item of ordered) {
    const at = Date.parse(item.observedAt);
    const cpu = ratio(item.cpuUtilization, 1);
    if (cpu === null) {
      previous = null;
      continue;
    }
    const maxGap = hours === 1 ? 300_000 : 5_400_000;
    if (!previous || previous.generation !== item.generation || item.generationChanges
      || previous.generationChanges || at - Date.parse(previous.observedAt) > maxGap) lines.push([]);
    lines[lines.length - 1].push([((at - start) / span * 400).toFixed(1), (76 - cpu * 72).toFixed(1)].join(','));
    previous = item;
  }
  return lines;
}
