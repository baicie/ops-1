import { createEffect, createMemo, createSignal, onCleanup, type Accessor } from '@zeus-js/zeus';
import { ApiError, createTransport, newIdempotencyKey } from '@opsweave/platform-client/core/transport';
import type { SessionController } from '../session/session';
import { missingIncident } from './investigation-scope';
import { writeOps } from './ops-write';
import { visible } from '../shell/visibility';
import { createReadPort, createRequestLimiter, type ReadFailure, type ReadOutcome, type ReadState } from './read-port';
import type { IncidentEvidence, IncidentView } from '../../../src/types.ops';

export const INCIDENTS = '/api/v1/incidents';
export const segment = (id: string) => encodeURIComponent(id);
export const validId = (id: unknown): id is string =>
  typeof id === 'string' && id.length > 0 && id !== '.' && id !== '..' && !/[/?#\\]/.test(id);
export const incidentPath = (id: string) => INCIDENTS + '/' + segment(id);
export const route = (id: string) => '/incidents/' + segment(id);
export const isIncident = (row: IncidentView) => validId(row?.id) && typeof row.title === 'string'
  && typeof row.owner === 'string' && typeof row.status === 'string' && typeof row.severity === 'string'
  && typeof row.source === 'string' && Array.isArray(row.evidenceRefs) && Number.isSafeInteger(row.revision);
export const isEvidence = (item: IncidentEvidence, id: string) => validId(item?.id) && item.incidentId === id
  && typeof item.verifiedTrust === 'string' && typeof item.contentRef === 'string';

export const transport = createTransport({
  // Only the scope below may end this session; old content 401s have no authority.
  unauthorized: () => {},
  fetch: (path, init) => fetch(path, { ...init, cache: 'no-store' }),
});
type Reader<T> = (path: string, signal: AbortSignal) => Promise<ReadOutcome<T>>;

async function bounded<T>(request: Promise<T>, signal: AbortSignal) {
  let stop!: () => void;
  const cancellation = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
  });
  try { return await Promise.race([request, cancellation]); }
  finally { signal.removeEventListener('abort', stop); }
}

export function identity(session: SessionController) {
  const state = session.state();
  return JSON.stringify([state.sessionEpoch, state.grantEpoch, state.user?.id, state.user?.role]);
}

export type WriteFailure = ReadFailure | { kind: 'not-sent' | 'cancelled' };
export type WriteResult<T> = { ok: true; value: T } | { ok: false; error: WriteFailure };
export const needsReadback = (error: WriteFailure) => error.kind === 'http' ? error.status >= 500 || error.status === 409 : error.kind !== 'not-sent';
export const statusOf = (error?: WriteFailure) => error?.kind === 'http' ? error.status : undefined;

