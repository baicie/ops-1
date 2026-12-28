import { createEffect, createSignal, onCleanup } from '@zeus-js/zeus';
import { useLocation } from '@zeus-js/router';
import type { Publisher } from '@opsweave/platform-client/contracts';
import type { ManagedUserRow } from '@opsweave/platform-client/verified-writes';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { read, readError, type ConsoleSession } from './session';
import { accessScope } from './access-scope';

export const USERS = '/api/v1/users';
export const PUBLISHERS = '/api/v1/publishers';
export const roles = ['viewer', 'operator', 'admin'] as const;
export type Account = ManagedUserRow & { displayName: string; createdAt: string };
export const userId = (id: string) => /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id);
export function publisherId(id: string) {
  try {
    return !!accessScope(PUBLISHERS + '/' + encodeURIComponent(id), { method: 'DELETE' }, () => false);
  } catch { return false; }
}
export const fingerprint = (value: unknown): value is string => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value);

const date = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const text = (value: unknown) => typeof value === 'string' && !!value.trim();

// Project only the columns used by Access. Credential material or an error
// envelope in an unexpected response must never become a retained row.
export function accounts(value: unknown): Account[] | null {
  if (!Array.isArray(value) || value.some(row => !row || !text(row.id) || !userId(row.id)
    || !text(row.email) || !text(row.displayName) || !roles.includes(row.role)
    || typeof row.disabled !== 'boolean' || !date(row.createdAt))) return null;
  if (new Set(value.map(row => row.id.toLowerCase())).size !== value.length ||
      new Set(value.map(row => row.email.trim().toLowerCase())).size !== value.length) return null;
  return value.map(({ id, email, displayName, role, disabled, createdAt }) =>
    ({ id, email, displayName, role, disabled, createdAt }));
}

export function publishers(value: unknown): Publisher[] | null {
  if (!Array.isArray(value) || value.some(row => !row || !text(row.publisherId) || !text(row.trustState)
    || !fingerprint(row.fingerprint) || !date(row.createdAt) || (row.note != null && typeof row.note !== 'string')
    || (row.revokedAt != null && (!date(row.revokedAt) || row.trustState === 'TRUSTED')))) return null;
  if (new Set(value.map(row => row.publisherId)).size !== value.length) return null;
  return value.map(({ publisherId, fingerprint, trustState, createdAt, note, revokedAt }) =>
    ({ publisherId, fingerprint, trustState, createdAt, note, revokedAt }));
}

export function allowed(session: ConsoleSession, path: string) {
  const state = session.state();
  return state.phase === 'authenticated' && state.admin && !state.pending
    && (path === PUBLISHERS || (path === USERS && state.role === 'admin'));
}

// A write and the visible table share one fresh read, with no polling or
// second GET. A denied or failed read-back also clears the previous list.
export function useAccessList<T>(session: ConsoleSession, path: string, decode: (value: unknown) => T[] | null) {
  const location = useLocation();
  const [data, setData] = createSignal<T[] | null>(null);
  const [error, setError] = createSignal<MessageKey | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [visible, setVisible] = createSignal(document.visibilityState !== 'hidden');
  const visibility = () => setVisible(document.visibilityState !== 'hidden');
  document.addEventListener('visibilitychange', visibility);
  onCleanup(() => document.removeEventListener('visibilitychange', visibility));
  let retryAt = 0;
  let retryEpoch = 0;
  let reload: () => Promise<T[] | null> = async () => null;
  let defer: (delay: number) => void = () => {};
  createEffect(() => {
    const { epoch } = session.state();
    location();
    setData(null);
    setError(null);
    setBusy(false);
    if (retryEpoch !== epoch) { retryAt = 0; retryEpoch = epoch; }
    if (!allowed(session, path) || !visible()) return;
    const owner = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let running = false;
    let denied = false;
    const pending = () => {
      const delay = retryAt - Date.now();
      setBusy(delay > 0);
      if (delay > 0) timer = setTimeout(pending, Math.min(2_147_483_647, delay));
    };
    async function load() {
      if (owner.signal.aborted || running || document.visibilityState === 'hidden') return null;
      if (denied) { void session.verify(); return null; }
      if (retryAt > Date.now()) { setError('web.error.tryLater'); pending(); return null; }
      running = true;
      setBusy(true);
      const reply = await read(path, owner.signal);
      if (owner.signal.aborted || session.state().epoch !== epoch || !allowed(session, path)) return null;
      running = false;
      if (reply.kind === 'http' && reply.status === 401) { session.deny(401); return null; }
      const rows = reply.kind === 'value' ? decode(reply.value) : null;
      setData(rows);
      if (rows) setError(null);
      else if (reply.kind === 'http' && (reply.status === 403 || reply.status === 404)) {
        denied = true;
        setError('web.error.forbidden');
      } else if (reply.kind === 'http' && reply.status === 429) {
        retryAt = Date.now() + (reply.retryAfterMs ?? 5_000);
        setError('web.error.tryLater');
      } else setError(reply.kind === 'value' ? 'web.error.invalid' : readError(reply));
      pending();
      return rows;
    }
    defer = delay => {
      retryAt = Math.max(retryAt, Date.now() + delay);
      clearTimeout(timer);
      pending();
    };
    reload = load;
    void load();
    onCleanup(() => { owner.abort(); clearTimeout(timer); reload = async () => null; defer = () => {}; });
  });
  return { data, error, busy, stale: () => false, receivedAt: () => '',
    refresh: () => { void reload(); }, readback: () => reload(), pause: (delay: number) => defer(delay) };
}
