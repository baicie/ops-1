import { createEffect, createMemo, createSignal, For, type JSXValue } from '@zeus-js/zeus';
import { useRouter } from '@zeus-js/router';
import type { JobView } from '@opsweave/platform-client/contracts';
import { identityDisambiguator } from '@opsweave/platform-client/identity';
import { statusForCode } from '@opsweave/ui/status-tone';
import { t } from './messages';
import { useSession } from './session';
import { Button } from './ui/button';
import { Copy, Feedback, Status } from './nodes/common';
import { at, number } from './nodes/model';
import { useNodeRead } from './nodes/read';
import { execution, jobList, listPath, statuses, type Filter } from './jobs/model';
import './nodes.css';
import './jobs.css';
export { JobDetailPage } from './jobs/detail';

function JobRow(props: { job: JobView; count: number; unique: boolean; stale: boolean; open: (path: string) => void }): JSXValue {
  const job = () => props.job;
  const href = () => '/admin/jobs/' + job().jobId;
  const short = () => identityDisambiguator(job().jobId, props.count);
  let menu: HTMLDetailsElement | null = null;
  const onExit = (e: FocusEvent) => {
    if (menu && e.relatedTarget && !menu.contains(e.relatedTarget as Node)) menu.open = false;
  };
  return (
    <tr data-job-row={job().jobId} onClick={(e: MouseEvent) => {
      if (!(e.target as Element).closest('a,details,button,summary')) props.open(href());
    }}>
      <td class="job-id-cell" data-identity-key={job().jobId}>
        <a class="text-link" href={href()} title={job().jobId}>{job().pipelineId}</a>
        <div class="nd-meta">
          {!props.unique ? <code title={job().jobId}>{short()}</code> : null}
          <span>{t('jobs.revision', { revision: number(job().pipelineRevision) })}</span>
          <span>{t('table.attempts')} {number(job().attempts)}/{number(job().maxAttempts)}</span>
        </div>
      </td>
      <td data-label={t('table.status')}><Status code={job().status} state={props.stale ? 'stale' : undefined} /></td>
      <td data-label={t('table.duration')} class="ow-card-after"><span title={t('table.duration')}>{execution(job())}</span></td>
      <td data-label={t('table.created')} class="ow-card-after"><time title={job().createdAt} datetime={job().createdAt}>{at(job().createdAt)}</time></td>
      <td class="nd-actions">
        <details onKeyDown={(e: KeyboardEvent) => {
          if (menu?.open && e.key === 'Escape') { menu.open = false; menu.querySelector('summary')?.focus(); }
        }} ref={(node: HTMLDetailsElement | null) => {
          menu?.removeEventListener('focusout', onExit);
          menu = node;
          menu?.addEventListener('focusout', onExit);
        }}>
          <summary data-testid="row-actions" aria-label={t('jobs.action.menu', { id: short() })}>
            <svg width="18" height="18" viewBox="0 0 18 18" fill="currentColor" aria-hidden="true">
              <circle cx="3" cy="9" r="1.5" /><circle cx="9" cy="9" r="1.5" /><circle cx="15" cy="9" r="1.5" />
            </svg>
          </summary>
          <div class="nd-popover">
            <div data-action="copy-id"><Copy text={job().jobId} label="table.copyIdentifier" testId={'job-copy-' + job().jobId} /></div>
            <a data-action="open" class="text-link" href={href()}>{t('table.open')}</a>
          </div>
        </details>
      </td>
    </tr>
  );
}

