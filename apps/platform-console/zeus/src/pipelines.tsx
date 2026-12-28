import { createMemo, createSignal, For, type JSXValue } from '@zeus-js/zeus';
import { Link } from '@zeus-js/router';
import { ageMessage } from '@opsweave/platform-client/age';
import { locale, t } from './messages';
import { useSession } from './session';
import { at, number } from './nodes/model';
import { useNodeRead } from './nodes/read';
import { Copy, Feedback } from './nodes/common';
import { Button } from './ui/button';
import { PIPELINES, pipelineList } from './pipelines-model';
import './pipelines.css';

export { PipelineDetailPage } from './pipelines-detail';

function Actions(props: { id: string }): JSXValue {
  let menu: HTMLDetailsElement | null = null;
  const hide = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || !menu?.open) return;
    menu.open = false;
    menu.querySelector('summary')?.focus();
  };
  function onExit(event: FocusEvent) {
    if (menu && event.relatedTarget && !menu.contains(event.relatedTarget as Node)) menu.open = false;
  }
  return (
    <details onKeyDown={hide} ref={(node: HTMLDetailsElement | null) => {
      menu?.removeEventListener('focusout', onExit);
      menu = node;
      menu?.addEventListener('focusout', onExit);
    }}>
      <summary data-testid="row-actions" aria-label={t('table.open') + ' · ' + props.id}>
        <svg width="18" height="18" viewBox="0 0 18 18" fill="currentColor" aria-hidden="true">
          <circle cx="3" cy="9" r="1.5" /><circle cx="9" cy="9" r="1.5" /><circle cx="15" cy="9" r="1.5" />
        </svg>
      </summary>
      <div class="nd-popover">
        <div data-action="copy-id"><Copy label="table.copyIdentifier" text={props.id} testId="pipeline-copy-id" /></div>
        <Link to={'/admin/pipelines/' + props.id} data-action="open">{t('table.open')}</Link>
      </div>
    </details>
  );
}

export function PipelinesPage(): JSXValue {
  const session = useSession();
  const owner = createMemo(() => {
    const state = session.state();
    return state.phase === 'authenticated' && state.admin ? [state.epoch] : [];
  });
  return <For each={owner()} by={epoch => epoch}>{() => <PipelineListView />}</For>;
}

function PipelineListView(): JSXValue {
  const [history, setHistory] = createSignal(['']);
  const [query, search] = createSignal('');
  const cursor = () => history().at(-1)!;
  const data = useNodeRead(useSession(), () => PIPELINES + '?limit=20' + (cursor() ? '&cursor=' + encodeURIComponent(cursor()) : ''), pipelineList, 0);
  const filtered = createMemo(() => {
    const text = query().toLowerCase();
    return data.data()?.items.filter(row => (row.name + ' ' + row.pipelineId).toLowerCase().includes(text)) ?? [];
  });
  const hasPage = () => !!data.data()?.items.length;
  const next = () => data.data()?.nextCursor;
  function advance() {
    const value = next();
    if (!value || history().includes(value) || data.busy() || data.stale()) return;
    setHistory(previous => [...previous, value]);
  }
  return (
    <div class="page-stack pl-page" data-testid="pipelines-page">
      <header class="page-header">
        <div class="page-header-copy"><h1>{t('page.pipelines')}</h1><p class="page-description">{t('pipelines.description')}</p></div>
        <Button variant="secondary" label={t('action.refresh')} testId="pipelines-refresh" onPress={data.refresh} disabled={data.busy()} />
      </header>
      <section class="toolbar">
        <div class="toolbar-search">
          <input type="search" data-testid="pipelines-search" aria-label={t('pipelines.search.aria')}
            placeholder={t('pipelines.search.placeholder')} value={query()}
            onInput={(event: Event) => search((event.currentTarget as HTMLInputElement).value)} />
        </div>
        {data.data() ? <span class="toolbar-count">{t('pipelines.count', { count: filtered().length })}</span> : null}
      </section>
      <Feedback source={data} id="pipelines" />
      {data.data() && filtered().length === 0 ? (
        <div class="empty-state" data-empty-state={hasPage() ? 'filtered' : 'none'}>
          <h2>{t(hasPage() ? 'pipelines.empty.filtered.title' : 'pipelines.empty.none.title')}</h2>
          <p>{t(hasPage() ? 'pipelines.empty.filtered.description' : 'pipelines.empty.none.description')}</p>
          {hasPage() ? <Button variant="secondary" testId="pipelines-clear" label={t('ui.clearFilters')} onPress={() => search('')} /> : null}
        </div>
      ) : null}
      {filtered().length ? (
        <section class="panel table-panel pl-list">
          <table class="pl-table" aria-label={t('page.pipelines')}>
            <thead><tr>
              <th scope="col">{t('table.pipeline')}</th><th scope="col">{t('table.revision')}</th>
              <th scope="col">{t('table.created')}</th><th scope="col">{t('table.updated')}</th>
              <th class="nd-actions" scope="col"><span class="sr-only">{t('table.open')}</span></th>
            </tr></thead>
            <tbody>{filtered().map(row => (
              <tr data-pipeline-id={row.pipelineId}>
                <td data-identity-key={row.pipelineId}>
                  <Link class="text-link" to={'/admin/pipelines/' + row.pipelineId}>{row.name}</Link>
                  <span class="mono muted small" title={row.pipelineId}>{row.pipelineId}</span>
                </td>
                <td data-label={t('table.revision')}><span class="mono">r{number(row.latestRevision)}</span></td>
                <td data-label={t('table.created')}><time title={at(row.createdAt)} datetime={row.createdAt}>{ageMessage(locale(), row.createdAt)}</time></td>
                <td data-label={t('table.updated')}><time title={at(row.updatedAt)} datetime={row.updatedAt}>{ageMessage(locale(), row.updatedAt)}</time></td>
                <td class="nd-actions"><Actions id={row.pipelineId} /></td>
              </tr>
            ))}</tbody>
          </table>
        </section>
      ) : null}
      {cursor() || next() ? (
        <div class="pagination-row">
          <Button variant="secondary" size="sm" testId="pipelines-first" label={t('pipelines.pagination.first')}
            disabled={!cursor() || data.busy()} onPress={() => setHistory([''])} />
          <Button variant="secondary" size="sm" testId="pipelines-previous" label={t('pipelines.pagination.previous')}
            disabled={!cursor() || data.busy()} onPress={() => setHistory(previous => previous.slice(0, -1))} />
          <Button variant="secondary" size="sm" testId="pipelines-next" label={t('pipelines.pagination.next')}
            disabled={!next() || data.busy() || data.stale() || history().includes(next() ?? '')} onPress={advance} />
        </div>
      ) : null}
    </div>
  );
}
