import { api, newIdempotencyKey, type OutcomeInit, type RequestOutcome } from '@opsweave/platform-client/core/transport';
import type { SessionController } from '../session/session';

type WriteResult<T> = RequestOutcome<T> | { kind: 'not-sent' } | { kind: 'cancelled' } | { kind: 'timeout' };
const active = new WeakMap<AbortSignal, Set<string>>();
const incident = /^\/api\/v1\/incidents(?:\/[a-zA-Z0-9_-]+\/(?:claim|release|evidence|verdict|close|owner|investigations(?:\/[a-zA-Z0-9_-]+\/(?:cancel|review))?))?$/;
const source = /^\/api\/v1\/gateway\/opsweave\.zabbix-source\/api\/zabbix-source\/(?:sources\/[a-zA-Z0-9_-]+\/collect|collections\/[a-zA-Z0-9_-]+\/attestation)$/;

// Retain the original endpoints and their distinct request-key contracts.
// The caller owns readback and the logical key of a decision across attempts.
function prepare<T>(path: string, init: OutcomeInit<T>, timeoutMs: number) {
  if (init.method !== 'POST' || typeof init.body !== 'string' ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 305_000 ||
      (!incident.test(path) && !source.test(path))) return null;
  try {
    const body = JSON.parse(init.body);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
    const headers = new Headers();
    const requested = new Headers(init.headers).get('idempotency-key');
    const start = path.endsWith('/investigations');
    if (start) {
      const budget = body.deadlineSeconds ?? 300;
      if (!Number.isInteger(budget) || budget < 1 || budget > 300 || timeoutMs > (budget + 5) * 1000) return null;
    } else if (timeoutMs > 15_000) return null;
    if (source.test(path)) {
      if (requested !== null) return null;
    } else {
      const action = path.endsWith('/review') || path.endsWith('/cancel');
      const key = requested ?? (action ? newIdempotencyKey() : null);
      if (!key || (start && !body.idempotencyKey) ||
          (body.idempotencyKey !== undefined && body.idempotencyKey !== key)) return null;
      headers.set('idempotency-key', key);
    }
    return headers;
  } catch { return null; }
}

/** Cancellation and timeout after dispatch are uncertain outcomes. Never replay a POST here. */
export async function writeOps<T>(
  session: SessionController, path: string, owner: AbortSignal, init: OutcomeInit<T>, timeoutMs = 15_000,
): Promise<WriteResult<T>> {
  const scope = session.writeScope();
  const headers = prepare(path, init, timeoutMs);
  if (!scope || scope.aborted || owner.aborted || !headers) return { kind: 'not-sent' };
  const pending = active.get(scope) ?? new Set<string>();
  if (pending.has(path)) return { kind: 'not-sent' };
  pending.add(path);
  active.set(scope, pending);
  const ticket = session.ticket();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  scope.addEventListener('abort', cancel, { once: true });
  owner.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, timeoutMs);
  try {
    const result = await api.outcome<T>(path, {
      method: 'POST', body: init.body, headers, validate: init.validate,
      signal: controller.signal, mode: 'same-origin', redirect: 'error', cache: 'no-store',
    });
    if (owner.aborted || scope.aborted) return { kind: 'cancelled' };
    if (result.kind === 'http' && result.status === 401) session.onUnauthorized(ticket);
    if (result.kind === 'http' && result.status === 403) void session.reverify(true);
    return result;
  } catch {
    if (scope.aborted || owner.aborted) return { kind: 'cancelled' };
    if (controller.signal.aborted) return { kind: 'timeout' };
    throw new Error('OPS_WRITE_TRANSPORT_FAILURE');
  } finally {
    pending.delete(path);
    clearTimeout(timer);
    scope.removeEventListener('abort', cancel);
    owner.removeEventListener('abort', cancel);
  }
}