export function JobsPage(): JSXValue {
  const session = useSession();
  const router = useRouter();
  const [query, setQuery] = createSignal('');
  const [pipeline, setPipeline] = createSignal('');
  const [page, setPage] = createSignal<{ filter: Filter; cursors: string[] }>({ filter: 'ALL', cursors: [] });
  const status = () => page().filter;
  const path = createMemo(() => listPath(status(), page().cursors.at(-1)));
  const source = useNodeRead(session, path, jobList, 0);
  const rows = createMemo(() => source.data()?.items ?? []);
  const pipelines = createMemo(() => [...new Set(rows().map(row => row.pipelineId))].sort());
  const visible = createMemo(() => rows().filter(row => (!pipeline() || row.pipelineId === pipeline())
    && (row.pipelineId + ' ' + row.jobId).toLowerCase().includes(query().trim().toLowerCase())));
  const unique = createMemo(() => new Set(visible().map(row => row.pipelineId)).size === visible().length);
  const hasRows = createMemo(() => Boolean(visible().length));
  const ready = createMemo(() => source.data() !== null);
  const filtering = () => Boolean(query() || pipeline() || status() !== 'ALL');
  const epoch = createMemo(() => session.state().epoch);
  let search: HTMLInputElement | null = null;
  let selector: HTMLSelectElement | null = null;
  function select(next: Filter) {
    setPipeline('');
    if (selector) selector.value = '';
    setPage({ filter: next, cursors: [] });
  }
  function clear() {
    setQuery('');
    if (search) search.value = '';
    select('ALL');
  }
  function move(offset: number) {
    const cursors = page().cursors;
    const next = source.data()?.nextCursor;
    if (source.busy() || (offset > 0 && (!next || cursors.includes(next)))) return;
    setPipeline('');
    setPage({ filter: status(), cursors: offset > 0 ? [...cursors, next!] : offset < 0 ? cursors.slice(0, -1) : [] });
  }
  function keydown(e: KeyboardEvent) {
    const i = statuses.indexOf(status());
    const next = e.key === 'ArrowRight' ? statuses[(i + 1) % statuses.length]
      : e.key === 'ArrowLeft' ? statuses[(i + statuses.length - 1) % statuses.length]
      : e.key === 'Home' ? statuses[0] : e.key === 'End' ? statuses.at(-1) : null;
    if (!next) return;
    e.preventDefault();
    select(next);
    document.getElementById('job-tab-' + next)?.focus();
  }
  createEffect(() => { epoch(); clear(); });
  return (
    <section class="page-stack nd-page jb-page" data-testid="jobs-page">
      <header class="page-header" data-testid="page-header">
        <div><h1>{t('page.jobs')}</h1><p>{t('jobs.description')}</p></div>
        <Button label={t('action.refresh')} testId="jobs-refresh" variant="secondary" disabled={source.busy()} onPress={source.refresh} />
      </header>
      <div class="console-actions jb-tools">
        <input type="text" data-testid="jobs-search" placeholder={t('jobs.search.placeholder')} aria-label={t('jobs.search.aria')}
          ref={(el: HTMLInputElement | null) => { search = el; }} value={query()}
          onInput={(e: Event) => setQuery((e.currentTarget as HTMLInputElement).value)} />
        <select ref={(el: HTMLSelectElement | null) => { selector = el; }} aria-label={t('jobs.filter.aria')}
          data-testid="jobs-pipeline" value={pipeline()} onChange={(e: Event) => setPipeline((e.currentTarget as HTMLSelectElement).value)}>
          <option value="" selected={!pipeline()}>{t('jobs.filter.allPipelines')}</option>
          {pipelines().map(name => <option value={name} selected={pipeline() === name}>{name}</option>)}
        </select>
        <span role="status">{t('jobs.count', { shown: number(visible().length), total: number(rows().length) })}</span>
      </div>
      <div class="jb-tabs" data-testid="jobs-status-filter" role="tablist" aria-label={t('jobs.status.aria')} onKeyDown={keydown}>
        {statuses.map(value => <button type="button" role="tab" id={'job-tab-' + value} data-job-filter={value}
          aria-controls="jb-list" aria-selected={value === status() ? 'true' : 'false'} tabindex={value === status() ? 0 : -1}
          onClick={() => select(value)}>{t(value === 'ALL' ? 'common.all' : statusForCode(value)?.labelKey ?? 'state.unknown')}</button>)}
      </div>
      <div class="page-stack" role="tabpanel" id="jb-list" aria-labelledby={'job-tab-' + status()}>
        <Feedback source={source} id="jobs" />
        {ready() ? <div class="page-stack" data-async-state="ready">
          {hasRows() ? <section class="panel nd-list">
            <table class="nd-table" aria-label={t('page.jobs')}>
              <thead><tr>
                <th scope="col">{t('table.job')}</th><th scope="col">{t('table.status')}</th>
                <th scope="col">{t('table.duration')}</th><th scope="col">{t('table.created')}</th>
                <th scope="col" aria-label={t('table.actions')} class="nd-actions" />
              </tr></thead>
              <tbody><For each={visible()} by={(row: JobView) => row.jobId}>
                {(row: JobView) => <JobRow job={row} unique={unique()} count={visible().length}
                  stale={source.stale()} open={url => void router.navigate(url)} />}
              </For></tbody>
            </table>
          </section> : <section class="panel panel-pad page-stack" data-empty-state={filtering() ? 'filtered' : 'none'}>
            <h2>{t(filtering() ? 'jobs.empty.filtered.title' : 'jobs.empty.none.title')}</h2>
            <p>{t(filtering() ? 'jobs.empty.filtered.description' : 'jobs.empty.none.description')}</p>
            {filtering() ? <Button variant="secondary" label={t('ui.clearFilters')} testId="jobs-clear" onPress={clear} /> : null}
          </section>}
        </div> : null}
        {page().cursors.length || source.data()?.nextCursor ? <div class="console-actions">
          <Button variant="secondary" label={t('pipelines.pagination.first')} testId="jobs-first" disabled={source.busy() || !page().cursors.length} onPress={() => move(0)} />
          <Button variant="secondary" label={t('pipelines.pagination.previous')} testId="jobs-prev" disabled={source.busy() || !page().cursors.length} onPress={() => move(-1)} />
          <Button variant="secondary" label={t('pipelines.pagination.next')} testId="jobs-next"
            disabled={source.busy() || !source.data()?.nextCursor || page().cursors.includes(source.data()!.nextCursor!)} onPress={() => move(1)} />
        </div> : null}
      </div>
    </section>
  );
}
