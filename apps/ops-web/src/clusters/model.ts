// Ops owns this read model. Neither the destination policy nor management
// configuration participates in a browser read.
import { api, ApiError, type BusinessWorkspace } from '@opsweave/platform-client';

export const CLUSTERS = '/app/observability/clusters';
const BASE = '/api/v1/apps/opsweave.ops/workspaces/';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const STATES = ['UNHEALTHY', 'UNKNOWN', 'NO_DATA', 'HEALTHY', 'DISABLED'] as const;
const ERRORS = [
  'CONNECT_ERROR', 'TLS_ERROR', 'TIMEOUT', 'PROTOCOL_ERROR',
  'PROBE_REJECTED', 'PROBE_UNAVAILABLE', 'BAD_RESULT', 'CLOCK_SKEW', 'ATTEMPT_EXPIRED',
] as const;
type ProbeReason = 'HTTP_OK' | 'HTTP_STATUS' | typeof ERRORS[number];
export type TargetState = typeof STATES[number];
export type ClusterState = TargetState | 'PARTIAL';
export type Reason = ProbeReason | 'TARGET_DISABLED' | 'AWAITING_SAMPLE' | 'COLLECTION_PAUSED'
  | 'POLICY_UNAVAILABLE' | 'COLLECTOR_UNAVAILABLE' | 'STALE';

export interface Observation {
  bindingGeneration: number;
  collectorName: string;
  observedAt: string;
  occurredAt: string | null;
  durationMs: number | null;
  httpStatus: number | null;
  reason: ProbeReason;
}
export interface Target {
  targetId: string;
  name: string;
  collectorName: string;
  bindingGeneration: number;
  state: TargetState;
  reason: Reason;
  lastAttempt: Observation | null;
  lastHttp: Observation | null;
}
export type Counts = Record<'healthy' | 'unhealthy' | 'unknown' | 'noData' | 'disabled', number>;
export interface Summary {
  clusterId: string;
  name: string;
  revision: number;
  state: ClusterState;
  counts: Counts;
}
interface Snapshot {
  asOf: string;
  workspaceId: string;
}
export interface ClusterList extends Snapshot { items: Summary[] }
export interface ClusterDetail extends Snapshot { cluster: Summary; targets: Target[]; historyEnabled?: true }
export interface ClusterView {
  members: BusinessWorkspace[];
  snapshot: ClusterList | ClusterDetail | null;
}

export function coverage(counts: Counts) {
  const measured = counts.healthy + counts.unhealthy;
  return { measured, enabled: measured + counts.unknown + counts.noData };
}

export function orderTargets(targets: Target[], locale: string) {
  const collator = new Intl.Collator(locale, { numeric: true });
  return [...targets].sort((a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state)
    || collator.compare(a.name, b.name) || a.targetId.localeCompare(b.targetId));
}

export function clusterPath(workspaceId: string, clusterId?: string, targetId?: string) {
  const params = new URLSearchParams({ workspaceId });
  if (targetId) params.set('targetId', targetId);
  return CLUSTERS + (clusterId ? '/' + encodeURIComponent(clusterId) : '') + '?' + params;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('INVALID_CLUSTER_SNAPSHOT');
}
const instant = (value: string) => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;
const name = (value: string, max = 64) => typeof value === 'string' && value.trim() !== '' && [...value].length <= max;
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

function checkObservation(item: Observation) {
  check(positive(item.bindingGeneration) && name(item.collectorName) && instant(item.observedAt));
  if (item.reason === 'HTTP_OK' || item.reason === 'HTTP_STATUS') {
    const code = item.httpStatus;
    check(code !== null && Number.isInteger(code) && code >= 200 && code <= 599);
    check((code < 300) === (item.reason === 'HTTP_OK'));
  } else {
    check(ERRORS.includes(item.reason) && item.httpStatus === null);
  }
  if (['PROBE_REJECTED', 'PROBE_UNAVAILABLE', 'BAD_RESULT', 'CLOCK_SKEW', 'ATTEMPT_EXPIRED'].includes(item.reason)) {
    check(item.occurredAt === null && item.durationMs === null);
  } else {
    check(item.occurredAt && instant(item.occurredAt) && item.durationMs !== null
      && Number.isInteger(item.durationMs) && item.durationMs >= 0 && item.durationMs <= 3000);
  }
}

const countField: Record<TargetState, keyof Counts> = {
  HEALTHY: 'healthy', UNHEALTHY: 'unhealthy', DISABLED: 'disabled', UNKNOWN: 'unknown', NO_DATA: 'noData',
};

function checkSummary(item: Summary) {
  check(UUID.test(item.clusterId) && name(item.name) && positive(item.revision));
  const counts = item.counts;
  for (const key of Object.values(countField)) check(Number.isInteger(counts[key]) && counts[key] >= 0);
  const { measured, enabled } = coverage(counts);
  check(enabled + counts.disabled >= 1 && enabled + counts.disabled <= 20);
  // Reject contradictions, never synthesize a state from browser time.
  const expected = !enabled ? 'DISABLED' : counts.noData === enabled ? 'NO_DATA'
    : !measured ? 'UNKNOWN' : measured < enabled ? 'PARTIAL' : counts.unhealthy ? 'UNHEALTHY' : 'HEALTHY';
  check(item.state === expected);
}

