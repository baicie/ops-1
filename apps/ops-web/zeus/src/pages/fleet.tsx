import { createEffect, createMemo, createSignal, For, onCleanup } from '@zeus-js/zeus';
import type { JSXValue } from '@zeus-js/zeus';
import { Link, useLocation, useRouter } from '@zeus-js/router';
import { useSession, useSource } from '../context';
import { t } from '../i18n';
import { CopyIdentifier, mayOpenPlatform, triageLabels } from './triage';
import { visible } from '../shell/visibility';
import { Button, ToolbarRefresh } from '../ui/button';
import { ValueToken } from '../ui/status-chip';
import { StatusChip } from '../ui/status-chip';
import {
  STACK_BODY,
  STACK_CELL,
  STACK_HEAD,
  STACK_LABEL,
  STACK_ROW,
  STACK_TABLE,
  STACK_VALUE,
} from '../ui/table';
import { age, failureText, formatBytes, percent, utcTime } from '../ui/format';
import { createReadPort, createRequestLimiter, scopeKey } from '../resources/read-port';
import type { ReadPortHandle, ReadState, RequestScope } from '../resources/read-port';
import {
  METRIC_KEYS,
  entityRows,
  filterRows,
  indicatorForEntityState,
  loadColumnEarnsWidth,
  sortRows,
  stateCanReport,
  summarise,
  type EntityFilter,
  type EntityRow,
  type FleetResponse,
  type Reading,
} from '../../../src/observability-model';

/** Poll cadence: the kernel heartbeat is 5s, a faster poll would only re-read one row. */
export const FLEET_POLL_MS = 5_000;
export const FLEET_RESOURCE = 'observability.fleet';

export const FILTERS: readonly EntityFilter[] = ['all', 'attention', 'reporting', 'stale', 'unobservable'];

/** The filter named by the URL; an unrecognised value degrades to `all`. */
export function parseFilter(value: string | null): EntityFilter {
  return FILTERS.includes(value as EntityFilter) ? (value as EntityFilter) : 'all';
}

function Utilisation(props: { reading: Reading }): JSXValue {
  return (
    <span class={props.reading.kind === 'reading' ? 'ow-utilization ow-tnum' : 'ow-obs-absent'}
      data-reading={props.reading.kind === 'reading' ? undefined : props.reading.kind}>
      {props.reading.kind === 'reading' ? percent(props.reading.value)
        : t(props.reading.kind === 'noData' ? 'observability.reading.noSample' : 'observability.reading.unreachable')}
    </span>
  );
}

function LoadCell(props: { row: EntityRow }): JSXValue {
  const capacity = () => {
    const snapshot = props.row.node.resourceSnapshot;
    return props.row.readings.memory.kind === 'reading' && snapshot?.memoryTotalBytes
      ? (formatBytes(snapshot.memoryUsedBytes) ?? '') + ' / ' + (formatBytes(snapshot.memoryTotalBytes) ?? '')
      : t('observability.cell.capacityUnknown');
  };
  return (
    <div class="ow-cell">
      <span class="ow-cell-value ow-tnum">
        <Utilisation reading={props.row.readings.cpu} />
        <span class="ow-obs-sep" aria-hidden="true"> · </span>
        <Utilisation reading={props.row.readings.memory} />
      </span>
      <span class="ow-cell-meta ow-tnum">
        {capacity()}
        {props.row.readings.filesystem.kind === 'reading' ? (
          <>
            <span aria-hidden="true"> · </span>
            {t('observability.cell.disk', { value: percent(props.row.readings.filesystem.value) })}
          </>
        ) : null}
      </span>
    </div>
  );
}

function LoadError(props: { message: string; testId: string; retry: () => void }): JSXValue {
  return (
    <div role="alert" data-testid={props.testId}>
      <p>
        <StatusChip state="error" />
        <strong>{t('error.loadTitle')}</strong>
      </p>
      <p>{props.message}</p>
      <Button
        label={t('action.retry')}
        variant="secondary"
        size="sm"
        testId={props.testId + '-retry'}
        onPress={() => props.retry()}
      />
    </div>
  );
}

