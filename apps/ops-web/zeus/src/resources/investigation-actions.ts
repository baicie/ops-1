import { batch, createEffect, createMemo, createSignal, onCleanup } from '@zeus-js/zeus';
import { newIdempotencyKey } from '@opsweave/platform-client/core/transport';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { canCancel, canReview, isTerminal, type InvestigationRun, type ReviewDecision } from '../../../src/investigation-model';
import { useSession } from '../context';
import { writeOps } from './ops-write';
import { errorKeyForCode } from './investigation-errors';
import { investigationRead, readProviders, readRuns, runsPath, validRun } from './investigation-read';

const initial = { maxSteps: 8, maxToolCalls: 12, maxQueries: 4, tokenBudget: 20_000, deadlineSeconds: 30 };
export const limits = [
  { key: 'maxSteps', maximum: 200, id: 'max-steps', label: 'investigations.options.maxSteps' },
  { key: 'maxToolCalls', maximum: 500, id: 'max-tool-calls', label: 'investigations.options.maxToolCalls' },
  { key: 'maxQueries', maximum: 50, id: 'max-queries', label: 'investigations.options.maxQueries' },
  { key: 'tokenBudget', maximum: 4_000_000, id: 'token-budget', label: 'investigations.options.tokenBudget' },
  { key: 'deadlineSeconds', maximum: 300, id: 'deadline-seconds', label: 'investigations.options.deadlineSeconds' },
] as const;

type Pending =
  | { kind: 'start'; key: string }
  | { kind: 'cancel'; runId: string }
  | { kind: 'review'; runId: string; decision: ReviewDecision };
type Action = Pending['kind'];
const confirmations = {
  start: 'investigations.toast.started', cancel: 'investigations.toast.cancelRequested', review: 'investigations.toast.reviewed',
} as const;

function confirmed(command: Pending, rows: InvestigationRun[]) {
  const run = rows.find(row => command.kind === 'start' ? row.idempotencyKey === command.key : row.runId === command.runId);
  if (!run) return null;
  if (command.kind === 'review') return run.review ? run : null;
  if (command.kind === 'cancel') return run.cancelRequestedAt || run.status === 'CANCELLED' ? run : null;
  return run;
}