/** One route instance owns all readers, the pending user action and the old identity ticket. */
export function createIncidentHost(session: SessionController, routeCurrent: () => boolean) {
  const ticket = session.ticket();
  const owner = identity(session);
  const user = session.state().user!;
  const limiter = createRequestLimiter();
  const [pending, setPending] = createSignal(false);
  const [blocked, setBlocked] = createSignal<ReadFailure | undefined>(undefined);
  let disposed = false;
  let write: AbortController | undefined;
  const current = () => !disposed && visible() && routeCurrent() && owner === identity(session) && session.canOpenOps();
  const canAct = () => current() && !blocked() && !pending() && !session.state().rechecking
    && !session.state().reverifyFailed && !!session.writeScope();
  onCleanup(() => {
    disposed = true;
    write?.abort();
    limiter.clear();
  });

  function invalidate(error: ReadFailure) {
    if (!current() || !missingIncident(error)) return;
    // The route can be reused after retry. A late write from this scope must
    // never authorize a readback or a session change in the recovered view.
    write?.abort();
    setBlocked(error);
  }

  function read<T>(key: string, path: Accessor<string | null>, validate: (value: T) => boolean, reader?: Reader<T>) {
    const url = createMemo(() => blocked() ? null : path());
    const [view, setView] = createSignal<{ path: string | null; state: ReadState<T> }>({ path: null, state: { phase: 'idle' } });
    let refresh: (() => void) | undefined;
    createEffect(() => {
      const target = url();
      if (!target) {
        setView({ path: null, state: { phase: 'idle' } });
        return;
      }
      setView({ path: target, state: { phase: 'loading' } });
      let live = true;
      const active = () => live && current() && url() === target;
      const port = createReadPort<T>({
        scope: { ...ticket, resource: key, variant: target },
        limiter, timeoutMs: reader ? 10_000 : 5_000, isCurrent: active,
        read: async signal => {
          try {
            const result = await bounded(reader ? reader(target, signal) : transport.outcome<T>(target, { signal }), signal);
            if (result.kind === 'value' && (!result.value || !validate(result.value))) return { kind: 'invalid' };
            return result;
          } catch (error) {
            if (signal.aborted) throw error;
            if (error instanceof ApiError) return { kind: 'http', status: error.status, code: error.code, requestId: error.requestId };
            return { kind: 'invalid' };
          }
        },
        onUnauthorized: () => session.onUnauthorized(ticket),
        onDenied: () => { void session.reverify(true); },
      });
      port.subscribe(state => {
        if (!active()) return;
        if (state.phase === 'missing' && (key === 'incident.content' || key === 'incident.evidence' || key === 'incident.timeline')) {
          invalidate(state.error);
        }
        if (active()) setView({ path: target, state });
      });
      refresh = () => { if (active()) void port.refresh(); };
      queueMicrotask(() => { if (active()) void port.refresh(); });
      onCleanup(() => { live = false; refresh = undefined; port.dispose(); });
    });
    const state = createMemo<ReadState<T>>(() => view().path === url() ? view().state : { phase: 'loading' });
    const data = createMemo(() => {
      const value = state();
      return value.phase === 'ready' || value.phase === 'stale' ? value.value : undefined;
    });
    const error = createMemo(() => {
      const value = state();
      return 'error' in value ? value.error : undefined;
    });
    const busy = createMemo(() => {
      const value = state();
      return value.phase === 'loading' || (value.phase === 'ready' && value.refreshing);
    });
    return { state, data, error, busy, refresh: () => refresh?.() };
  }

  // Exactly one POST per deliberate action. The caller owns conflict recovery
  // and re-reading, including each stage of the collection workflow.
  async function post<T>(path: string, body: unknown, accepts: (value: T) => boolean,
    options: { active?: () => boolean; owner?: AbortSignal; key?: string; gateway?: boolean } = {}): Promise<WriteResult<T> | undefined> {
    const live = () => current() && !blocked() && !options.owner?.aborted && (options.active?.() ?? true);
    if (!canAct() || !live()) return;
    setPending(true);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    options.owner?.addEventListener('abort', cancel, { once: true });
    write = controller;
    try {
      const result = await writeOps<T>(session, path, controller.signal, {
        method: 'POST', body: JSON.stringify(body),
        headers: options.gateway ? {} : { 'idempotency-key': options.key ?? newIdempotencyKey() },
        validate: (body): body is T => accepts(body as T),
      });
      if (!live() || controller.signal.aborted) return;
      if (result.kind === 'value') return accepts(result.value)
        ? { ok: true, value: result.value } : { ok: false, error: { kind: 'invalid' } };
      if (result.kind === 'http') {
        if (result.status === 403 || result.status === 404) {
          if (!options.gateway) setBlocked({ kind: 'http', status: result.status, code: result.code });
        }
        return { ok: false, error: { kind: 'http', code: result.code, status: result.status, requestId: result.requestId } };
      }
      return { ok: false, error: { kind: result.kind } };
    } catch {
      if (live() && !controller.signal.aborted) return { ok: false, error: { kind: 'invalid' } };
    } finally {
      options.owner?.removeEventListener('abort', cancel);
      if (write === controller) { write = undefined; if (!disposed) setPending(false); }
    }
  }

  const directory = read<{ id: string; displayName?: string; email: string }[]>('incident.users',
    () => '/api/v1/users', rows => Array.isArray(rows) && rows.every(row => validId(row?.id)));
  const names = createMemo(() => new Map(directory.data()?.map(row => [row.id, row.displayName || row.email])));
  return {
    current, user, pending, canAct, blocked, read, post, directory, names, invalidate,
    retry: () => setBlocked(undefined),
  };
}
export type IncidentHost = ReturnType<typeof createIncidentHost>;