function checkTarget(target: Target) {
  check(UUID.test(target.targetId) && name(target.name) && name(target.collectorName)
    && positive(target.bindingGeneration) && STATES.includes(target.state));
  const { lastAttempt, lastHttp, state, reason } = target;
  if (lastAttempt !== null) checkObservation(lastAttempt);
  if (lastHttp !== null) {
    checkObservation(lastHttp);
    check(lastHttp.httpStatus !== null);
  }
  if (state === 'HEALTHY' || state === 'UNHEALTHY') {
    check(reason === (state === 'HEALTHY' ? 'HTTP_OK' : 'HTTP_STATUS'));
    check(lastAttempt?.reason === reason && lastAttempt.bindingGeneration === target.bindingGeneration
      && lastHttp?.observedAt === lastAttempt.observedAt && lastHttp.httpStatus === lastAttempt.httpStatus
      && lastHttp.bindingGeneration === target.bindingGeneration);
  } else if (state === 'UNKNOWN') {
    check([...ERRORS, 'COLLECTION_PAUSED', 'POLICY_UNAVAILABLE', 'COLLECTOR_UNAVAILABLE', 'STALE'].includes(reason));
  } else {
    check(reason === (state === 'DISABLED' ? 'TARGET_DISABLED' : 'AWAITING_SAMPLE'));
  }
}

interface Grants { applications: { applicationId: string; permissions: string[] }[] }
export async function mayReadClusters(signal: AbortSignal) {
  const result = await api.get<Grants>('/api/v1/applications', signal);
  check(Array.isArray(result?.applications));
  return result.applications.some(a => a?.applicationId === 'opsweave.ops'
    && Array.isArray(a.permissions) && a.permissions.includes('clusters.read'));
}

export async function readClusters(workspaceId: string | null, clusterId: string | undefined, signal: AbortSignal): Promise<ClusterView> {
  if (!await mayReadClusters(signal)) throw new ApiError(403, 'APPLICATION_PERMISSION_FORBIDDEN', '');
  const workspaces = await api.get<BusinessWorkspace[]>('/api/v1/business-workspaces', signal);
  // Workspace aliases have a separate 120-scalar limit in the existing workspace API.
  check(Array.isArray(workspaces) && workspaces.every(w =>
    UUID.test(w.workspaceId) && name(w.name, 120) && typeof w.member === 'boolean'));
  const members = workspaces.filter(w => w.member);
  if (workspaceId === null) return { members, snapshot: null };
  if (!members.some(w => w.workspaceId === workspaceId) || (clusterId !== undefined && !UUID.test(clusterId))) {
    throw new ApiError(404, 'CLUSTER_NOT_FOUND', '');
  }
  const path = BASE + workspaceId + '/clusters';
  if (!clusterId) {
    const list = await api.get<ClusterList>(path, signal);
    check(list?.workspaceId === workspaceId && instant(list.asOf) && Array.isArray(list.items) && list.items.length <= 10);
    list.items.forEach(checkSummary);
    check(new Set(list.items.map(c => c.clusterId)).size === list.items.length);
    return { members, snapshot: list };
  }
  const detail = await api.get<ClusterDetail>(path + '/' + clusterId, signal, { 'x-opsweave-history-preview': '1' });
  check(detail?.historyEnabled === undefined || detail.historyEnabled === true);
  check(detail?.workspaceId === workspaceId && instant(detail.asOf) && detail.cluster?.clusterId === clusterId);
  checkSummary(detail.cluster);
  const { targets, cluster } = detail;
  check(Array.isArray(targets) && targets.length > 0 && targets.length <= 20);
  check(new Set(targets.map(t => t.targetId)).size === targets.length);
  targets.forEach(checkTarget);
  for (const state of STATES) {
    check(cluster.counts[countField[state]] === targets.filter(t => t.state === state).length);
  }
  return { members, snapshot: detail };
}

export interface HistoryTarget {
  workspaceId: string;
  clusterId: string;
  targetId: string;
}
export type HistoryHours = 1 | 6 | 24;
export interface HistoryPage extends HistoryTarget, Snapshot {
  hours: HistoryHours;
  from: string;
  items: { observation: Observation; olderBoundary: 'GAP' | 'BINDING_CHANGED' | 'ROUTE_CHANGED' | null }[];
  nextCursor: string | null;
}

const cursorPattern = /^[A-Za-z0-9_-]{1,128}$/;
export async function readHistory(target: HistoryTarget, hours: HistoryHours, cursor: string | null,
  asOf: string | undefined, signal: AbortSignal): Promise<HistoryPage> {
  const { workspaceId, clusterId, targetId } = target;
  check([workspaceId, clusterId, targetId].every(value => UUID.test(value)));
  check([1, 6, 24].includes(hours) && (cursor === null || cursorPattern.test(cursor)));
  const params = new URLSearchParams({ hours: String(hours), limit: '25' });
  if (cursor) params.set('cursor', cursor);
  const url = BASE + workspaceId + '/clusters/' + clusterId + '/targets/' + targetId + '/history?' + params;
  const page = await api.get<HistoryPage>(url, signal);
  check(page?.workspaceId === workspaceId && page.clusterId === clusterId && page.targetId === targetId);
  check(page.hours === hours && instant(page.from) && instant(page.asOf) && (!asOf || page.asOf === asOf));
  const end = Date.parse(page.asOf);
  const start = Date.parse(page.from);
  check(end - start === hours * 3600000);
  check(Array.isArray(page.items) && page.items.length <= 25);
  check(page.nextCursor === null || (typeof page.nextCursor === 'string' && cursorPattern.test(page.nextCursor)
    && page.nextCursor !== cursor && page.items.length > 0));
  for (const item of page.items) {
    checkObservation(item.observation);
    const time = Date.parse(item.observation.observedAt);
    check(time > start && time <= end);
    check([null, 'GAP', 'BINDING_CHANGED', 'ROUTE_CHANGED'].includes(item.olderBoundary));
  }
  return page;
}
