import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, setCsrfToken } from '@opsweave/platform-client';
import { authGeneration } from '@opsweave/platform-client/auth-generation';
import { createTransport } from '@opsweave/platform-client/core/transport';

/**
 * Z06: the framework-free transport core.
 *
 * These tests drive the real `api` singleton through its documented ticket rule:
 * a request belongs to the session generation it was ISSUED in, and the 401 it
 * produces is stamped with that ticket - never with whatever generation happens
 * to be current when the response lands. Replay this rule on a plain state object.
 */

type Listener = (event: Event) => void;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function responseOf(status: number, body: string | null, headers: Record<string, string> = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(headers),
    text: async () => body ?? '',
  };
}

describe('Z06 transport tickets', () => {
  const previous = { window: (globalThis as unknown as { window?: unknown }).window, fetch: (globalThis as unknown as { fetch?: unknown }).fetch };
  let events: Event[];
  let session: { user: string | null; error: string | null };

  beforeEach(() => {
    events = [];
    session = { user: null, error: null };
    const listeners: Listener[] = [];
    (globalThis as unknown as { window?: unknown }).window = {
      dispatchEvent: (event: Event) => {
        events.push(event);
        for (const listener of listeners) listener(event);
        return true;
      },
      addEventListener: (type: string, listener: Listener) => {
        if (type === 'opsweave:unauthorized') listeners.push(listener);
      },
      removeEventListener: () => {},
    };
    // The session listener: a 401 from a superseded ticket is not evidence about
    // the session now in force, so it must not sign the new account out.
    (globalThis as unknown as { window: { addEventListener: (t: string, l: Listener) => void } }).window
      .addEventListener('opsweave:unauthorized', (event: Event) => {
        if (!authGeneration.acceptsEvent(event)) return;
        authGeneration.advance();
        session.user = null;
        session.error = null;
      });
  });

  afterEach(() => {
    (globalThis as unknown as { window?: unknown }).window = previous.window;
    (globalThis as unknown as { fetch?: unknown }).fetch = previous.fetch;
  });

  function login(user: string) {
    authGeneration.advance();
    session.user = user;
  }

  it('keeps a new session when an old JSON request answers 401', async () => {
    login('alice');
    const pendingResponse = deferred<ReturnType<typeof responseOf>>();
    (globalThis as unknown as { fetch: unknown }).fetch = () => pendingResponse.promise;
    const issuedAt = authGeneration.ticket();
    const inFlight = api.get('/api/v1/auth/me').catch((error: unknown) => error);

    login('bob');
    pendingResponse.resolve(responseOf(401, JSON.stringify({ code: 'UNAUTHORIZED', message: 'no session' })));
    const error = await inFlight;

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(401);
    expect(events).toHaveLength(1);
    expect((events[0] as CustomEvent).detail).toEqual({ generation: issuedAt });
    expect(authGeneration.acceptsEvent(events[0])).toBe(false);
    expect(session.user).toBe('bob');
  });

  it('an old 401 cannot clear a new session (text evidence)', async () => {
    login('alice');
    const pendingResponse = deferred<ReturnType<typeof responseOf>>();
    (globalThis as unknown as { fetch: unknown }).fetch = () => pendingResponse.promise;
    const issuedAt = authGeneration.ticket();
    const inFlight = api.text('/api/v1/incidents/i1/evidence/e1/content').catch((error: unknown) => error);

    login('bob');
    pendingResponse.resolve(responseOf(401, JSON.stringify({ code: 'UNAUTHORIZED', message: 'no session' })));
    const error = await inFlight;

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(401);
    expect((error as ApiError).code).toBe('UNAUTHORIZED');
    expect(events).toHaveLength(1);
    expect((events[0] as CustomEvent).detail).toEqual({ generation: issuedAt });
    expect(authGeneration.acceptsEvent(events[0])).toBe(false);
    // The old account's 401 body must not overwrite the new session either.
    expect(session.user).toBe('bob');
    expect(session.error).toBeNull();
  });

  it('an old text body is not committed after the session advances', async () => {
    login('alice');
    const pendingResponse = deferred<ReturnType<typeof responseOf>>();
    (globalThis as unknown as { fetch: unknown }).fetch = () => pendingResponse.promise;
    const issuedAt = authGeneration.ticket();
    const inFlight = api.text('/api/v1/incidents/i1/evidence/e1/content');

    login('bob');
    pendingResponse.resolve(responseOf(200, 'old evidence body', { 'x-evidence-bytes': '17', 'x-evidence-digest': 'sha256:old' }));
    const result = await inFlight;

    // The body belongs to the old ticket: a controller that checks the ticket it
    // captured before issuing the read refuses to commit it to the new session.
    if (authGeneration.accepts(issuedAt)) {
      session.error = null;
      session.user = result.text;
    }
    expect(session.user).toBe('bob');
    expect(session.error).toBeNull();
    expect(events).toHaveLength(0);
  });
});