/**
 * `/observability` — the fleet surface (Z13). One 5s single-flight read feeds the
 * KPI band and the table; the state filter lives in the URL and only changes the
 * local view (no extra request); a filtered-empty fleet and an empty fleet are
 * two different states.
 */
export function FleetPage(): JSXValue {
  const session = useSession();
  const source = useSource();
  const router = useRouter();
  const location = useLocation();

  const [fleet, setFleet] = createSignal<ReadState<FleetResponse>>({ phase: 'idle' });
  const [needle, setNeedle] = createSignal('');
  const [pinned, pin] = createSignal<Map<string, number> | null>(null);
  let focusedId: string | undefined;
  function releaseOrder() {
    focusedId = undefined;
    pin(null);
  }
  const limiter = createRequestLimiter();
  let port: ReadPortHandle<FleetResponse> | undefined;

  const sessionEpoch = createMemo(() => session.state().sessionEpoch);
  const grantEpoch = createMemo(() => session.state().grantEpoch);

  let isVisible = visible();
  let wasVisible = isVisible;

  createEffect(() => {
    const nowVisible = visible();
    isVisible = nowVisible;
    if (nowVisible === wasVisible) return;
    wasVisible = nowVisible;
    if (!nowVisible) {
      port?.pause();
      return;
    }
    // Visible again: re-verify the session first, then refresh immediately. Deferred to a
    // microtask so this effect never writes (or reads) session state while it is running.
    queueMicrotask(() => {
      void session.reverify(true).then(() => {
        if (visible()) port?.resume();
      });
    });
  });

  createEffect(() => {
    const scope: RequestScope = {
      sessionEpoch: sessionEpoch(),
      grantEpoch: grantEpoch(),
      resource: FLEET_RESOURCE,
    };
    const key = scopeKey(scope);
    releaseOrder();
    setFleet({ phase: 'idle' });
    const current = createReadPort<FleetResponse>({
      scope,
      intervalMs: FLEET_POLL_MS,
      timeoutMs: 5_000,
      limiter,
      isCurrent: () => scopeKey({
        sessionEpoch: session.state().sessionEpoch,
        grantEpoch: session.state().grantEpoch,
        resource: FLEET_RESOURCE,
      }) === key,
      read: (signal) => source.fleet(signal),
      onUnauthorized: (failed) => session.onUnauthorized({ sessionEpoch: failed.sessionEpoch }),
      onDenied: () => { void session.reverify(true); },
    });
    port = current;
    current.subscribe((next) => {
      if (port !== current) return;
      if (next.phase !== 'ready' && next.phase !== 'stale') releaseOrder();
      setFleet(next);
    });
    onCleanup(() => {
      current.dispose();
      if (port === current) port = undefined;
    });
    if (isVisible) void current.refresh();
  });

  const filter = createMemo(() => parseFilter(new URLSearchParams(location().search).get('state')));
  const filtering = () => needle().trim() !== '' || filter() !== 'all';

  function applyFilter(next: EntityFilter): void {
    const params = new URLSearchParams(location().search);
    if (next === 'all') params.delete('state');
    else params.set('state', next);
    const search = params.toString();
    void router.navigate({ pathname: '/observability', search: search ? '?' + search : '' }, { replace: true });
  }

  function clearFilters(): void {
    setNeedle('');
    applyFilter('all');
  }

  // A pending poll retains the previous value. Re-evaluate freshness on
  // settlement, including transient errors, without sorting twice per poll.
  const nodes = createMemo(() => {
    const state = fleet();
    return state.phase === 'ready' || state.phase === 'stale' ? state.value.nodes : [];
  });
  const failedRefresh = createMemo(() => {
    const state = fleet();
    return state.phase === 'stale' ? state : null;
  });
  const snapshot = createMemo(() => {
    failedRefresh();
    const items = nodes();
    const now = Date.now();
    return { rows: sortRows(entityRows(items, now)), summary: summarise(items, now) };
  });
  const rows = () => snapshot().rows;
  const summary = () => snapshot().summary;
  const visibleRows = createMemo(() => {
    const byFilter = filterRows(rows(), filter());
    const text = needle().trim().toLowerCase();
    if (!text) return byFilter;
    return byFilter.filter((row) =>
      row.node.name.toLowerCase().includes(text) || row.node.id.toLowerCase().includes(text));
  });
  const hasRows = createMemo(() => visibleRows().length > 0);
  // Keep the focused row in place during a poll. Only its position is
  // pinned, never its readings, status, identity label or visibility.
  const tableRows = createMemo(() => {
    const rank = pinned();
    return rank ? visibleRows().slice().sort((a, b) =>
      (rank.get(a.node.id) ?? rank.size) - (rank.get(b.node.id) ?? rank.size)) : visibleRows();
  });
  let table: HTMLElement | null = null;
  const enter = (event: FocusEvent) => {
    focusedId = (event.target as Element).closest('tr')?.dataset.nodeId;
    if (!table?.contains(event.relatedTarget as Node | null)) {
      pin(new Map(visibleRows().map((row, index) => [row.node.id, index])));
    }
  };
  // Removing the focused element need not dispatch focusout.
  createEffect(() => {
    if (pinned() && !visibleRows().some(row => row.node.id === focusedId)) releaseOrder();
  });
  const leave = (event: FocusEvent) => {
    if (!table?.contains(event.relatedTarget as Node | null)) releaseOrder();
  };
  const bind = (node: HTMLElement | null) => {
    table?.removeEventListener('focusin', enter);
    table?.removeEventListener('focusout', leave);
    table = node;
    table?.addEventListener('focusin', enter);
    table?.addEventListener('focusout', leave);
    if (!node) releaseOrder();
  };
  const loadIsColumn = createMemo(() => loadColumnEarnsWidth(visibleRows()));
  const rowLabels = createMemo(() => triageLabels(visibleRows().map((row) => row.node)));

  // The aggregate includes several independent states. Keep the same
  // breakdown on both KPIs and never count an unobserved node as offline.
  const unavailableDetail = createMemo(() => {
    const card = summary();
    return [
      card.unreachable ? t('observability.kpi.attention.unreachable', { count: card.unreachable }) : null,
      card.unknown ? t('observability.kpi.attention.unknown', { count: card.unknown }) : null,
      card.revoked ? t('observability.kpi.attention.revoked', { count: card.revoked }) : null,
      card.noSample ? t('observability.kpi.attention.noSample', { count: card.noSample }) : null,
    ].filter(Boolean).join(' · ');
  });

  const attentionDetail = () => {
    const card = summary();
    if (card.total === 0) return t('observability.kpi.reporting.none');
    return [
      card.degraded ? t('observability.kpi.attention.degraded', { count: card.degraded }) : null,
      (card.staleStates + card.staleReadySamples)
        ? t('observability.kpi.attention.stale', { count: card.staleStates + card.staleReadySamples }) : null,
      unavailableDetail(),
    ].filter(Boolean).join(' · ') || t('observability.kpi.attention.none');
  };

  const reportingDetail = () => {
    const card = summary();
    if (card.total === 0) return t('observability.kpi.reporting.none');
    if (card.peakCpu && card.peakMemory) {
      return t('observability.kpi.reporting.peaks', {
        cpu: percent(card.peakCpu.value),
        node: card.peakCpu.nodeName,
        memory: percent(card.peakMemory.value),
      });
    }
    if (card.peakCpu) {
      return t('observability.kpi.reporting.peakCpu', { cpu: percent(card.peakCpu.value), node: card.peakCpu.nodeName });
    }
    if (card.peakMemory) {
      return t('observability.kpi.reporting.peakMemory', { memory: percent(card.peakMemory.value), node: card.peakMemory.nodeName });
    }
    return t('observability.kpi.reporting.detail');
  };

  const staleDetail = () => {
    const card = summary();
    if (card.total === 0) return t('observability.kpi.reporting.none');
    if (card.staleRows > 0) {
      return card.oldestStaleSampleAt
        ? t('observability.kpi.stale.oldest', { at: age(card.oldestStaleSampleAt) })
        : t('observability.kpi.stale.noTime');
    }
    return card.reporting === 0 ? t('observability.kpi.stale.none') : t('observability.kpi.stale.current');
  };

  const hasData = createMemo(() => {
    const phase = fleet().phase;
    return phase === 'ready' || phase === 'stale';
  });

  const readFailure = () => {
    const state = fleet();
    if (state.phase === 'stale') return failureText(state.error);
    if (state.phase === 'error' || state.phase === 'denied' || state.phase === 'missing') return failureText(state.error);
    return '';
  };

  return (
    <div class="page-stack" data-testid="observability-page">
      <header class="page-header" data-testid="page-header">
        <div class="page-header-copy">
          <p class="eyebrow">{t('observability.eyebrow')}</p>
          <h1>{t('observability.title')}</h1>
          <p class="page-description">{t('observability.description')}</p>
        </div>
        <div class="page-actions">
          {session.hasOpsPermission('clusters.read')
            ? <Link to="/observability/clusters" data-testid="clusters-entry">{t('clusters.title')}</Link>
            : null}
          <ToolbarRefresh testId="observability-refresh" onPress={() => void port?.refresh()} />
        </div>
      </header>

      <section class="metric-grid" aria-label={t('observability.kpi.aria')} data-region="kpi">
        <article class="ow-metric" data-testid="kpi-attention">
          <span class="ow-metric-label">{t('observability.kpi.attention')}</span>
          <span class="ow-metric-value ow-tnum">{summary().attention}</span>
          <span class="ow-metric-detail">{attentionDetail()}</span>
        </article>
        <article class="ow-metric" data-testid="kpi-reporting">
          <span class="ow-metric-label">{t('observability.kpi.reporting')}</span>
          <span class="ow-metric-value ow-tnum" data-metric-state={summary().total ? 'value' : 'unknown'}>
            {summary().total
              ? <>{summary().reporting}<span class="ow-metric-den">/{summary().total}</span></>
              : <ValueToken token="UNKNOWN" detail={reportingDetail()} />}
          </span>
          <span class="ow-metric-detail">{reportingDetail()}</span>
        </article>
        <article class="ow-metric" data-testid="kpi-stale">
          <span class="ow-metric-label">{t('observability.kpi.stale')}</span>
          <span class="ow-metric-value ow-tnum">{summary().staleRows}</span>
          <span class="ow-metric-detail">{staleDetail()}</span>
        </article>
        <article class="ow-metric" data-testid="kpi-unobservable">
          <span class="ow-metric-label">{t('observability.kpi.unobservable')}</span>
          <span class="ow-metric-value ow-tnum">{summary().notObservable + summary().noSample}</span>
          <span class="ow-metric-detail">
            {unavailableDetail() || t(summary().total
              ? 'observability.kpi.unobservable.detail' : 'observability.kpi.reporting.none')}
          </span>
        </article>
      </section>

      <p
        class="stat-note"
        data-testid="observability-freshness"
        data-observed-at={summary().observedAt ?? ''}
        data-stale-samples={summary().staleSamples}
      >
        {summary().observedAt
          ? t('observability.freshness', { at: utcTime(summary().observedAt as string), seconds: FLEET_POLL_MS / 1000 })
          : t('observability.freshness.none')}
      </p>

      <section class="toolbar" data-testid="observability-filters">
        <input
          type="search"
          class="ow-command-input"
          aria-label={t('observability.search.aria')}
          placeholder={t('observability.search.placeholder')}
          data-testid="observability-search"
          value={needle()}
          onInput={(event: Event) => setNeedle((event.target as HTMLInputElement).value)}
        />
        <select
          class="ow-filter-select"
          aria-label={t('observability.filter.aria')}
          data-testid="observability-filter"
          value={filter()}
          onChange={(event: Event) => applyFilter(parseFilter((event.target as HTMLSelectElement).value))}
        >
          {FILTERS.map((option) => (
            <option value={option} selected={filter() === option}>
              {t(option === 'all' ? 'observability.filter.all'
                : option === 'attention' ? 'observability.filter.attention'
                  : option === 'reporting' ? 'observability.filter.reporting'
                    : option === 'stale' ? 'observability.filter.stale'
                      : 'observability.filter.unobservable')}
            </option>
          ))}
        </select>
        {filtering() ? (
          <Button label={t('ui.clearFilters')} variant="ghost" size="sm" testId="observability-clear" onPress={clearFilters} />
        ) : null}
        <span class="toolbar-count" data-testid="observability-count">
          {t('observability.count', { shown: visibleRows().length, total: rows().length })}
        </span>
      </section>

      {hasData() && fleet().phase === 'stale' ? (
        <div role="status" data-testid="observability-refresh-error">
          <p>
            <StatusChip state="stale" />
            <strong>{t('observability.refresh.failed.title')}</strong>
            <span> {readFailure()}</span>
          </p>
          <p class="stat-note">{t('ui.stale.detail', { at: utcTime((fleet() as { receivedAt: string }).receivedAt) })}</p>
          <Button label={t('action.retry')} variant="secondary" size="sm" testId="observability-stale-retry" onPress={() => void port?.refresh()} />
        </div>
      ) : null}

      {!hasData() && (fleet().phase === 'error' || fleet().phase === 'denied' || fleet().phase === 'missing')
        ? <LoadError message={readFailure()} testId="observability-load-error" retry={() => void port?.refresh()} />
        : null}

      {!hasData() && (fleet().phase === 'idle' || fleet().phase === 'loading' || fleet().phase === 'disposed') ? (
        <p role="status" aria-busy="true" data-testid="observability-loading">{t('aria.loading')}</p>
      ) : null}

      {hasData() && nodes().length === 0 ? (
        <div class="empty-state" data-empty-state="fleet" data-testid="observability-empty-fleet">
          <h3>{t('observability.empty.fleet.title')}</h3>
          <p>{t('observability.empty.fleet.description')}</p>
        </div>
      ) : null}

      {hasData() && nodes().length > 0 && visibleRows().length === 0 ? (
        <div class="empty-state" data-empty-state="filtered" data-testid="observability-empty-filtered">
          <h3>{t('observability.empty.filtered.title')}</h3>
          <p>{t('observability.empty.filtered.description')}</p>
          <Button label={t('ui.clearFilters')} variant="secondary" size="sm" testId="observability-empty-clear" onPress={clearFilters} />
        </div>
      ) : null}

      {hasRows() ? (
        <section class="panel table-panel" data-region="fleet">
          <p class="stat-note" data-table-note="coverage">
            {loadIsColumn() ? t('observability.table.note') : t('observability.table.noteDegraded')}
            {summary().noSample > 0 ? (
              <>
                {' '}
                <ValueToken token="NO_DATA" detail={t('observability.noData.detail')} />
                {' '}
                {t('observability.table.coverage', { missing: summary().noSample, total: rows().length })}
              </>
            ) : null}
            {summary().notObservable > 0 ? (
              <>
                {' '}
                <ValueToken token="UNKNOWN" detail={t('observability.unknown.detail')} />
                {' '}
                {t(summary().notObservable === 1 ? 'observability.table.unobservableOne'
                  : 'observability.table.unobservable', { count: summary().notObservable })}
              </>
            ) : null}
            {summary().staleSamples > 0 ? (
              <> {t(summary().staleSamples === 1 ? 'observability.table.staleOne'
                : 'observability.table.stale', { count: summary().staleSamples })}</>
            ) : null}
          </p>
          <table class={`ow-table ${STACK_TABLE}`} ref={bind}>
            <thead class={STACK_HEAD}>
              <tr class="text-left">
                <th>{t('table.node')}</th>
                <th class="min-[769px]:min-w-32">{t('table.status')}</th>
                {loadIsColumn() ? <th>{t('observability.table.load')}</th> : null}
                <th>{t('table.instances')}</th>
              </tr>
            </thead>
            <tbody class={STACK_BODY}>
              <For each={tableRows()} by={row => row.node.id}>{row => (
                <tr
                  class={STACK_ROW}
                  data-node-id={row.node.id}
                  data-entity-state={row.state}
                  data-observed-at={row.observedAt ?? ''}
                  data-testid={'fleet-row-' + row.node.id}
                >
                  <td data-label={t('table.node')} class={`${STACK_CELL} min-[769px]:w-full`}>
                    <span class={STACK_LABEL}>{t('table.node')}</span>
                    <span class={STACK_VALUE}>
                      <Link
                        to={'/observability/nodes/' + row.node.id}
                        class="break-all" title={row.node.id}
                        data-identity-key={rowLabels().get(row.node.id)}
                        data-testid={'node-link-' + row.node.id}
                      >
                        <span>{rowLabels().get(row.node.id)}</span>
                      </Link>
                      <CopyIdentifier id={row.node.id} label="observability.row.copyId" testId={'fleet-copy-' + row.node.id} />
                      <span class="ow-cell-meta">{row.node.os}/{row.node.arch}</span>
                    </span>
                  </td>
                  <td data-label={t('table.status')} class={STACK_CELL}>
                    <span class={STACK_LABEL}>{t('table.status')}</span>
                    <span class={STACK_VALUE}>
                      <StatusChip state={indicatorForEntityState(row.state)} />
                      {row.stale && row.state !== 'unreachable' && row.state !== 'revoked' ? (
                        <span class="ow-cell-meta">{t('observability.cell.staleSample')}</span>
                      ) : stateCanReport(row.state) && !METRIC_KEYS.some((key) => row.readings[key].kind === 'reading') ? (
                        <span class="ow-cell-meta" data-reading="noSample">{t('observability.cell.noSample')}</span>
                      ) : null}
                    </span>
                  </td>
                  {loadIsColumn() ? (
                    <td data-label={t('observability.table.load')} data-reading-cell="load" class={STACK_CELL}>
                      <span class={STACK_LABEL}>{t('observability.table.load')}</span>
                      <span class={STACK_VALUE}><LoadCell row={row} /></span>
                    </td>
                  ) : null}
                  <td data-label={t('table.instances')} class={`${STACK_CELL} min-[769px]:whitespace-nowrap`}>
                    <span class={STACK_LABEL}>{t('table.instances')}</span>
                    <span class={STACK_VALUE}>
                      {row.instances ? (
                        <>
                          <strong class="ow-tnum">{row.instances.ready}/{row.instances.total}</strong>
                          <span class="ow-cell-meta">{t('status.ready')}</span>
                        </>
                      ) : (
                        <span class="ow-obs-absent" data-reading="unknown">{t('observability.reading.unreachable')}</span>
                      )}
                    </span>
                  </td>
                </tr>
              )}</For>
            </tbody>
          </table>
        </section>
      ) : null}

      <section class="panel pad" data-testid="observability-scope" data-region="scope">
        <div class="panel-head">
          <div>
            <h2>{t('observability.scope.title')}</h2>
            <p>{t('observability.scope.description')}</p>
          </div>
        </div>
        <ul class="ow-scope-list">
          <li>
            <span class="ow-scope-have" aria-hidden="true">{'✓'}</span>
            <div>
              <strong>{t('observability.scope.have.title')}</strong>
              <p>{t('observability.scope.have.detail')}</p>
            </div>
          </li>
          <li>
            <span class="ow-scope-missing" aria-hidden="true">{'–'}</span>
            <div>
              <strong>{t('observability.scope.missing.title')}</strong>
              <p>{t('observability.scope.missing.detail')}</p>
            </div>
          </li>
          <li>
            <span class="ow-scope-missing" aria-hidden="true">{'–'}</span>
            <div>
              <strong>{t('observability.scope.retention.title')}</strong>
              <p>{t('observability.scope.retention.detail')}</p>
            </div>
          </li>
        </ul>
        {mayOpenPlatform(session) ? (
          <a class="text-link" data-testid="fleet-admin-nodes" href="/admin/nodes">{t('observability.scope.link')}</a>
        ) : null}
      </section>
    </div>
  );
}
