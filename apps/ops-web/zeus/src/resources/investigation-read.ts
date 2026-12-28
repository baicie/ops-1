import { createEffect, createMemo, createSignal, inject, onCleanup } from '@zeus-js/zeus';
import { ApiError, createTransport } from '@opsweave/platform-client/core/transport';
import { selectIncidentHost, type EntityPage, type EntityDetailView } from '../../../src/entity-model';
import type { IncidentListPayload } from '../../../src/incident-model';
import type { InvestigationRun, InvestigationProviderList } from '../../../src/investigation-model';
import { useSession } from '../context';
import { visible } from '../shell/visibility';
import { IncidentScopeLost, missingIncident } from './investigation-scope';
import { toReadOutcome } from './observability';
import { createReadPort, type ReadState, type ReadOutcome, type ReadPortHandle } from './read-port';

const transport = createTransport({ unauthorized: () => {} }); // Route text 401s through the scoped read port, too.
const record = (item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item);
export const validId = (item: unknown): item is string => typeof item === 'string' && /^[\w-]+$/.test(item);
const instant = (item: unknown) => typeof item === 'string' && Number.isFinite(Date.parse(item));
const strings = (a: unknown) => Array.isArray(a) && a.every(item => typeof item === 'string');
const counters = (item: unknown, keys: string[]) => record(item) && keys.every(key =>
  typeof item[key] === 'number' && Number.isSafeInteger(item[key]) && item[key] >= 0);
const citationList = (a: unknown) => Array.isArray(a) && a.every(item =>
  record(item) && validId(item.evidenceId) && ['STORED', 'LEGACY_REFERENCE'].includes(String(item.contentStatus)));

export function validRun(value: unknown, incidentId: string): value is InvestigationRun {
  if (!record(value) || value.incidentId !== incidentId || !validId(value.runId) || value.isHumanVerdict !== false
    || !instant(value.startedAt) || !instant(value.deadlineAt)
    || typeof value.idempotencyKey !== 'string' || value.hypothesisKind !== 'AI_HYPOTHESIS'
    || !counters(value.usage, ['steps', 'toolCalls', 'queries', 'transcriptEvidenceOmitted', 'totalTokens', 'retries'])
    || !counters(value.budget, ['maxSteps', 'maxToolCalls', 'maxQueries', 'tokenBudget', 'deadlineSeconds', 'maxRetries', 'toolTimeoutMs'])
    || !['RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED', 'CANCELLED', 'EXPIRED', 'BUDGET_EXHAUSTED', 'STOPPED'].includes(String(value.status))
    || (value.review !== null && (!record(value.review) || !['ACCEPTED', 'REJECTED'].includes(String(value.review.decision))
      || value.review.isHumanVerdict !== false || !validId(value.review.reviewedBy) || !instant(value.review.reviewedAt) || typeof value.review.note !== 'string'))) return false;
  return Array.isArray(value.hypotheses) && value.hypotheses.every(item => record(item) && validId(item.hypothesisId)
      && instant(item.createdAt) && (item.previousRevisionId === null || validId(item.previousRevisionId))
      && item.isHumanVerdict === false && typeof item.statement === 'string' && strings(item.gapCodes)
      && citationList(item.supportingEvidence) && citationList(item.contradictingEvidence))
    && Array.isArray(value.evidenceGaps) && value.evidenceGaps.every(item => record(item) && validId(item.gapId)
      && instant(item.createdAt) && instant(item.updatedAt) && strings(item.resolvedByEvidenceIds))
    && Array.isArray(value.toolInvocations) && value.toolInvocations.every(item => record(item) && validId(item.invocationId)
      && instant(item.startedAt) && counters(item, ['durationMs', 'attempt']))
    && Array.isArray(value.assessments) && value.assessments.every(item => record(item) && validId(item.hypothesisId))
    && Array.isArray(value.verifications) && value.verifications.every(item => record(item) && validId(item.verificationId) && instant(item.createdAt) && Array.isArray(item.actualEvidenceRefs));
}

async function get<T>(path: string, signal: AbortSignal, validate: (body: unknown) => body is T) {
  return toReadOutcome(await transport.outcome<T>(path, { signal, validate }));
}

export const runsPath = (id: string) => '/api/v1/incidents/' + encodeURIComponent(id) + '/investigations';

export function readIncidents(signal: AbortSignal) {
  return get('/api/v1/incidents?limit=20', signal, (body): body is IncidentListPayload =>
    record(body) && Array.isArray(body.items) && body.items.length <= 20
    && body.items.every(item => record(item) && validId(item.id) && typeof item.title === 'string' && instant(item.startedAt)
      && typeof item.status === 'string' && typeof item.severity === 'string' && (item.owner == null || typeof item.owner === 'string')
      && Array.isArray(item.evidenceRefs) && (item.relatedEntity == null || typeof item.relatedEntity === 'string'))
    && new Set(body.items.map(item => item.id)).size === body.items.length);
}

export function readRuns(id: string, signal: AbortSignal) {
  return get(runsPath(id), signal, (body): body is InvestigationRun[] =>
    Array.isArray(body) && body.length <= 20 && body.every(item => validRun(item, id))
    && new Set(body.map(item => item.runId)).size === body.length);
}