/** A keyed panel owns one submission lock. Reconciliation is GET-only. */
export function investigationController(incidentId: string, canOperate: boolean) {
  const session = useSession();
  const owner = new AbortController();
  onCleanup(() => owner.abort());
  const path = runsPath(incidentId);
  const history = investigationRead(() => path, signal => readRuns(incidentId, signal), incidentId);
  const providers = investigationRead(() => canOperate ? 'investigation-providers' : null, readProviders);
  const [provider, setProvider] = createSignal('');
  const [budget, setBudget] = createSignal(initial);
  const [busy, setBusy] = createSignal<Action | null>(null);
  const [pending, setPending] = createSignal<Pending | null>(null);
  const [notice, setNotice] = createSignal<MessageKey | null>(null);
  const [note, setNote] = createSignal('');
  const [selected, setSelected] = createSignal('');
  const [gone, setGone] = createSignal(false);
  const options = createMemo(() => providers.data()?.items.filter(item => item.enabled) ?? []);
  const current = createMemo(() => history.data()?.find(run => run.runId === selected()) ?? null);
  const validBudget = () => limits.every(({ key, maximum }) => Number.isInteger(budget()[key]) && budget()[key] >= 1 && budget()[key] <= maximum);
  const writable = () => canOperate && !session.state().reverifyFailed && session.writeScope() !== null && history.fresh() && !pending();
  const startReady = () => writable() && validBudget() && providers.fresh() && options().some(item => item.providerId === provider());

  createEffect(() => {
    const payload = providers.data();
    const enabled = options();
    const fallback = enabled.find(item => item.providerId === payload?.defaultProviderId) ?? enabled.find(item => item.isDefault) ?? enabled[0];
    setProvider(previous => enabled.some(item => item.providerId === previous) ? previous : fallback?.providerId ?? '');
  });

  // Keep selection and pending out of the history observer's dependencies.
  // Only the same, still-mounted readback may reconcile the command.
  createEffect(() => {
    const rows = history.data();
    queueMicrotask(() => {
      if (!owner.signal.aborted && rows === history.data()) batch(() => reconcile(rows));
    });
  });

  function reconcile(rows: InvestigationRun[] | null) {
    const old = selected();
    if (!rows) {
      setSelected('');
      setNote('');
      setGone(false);
      return;
    }
    const command = pending();
    const match = command && confirmed(command, rows);
    if (command && match) {
      setPending(null);
      setNote('');
      const actor = session.state().user?.id;
      const conflict = command.kind === 'review' ? match.review?.reviewedBy !== actor || match.review?.decision !== command.decision
        : command.kind === 'cancel' && match.cancelRequestedBy !== actor;
      setNotice(conflict ? 'ui.error.conflict' :
        command.kind === 'start' && !isTerminal(match.status) ? null : confirmations[command.kind]);
      setSelected(match.runId);
      setGone(false);
    } else if (!rows.some(row => row.runId === old)) {
      setGone(!!old && rows.length > 0);
      setSelected(rows[0]?.runId ?? '');
      setNote('');
    } else {
      setGone(false);
    }
  }

  function choose(runId: string) {
    if (busy() || runId === selected()) return;
    setSelected(runId);
    setNote('');
    setGone(false);
    setNotice(null);
  }

  async function submit(command: Pending, body: object) {
    if (busy() || !writable() || owner.signal.aborted) return;
    const scope = session.writeScope();
    if (!scope) return;
    const url = command.kind === 'start' ? path : path + '/' + encodeURIComponent(command.runId) + '/' + command.kind;
    setBusy(command.kind);
    setNotice(null);
    try {
      const result = await writeOps<InvestigationRun>(session, url, owner.signal, {
        method: 'POST', body: JSON.stringify(body),
        headers: command.kind === 'start' ? { 'Idempotency-Key': command.key } : undefined,
        validate: (value): value is InvestigationRun => validRun(value, incidentId)
          && (command.kind === 'start' ? value.idempotencyKey === command.key : value.runId === command.runId),
      }, command.kind === 'start' ? (budget().deadlineSeconds + 5) * 1000 : 15_000).catch(() => ({ kind: 'offline' as const }));
      if (owner.signal.aborted) return;
      if (scope.aborted) {
        // Rotation of the CSRF token can invalidate a request without replacing this panel.
        // The old response is discarded. Only the active session can verify the result.
        setPending(command);
        if (session.writeScope()) await history.refresh();
        return;
      }
      if (result.kind === 'not-sent') {
        setNotice('web.gate.reverify');
        await session.reverify(true);
        return;
      }
      if (result.kind === 'http' && result.status < 500 && result.status !== 408) {
        if ([401, 403, 404].includes(result.status)) {
          history.deny(result.status, result.code);
          setNote('');
        } else if (result.status === 409) {
          setNotice('ui.error.conflict');
          await history.refresh();
        } else {
          setNotice(result.status === 429 ? 'ui.error.rateLimited' : errorKeyForCode(result.code));
        }
        return;
      }
      // A successful HTTP response is not proof of a final state. An ambiguous
      // result uses exactly the same readback path, never another POST.
      setPending(command);
      await history.refresh();
    } finally {
      if (!owner.signal.aborted) setBusy(null);
    }
  }

  function start() {
    if (!startReady() || busy()) return;
    const key = newIdempotencyKey();
    void submit({ kind: 'start', key }, { idempotencyKey: key, providerId: provider(), ...budget() });
  }
  function cancel() {
    const run = current();
    if (run && canCancel(run)) void submit({ kind: 'cancel', runId: run.runId }, {});
  }
  function review(decision: ReviewDecision) {
    const run = current();
    if (!run || !canReview(run) || !writable() || busy()) return;
    const text = note().trim();
    if (text.length < 10 || text.length > 2000) { setNotice('investigations.review.noteTooShort'); return; }
    void submit({ kind: 'review', runId: run.runId, decision }, { decision, note: text });
  }
  function refresh() {
    if (busy()) return;
    void history.refresh();
    if (canOperate && (!providers.fresh() || !options().length)) void providers.refresh();
  }
  return { history, providers, options, provider, setProvider, budget, setBudget, validBudget, busy, notice, pending,
    note, setNote, current, selected, gone, choose, start, cancel, review, startReady, writable, refresh };
}