describe('Z06 transport request shape', () => {
  const previousFetch = (globalThis as unknown as { fetch?: unknown }).fetch;

  afterEach(() => {
    (globalThis as unknown as { fetch?: unknown }).fetch = previousFetch;
  });

  it('sends same-origin credentials and the CSRF header on writes', async () => {
    const calls: { path: string; init: RequestInit }[] = [];
    (globalThis as unknown as { fetch: unknown }).fetch = async (path: string, init: RequestInit) => {
      calls.push({ path, init });
      return { status: 204, ok: true, headers: new Headers(), text: async () => '' };
    };
    setCsrfToken('csrf-token-1');
    try {
      await api.post('/api/v1/incidents', { title: 'x' });
      await api.patch('/api/v1/incidents/i1', { title: 'y' });
      await api.put('/api/v1/incidents/i1', { title: 'z' });
      await api.del('/api/v1/incidents/i1');
      await api.get('/api/v1/incidents');
    } finally {
      setCsrfToken('');
    }
    expect(calls.map((call) => call.init.method ?? 'GET')).toEqual(['POST', 'PATCH', 'PUT', 'DELETE', 'GET']);
    for (const call of calls) {
      expect(call.init.credentials).toBe('same-origin');
      const headers = new Headers(call.init.headers);
      if ((call.init.method ?? 'GET') === 'GET') {
        expect(headers.has('x-csrf-token')).toBe(false);
      } else {
        expect(headers.get('x-csrf-token')).toBe('csrf-token-1');
      }
    }
    expect(new Headers(calls[0].init.headers).get('content-type')).toBe('application/json');
    expect(new Headers(calls[0].init.headers).has('idempotency-key')).toBe(true);
  });

  it('keeps the ApiError fields and stable server code', async () => {
    (globalThis as unknown as { fetch: unknown }).fetch = async () =>
      responseOf(409, JSON.stringify({ code: 'REVISION_CONFLICT', message: 'stale revision', requestId: 'req-9', retryable: true }));
    const error = await api.post('/api/v1/incidents', {}).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 409,
      code: 'REVISION_CONFLICT',
      message: 'stale revision',
      requestId: 'req-9',
      retryable: true,
    });
  });

  it('preserves 429 Retry-After on thrown errors without exposing headers', async () => {
    const client = createTransport({ fetch: async () => new Response('{}', {
      status: 429, headers: { 'retry-after': '90' },
    }) });
    const error = await client.get('/api/v1/applications').catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status: 429, retryAfterMs: 90_000 });
    expect(error).not.toHaveProperty('headers');
  });

  it('keeps existing callers that pass no signal source-compatible', async () => {
    const seen: (AbortSignal | undefined)[] = [];
    (globalThis as unknown as { fetch: unknown }).fetch = async (_path: string, init: RequestInit) => {
      seen.push(init.signal ?? undefined);
      return responseOf(200, JSON.stringify({ ok: true }));
    };
    await expect(api.get<{ ok: boolean }>('/api/v1/auth/me')).resolves.toEqual({ ok: true });
    expect(seen[0]).toBeUndefined();
  });

  it('cancels an in-flight JSON read and text read through AbortSignal', async () => {
    (globalThis as unknown as { fetch: unknown }).fetch = (_path: string, init: RequestInit) => {
      if (!init.signal) return Promise.resolve(responseOf(200, 'uncancelled'));
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    };
    const jsonController = new AbortController();
    const json = api.get('/api/v1/auth/me', jsonController.signal);
    jsonController.abort(new DOMException('superseded', 'AbortError'));
    await expect(json).rejects.toMatchObject({ name: 'AbortError' });

    const textController = new AbortController();
    const text = api.text('/api/v1/incidents/i1/evidence/e1/content', textController.signal);
    textController.abort(new DOMException('superseded', 'AbortError'));
    await expect(text).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('Z06 pure transport entry with injected dependencies', () => {
  const previousFetch = (globalThis as unknown as { fetch?: unknown }).fetch;
  const previousWindow = (globalThis as unknown as { window?: unknown }).window;

  afterEach(() => {
    (globalThis as unknown as { fetch?: unknown }).fetch = previousFetch;
    (globalThis as unknown as { window?: unknown }).window = previousWindow;
  });

  it('uses the injected translator and unauthorized callback (no window required)', async () => {
    // Deliberately no window: a framework-free host must not need the DOM.
    (globalThis as unknown as { window?: unknown }).window = undefined;
    const notices: number[] = [];
    const transport = createTransport({
      translate: (key) => `custom:${key}`,
      unauthorized: (ticket) => notices.push(ticket),
    });
    let status = 500;
    (globalThis as unknown as { fetch: unknown }).fetch = async () =>
      responseOf(status, status === 500 ? '{}' : JSON.stringify({ code: 'UNAUTHORIZED', message: 'no session' }));

    const serverError = await transport.get('/api/v1/auth/me').catch((error: unknown) => error);
    expect(serverError).toBeInstanceOf(ApiError);
    expect((serverError as ApiError).message).toBe('custom:api.requestFailed');
    expect((serverError as ApiError).status).toBe(500);
    expect(notices).toHaveLength(0);

    status = 401;
    const ticket = authGeneration.ticket();
    const unauthorized = await transport.get('/api/v1/auth/me').catch((error: unknown) => error);
    expect((unauthorized as ApiError).status).toBe(401);
    expect((unauthorized as ApiError).code).toBe('UNAUTHORIZED');
    expect(notices).toEqual([ticket]);
  });
});

describe('Z16/R3 shared transport outcome API', () => {
  const previousWindow = (globalThis as unknown as { window?: unknown }).window;
  const previousFetch = (globalThis as unknown as { fetch?: unknown }).fetch;

  afterEach(() => {
    (globalThis as unknown as { window?: unknown }).window = previousWindow;
    (globalThis as unknown as { fetch?: unknown }).fetch = previousFetch;
    setCsrfToken('');
  });

  it('returns a value with status and the ticket the request was issued under', async () => {
    const transport = createTransport({
      fetch: (async () => responseOf(200, JSON.stringify({ nodes: [] }))) as unknown as typeof fetch,
    });
    const issued = authGeneration.ticket();
    const result = await transport.outcome<{ nodes: unknown[] }>('/api/v1/apps/opsweave.ops/observability/fleet');
    expect(result).toEqual({ kind: 'value', value: { nodes: [] }, status: 200, ticket: issued });
  });

  it('turns 204 and an empty success body into a value of undefined', async () => {
    let status = 204;
    const transport = createTransport({
      fetch: (async () => responseOf(status, '')) as unknown as typeof fetch,
    });
    await expect(transport.outcome('/api/v1/nothing')).resolves.toMatchObject({
      kind: 'value', value: undefined, status: 204,
    });
    status = 200;
    await expect(transport.outcome('/api/v1/nothing')).resolves.toMatchObject({
      kind: 'value', value: undefined, status: 200,
    });
  });

  it('returns the HTTP envelope fields and parses Retry-After delta-seconds', async () => {
    const transport = createTransport({
      fetch: (async () => responseOf(
        409,
        JSON.stringify({ code: 'REVISION_CONFLICT', message: 'stale revision', requestId: 'req-1', retryable: true }),
        { 'retry-after': '2' },
      )) as unknown as typeof fetch,
    });
    const result = await transport.outcome('/api/v1/incidents');
    expect(result).toMatchObject({
      kind: 'http',
      status: 409,
      code: 'REVISION_CONFLICT',
      message: 'stale revision',
      requestId: 'req-1',
      retryable: true,
      retryAfterMs: 2000,
    });
  });

  it('parses an HTTP-date Retry-After and ignores an unreadable one', async () => {
    const date = new Date(Date.now() + 3000).toUTCString();
    let header = date;
    const transport = createTransport({
      fetch: (async () => responseOf(429, JSON.stringify({ code: 'READ_RATE_LIMITED', retryable: true }), { 'retry-after': header })) as unknown as typeof fetch,
    });
    const dated = await transport.outcome('/api/v1/a');
    expect(dated).toMatchObject({ kind: 'http', status: 429, code: 'READ_RATE_LIMITED', retryable: true });
    if (dated.kind === 'http') {
      expect(dated.retryAfterMs).toBeGreaterThanOrEqual(0);
      expect(dated.retryAfterMs).toBeLessThanOrEqual(3000);
    }
    header = 'not-a-date';
    const unreadable = await transport.outcome('/api/v1/a');
    expect(unreadable.kind).toBe('http');
    if (unreadable.kind === 'http') expect(unreadable.retryAfterMs).toBeUndefined();
  });

  it('returns invalid for a non-JSON success body, a non-JSON error body keeps HTTP_ERROR', async () => {
    let body = '<html>not json</html>';
    let status = 200;
    const transport = createTransport({
      fetch: (async () => responseOf(status, body)) as unknown as typeof fetch,
    });
    await expect(transport.outcome('/api/v1/a')).resolves.toMatchObject({ kind: 'invalid', status: 200 });
    status = 502;
    body = '<html>bad gateway</html>';
    const error = await transport.outcome('/api/v1/a');
    expect(error).toMatchObject({ kind: 'http', status: 502, code: 'HTTP_ERROR', retryable: false });
    if (error.kind === 'http') expect(error.message).toBeUndefined();
  });

  it('lets a caller validate a JSON shape and marks a rejected shape invalid', async () => {
    const transport = createTransport({
      fetch: (async () => responseOf(200, JSON.stringify({ wrong: true }))) as unknown as typeof fetch,
    });
    type Fleet = { nodes: unknown[] };
    const isFleet = (value: unknown): value is Fleet =>
      Boolean(value) && typeof value === 'object' && Array.isArray((value as Fleet).nodes);
    const rejected = await transport.outcome<Fleet>('/api/v1/a', { validate: isFleet });
    expect(rejected).toMatchObject({ kind: 'invalid', status: 200 });
  });

  it('returns offline when fetch rejects without an abort', async () => {
    const transport = createTransport({
      fetch: (async () => { throw new TypeError('Failed to fetch'); }) as unknown as typeof fetch,
    });
    const issued = authGeneration.ticket();
    await expect(transport.outcome('/api/v1/a')).resolves.toEqual({ kind: 'offline', ticket: issued });
  });

  it('rethrows an AbortError for an aborted signal instead of returning offline', async () => {
    const transport = createTransport({
      fetch: ((_path: string, init?: RequestInit) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      })) as unknown as typeof fetch,
    });
    const controller = new AbortController();
    const pending = transport.outcome('/api/v1/a', { signal: controller.signal });
    controller.abort(new DOMException('superseded', 'AbortError'));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('captures the ticket before fetch, and a stale 401 returns http without dispatching unauthorized', async () => {
    const dispatched: Event[] = [];
    const unauthorized = vi.fn();
    (globalThis as unknown as { window?: unknown }).window = {
      dispatchEvent: (event: Event) => { dispatched.push(event); return true; },
    };
    const deferredResponse = deferred<ReturnType<typeof responseOf>>();
    const transport = createTransport({
      fetch: (() => deferredResponse.promise) as unknown as typeof fetch,
      unauthorized,
    });
    const issued = authGeneration.ticket();
    const pending = transport.outcome('/api/v1/auth/me');
    authGeneration.advance();
    deferredResponse.resolve(responseOf(401, JSON.stringify({ code: 'UNAUTHORIZED', message: 'no session' })));
    const result = await pending;
    expect(result).toMatchObject({ kind: 'http', status: 401, code: 'UNAUTHORIZED', ticket: issued });
    expect(authGeneration.ticket()).not.toBe(issued);
    expect(dispatched).toHaveLength(0);
    expect(unauthorized).not.toHaveBeenCalled();
  });

  it('keeps the same-origin credentials and CSRF header rules on writes', async () => {
    const calls: { path: string; init: RequestInit }[] = [];
    const transport = createTransport({
      fetch: (async (path: string, init: RequestInit) => {
        calls.push({ path, init });
        return responseOf(200, '{}');
      }) as unknown as typeof fetch,
    });
    setCsrfToken('csrf-outcome');
    await transport.outcome('/api/v1/incidents', { method: 'POST', body: JSON.stringify({ title: 'x' }) });
    await transport.outcome('/api/v1/incidents');
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.init.credentials).toBe('same-origin');
    const writeHeaders = new Headers(calls[0].init.headers);
    expect(writeHeaders.get('x-csrf-token')).toBe('csrf-outcome');
    expect(writeHeaders.get('content-type')).toBe('application/json');
    expect(new Headers(calls[1].init.headers).has('x-csrf-token')).toBe(false);
  });
});
