import { api, newIdempotencyKey } from './transport';

/** Nothing from the credential-bearing closure is exposed as a host property. */
interface GatewayScope {
  pluginId: string;
  owner: AbortSignal;
  current: () => boolean;
  /** A single identity + activation review, owned by the host. */
  reviewing?: () => Promise<void> | undefined;
  unauthorized: () => void;
  csrf: () => string;
}

function failure(code: string, status?: number) {
  return Object.assign(new Error(code), { code, ...(status ? { status } : {}) });
}

function gatewayPath(pluginId: string, path: string) {
  if (typeof path !== 'string' || !path.startsWith('/') || /[\\#\x00-\x1f\x7f]/.test(path)
    || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(pluginId)) return null;
  const parts = path.split('?', 1)[0].split('/').slice(1);
  for (const part of parts) {
    if (!part) return null;
    let value: string;
    try { value = decodeURIComponent(part); } catch { return null; }
    if (value === '.' || value === '..' || /[%/\\?#\x00-\x1f\x7f]/.test(value)) return null;
  }
  return '/api/v1/gateway/' + encodeURIComponent(pluginId) + path;
}

export function extensionGateway(scope: GatewayScope) {
  const { pluginId, owner, current } = scope;
  const active = () => !owner.aborted && current();
  async function send(method: 'POST' | 'GET', path: string, data?: unknown, key?: string) {
    if (owner.aborted) throw failure('CANCELLED');
    const url = gatewayPath(pluginId, path);
    if (!url) throw failure('INVALID_PATH');
    const headers = new Headers();
    let body: string | undefined;
    if (method === 'POST') {
      if (!active() || scope.reviewing?.()) throw failure('CANCELLED');
      const csrf = scope.csrf();
      if (!csrf) throw failure('FORBIDDEN', 403);
      const operation = key ?? newIdempotencyKey();
      if (typeof operation !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(operation)) throw failure('INVALID_KEY');
      try { body = JSON.stringify(data); } catch { throw failure('INVALID_BODY'); }
      if (!body) throw failure('INVALID_BODY');
      headers.set('x-csrf-token', csrf);
      headers.set('idempotency-key', operation);
    }
    if (owner.aborted) throw failure('CANCELLED');
    const request = new AbortController();
    const abort = () => request.abort();
    owner.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, 15_000);
    // A read crossing a periodic review waits for the verdict. Never queue a
    // new mutation behind that wait or grant a second 15s network budget.
    function check() {
      if (owner.aborted) throw failure('CANCELLED');
      if (request.signal.aborted) throw failure('TIMEOUT');
      if (!current() || scope.reviewing?.()) throw failure('CANCELLED');
    }
    async function wait(review: Promise<void>) {
      let wake!: () => void;
      const stopped = new Promise<void>(resolve => { wake = resolve; });
      request.signal.addEventListener('abort', wake, { once: true });
      try { await Promise.race([review, stopped]); }
      catch { throw failure('CANCELLED'); }
      finally { request.signal.removeEventListener('abort', wake); }
    }
    try {
      const before = scope.reviewing?.();
      if (before && method === 'GET') await wait(before);
      check();
      const reply = await api.outcome<unknown>(url, {
        method, headers, body, signal: request.signal, cache: 'no-store', mode: 'same-origin', redirect: 'error',
      }).catch(() => null);
      const after = scope.reviewing?.();
      if (after && !request.signal.aborted) await wait(after);
      check();
      if (!reply || reply.kind === 'offline') throw failure('OFFLINE');
      if (reply.kind === 'value') return reply.value;
      if (reply.kind !== 'http') throw failure('INVALID_RESPONSE');
      if (reply.status === 401) scope.unauthorized();
      const code = /^[A-Z][A-Z0-9_]{0,95}$/.test(reply.code) ? reply.code : 'GATEWAY_ERROR';
      throw failure(code, reply.status);
    } finally {
      owner.removeEventListener('abort', abort);
      clearTimeout(timer);
    }
  }
  return Object.freeze({
    get: (path: string) => send('GET', path),
    post: (path: string, data: unknown, key?: string) => send('POST', path, data, key),
  });
}
