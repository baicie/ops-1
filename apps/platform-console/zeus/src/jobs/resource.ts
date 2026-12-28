import { createEffect, createSignal, onCleanup } from '@zeus-js/zeus';
import type { JobView, JobResultView } from '@opsweave/platform-client/contracts';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { verifyAfterWrite } from '@opsweave/platform-client/verify-after-write';
import { jobCancelledLanded, describeJobStatus } from '@opsweave/platform-client/verified-writes';
import { read, readError, type ConsoleSession } from '../session';
import { JOBS, cancellable, isJob, isTerminal, isUuid, privileged, terminalResult, timeline, type Diagnostics } from './model';

type Reply = Awaited<ReturnType<typeof read>>;
function errorKey(reply: Reply): MessageKey {
  if (reply.kind === 'http') {
    if (reply.status === 404) return 'notFound.title';
    if (reply.status === 403) return 'web.error.forbidden';
    if (reply.status === 409) return 'state.conflict';
    if (reply.status === 429) return 'web.error.tryLater';
  }
  return reply.kind === 'value' ? 'web.error.invalid' : readError(reply);
}

export type CancelError = { key: MessageKey; state?: string };

// No submittedBy is present in JobView. Both GETs and the POST delegate
// ownership to require_job_access. Never derive it from a client-side ID.
export function useJob(session: ConsoleSession, id: () => string) {
  const [job, setJob] = createSignal<JobView | null>(null);
  const [diagnostics, setDiagnostics] = createSignal<Diagnostics | null>(null);
  const [result, setResult] = createSignal<JobResultView | null>(null);
  const [error, setError] = createSignal<MessageKey | null>(null);
  const [diagnosticError, setDiagnosticError] = createSignal<MessageKey | null>(null);
  const [resultError, setResultError] = createSignal<MessageKey | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [writing, setWriting] = createSignal(false);
  const [stale, setStale] = createSignal(false);
  const [at, setAt] = createSignal('');
  const [visible, setVisible] = createSignal(document.visibilityState !== 'hidden');
  const visibility = () => setVisible(document.visibilityState !== 'hidden');
  document.addEventListener('visibilitychange', visibility);
  onCleanup(() => document.removeEventListener('visibilitychange', visibility));
  let refresh = () => {};
  let cancel: () => Promise<CancelError | null> = async () => ({ key: 'verify.writeFailed' });
  let retryAt = 0;
  let retryEpoch = -1;

  const canCancel = () => visible() && privileged(session) && !stale() && !busy() && !writing()
    && !error() && Boolean(diagnostics()) && !diagnosticError() && cancellable(job()?.status ?? '');

  function clearSensitive() {
    setDiagnostics(null);
    setDiagnosticError(null);
    setResult(null);
    setResultError(null);
  }
  function discard() {
    setJob(null);
    setAt('');
    setStale(false);
    clearSensitive();
  }

  createEffect(() => {
    const { epoch, phase, pending, admin } = session.state();
    const key = id();
    discard();
    setBusy(false);
    setWriting(false);
    setError(null);
    if (retryEpoch !== epoch) { retryEpoch = epoch; retryAt = 0; }
    if (!visible() || !admin || phase !== 'authenticated' || pending) return;
    if (!isUuid(key)) { setError('notFound.title'); return; }

    const path = JOBS + '/' + key;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    let retained = false;
    let running = false;
    let failures = 0;
    const current = () => !signal.aborted && session.state().epoch === epoch;
    function schedule(delay: number) {
      clearTimeout(timer);
      timer = setTimeout(() => void load(), Math.min(2_147_483_647, delay));
    }
    function accepted(reply: Reply) {
      if (!current()) return false;
      if (reply.kind === 'http') {
        if (reply.status === 401) { session.deny(401); return false; }
        if (reply.status === 429) retryAt = Math.max(retryAt, Date.now() + (reply.retryAfterMs ?? 3_000));
      }
      return true;
    }
    function receive(reply: Reply) {
      if (!accepted(reply)) return null;
      if (reply.kind === 'value' && isJob(reply.value, key)) return reply.value;
      const transient = reply.kind === 'offline' || reply.kind === 'timeout'
        || (reply.kind === 'http' && (reply.status === 429 || reply.status >= 500));
      if (!transient) { discard(); retained = false; }
      else { setStale(retained); clearSensitive(); }
      setError(errorKey(reply));
      if (transient) schedule(Math.max(retryAt - Date.now(), Math.min(30_000, 3_000 * 2 ** failures++)));
      return null;
    }
    async function sync(value: JobView) {
      retained = true;
      failures = 0;
      setJob(value);
      setAt(new Date().toISOString());
      setStale(false);
      setError(null);
      if (!privileged(session)) { clearSensitive(); return; }
      const terminal = isTerminal(value.status);
      const [diag, output] = await Promise.all([
        read(path + '/diagnostics', signal),
        terminal ? read(path + '/result', signal) : null,
      ]);
      if (!accepted(diag) || (output && !accepted(output))) return;
      const info = diag.kind === 'value' ? timeline(diag.value, value.jobId) : null;
      setDiagnostics(info);
      setDiagnosticError(info ? null : errorKey(diag));
      const payload = output?.kind === 'value' ? terminalResult(output.value, value) : null;
      setResult(payload);
      setResultError(!output || payload ? null : errorKey(output));
    }
    function finish(value: JobView | null) {
      if (!current()) return;
      running = false;
      setBusy(false);
      setWriting(false);
      if (retryAt > Date.now()) schedule(retryAt - Date.now());
      else if (value && !isTerminal(value.status)) schedule(3_000);
    }
    async function load() {
      if (!current() || running) return;
      if (retryAt > Date.now()) { setError('web.error.tryLater'); schedule(retryAt - Date.now()); return; }
      clearTimeout(timer);
      running = true;
      setBusy(true);
      const next = receive(await read(path, signal));
      if (next) await sync(next);
      finish(next);
    }
    refresh = () => void load();
    cancel = async () => {
      if (running || !current() || !canCancel() || retryAt > Date.now()) return { key: 'verify.writeFailed' };
      clearTimeout(timer);
      running = true;
      setWriting(true);
      const response = await session.write(path + '/cancel', signal, { method: 'POST', body: '{}' });
      if (!current()) return { key: 'verify.readbackFailed' };
      if (response.kind === 'not-sent') { finish(job()); return { key: 'verify.writeFailed' }; }
      if (response.kind === 'http' && response.status >= 400 && response.status < 500) {
        if (!accepted(response)) return { key: 'verify.writeFailed' };
        if (response.status === 404 || response.status === 403) {
          discard();
          setError(errorKey(response));
        }
        finish(job());
        if (response.status === 409) void load();
        return { key: errorKey(response) };
      }
      const verified = await verifyAfterWrite<JobView>({
        write: async () => response,
        read: async () => {
          const next = receive(await read(path, signal));
          if (!next) throw new Error();
          return next;
        },
        expected: jobCancelledLanded, describe: describeJobStatus,
      });
      if (!current()) return { key: 'verify.readbackFailed' };
      if (verified.resource) await sync(verified.resource);
      finish(verified.resource);
      if (verified.outcome === 'verified') return null;
      return verified.outcome === 'unchanged'
        ? { key: 'verify.unchanged', state: verified.state } : { key: 'verify.readbackFailed' };
    };
    void load();
    onCleanup(() => {
      controller.abort();
      clearTimeout(timer);
      refresh = () => {};
      cancel = async () => ({ key: 'verify.writeFailed' });
    });
  });
  return {
    job, diagnostics, result, error, diagnosticError, resultError, busy, stale, at, writing, visible,
    canCancel, refresh: () => refresh(), cancel: () => cancel(),
  };
}
