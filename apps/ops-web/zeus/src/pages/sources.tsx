import { createEffect, createMemo, createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { canEnterSurface } from '@opsweave/platform-client/core/access';
import { summarize, type Connector } from '../../../src/sources-model';
import { useSession } from '../context';
import { t } from '../i18n';
import { createSourcesRead } from '../resources/sources';
import { Button } from '../ui/button';
import { failureText, utcTime } from '../ui/format';
import { StatusChip, ValueToken } from '../ui/status-chip';
import { STACK_BODY, STACK_HEAD, STACK_TABLE } from '../ui/table';
import { number, reach, Replicas, SourceDialog, trustLabel, trustReason } from './sources-dialog';
import './sources.css';

const filters = {
  ALL: 'sources.filter.all', SERVING: 'sources.filter.serving',
  ATTENTION: 'sources.filter.attention', UNATTESTED: 'sources.filter.unattested',
} as const;
type Filter = keyof typeof filters;
const metrics = [
  { key: 'total', label: 'sources.kpi.total', detail: 'sources.kpi.total.detail' },
  { key: 'serving', label: 'sources.kpi.serving', detail: 'sources.kpi.serving.detail' },
  { key: 'attention', label: 'sources.kpi.attention', detail: 'sources.kpi.attention.detail' },
  { key: 'unattested', label: 'sources.kpi.unattested', detail: 'sources.kpi.unattested.detail' },
] as const;
const readiness = {
  serving: ['ready', 'sources.readiness.serving'], partial: ['degraded', 'sources.readiness.partial'],
  down: ['error', 'sources.readiness.down'], none: ['notConfigured', 'sources.readiness.none'],
  unknown: ['unknown', 'sources.readiness.unknown'],
} as const;
const trust = { SOURCE_ATTESTED: 'ready', OPERATOR_ASSERTED: 'attention', UNVERIFIED: 'attention', UNKNOWN: 'unknown' } as const;

function matches(row: Connector, filter: Filter): boolean {
  if (filter === 'ALL') return true;
  const { serving, attention, unattested } = summarize([row]);
  return (filter === 'SERVING' ? serving : filter === 'ATTENTION' ? attention : unattested) === 1;
}

function earnsColumn(values: (string | null)[]): boolean {
  return values.length < 10 || new Set(values.filter(Boolean)).size / values.length >= 0.2;
}

interface RowProps {
  item: Connector;
  publisher: boolean;
  reach: boolean;
  stale: boolean;
  open: (row: Connector) => void;
}

function SourceRow(props: RowProps): JSXValue {
  const item = props.item;
  const key = item.pluginId.length > 16 ? item.pluginId.slice(0, 6) + '…' + item.pluginId.slice(-6) : item.pluginId;
  const identity = item.nameIsAmbiguous ? item.name + ' · ' + key : item.name;
  return (
    <tr class="ow-card-2l" data-connector={item.pluginId} data-row-key={item.pluginId}
      data-trust={item.trust} data-reach={item.reach}>
      <td class="ow-ident-cell" data-label={t('sources.table.connector')}>
        <div class="ow-ident" data-identity-key={identity}><span class="ow-ident-name" title={item.pluginId}>{identity}</span></div>
        <span class="ow-ident-meta">
          <span class="mono">{item.capability}</span><span>v{number(item.major)}</span>
          {item.activeVersion ? <span>{item.activeVersion}</span> : null}
          {!props.reach && item.reach !== 'granted' ? <span>{t(reach[item.reach][1])}</span> : null}
        </span>
      </td>
      <td data-label={t('table.status')}>
        <div class="ow-cell-body">
          {item.state ? (
            <StatusChip state={props.stale ? 'stale' : readiness[item.readiness][0]}
              label={props.stale ? t('state.stale') : t(readiness[item.readiness][1])} />
          ) : <ValueToken token="NO_DATA" detail={t('sources.table.noState')} />}
          <span class="ow-cell-meta"><Replicas item={item} /></span>
        </div>
      </td>
      {props.reach ? (
        <td class="ow-card-extra" data-label={t('sources.table.reach')}>
          <div class="ow-cell-body">
            {item.reach === 'unknown' ? <ValueToken token="UNKNOWN" detail={t('sources.reach.unknown.detail')} /> : (
              <StatusChip state={props.stale ? 'stale' : reach[item.reach][0]} label={t(reach[item.reach][1])} />
            )}
            {item.consumers > 0 ? <span class="ow-cell-meta">{t('sources.reach.consumers', { count: item.consumers })}</span> : null}
          </div>
        </td>
      ) : null}
      <td class="ow-card-after" data-label={t('table.trust')}>
        <div class="ow-cell-body" title={t(trustReason[item.trustReason])}>
          <StatusChip state={props.stale ? 'stale' : trust[item.trust]} label={t(trustLabel[item.trust])} />
          <span class="sr-only">{t(trustReason[item.trustReason])}</span>
        </div>
      </td>
      {props.publisher ? (
        <td class="ow-card-extra sources-publisher" data-label={t('table.publisher')}>
          {item.publisher ? <span class="mono small">{item.publisher}</span> : <ValueToken token="NO_DATA" detail={t('ui.noData.detail')} />}
        </td>
      ) : null}
      <td class="ow-row-action">
        <button type="button" class="icon-btn" data-testid="row-actions" aria-haspopup="dialog"
          aria-label={t('sources.action.rowMenu', { name: item.name }) + ' · ' + identity} onClick={() => props.open(item)}>
          <svg width="18" height="18" aria-hidden="true" viewBox="0 0 18 18" fill="currentColor">
            <circle cx="3" cy="9" r="1.5" /><circle cx="9" cy="9" r="1.5" /><circle cx="15" cy="9" r="1.5" />
          </svg>
        </button>
      </td>
    </tr>
  );
}

export function SourcesPage(): JSXValue {
  const session = useSession();
  const [query, setQuery] = createSignal('');
  const [filter, setFilter] = createSignal<Filter>('ALL');
  const [selected, setSelected] = createSignal<Pick<Connector, 'pluginId' | 'activeVersion' | 'latestVersion'> | null>(null);
  const select = ({ pluginId, activeVersion, latestVersion }: Connector) => setSelected({ pluginId, activeVersion, latestVersion });
  const resetFilters = () => { setQuery(''); setFilter('ALL'); };
  const { state, reload } = createSourcesRead(() => { resetFilters(); setSelected(null); });
  const canOperate = createMemo(() => ['admin', 'operator'].includes(session.state().user?.role ?? ''));
  let wasOperator = canOperate();
  createEffect(() => {
    if (wasOperator !== canOperate()) setSelected(null);
    wasOperator = canOperate();
  });
  const canManage = createMemo(() => canOperate() && canEnterSurface(session.state().access, 'admin'));
  const payload = createMemo(() => {
    const outcome = state();
    return outcome.phase === 'ready' || outcome.phase === 'stale' ? outcome.value : null;
  });
  const stale = () => state().phase === 'stale';
  const stamp = () => {
    const current = state();
    return 'receivedAt' in current ? utcTime(current.receivedAt) : '';
  };
  const failure = () => {
    const current = state();
    return 'error' in current ? failureText(current.error) : null;
  };
  const connectors = createMemo(() => payload()?.connectors ?? []);
  const summary = createMemo(() => summarize(connectors()));
  const usable = () => payload() && !payload()?.registrySilent;
  const rows = createMemo(() => {
    const token = query().trim().toLowerCase();
    return connectors().filter(row => matches(row, filter()) && (!token ||
      [row.name, row.pluginId, row.capability, row.publisher].join(' ').toLowerCase().includes(token)));
  });
  const publisherColumn = createMemo(() => earnsColumn(rows().map(row => row.publisher)));
  const reachColumn = createMemo(() => earnsColumn(rows().map(row => row.reach)));
  const current = createMemo(() => {
    const chosen = selected();
    if (!chosen) return null;
    return connectors().find(item => item.pluginId === chosen.pluginId && item.activeVersion === chosen.activeVersion
      && item.latestVersion === chosen.latestVersion) ?? null;
  });
  createEffect(() => {
    if (selected() && !current()) setSelected(null);
  });
  let mounted = true;
  onCleanup(() => { mounted = false; });
  const close = () => {
    const id = selected()?.pluginId;
    setSelected(null);
    queueMicrotask(() => {
      if (!mounted || selected()) return;
      const row = Array.from(document.querySelectorAll<HTMLElement>('[data-connector]')).find(el => el.dataset.connector === id);
      row?.querySelector<HTMLElement>('[data-testid="row-actions"]')?.focus();
    });
  };
  const empty = () => payload()?.registrySilent ? 'registry' : connectors().length ? 'filtered' : 'inventory';

  return (
    <div class="page-stack sources" data-testid="sources-page">
      <div class="page-header">
        <div class="page-header-copy">
          <p class="eyebrow">{t('sources.eyebrow')}</p>
          <h1>{t('page.workspaceSources')}</h1><p class="page-description">{t('sources.description')}</p>
        </div>
        {canManage() ? <a class="task-link" href="/admin/plugins/install" data-testid="sources-install">{t('sources.action.install')}</a> : null}
      </div>
      <section class="metric-grid" data-testid="sources-kpi">
        {metrics.map(metric => (
          <article class="ow-metric" data-metric-id={'sources.' + metric.key}>
            <span class="ow-metric-label">{t(metric.label)}</span>
            <div class="ow-metric-value">
              {!usable() ? <ValueToken token="NO_DATA" detail={t('ui.noData.detail')} />
                : metric.key === 'serving' && payload()?.grantsWithheld ? <ValueToken token="UNKNOWN" detail={t('sources.notice.grants.detail')} />
                : number(summary()[metric.key])}
              {metric.key === 'serving' && !payload()?.grantsWithheld && summary().total
                ? <span class="ow-metric-den">/ {number(summary().total)}</span> : null}
            </div>
            <span class="ow-metric-detail">{t(metric.detail)}</span>
          </article>
        ))}
      </section>
      {stale() ? (
        <div class="callout" data-notice="stale" role="status"><div><strong>{t('sources.notice.stale.title')}</strong>
          <p>{t('sources.notice.stale.detail')} {stamp()} · {failure()}</p></div></div>
      ) : null}
      {payload()?.registrySilent ? (
        <div class="callout" data-notice="noData" role="status"><div>
          <strong>{t('sources.notice.registry.title')}</strong><p>{t('sources.notice.registry.detail')}</p>
        </div></div>
      ) : null}
      {payload()?.grantsWithheld ? (
        <div class="callout" data-notice="forbidden" role="status"><div>
          <strong>{t('sources.notice.grants.title')}</strong><p>{t('sources.notice.grants.detail')}</p>
        </div></div>
      ) : null}
      {payload()?.publishersWithheld || payload()?.extensionsWithheld ? (
        <div class="callout" data-notice="partial" role="status">
          {t('workspace.state.partial')} · {payload()?.publishersWithheld ? t('table.publisher') : null}
          {payload()?.extensionsWithheld ? t('workspace.home.plugins.title') : null}
        </div>
      ) : null}
      <section class="toolbar" data-testid="sources-toolbar">
        <input type="search" value={query()} data-testid="sources-search" aria-label={t('sources.search.label')}
          placeholder={t('sources.search.placeholder')} onInput={(event: Event) => setQuery((event.currentTarget as HTMLInputElement).value)} />
        <select aria-label={t('sources.filter.label')} data-testid="sources-filter" value={filter()}
          onChange={(event: Event) => setFilter((event.currentTarget as HTMLSelectElement).value as Filter)}>
          {(Object.keys(filters) as Filter[]).map(key => <option value={key}>{t(filters[key])}</option>)}
        </select>
        <Button label={t('action.refresh')} variant="secondary" testId="sources-refresh" onPress={reload} />
        <span class="toolbar-count" data-testid="sources-count" role="status">
          {usable() ? t('sources.count', { shown: rows().length, total: summary().total }) : t('state.noData')}
        </span>
      </section>
      {!payload() ? (
        <section class="panel empty-state" role="status" data-async-state={state().phase === 'denied' ? 'forbidden' : failure() ? 'error' : 'loading'}>
          <h2>{failure() ?? t('aria.loading')}</h2>
          {failure() ? <Button label={t('action.retry')} testId="sources-retry" onPress={reload} /> : null}
        </section>
      ) : !rows().length ? (
        <section class="panel empty-state" data-async-state={empty() === 'registry' ? 'error' : 'empty'}>
          <h3>{empty() === 'registry' ? t('sources.empty.registry.title')
            : empty() === 'filtered' ? t('sources.empty.filtered.title') : t('sources.empty.title')}</h3>
          <p>{empty() === 'registry' ? t('sources.empty.registry.description')
            : empty() === 'filtered' ? t('sources.empty.filtered.description') : t('sources.empty.description')}</p>
          {empty() === 'filtered' ? <Button label={t('sources.action.clearFilters')} variant="secondary" testId="sources-clear" onPress={resetFilters} /> : null}
          {empty() === 'inventory' && canManage() ? <a href="/admin/plugins/install">{t('sources.action.install')}</a> : null}
        </section>
      ) : (
        <section class="panel table-panel" data-testid="sources-table-panel">
          <table class={'ow-table ' + STACK_TABLE}>
            <thead class={STACK_HEAD}><tr>
              <th>{t('sources.table.connector')}</th><th>{t('table.status')}</th>
              {reachColumn() ? <th>{t('sources.table.reach')}</th> : null}
              <th>{t('table.trust')}</th>
              {publisherColumn() ? <th class="sources-publisher">{t('table.publisher')}</th> : null}
              <th class="ow-col-action"><span class="sr-only">{t('table.actions')}</span></th>
            </tr></thead>
            <tbody class={STACK_BODY}>
              {rows().map(row => (
                <SourceRow item={row} publisher={publisherColumn()} reach={reachColumn()} stale={stale()} open={select} />
              ))}
            </tbody>
          </table>
        </section>
      )}
      {payload()?.unsatisfiedRequirements.length ? (
        <section class="panel" data-testid="sources-unsatisfied">
          <div class="panel-head"><div><h2>{t('sources.unsatisfied.title')}</h2><p>{t('sources.unsatisfied.description')}</p></div>
            <span class="panel-count">{number(payload()!.unsatisfiedRequirements.length)}</span>
          </div>
          <ul class="detail-list pad">
            {payload()!.unsatisfiedRequirements.map(item => (
              <li><span class="mono">{item.name} · v{number(item.major)}</span><span class="mono small">{item.consumerPluginId}</span></li>
            ))}
          </ul>
        </section>
      ) : null}
      {payload()?.unclassifiedProviders ? (
        <section class="panel" data-testid="sources-scope">
          <div class="panel-head"><div>
            <h2>{t('sources.scope.title')}</h2><p>{t('sources.scope.description', { count: payload()!.unclassifiedProviders })}</p>
          </div></div>
        </section>
      ) : null}
      {current() ? (
        <SourceDialog item={current()!} close={close} canOperate={canOperate()} canManage={canManage()}
          grantsWithheld={!!payload()?.grantsWithheld} configUnavailable={!!payload()?.extensionsWithheld} />
      ) : null}
    </div>
  );
}
