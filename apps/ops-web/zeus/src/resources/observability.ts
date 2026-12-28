import { nodeAudit } from '@opsweave/platform-client/audit-scope';
import type { AuditEvent, InstanceView } from '@opsweave/platform-client/contracts';
import { createTransport, type RequestOutcome } from '@opsweave/platform-client/core/transport';
import type { FleetNode, FleetResponse, HistorySample, HistoryWindowHours } from '../../../src/observability-model';
import { resolutionFor } from '../../../src/observability-model';
import type { ReadOutcome } from './read-port';

/**
 * Observability read adapter (host contract H3, 02-experience.md §2).
 *
 * All paths are relative to `/api/v1` on the Kernel origin; ids are percent-encoded
 * and query strings are built through URLSearchParams. Nothing here invents a
 * fallback endpoint: an Ops read goes to the Ops application projection only.
 */

export const OPS_BASE = '/api/v1/apps/opsweave.ops/observability';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** The ticket a request was issued under; echoed in errors so the session can reject stale 401s. */
export interface RequestTicket {
  sessionEpoch: number;
  grantEpoch: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isFleetResponse(body: unknown): body is FleetResponse {
  return isRecord(body)
    && Array.isArray(body.nodes)
    && typeof body.staleAfterSeconds === 'number'
    && Array.isArray(body.covers)
    && Array.isArray(body.doesNotCover);
}

function isFleetNode(body: unknown): body is FleetNode {
  return isRecord(body) && typeof body.id === 'string' && typeof body.name === 'string' && typeof body.status === 'string';
}

function isInstanceList(body: unknown): body is InstanceView[] {
  return Array.isArray(body)
    && body.every((entry) => isRecord(entry)
      && typeof entry.id === 'string'
      && typeof entry.desiredAction === 'string'
      && typeof entry.slot === 'number');
}

function isHistorySamples(body: unknown): body is HistorySample[] {
  return Array.isArray(body)
    && body.every((entry) => isRecord(entry)
      && typeof entry.observedAt === 'string'
      && typeof entry.generation === 'number');
}

export interface HistoryQuery {
  from: string;
  to: string;
  resolution: 'raw' | 'hour';
  limit: 500;
}

/**
 * The history query for one window, fixed at issue time. 1h and 6h ask for raw
 * samples, 24h for hour buckets; the cap is always 500.
 */
export function historyQuery(hours: HistoryWindowHours, nowMs: number): HistoryQuery {
  return {
    from: new Date(nowMs - hours * 3_600_000).toISOString(),
    to: new Date(nowMs).toISOString(),
    resolution: resolutionFor(hours),
    limit: 500,
  };
}

export function historyPath(nodeId: string, query: HistoryQuery): string {
  const search = new URLSearchParams({
    limit: String(query.limit),
    resolution: query.resolution,
    from: query.from,
    to: query.to,
  });
  return `${OPS_BASE}/nodes/${encodeURIComponent(nodeId)}/history?${search.toString()}`;
}

export function auditPath(nodeId: string): string {
  const search = new URLSearchParams({ subjectType: 'node', subjectId: nodeId, limit: '40' });
  return `/api/v1/audit?${search.toString()}`;
}

/** The samples plus the exact window and window size they were requested for. */
export interface HistoryWindowResult {
  samples: HistorySample[];
  hours: HistoryWindowHours;
  fromMs: number;
  toMs: number;
  /** True when the kernel returned the 500-row cap: older samples may be truncated. */
  truncated: boolean;
}

export const HISTORY_LIMIT = 500;

/**
 * Only the instances the node is expected to run count toward "ready of desired".
 * A row the kernel still stores with another desired action (stopped, removed) is
 * inventory, not a running copy, and a heartbeat loss is never rendered as "stopped".
 */
export function expectedRunningInstances(instances: InstanceView[]): InstanceView[] {
  return instances.filter((instance) => instance.desiredAction === 'RUN');
}

export interface ObservabilitySource {
  fleet(signal: AbortSignal): Promise<ReadOutcome<FleetResponse>>;
  node(nodeId: string, signal: AbortSignal): Promise<ReadOutcome<FleetNode>>;
  instances(nodeId: string, signal: AbortSignal): Promise<ReadOutcome<InstanceView[]>>;
  history(nodeId: string, hours: HistoryWindowHours, signal: AbortSignal): Promise<ReadOutcome<HistoryWindowResult>>;
  audit(nodeId: string, signal: AbortSignal): Promise<ReadOutcome<AuditEvent[]>>;
}

export interface SourceOptions {
  /** Test seam only; production uses the shared transport's default (global fetch at call time). */
  fetchImpl?: FetchLike;
  /** Same origin by default; tests inject an origin-free fetch stub. */
  base?: string;
}

/** Map the shared transport outcome onto the port's read outcome (drops ticket/status metadata). */
export function toReadOutcome<T>(result: RequestOutcome<T>): ReadOutcome<T> {
  if (result.kind === 'value') {
    if (result.value === undefined || result.value === null) return { kind: 'invalid' };
    return { kind: 'value', value: result.value };
  }
  if (result.kind === 'http') {
    return {
      kind: 'http',
      status: result.status,
      code: result.code,
      ...(result.requestId === undefined ? {} : { requestId: result.requestId }),
      ...(result.retryAfterMs === undefined ? {} : { retryAfterMs: result.retryAfterMs }),
    };
  }
  if (result.kind === 'invalid') return { kind: 'invalid' };
  return { kind: 'offline' };
}

export function createObservabilitySource(options: SourceOptions = {}): ObservabilitySource {
  // One shared-transport instance per source: same-origin credentials, stable code/requestId,
  // Retry-After -> retryAfterMs, abort propagation and the generation ticket are the transport's
  // rules; this adapter only maps its RequestOutcome onto ReadOutcome.
  const transport = options.fetchImpl
    ? createTransport({ fetch: options.fetchImpl as unknown as typeof fetch })
    : createTransport();
  const base = options.base ?? '';

  async function getJson<T>(
    path: string,
    signal: AbortSignal,
    validate: (body: unknown) => body is T,
  ): Promise<ReadOutcome<T>> {
    try {
      const result = await transport.outcome<T>(base + path, {
        signal,
        validate,
        headers: { accept: 'application/json' },
      });
      return toReadOutcome(result);
    } catch (error) {
      // The transport rethrows only an aborted signal; a plain network failure is `offline`.
      if (signal.aborted) throw error;
      return { kind: 'offline' };
    }
  }

  return {
    fleet: (signal) => getJson(`${OPS_BASE}/fleet`, signal, isFleetResponse),
    node: (nodeId, signal) => getJson(`${OPS_BASE}/nodes/${encodeURIComponent(nodeId)}`, signal, isFleetNode),
    instances: (nodeId, signal) => getJson(`${OPS_BASE}/nodes/${encodeURIComponent(nodeId)}/instances`, signal, isInstanceList),
    history: async (nodeId, hours, signal) => {
      const toMs = Date.now();
      const query = historyQuery(hours, toMs);
      const outcome = await getJson(historyPath(nodeId, query), signal, isHistorySamples);
      if (outcome.kind !== 'value') return outcome;
      return {
        kind: 'value',
        value: {
          samples: outcome.value,
          hours,
          fromMs: toMs - hours * 3_600_000,
          toMs,
          truncated: outcome.value.length >= HISTORY_LIMIT,
        },
      };
    },
    audit: async (nodeId, signal) => {
      const outcome = await getJson(auditPath(nodeId), signal, (body): body is object => isRecord(body) || Array.isArray(body));
      if (outcome.kind !== 'value') return outcome;
      const audit = nodeAudit(outcome.value, nodeId);
      return audit.kind === 'denied' ? { kind: 'http', status: 403, code: 'FORBIDDEN' } : audit;
    },
  };
}
