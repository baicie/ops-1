import { createEffect, createSignal, onCleanup } from '@zeus-js/zeus';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { read, readError, type ConsoleSession } from '../session';

export interface Resource<T> {
  data: () => T | null;
  error: () => MessageKey | null;
  receivedAt: () => string;
  busy: () => boolean;
  stale: () => boolean;
  refresh: () => void;
}

/**
 * One foreground read per scope. The query owns its timer and abort controller.
 * A zero interval loads once per key. A changed key or identity retains no
 * previous snapshot, including an A -> B -> A navigation.
 */
export function useNodeRead<T>(
  session: ConsoleSession,
  query: () => string | null,
  decode: (value: unknown, path: string) => T | null,
  interval = 5_000,
): Resource<T> {
  const [data, setData] = createSignal<T | null>(null);
  const [receivedAt, setReceivedAt] = createSignal('');
  const [error, setError] = createSignal<MessageKey | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [stale, setStale] = createSignal(false);
  const [visible, setVisible] = createSignal(document.visibilityState !== 'hidden');
  const visibility = () => setVisible(document.visibilityState !== 'hidden');
  document.addEventListener('visibilitychange', visibility);
  onCleanup(() => document.removeEventListener('visibilitychange', visibility));

  let refresh = () => {};
  let retryAt = 0;
  let retryEpoch = 0;

  function discard() {
    setData(null);
    setReceivedAt('');
    setStale(false);
  }

  createEffect(() => {
    const { epoch, phase, admin, pending } = session.state();
    const path = query();
    discard();
    setError(null);
    setBusy(false);
    if (epoch !== retryEpoch) {
      retryEpoch = epoch;
      retryAt = 0;
    }
    if (!path || !admin || phase !== 'authenticated' || pending || !visible()) return;
    const owner = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let age: ReturnType<typeof setTimeout>;
    let running = false;
    let retained = false;
    let failures = 0;

    function schedule(delay: number) {
      clearTimeout(timer);
      timer = setTimeout(() => void load(path!), Math.min(2_147_483_647, delay));
    }

    async function load(key: string) {
      if (owner.signal.aborted || running || document.visibilityState === 'hidden') return;
      setBusy(true);
      clearTimeout(timer);
      if (Date.now() < retryAt) {
        setError('web.error.tryLater');
        if (interval) schedule(retryAt - Date.now());
        else timer = setTimeout(() => setBusy(false), Math.min(2_147_483_647, retryAt - Date.now()));
        return;
      }
      running = true;
      const reply = await read<unknown>(key, owner.signal);
      if (owner.signal.aborted || session.state().epoch !== epoch) return;
      running = false;
      if (reply.kind === 'http' && reply.status === 401) {
        session.deny(401);
        return;
      }
      const value = reply.kind === 'value' ? decode(reply.value, key) : null;
      if (value !== null) {
        failures = 0;
        retained = true;
        setData(() => value);
        setReceivedAt(new Date().toISOString());
        setError(null);
        setStale(false);
        clearTimeout(age);
        if (interval) age = setTimeout(() => setStale(true), interval * 2.5 + 1);
      } else {
        failures++;
        const status = reply.kind === 'http' ? reply.status : 0;
        const transient = reply.kind === 'timeout' || reply.kind === 'offline' || status >= 500 || status === 429;
        if (!transient) {
          clearTimeout(age);
          retained = false;
          discard();
        }
        setStale(retained);
        if (status === 403 || status === 404) {
          setError('web.error.forbidden');
          setBusy(false);
          refresh = () => void session.verify();
          return;
        }
        if (reply.kind === 'http' && reply.status === 429) {
          retryAt = Date.now() + (reply.retryAfterMs ?? (interval || 5_000));
          setError('web.error.tryLater');
        } else setError(reply.kind === 'value' && reply.value !== undefined ? 'web.error.invalid' : readError(reply));
      }
      setBusy(Date.now() < retryAt);
      if (interval) schedule(Math.max(retryAt - Date.now(), Math.min(60_000, interval * 2 ** failures)));
      else if (Date.now() < retryAt) timer = setTimeout(() => setBusy(false), Math.min(2_147_483_647, retryAt - Date.now()));
    }

    refresh = () => void load(path);
    void load(path);
    onCleanup(() => {
      refresh = () => {};
      clearTimeout(timer);
      clearTimeout(age);
      owner.abort();
    });
  });

  return { data, receivedAt, stale, busy, error, refresh: () => refresh() };
}