export function readProviders(signal: AbortSignal) {
  return get('/api/v1/investigation-providers', signal, (body): body is InvestigationProviderList =>
    record(body) && Array.isArray(body.items) && body.items.every(item => record(item)
      && typeof item.providerId === 'string' && /^[a-z0-9][a-z0-9_.-]{2,63}$/.test(item.providerId)
      && typeof item.displayName === 'string' && typeof item.enabled === 'boolean')
    && new Set(body.items.map(item => item.providerId)).size === body.items.length);
}

export async function readCitation(incident: string, evidence: string, signal: AbortSignal): Promise<ReadOutcome<string>> {
  try {
    const path = '/api/v1/incidents/' + encodeURIComponent(incident) + '/evidence/' + encodeURIComponent(evidence) + '/content';
    const data = await transport.text(path, signal);
    return { kind: 'value', value: data.text };
  } catch (error) {
    if (error instanceof ApiError) return { kind: 'http', code: error.code, status: error.status };
    throw error;
  }
}

export async function readEntity(id: string, asOf: string, locator: string | null, signal: AbortSignal):
Promise<ReadOutcome<EntityDetailView | 'unlinked' | 'no-metadata'>> {
  const hosts = await get('/api/v1/entities?incidentId=' + encodeURIComponent(id) + '&entityType=HOST&limit=50', signal,
    (body): body is EntityPage => record(body) && record(body.scope) && body.scope.incidentId === id
      && validId(body.scope.workspaceId) && Array.isArray(body.items) && body.items.length <= 50
      && body.items.every(host => record(host) && validId(host.entityId) && host.entityType === 'HOST'
        && host.workspaceId === (body.scope as Record<string, unknown>).workspaceId
        && typeof host.nativeId === 'string' && typeof host.displayName === 'string'));
  if (hosts.kind !== 'value') return hosts;
  const host = selectIncidentHost(hosts.value.items, locator);
  if (!host) return { kind: 'value', value: hosts.value.items.length ? 'unlinked' : 'no-metadata' };
  signal.throwIfAborted();
  const query = new URLSearchParams({ incidentId: id, asOf });
  return get('/api/v1/entities/' + encodeURIComponent(host.entityId) + '?' + query.toString(), signal,
    (body): body is EntityDetailView => record(body) && record(body.entity) && body.entity.entityId === host.entityId
      && body.entity.workspaceId === host.workspaceId && body.entity.entityType === 'HOST'
      && typeof body.entity.sourceRef === 'string' && record(body.source) && instant(body.asOf)
      && Array.isArray(body.relatedEntities) && body.relatedEntities.every(item => record(item) && item.workspaceId === host.workspaceId)
      && Array.isArray(body.metrics) && body.metrics.every(item => record(item) && item.entityId === host.entityId && item.workspaceId === host.workspaceId)
      && Array.isArray(body.relations) && body.relations.every(item => record(item) && item.workspaceId === host.workspaceId
        && instant(item.validFrom) && (item.validTo === null || instant(item.validTo))));
}

/** Each query has one owner, one ticket and a bounded attempt, including text evidence. */
export function investigationRead<T>(
  resource: () => string | null, read: (signal: AbortSignal) => Promise<ReadOutcome<T>>, incidentId?: string,
) {
  const session = useSession();
  const onLost = inject(IncidentScopeLost, null);
  const sessionEpoch = createMemo(() => session.state().sessionEpoch);
  const grantEpoch = createMemo(() => session.state().grantEpoch);
  const allowed = createMemo(() => session.state().phase === 'authenticated' && session.canOpenOps());
  const key = createMemo(resource);
  const [revision, bump] = createSignal(0);
  const [state, update] = createSignal<ReadState<T>>({ phase: 'idle' });
  function receive(value: ReadState<T>) {
    update(value);
    if (incidentId && value.phase === 'missing' && missingIncident(value.error)) onLost?.(incidentId, value.error);
  }
  let port: ReadPortHandle<T> | undefined;
  let awake = visible();
  let generation = 0;
  createEffect(() => {
    if (awake === visible()) return;
    awake = visible();
    const ticket = ++generation;
    if (!awake) { port?.pause(); return; }
    queueMicrotask(async () => {
      if (ticket !== generation || !allowed()) return;
      await session.reverify(true);
      if (ticket === generation && allowed()) port?.resume();
    });
  });
  onCleanup(() => { generation++; });
  createEffect(() => {
    revision();
    const name = key();
    update({ phase: 'idle' });
    if (!name || !allowed()) return;
    const scope = { sessionEpoch: sessionEpoch(), grantEpoch: grantEpoch(), resource: name };
    const next = createReadPort<T>({
      scope, read,
      isCurrent: () => allowed() && scope.sessionEpoch === session.state().sessionEpoch
        && scope.grantEpoch === session.state().grantEpoch && name === key(),
      onUnauthorized: () => session.onUnauthorized(scope),
      onDenied: () => { void session.reverify(true); },
    });
    port = next;
    next.subscribe(receive);
    onCleanup(() => { next.dispose(); port = undefined; });
    if (awake) void next.refresh(); else next.pause();
  });
  const data = createMemo(() => {
    const value = state();
    return 'value' in value ? value.value : null;
  });
  const fresh = () => {
    const current = state();
    return current.phase === 'ready' && !current.refreshing;
  };
  return {
    state, data, fresh,
    refresh: () => port?.refresh() ?? Promise.resolve(bump(previous => previous + 1)),
    deny: (status: number, code: string) => {
      port?.dispose();
      port = undefined;
      receive({ phase: status === 404 ? 'missing' : 'denied', error: { kind: 'http', status, code } });
    },
  };
}
