import { createEffect, createMemo, createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { useParams } from '@zeus-js/router';
import { IDENTITY_ONE_OBJECT, identityDisambiguator } from '@opsweave/platform-client/identity';
import { shortDigest } from '@opsweave/platform-client/format';
import { t } from '../messages';
import { useSession } from '../session';
import { Button } from '../ui/button';
import { Status } from '../nodes/common';
import { at, number } from '../nodes/model';
import { elapsed, execution, isTerminal, isUuid, privileged, queueWait, type Diagnostics } from './model';
import { useJob, type CancelError } from './resource';

function LongId(props: { value: string; display?: string; test?: string }): JSXValue {
  const [copied, setCopied] = createSignal<boolean | null>(null);
  let live = true;
  onCleanup(() => { live = false; });
  async function copy() {
    const value = props.value;
    try {
      await navigator.clipboard.writeText(value);
      if (live && value === props.value) setCopied(true);
    } catch { if (live) setCopied(false); }
  }
  return (
    <span class="ow-longid">
      <code class="ow-longid-value" title={props.value} data-testid={props.test}
        tabindex={props.display ? undefined : 0}>{props.display || props.value}</code>
      <button type="button" class="icon-btn" aria-label={t(props.test ? 'jobs.copyJobId' : 'table.copyIdentifier')}
        data-testid={props.test ? props.test + '-copy' : undefined} onClick={() => void copy()}>
        <svg width="16" height="16" viewBox="0 0 20 20" stroke="currentColor" fill="none" stroke-width="1.6" aria-hidden="true">
          <rect x="7" y="7" width="10" height="10" rx="2" /><path d="M4 13H3V3H13V4" />
        </svg>
      </button>
      {copied() !== null ? <span role="status">{t(copied() ? 'status.confirmed' : 'error.copyFailed')}</span> : null}
    </span>
  );
}

function eventLabel(type: string) {
  switch (type) {
    case 'JOB_SUBMITTED': return t('jobs.timeline.event.submitted');
    case 'JOB_CLAIMED': return t('jobs.timeline.event.claimed');
    case 'JOB_STARTED': return t('jobs.timeline.event.started');
    case 'JOB_SNAPSHOT_PINNED': return t('jobs.timeline.event.snapshot');
    case 'JOB_CHECKPOINTED': return t('jobs.timeline.event.checkpoint');
    case 'JOB_COMPLETED': return t('jobs.timeline.event.completed');
    case 'JOB_FAILED': return t('jobs.timeline.event.failed');
    case 'JOB_DEADLINE_EXCEEDED': return t('jobs.timeline.event.deadline');
    case 'JOB_ATTEMPTS_EXHAUSTED': return t('jobs.timeline.event.exhausted');
    case 'JOB_CANCELLED': return t('jobs.timeline.event.cancelled');
    default: return t('jobs.timeline.event.unknown');
  }
}

function History(props: { info: Diagnostics }): JSXValue {
  const info = () => props.info;
  return (
    <div class="page-stack">
      <section class="panel panel-pad page-stack">
        <h2>{t('jobs.timeline.title')}</h2>
        {info().events.length ? <ol class="timeline">
          {info().events.map(event => <li class="nd-meta">
            <strong title={event.eventType}>{eventLabel(event.eventType)}</strong>
            {event.toStatus ? <Status code={event.toStatus} /> : null}
            {event.fencingSequence != null ? <span>{t('jobs.timeline.fence', { fence: number(event.fencingSequence) })}</span> : null}
            <time datetime={event.occurredAt}>{at(event.occurredAt)}</time>
          </li>)}
        </ol> : <p>{t('jobs.timeline.empty')}</p>}
        {info().truncated ? <p class="callout" data-testid="job-truncated">{t('jobs.timeline.truncated')}</p> : null}
      </section>
      {info().attempts.length ? <section class="panel page-stack">
        <h2 class="panel-pad">{t('table.attempts')}</h2>
        <table class="nd-table" aria-label={t('table.attempts')}>
          <thead><tr>
            <th scope="col">{t('jobs.field.attempt')}</th><th scope="col">{t('table.status')}</th>
            <th scope="col">{t('jobs.field.fence')}</th><th scope="col">{t('table.node')}</th><th scope="col">{t('table.started')}</th>
          </tr></thead>
          <tbody>{info().attempts.map(attempt => <tr>
            <td data-label={t('jobs.field.attempt')}>{number(attempt.attemptNumber)}</td>
            <td data-label={t('table.status')}><Status code={attempt.status} /></td>
            <td data-label={t('jobs.field.fence')}>{number(attempt.fencingSequence)}</td>
            <td data-label={t('table.node')}><LongId value={attempt.nodeId} display={identityDisambiguator(attempt.nodeId)} /></td>
            <td data-label={t('table.started')}><time datetime={attempt.startedAt}>{at(attempt.startedAt)}</time></td>
          </tr>)}</tbody>
        </table>
      </section> : null}
      {info().checkpoints.length ? <section class="panel panel-pad page-stack">
        <h2>{t('jobs.checkpoints.title')}</h2>
        <ul class="detail-list">
          {info().checkpoints.map(c => <li class="nd-meta">
            <span>{t('jobs.checkpoints.entry', { attempt: number(c.attemptNumber), sequence: number(c.sequence) })}</span>
            <LongId value={c.stateDigest} display={shortDigest(c.stateDigest, 20)} />
          </li>)}
        </ul>
      </section> : null}
    </div>
  );
}

function ConfirmCancel(props: { source: ReturnType<typeof useJob>; id: string; close: () => void }): JSXValue {
  const source = props.source;
  const [issue, setIssue] = createSignal<CancelError | null>(null);
  const opener = document.activeElement as HTMLElement | null;
  let dialog: HTMLDialogElement | null = null;
  let live = true;
  function close() {
    if (!live || source.writing()) return;
    dialog?.close();
    props.close();
  }
  onCleanup(() => {
    live = false;
    dialog?.close();
    if (opener?.isConnected) opener.focus();
    else document.querySelector<HTMLElement>('.job-detail h1')?.focus();
  });
  async function submit(event: Event) {
    event.preventDefault();
    if (!live || !source.canCancel() || source.job()?.jobId !== props.id) return;
    setIssue(null);
    const failure = await source.cancel();
    if (!live) return;
    if (!failure) close();
    else setIssue(failure);
  }
  return (
    <dialog class="nd-dialog" data-testid="confirm-dialog" aria-labelledby="job-cancel-title"
      data-confirm-state={source.writing() ? 'pending' : issue() ? 'error' : 'idle'}
      onCancel={(e: Event) => { e.preventDefault(); close(); }}
      ref={(el: HTMLDialogElement | null) => {
        dialog = el;
        if (el) queueMicrotask(() => { if (live && el.isConnected) el.showModal(); });
      }}>
      <form class="page-stack" onSubmit={submit}>
        <h2 id="job-cancel-title">{t('jobs.cancelConfirm.title', { id: identityDisambiguator(props.id, IDENTITY_ONE_OBJECT) })}</h2>
        <p>{t('jobs.cancelConfirm.description')}</p>
        <code>{props.id}</code>
        {issue() ? <p role="alert" data-confirm-error={issue()!.key}>
          {t(issue()!.key, { state: issue()!.state ?? '' })}
        </p> : null}
        <div class="console-actions">
          <Button label={t('action.close')} variant="secondary" disabled={source.writing()} testId="job-cancel-close" onPress={close} />
          <button type="submit" class="jb-confirm" data-confirm-submit="true" disabled={!source.canCancel()}>
            {t(source.writing() ? 'action.working' : issue() ? 'action.retry' : 'jobs.cancelConfirm.confirm')}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export function JobDetailPage(): JSXValue {
  const params = useParams();
  const session = useSession();
  const id = createMemo(() => params().jobId ?? '');
  const source = useJob(session, id);
  const job = () => source.job()!;
  const available = createMemo(() => Boolean(source.job()));
  const sensitive = () => privileged(session) && Boolean(source.diagnostics()) && !source.stale();
  const [confirming, setConfirming] = createSignal('');
  const epoch = createMemo(() => session.state().epoch);
  createEffect(() => {
    epoch();
    id();
    source.visible();
    session.state();
    setConfirming('');
  });
  const refresh = () => source.refresh();
  const result = () => source.result()!;
  return (
    <section class="page-stack nd-page jb-page job-detail" data-testid="job-detail-page">
      <header class="page-header" data-testid="page-header">
        <div>
          <h1 tabindex={-1}>{t('page.jobDetail')}</h1>
          <div class="nd-meta job-subtitle">
            {available() ? <strong class="job-pipeline">{job().pipelineId}</strong> : null}
            {available() ? <span>{t('jobs.revision', { revision: number(job().pipelineRevision) })}</span> : null}
            {isUuid(id()) ? <span class="job-short-id" data-testid="job-short-id" title={id()}>
              {t('jobs.runShortId', { id: identityDisambiguator(id()) })}
            </span> : null}
          </div>
        </div>
        <div class="console-actions">
          {sensitive() && available() && !isTerminal(job().status) ? (
            <Button variant="danger" testId="job-cancel" label={t('action.cancel')} disabled={!source.canCancel()}
              onPress={() => { if (source.canCancel()) setConfirming(job().jobId); }} />
          ) : null}
          <Button variant="secondary" testId="job-refresh" label={t('action.refresh')}
            disabled={source.busy() || source.writing() || !isUuid(id())} onPress={refresh} />
          <a class="text-link" href="/admin/jobs">{t('jobs.action.allJobs')}</a>
        </div>
      </header>
      {source.error() ? <div role="alert" data-job-error={source.error()} class="callout">
        {source.stale() ? <span data-notice="stale" data-observed-at={source.at()}>{t('ui.stale.detail', { at: at(source.at()) })} </span> : null}
        {t(source.error()!)}
      </div> : !available() ? <p role="status">{t('state.loading')}</p> : null}
      {available() ? <div class="page-stack" data-async-state="ready">
        <section class="job-stats panel">
          <div class="ow-metric"><span class="ow-metric-label">{t('table.status')}</span>
            <strong class="ow-metric-value"><Status code={job().status} state={source.stale() ? 'stale' : undefined} /></strong></div>
          <div class="ow-metric"><span class="ow-metric-label">{t('jobs.metric.execution')}</span>
            <strong class="ow-metric-value">{execution(job())}</strong></div>
          <div class="ow-metric"><span class="ow-metric-label">{t('table.attempts')}</span>
            <strong class="ow-metric-value">{number(job().attempts)} / {number(job().maxAttempts)}</strong></div>
          <div class="ow-metric"><span class="ow-metric-label">{t('jobs.field.queueWait')}</span>
            <strong class="ow-metric-value">{queueWait(job())}</strong></div>
        </section>
        <details class="advanced panel panel-pad">
          <summary>{t('jobs.advanced.summary')}</summary>
          <div class="kv"><span>{t('jobs.field.jobId')}</span><LongId value={job().jobId} test="job-id-full" /></div>
          {sensitive() ? <div class="page-stack">
            <div class="kv"><span>{t('jobs.field.fence')}</span><code>{number(job().currentFence)}</code></div>
            <div class="kv"><span>{t('jobs.field.lease')}</span>
              {job().currentLeaseId ? <LongId value={job().currentLeaseId!} /> : <span>{t('common.none')}</span>}
            </div>
          </div> : null}
          <div class="kv"><span>{t('jobs.field.totalElapsed')}</span><span>{elapsed(job())}</span></div>
          <div class="kv"><span>{t('table.updated')}</span><time datetime={job().updatedAt}>{new Date(job().updatedAt).toISOString()}</time></div>
        </details>
        <section class="panel panel-pad page-stack">
          <h2>{t('jobs.lifecycle.title')}</h2>
          <dl class="nd-facts">
            <dt>{t('table.created')}</dt><dd><time datetime={job().createdAt}>{at(job().createdAt)}</time></dd>
            <dt>{t('table.started')}</dt><dd>{at(job().startedAt)}</dd>
            <dt>{t('table.updated')}</dt><dd><time datetime={job().updatedAt}>{at(job().updatedAt)}</time></dd>
            <dt>{t('jobs.field.errorCode')}</dt><dd><code>{job().lastErrorCode ?? t('common.none')}</code></dd>
          </dl>
          <p class="muted">{t('jobs.lifecycle.note')}</p>
        </section>
        {privileged(session) ? (
          <div class="page-stack">
            {source.diagnostics() ? <History info={source.diagnostics()!} /> : source.diagnosticError() ? (
              <p role="status" data-job-diagnostics-error={source.diagnosticError()}>
                {t('jobs.timeline.unavailable')} {t(source.diagnosticError()!)}
              </p>
            ) : source.busy() ? <p role="status">{t('state.loading')}</p> : null}
            {source.result() ? <section class="panel panel-pad page-stack" data-testid="job-result">
              <h2>{t('table.result')}</h2><Status code={result().status} />
              {result().errorCode ? <code>{result().errorCode}</code> : null}
              <pre class="result-json" tabindex={0}>{JSON.stringify(result().output, null, 2)}</pre>
              <details class="advanced">
                <summary>{t('jobs.result.metadata')}</summary>
                <time datetime={result().completedAt}>{at(result().completedAt)}</time>
                {result().resultDigest ? <LongId value={result().resultDigest!} display={shortDigest(result().resultDigest!, 20)} />
                  : <p>{t('jobs.result.noDigest')}</p>}
              </details>
            </section> : source.resultError() ? <p role="status" data-job-result-error={source.resultError()}>
              {t('jobs.result.error', { message: t(source.resultError()!) })}
            </p> : null}
          </div>
        ) : <p class="muted">{t('jobs.timeline.unavailable')}</p>}
      </div> : null}
      {confirming() ? <ConfirmCancel id={confirming()} source={source} close={() => setConfirming('')} /> : null}
    </section>
  );
}
