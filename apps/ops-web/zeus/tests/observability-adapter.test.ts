import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  auditPath,
  createObservabilitySource,
  expectedRunningInstances,
  historyPath,
  historyQuery,
} from '../src/resources/observability';
import { jsonResponse, makeFetch, instance, fleetNode, fleetResponse, historySample, auditEvent } from './support';

describe('observability read adapter (Z12/Z15)', () => {
  it('builds the history query fixed at issue time: 1h/6h raw, 24h hour, limit 500', () => {
    const now = Date.parse('2026-12-17T10:00:00.000Z');
    const one = historyQuery(1, now);
    expect(one).toEqual({
      from: '2026-12-17T09:00:00.000Z',
      to: '2026-12-17T10:00:00.000Z',
      resolution: 'raw',
      limit: 500,
    });
    expect(historyQuery(6, now).resolution).toBe('raw');
    expect(historyQuery(6, now).from).toBe('2026-12-17T04:00:00.000Z');
    expect(historyQuery(24, now).resolution).toBe('hour');
    expect(historyQuery(24, now).from).toBe('2026-12-16T10:00:00.000Z');

    const url = new URL(historyPath('node/1', one), 'http://localhost');
    expect(url.pathname).toBe('/api/v1/apps/opsweave.ops/observability/nodes/node%2F1/history');
    expect(url.searchParams.get('limit')).toBe('500');
    expect(url.searchParams.get('resolution')).toBe('raw');
    expect(url.searchParams.get('from')).toBe('2026-12-17T09:00:00.000Z');
    expect(url.searchParams.get('to')).toBe('2026-12-17T10:00:00.000Z');

    const audit = new URL(auditPath('node-1'), 'http://localhost');
    expect(audit.pathname).toBe('/api/v1/audit');
    expect(audit.searchParams.get('subjectType')).toBe('node');
    expect(audit.searchParams.get('subjectId')).toBe('node-1');
    expect(audit.searchParams.get('limit')).toBe('40');
  });

  it('counts only expected-running instances', () => {
    const list = [
      instance({ id: 'a', desiredAction: 'RUN', state: 'READY' }),
      instance({ id: 'b', desiredAction: 'STOP', state: 'STOPPED' }),
      instance({ id: 'c', desiredAction: 'REMOVE', state: 'STOPPED' }),
      instance({ id: 'd', desiredAction: 'RUN', state: 'UNHEALTHY' }),
    ];
    expect(expectedRunningInstances(list).map((entry) => entry.id)).toEqual(['a', 'd']);
  });

  it('reads fleet/node/instances/history/audit from the Ops application projection only', async () => {
    const body = fleetResponse([fleetNode()]);
    const { fetchImpl, calls } = makeFetch(async (url) => {
      if (url.pathname.endsWith('/observability/fleet')) return jsonResponse(body);
      if (url.pathname.endsWith('/observability/nodes/node-1')) return jsonResponse(fleetNode());
      if (url.pathname.endsWith('/observability/nodes/node-1/instances')) return jsonResponse([instance()]);
      if (url.pathname.endsWith('/observability/nodes/node-1/history')) return jsonResponse([historySample()]);
      if (url.pathname === '/api/v1/audit') return jsonResponse([auditEvent()]);
      return jsonResponse({ code: 'NOT_FOUND' }, 404);
    });
    const source = createObservabilitySource({ fetchImpl });
    const signal = new AbortController().signal;

    expect(await source.fleet(signal)).toEqual({ kind: 'value', value: body });
    expect(await source.node('node-1', signal)).toMatchObject({ kind: 'value', value: { id: 'node-1' } });
    expect(await source.instances('node-1', signal)).toMatchObject({ kind: 'value' });
    expect(await source.audit('node-1', signal)).toMatchObject({ kind: 'value' });

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T10:00:00.000Z'));
    try {
      const history = await source.history('node-1', 1, signal);
      expect(history).toMatchObject({ kind: 'value' });
      if (history.kind === 'value') {
        expect(history.value.hours).toBe(1);
        expect(history.value.fromMs).toBe(Date.parse('2026-12-17T09:00:00.000Z'));
        expect(history.value.toMs).toBe(Date.parse('2026-12-17T10:00:00.000Z'));
        expect(history.value.truncated).toBe(false);
      }
      const historyCall = calls.find((call) => call.includes('/history')) ?? '';
      expect(historyCall).toContain('limit=500');
      expect(historyCall).toContain('resolution=raw');
    } finally {
      vi.useRealTimers();
    }

    expect(calls.every((call) => call.startsWith('/api/v1/apps/opsweave.ops/observability/') || call.startsWith('/api/v1/audit?'))).toBe(true);
  });

  it('flags possible truncation at the 500-sample cap', async () => {
    const samples = Array.from({ length: 500 }, (_, index) => historySample({ sampleId: index }));
    const { fetchImpl } = makeFetch(async () => jsonResponse(samples));
    const source = createObservabilitySource({ fetchImpl });
    const outcome = await source.history('node-1', 24, new AbortController().signal);
    expect(outcome).toMatchObject({ kind: 'value', value: { truncated: true, hours: 24 } });
  });

  it('maps HTTP errors to stable codes, ignores server sentences, and reads Retry-After', async () => {
    const { fetchImpl } = makeFetch(async () => jsonResponse(
      { code: 'RATE_LIMITED', message: 'server sentence', requestId: 'req-1' },
      429,
      { 'retry-after': '120' },
    ));
    const source = createObservabilitySource({ fetchImpl });
    const outcome = await source.fleet(new AbortController().signal);
    expect(outcome).toEqual({
      kind: 'http',
      status: 429,
      code: 'RATE_LIMITED',
      requestId: 'req-1',
      retryAfterMs: 120_000,
    });

    const plain = makeFetch(async () => jsonResponse('not json at all', 503));
    const plainSource = createObservabilitySource({ fetchImpl: plain.fetchImpl });
    expect(await plainSource.fleet(new AbortController().signal)).toEqual({
      kind: 'http',
      status: 503,
      code: 'HTTP_ERROR',
    });
  });

  it('returns invalid for a payload that is not the expected shape', async () => {
    const { fetchImpl } = makeFetch(async () => jsonResponse({ hello: 'world' }));
    const source = createObservabilitySource({ fetchImpl });
    expect(await source.fleet(new AbortController().signal)).toEqual({ kind: 'invalid' });
    expect(await source.node('node-1', new AbortController().signal)).toEqual({ kind: 'invalid' });
    expect(await source.audit('node-1', new AbortController().signal)).toEqual({ kind: 'invalid' });
  });

  it('returns offline when fetch rejects and lets an abort propagate', async () => {
    const down = makeFetch(async () => undefined);
    const source = createObservabilitySource({ fetchImpl: down.fetchImpl });
    expect(await source.fleet(new AbortController().signal)).toEqual({ kind: 'offline' });

    const controller = new AbortController();
    const hanging = makeFetch((_url, init) => new Promise<Response | undefined>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('The read was cancelled.', 'AbortError')));
    }));
    const hangingSource = createObservabilitySource({ fetchImpl: hanging.fetchImpl });
    const pending = hangingSource.fleet(controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('maps an HTTP-date Retry-After header onto retryAfterMs through the shared transport', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T10:00:00.000Z'));
    try {
      const { fetchImpl } = makeFetch(async () => jsonResponse(
        { code: 'RATE_LIMITED' },
        429,
        { 'retry-after': 'Thu, 17 Dec 2026 10:05:00 GMT' },
      ));
      const source = createObservabilitySource({ fetchImpl });
      expect(await source.fleet(new AbortController().signal)).toEqual({
        kind: 'http',
        status: 429,
        code: 'RATE_LIMITED',
        retryAfterMs: 300_000,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
});

it('distinguishes a scoped audit read from restrictions, mixed nodes and broken envelopes', async () => {
  const allowed = { seesAll: true, requested: { subjectType: 'node', mayRead: true }, readableSubjectTypes: [] };
  const denied = { seesAll: false, requested: { subjectType: 'node', mayRead: false }, readableSubjectTypes: [] };
  async function read(body: unknown) {
    const { fetchImpl } = makeFetch(async () => jsonResponse(body));
    return createObservabilitySource({ fetchImpl }).audit('node-1', new AbortController().signal);
  }
  expect(await read({ events: [], scope: allowed })).toEqual({ kind: 'value', value: [] });
  expect(await read({ events: [auditEvent()], scope: allowed })).toMatchObject({ kind: 'value' });
  expect(await read({ events: [], scope: denied })).toEqual({ kind: 'http', status: 403, code: 'FORBIDDEN' });
  for (const broken of [null, {}, { events: [] }, { scope: allowed }, { events: [auditEvent()], scope: denied },
    { events: [auditEvent(), auditEvent()], scope: allowed }, [auditEvent({ subjectId: 'node-2' })],
    [auditEvent({ subjectType: 'job' })], [auditEvent({ occurredAt: 'corrupt' })]]) {
    expect(await read(broken)).toEqual({ kind: 'invalid' });
  }
});
