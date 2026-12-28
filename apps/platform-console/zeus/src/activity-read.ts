import { createEffect, createSignal, onCleanup } from '@zeus-js/zeus';
import type { AuditList } from '@opsweave/platform-client/audit-scope';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { read, readError, type ConsoleSession } from './session';
import { auditPath, parseAudit } from './activity-model';

const POLL_MS = 8_000;
const STALE_MS = POLL_MS * 2.5;

interface Sample {
  list: AuditList;
  receivedAt: string;
}

export function useActivityRead(session: ConsoleSession, subject: () => string) {
  const [sample, setSample] = createSignal<Sample | null>(null);
  const [error, setError] = createSignal<MessageKey | null>(null);
  const [stale, setStale] = createSignal(false);
  const [busy, setBusy] = createSignal(true);
  const [visible, setVisible] = createSignal(document.visibilityState !== 'hidden');
  const visibility = () => setVisible(document.visibilityState !== 'hidden');
  document.addEventListener('visibilitychange', visibility);
  onCleanup(() => document.removeEventListener('visibilitychange', visibility));

  let refresh = () => {};
  let retryAt = 0;
  let retryEpoch = 0;
  createEffect(() => {
    const { epoch, phase, admin, pending } = session.state();
    const selected = subject();
    setSample(null);
    setError(null);
    setBusy(true);
    setStale(false);
    if (retryEpoch !== epoch) {
      retryEpoch = epoch;
      retryAt = 0;
    }
    if (!admin || phase !== 'authenticated' || pending || !visible()) return;

    const owner = new AbortController();
    let pollTimer: ReturnType<typeof setTimeout>;
    let ageTimer: ReturnType<typeof setTimeout>;
    let failures = 0;
    let running = false;
    let retained = false;

    function schedule(delay: number) {
      clearTimeout(pollTimer);
      pollTimer = setTimeout(() => void load(), Math.min(delay, 2_147_483_647));
    }

    async function load() {
      if (running || owner.signal.aborted || document.visibilityState === 'hidden') return;
      if (Date.now() < retryAt) {
        setError('web.error.tryLater');
        setBusy(true);
        schedule(retryAt - Date.now());
        return;
      }
      clearTimeout(pollTimer);
      running = true;
      setBusy(true);
      const reply = await read<unknown>(auditPath(selected), owner.signal);
      if (owner.signal.aborted || session.state().epoch !== epoch) return;
      running = false;
      if (reply.kind === 'http' && reply.status === 401) {
        session.deny(401);
        return;
      }
      const list = reply.kind === 'value' ? parseAudit(reply.value, selected) : null;
      if (list) {
        failures = 0;
        setSample({ list, receivedAt: new Date().toISOString() });
        retained = true;
        setError(null);
        setStale(false);
        clearTimeout(ageTimer);
        ageTimer = setTimeout(() => { if (!owner.signal.aborted) setStale(true); }, STALE_MS + 1);
      } else {
        ++failures;
        const status = reply.kind === 'http' ? reply.status : 0;
        const transient = reply.kind === 'offline' || reply.kind === 'timeout' || status === 429 || status >= 500;
        if (!transient) {
          retained = false;
          clearTimeout(ageTimer);
          setSample(null);
        }
        setStale(retained);
        if (status === 403 || status === 404) {
          // A refused ledger is not a global platform denial. The next manual
          // attempt must first re-check the session and its platform grant.
          setError('web.error.forbidden');
          setBusy(false);
          refresh = () => void session.verify();
          return;
        }
        if (reply.kind === 'http' && reply.status === 429) {
          retryAt = Date.now() + (reply.retryAfterMs ?? POLL_MS);
          setError('web.error.tryLater');
        } else {
          setError(reply.kind === 'value' && reply.value !== undefined ? 'web.error.invalid' : readError(reply));
        }
      }
      setBusy(Date.now() < retryAt);
      schedule(Math.max(retryAt - Date.now(), Math.min(60_000, POLL_MS * 2 ** failures)));
    }

    refresh = () => void load();
    void load();
    onCleanup(() => {
      refresh = () => {};
      clearTimeout(ageTimer);
      clearTimeout(pollTimer);
      owner.abort();
    });
  });
  return { sample, error, stale, busy, refresh: () => refresh() };
}
