import { authGeneration, unauthorizedDetail, type Generation } from '../auth-generation';
import type { PackageResult } from '../contracts';
import { resolveInitialLocale, translate, type MessageKey, type TranslateParams } from './messages';

/**
 * Framework-free transport core.
 *
 * Everything the two hosts share about a request lives here: same-origin
 * credentials, the CSRF header on writes, idempotency keys, stable error codes,
 * `ApiError` fields, and the session ticket a request was issued under. The
 * transport is independent of the router and renderer.
 */

export class ApiError extends Error {
  status: number;
  code: string;
  requestId?: string;
  retryable: boolean;
  retryAfterMs?: number;

  constructor(status: number, code: string, message: string, requestId?: string, retryable = false) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.retryable = retryable;
  }
}

let csrfToken = '';

export function setCsrfToken(token: string) {
  csrfToken = token;
}

export function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `idem-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

/**
 * What a kernel error route answers with. The four fields are the ones the
 * kernel guarantees; a non-JSON body is carried as `message` only.
 */
type ErrorEnvelope = { code?: string; message?: string; requestId?: string; retryable?: boolean };

/** Retry-After as delta-seconds or an HTTP-date, in milliseconds from `nowMs`. */
function parseRetryAfterMs(value: string | null, nowMs: number): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Math.max(0, Number(trimmed) * 1000);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - nowMs);
}

export interface EvidenceText {
  text: string;
  digest: string | null;
  contentType: string | null;
  bytes: number | null;
}

/**
 * What a framework-free caller receives instead of a thrown `ApiError`.
 *
 * `ticket` is the session generation the request was ISSUED in (read before
 * the first `await`), so a caller can classify a stale 401/403 against the
 * session that actually issued it. The outcome path never signs anyone out:
 * it does not dispatch `opsweave:unauthorized` and it never throws `ApiError`.
 */
export type RequestOutcome<T> =
  | { kind: 'value'; value: T; status: number; ticket: Generation }
  | {
      kind: 'http';
      status: number;
      code: string;
      message?: string;
      requestId?: string;
      retryable: boolean;
      retryAfterMs?: number;
      ticket: Generation;
    }
  | { kind: 'offline'; ticket: Generation }
  | { kind: 'invalid'; status: number; ticket: Generation };

/** Options for `outcome<T>()`: a normal fetch init plus an optional shape guard. */
export interface OutcomeInit<T> extends RequestInit {
  /** Reject a syntactically valid JSON body whose shape this caller cannot use. */
  validate?: (body: unknown) => body is T;
}

export interface TransportOptions {
  /** Injected by a host that holds its own locale; defaults to the pure catalog. */
  translate?: (key: MessageKey, params?: TranslateParams) => string;
  /**
   * Injected by a host with its own session controller; defaults to dispatching
   * `opsweave:unauthorized` stamped with the ticket the request was issued under.
   */
  unauthorized?: (ticket: Generation) => void;
  /** Test seam: defaults to the global `fetch` at call time. */
  fetch?: typeof fetch;
}

export type Transport = ReturnType<typeof createTransport>;

export function createTransport(options: TransportOptions = {}) {
  const t = options.translate ?? ((key: MessageKey, params?: TranslateParams) =>
    translate(resolveInitialLocale(), key, params));
  const notifyUnauthorized = options.unauthorized ?? ((ticket: Generation) => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('opsweave:unauthorized', { detail: unauthorizedDetail(ticket) }));
    }
  });
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));

  /** The header rules shared by the throwing and outcome paths. */
  function requestHeaders(init: RequestInit): Headers {
    const headers = new Headers(init.headers);
    if (!headers.has('content-type') && init.body && !(init.body instanceof Blob)) {
      headers.set('content-type', 'application/json');
    }
    if (csrfToken && init.method && init.method !== 'GET' && init.method !== 'HEAD') {
      headers.set('x-csrf-token', csrfToken);
    }
    return headers;
  }

  async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
    // The generation this request belongs to, read before the first `await`: a login or a
    // logout during the flight makes the result stale, and a stale 401 must not sign out the
    // session established after it went out (see auth-generation.ts).
    const ticket = authGeneration.ticket();
    const headers = requestHeaders(init);
    const response = await doFetch(path, { ...init, headers, credentials: 'same-origin' });
    init.signal?.throwIfAborted();
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    init.signal?.throwIfAborted();
    let body: ErrorEnvelope | null = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = { message: text }; }
    if (!response.ok) {
      if (response.status === 401) notifyUnauthorized(ticket);
      const error = new ApiError(
        response.status,
        body?.code || 'HTTP_ERROR',
        body?.message || t('api.requestFailed', { status: response.status }),
        body?.requestId,
        Boolean(body?.retryable),
      );
      if (response.status === 429) {
        const delay = parseRetryAfterMs(response.headers.get('retry-after'), Date.now());
        if (delay !== undefined && Number.isSafeInteger(delay)) error.retryAfterMs = delay;
      }
      throw error;
    }
    // The route contract types the payload and only the route knows it; the double assertion
    // is the one place that gap is stated, instead of an `any` the whole module leaked.
    return body as unknown as T;
  }

  /**
   * Outcome-returning request for a host that owns its own session state.
   *
   * Same transport rules as `request()` (ticket before fetch, same-origin
   * credentials, CSRF on non-GET/HEAD writes, content-type default), but every
   * result is a `RequestOutcome` value: no `ApiError` throw, no
   * `opsweave:unauthorized` dispatch. Only an aborted signal still throws.
   */
  async function outcome<T>(path: string, init: OutcomeInit<T> = {}): Promise<RequestOutcome<T>> {
    const ticket = authGeneration.ticket();
    const { validate, ...requestInit } = init;
    const signal = requestInit.signal;
    signal?.throwIfAborted();
    const headers = requestHeaders(requestInit);
    let response: Response;
    try {
      response = await doFetch(path, { ...requestInit, headers, credentials: 'same-origin' });
    } catch (error) {
      if (signal?.aborted) {
        signal.throwIfAborted();
        throw error;
      }
      return { kind: 'offline', ticket };
    }
    signal?.throwIfAborted();
    if (response.status === 204) {
      return { kind: 'value', value: undefined as T, status: response.status, ticket };
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      if (signal?.aborted) {
        signal.throwIfAborted();
        throw error;
      }
      return { kind: 'offline', ticket };
    }
    signal?.throwIfAborted();

    if (!response.ok) {
      let envelope: ErrorEnvelope | null = null;
      try { envelope = text ? JSON.parse(text) : null; } catch { envelope = null; }
      const record = envelope && typeof envelope === 'object' && !Array.isArray(envelope)
        ? envelope
        : {};
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), Date.now());
      return {
        kind: 'http',
        status: response.status,
        code: typeof record.code === 'string' && record.code.length > 0 ? record.code : 'HTTP_ERROR',
        ...(typeof record.message === 'string' ? { message: record.message } : {}),
        ...(typeof record.requestId === 'string' ? { requestId: record.requestId } : {}),
        retryable: Boolean(record.retryable),
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        ticket,
      };
    }

    // 204 and an empty success body both mean "the route returned no entity".
    if (text === '') {
      return { kind: 'value', value: undefined as T, status: response.status, ticket };
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return { kind: 'invalid', status: response.status, ticket };
    }
    if (validate && !validate(body)) {
      return { kind: 'invalid', status: response.status, ticket };
    }
    return { kind: 'value', value: body as T, status: response.status, ticket };
  }

  return {
    get: <T>(path: string, signal?: AbortSignal, headers?: Record<string, string>) => request<T>(path, { signal, headers }),
    outcome,
    postWithHeaders: <T>(path: string, body: unknown, headers: Record<string, string>) =>
      request<T>(path, { method: 'POST', body: JSON.stringify(body), headers }),
    // Every POST is one operator action, and the kernel refuses the deployment routes without
    // this header - the install wizard could not deploy anything until it was sent. A caller
    // that retries the *same* logical operation must pass its own stable key, which is exactly
    // what the studio editor does for draft saves.
    post: <T>(path: string, body: unknown = {}, idempotencyKey?: string) =>
      request<T>(path, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { 'idempotency-key': idempotencyKey ?? newIdempotencyKey() },
      }),
    patch: <T>(path: string, body: unknown = {}) =>
      request<T>(path, { method: 'PATCH', body: JSON.stringify(body) }),
    put: <T>(path: string, body: unknown = {}, extraHeaders: Record<string, string> = {}) =>
      request<T>(path, { method: 'PUT', body: JSON.stringify(body), headers: extraHeaders }),
    del: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
    /**
     * A read whose body is not JSON: evidence content.
     *
     * The bytes are returned as text and NEVER parsed into anything renderable - the caller
     * puts them in a text node. The three headers travel with the body because they are the
     * kernel's own statement about it: the digest it recomputed, the byte count it verified,
     * and the stored type. An error answer is still the JSON envelope, so its code is read
     * here rather than turned into a generic failure.
     *
     * The session ticket is captured BEFORE the request so a 401 is stamped with the session
     * that issued it; the branch happens after the response, and reading the ticket there
     * would stamp an old account's 401 with the new session's generation and sign out the
     * account that just logged in.
     */
    text: async (path: string, signal?: AbortSignal): Promise<EvidenceText> => {
      const ticket = authGeneration.ticket();
      const response = await doFetch(path, { credentials: 'same-origin', signal });
      signal?.throwIfAborted();
      if (!response.ok) {
        const raw = await response.text();
        signal?.throwIfAborted();
        let body: ErrorEnvelope | null = null;
        try { body = raw ? JSON.parse(raw) : null; } catch { body = { message: raw }; }
        if (response.status === 401) notifyUnauthorized(ticket);
        throw new ApiError(
          response.status,
          body?.code || 'HTTP_ERROR',
          body?.message || t('api.requestFailed', { status: response.status }),
          body?.requestId,
          Boolean(body?.retryable),
        );
      }
      const headerBytes = response.headers.get('x-evidence-bytes');
      const text = await response.text();
      signal?.throwIfAborted();
      return {
        text,
        digest: response.headers.get('x-evidence-digest'),
        contentType: response.headers.get('x-evidence-content-type'),
        bytes: headerBytes === null ? null : Number(headerBytes),
      };
    },
    uploadPackage: async (file: File): Promise<PackageResult> => {
      const response = await doFetch('/api/v1/plugins/packages', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'content-type': 'application/octet-stream',
          'x-csrf-token': csrfToken,
          'idempotency-key': newIdempotencyKey(),
        },
        body: file,
      });
      const text = await response.text();
      let body: ErrorEnvelope | null = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = { message: text }; }
      if (!response.ok) {
        throw new ApiError(
          response.status,
          body?.code || 'UPLOAD_FAILED',
          body?.message || t('api.packageUploadFailed'),
          body?.requestId,
          Boolean(body?.retryable),
        );
      }
      return body as unknown as PackageResult;
    },
    gatewayGet: <T>(pluginId: string, path: string) =>
      request<T>(`/api/v1/gateway/${encodeURIComponent(pluginId)}${path}`),
    gatewayPost: <T>(pluginId: string, path: string, body: unknown, idempotencyKey?: string) =>
      request<T>(`/api/v1/gateway/${encodeURIComponent(pluginId)}${path}`, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: idempotencyKey ? { 'idempotency-key': idempotencyKey } : {},
      }),
  };
}

/** The shared transport singleton. */
export const api = createTransport();
