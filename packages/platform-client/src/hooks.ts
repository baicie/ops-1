import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from './api';
import { authGeneration } from './auth-generation';

interface Observation<T> {
  key: string;
  data: T | null;
  error: Error | null;
  observedAt: string | null;
  loading: boolean;
}

function empty<T>(key: string): Observation<T> {
  return { key, data: null, error: null, observedAt: null, loading: true };
}

export function usePolling<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  intervalMs = 0,
  resourceKey = '',
) {
  const generation = authGeneration.current();
  const key = `${generation}/${resourceKey}`;
  const [snapshot, setSnapshot] = useState(() => empty<T>(key));
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const pending = useRef<AbortController | null>(null);

  const reload = useCallback(async (quiet = false) => {
    if (!authGeneration.accepts(generation)) return;
    pending.current?.abort();
    const request = new AbortController();
    pending.current = request;
    const current = () => pending.current === request && authGeneration.accepts(generation);
    if (!quiet) setSnapshot((last) => last.key === key ? { ...last, loading: true } : empty<T>(key));

    // Settle even loaders that do not yet forward AbortSignal. A timed-out read
    // must release the next tick, and a cancelled read must never stamp it.
    const timeout = window.setTimeout(() => request.abort(new DOMException('Read timed out', 'TimeoutError')), 30_000);
    try {
      const cancelled = new Promise<never>((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
      });
      const data = await Promise.race([loaderRef.current(request.signal), cancelled]);
      if (current()) setSnapshot({ key, data, error: null, observedAt: new Date().toISOString(), loading: false });
    } catch (cause) {
      if (!current()) return;
      const revoked = cause instanceof ApiError && [401, 403, 404].includes(cause.status);
      setSnapshot((last) => ({
        ...(revoked || last.key !== key ? empty<T>(key) : last),
        error: cause as Error,
        loading: false,
      }));
    } finally {
      window.clearTimeout(timeout);
      if (pending.current === request) pending.current = null;
    }
  }, [generation, key]);

  useEffect(() => {
    void reload();
    const timer = intervalMs ? window.setInterval(() => {
      if (!pending.current) void reload(true);
    }, intervalMs) : undefined;
    return () => {
      window.clearInterval(timer);
      pending.current?.abort();
      pending.current = null;
    };
  }, [reload, intervalMs]);

  // Effects run after render. Never paint the previous resource even once.
  const { data, error, loading, observedAt } = snapshot.key === key ? snapshot : empty<T>(key);
  return { data, error, loading, observedAt, reload };
}

export function useDocumentTitle(title: string) {
  useEffect(() => {
    document.title = `${title} · OpsWeave`;
  }, [title]);
}
