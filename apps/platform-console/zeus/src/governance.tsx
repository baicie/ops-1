import { createMemo, type JSXValue } from '@zeus-js/zeus';
import { Link } from '@zeus-js/router';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { t } from './messages';
import { useSession } from './session';
import { Button } from './ui/button';
import { Feedback, Status } from './nodes/common';
import { at, label, nodeState, number } from './nodes/model';
import { CATALOG_PATH, useGovernance, type Quality } from './governance-read';
import './governance.css';

function Metric(props: { title: MessageKey; value?: number; detail: string; id: string }): JSXValue {
  return (
    <div class="console-metric" data-testid={'governance-' + props.id} data-measured={props.value != null ? 'true' : 'false'}>
      <dt>{t(props.title)}</dt>
      <dd>{props.value != null ? number(props.value) : t('state.unknown')}</dd>
      <dd class="gov-hint">{props.detail}</dd>
    </div>
  );
}

function QualityStatus(props: { code: string }): JSXValue {
  return (
    <span>
      {props.code === 'ERROR' ? <span class="nd-status" data-status="ERROR" data-indicator="error">{t('state.error')}</span> :
        <Status code={props.code} />}
    </span>
  );
}

function QualityTable(props: { rows: Quality[] }): JSXValue {
  const measurable = () => props.rows.some(item => !!item.latest || !!item.error);
  return (
    <div>
      {!measurable() ? <p class="stat-note" data-table-note="demoted:empty">
        {t('governance.quality.note', { total: props.rows.length })}
      </p> : null}
      {props.rows.some(row => !!row.error) ? <p class="callout" role="status" data-testid="governance-partial">{t('state.partial')}</p> : null}
      <table class="gov-table" aria-label={t('governance.quality.title')}>
        <thead><tr>
          <th scope="col">{t('table.dataset')}</th><th scope="col">{t('table.schema')}</th>
          {measurable() ? <th scope="col">{t('table.quality')}</th> : null}
        </tr></thead>
        <tbody>
          {props.rows.map(row => (
            <tr data-dataset={row.datasetId}>
              <th scope="row">
                <strong>{row.name}</strong>
                <span class="muted small" title={row.datasetId}>{row.datasetId.slice(0, 8)}</span>
                {row.latest ? (
                  <span class="muted small" title={row.latest.runId}>
                    {at(row.latest.createdAt)} · {row.latest.runId.slice(0, 8)} · {t('governance.quality.counts',
                      { examined: number(row.latest.recordsExamined), failed: number(row.latest.recordsFailed) })}
                  </span>
                ) : null}
              </th>
              <td data-label={t('table.schema')}><span>r{number(row.schemaRevision)}</span></td>
              {measurable() ? (
                <td data-label={t('table.quality')}>
                  {row.error ? <span data-indicator="unknown">{t(row.error)}</span>
                    : row.latest ? <QualityStatus code={row.latest.status} /> : <span>{t('common.noRuns')}</span>}
                </td>
              ) : null}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function GovernancePage(): JSXValue {
  const { nodes, spaces, workspace, choose, totals, quality, catalog, busy, refresh } = useGovernance(useSession());
  const summary = createMemo(() => totals()?.value);
  const datasets = createMemo(() => quality()?.value ?? []);
  const failures = createMemo(() => summary()?.recentFailures ?? []);
  const members = createMemo(() => spaces.data() ?? []);
  const available = createMemo(() => nodes.data() && !nodes.stale() ? nodes.data() : null);
  const nodeRows = () => nodes.data() ?? [];
  const qualityDetail = () => {
    const amounts = summary()?.latestQuality;
    return amounts ? t('governance.metric.qualityPassed.detail', { failed: amounts.failed, errored: amounts.error,
      unknown: amounts.unknown, pending: amounts.pending }) : t('ui.notObserved');
  };
  const nodeDetail = () => {
    const records = available();
    return records ? t('governance.metric.nodesReady.detail', {
      unreachable: records.filter(item => item.status === 'UNREACHABLE').length, enrolled: records.length,
    }) : t('ui.notObserved');
  };
  const unavailable = () => catalog.busy() ? t('state.loading') : t(catalog.error() ?? 'extensions.empty.routeNotFound.title');
  return (
    <div class="page-stack gov-page" data-testid="governance-page">
      <header class="page-header">
        <div class="page-header-copy"><h1>{t('page.governance')}</h1><p class="page-description">{t('governance.description')}</p></div>
        <Button label={t('action.refresh')} variant="secondary" testId="governance-refresh"
          onPress={refresh} disabled={busy() || spaces.busy()} />
      </header>
      <Feedback source={spaces} id="governance-workspaces" />
      {spaces.data() && !spaces.error() ? (
        <div class="console-actions gov-picker">
          {members().length ? (
            <label for="gov-workspace">{t('settings.field.workspace')}
              <select id="gov-workspace" data-testid="governance-workspace" value={workspace()}
                onChange={(event: Event) => choose((event.currentTarget as HTMLSelectElement).value)}>
                {members().length > 1 ? <option value="" selected={!workspace()}>{t('clusters.choose')}</option> : null}
                {members().map(item => (
                  <option value={item.workspaceId} selected={item.workspaceId === workspace()}>{item.name}</option>
                ))}
              </select>
            </label>
          ) : <span role="status" data-testid="governance-no-workspace">{t('incidents.empty.workspace.title')}</span>}
        </div>
      ) : null}
      <dl class="console-metrics panel">
        <Metric title="governance.metric.datasets" id="datasets" value={summary()?.datasetCount}
          detail={t('governance.metric.datasets.detail')} />
        <Metric title="governance.metric.qualityPassed" id="passed" value={summary()?.datasetsWithQualityRuns ? summary()?.latestQuality.passed : undefined}
          detail={qualityDetail()} />
        <Metric title="governance.metric.lineageBatches" id="lineage" value={summary()?.lineageWindowCount}
          detail={summary()?.lineageWindow ? t('governance.metric.lineageBatches.detail', { window: summary()?.lineageWindow ?? '' }) : t('ui.notObserved')} />
        <Metric title="governance.metric.nodesReady" id="ready" value={available()?.filter(item => item.status === 'READY' && !item.stale && !item.revokedAt).length}
          detail={nodeDetail()} />
      </dl>
      {workspace() ? (
        <section class="panel table-panel" data-testid="governance-quality">
          <div class="panel-head">
            <div><h2>{t('governance.quality.title')}</h2><p>{t('governance.quality.description')}</p></div>
            {catalog.data() && !catalog.stale() ? (
              <Link class="text-link" to={'/admin' + CATALOG_PATH} data-testid="governance-catalog">{t('governance.quality.openCatalog')}</Link>
            ) : <span class="muted small" data-testid="governance-catalog-unavailable">{t('governance.quality.openCatalog')} · {unavailable()}</span>}
          </div>
          {!quality() || quality()?.error ? <p class="panel-pad" role="status" data-testid="governance-quality-state">
            {t(quality()?.error ?? 'state.loading')}
          </p> : datasets().length ? <QualityTable rows={datasets()} /> : (
            <div class="empty-state" data-testid="governance-empty">
              <h3>{t('governance.quality.empty.title')}</h3><p>{t('governance.quality.empty.description')}</p>
            </div>
          )}
        </section>
      ) : null}
      <div class="governance-grid">
        {workspace() ? (
          <section class="panel table-panel" data-testid="governance-failures">
            <div class="panel-head"><div><h2>{t('governance.failures.title')}</h2><p>{t('governance.failures.description')}</p></div></div>
            {!summary() ? <p class="panel-pad" role="status">{t(totals()?.error ?? 'state.loading')}</p>
              : failures().length ? (
                <table class="gov-table" aria-label={t('governance.failures.title')}>
                  <thead><tr><th scope="col">{t('table.dataset')}</th><th scope="col">{t('table.status')}</th></tr></thead>
                  <tbody>{failures().map(run => (
                    <tr data-run-id={run.runId}>
                      <th scope="row"><strong>{run.datasetName}</strong>
                        <span class="muted small" title={run.runId}>{run.runId.slice(0, 8)} · {at(run.completedAt ?? run.createdAt)}</span>
                      </th>
                      <td data-label={t('table.status')}><QualityStatus code={run.status} /></td>
                    </tr>
                  ))}</tbody>
                </table>
              ) : <p class="panel-pad">{t('governance.failures.empty.title')}</p>}
          </section>
        ) : null}
        <section class="panel table-panel" data-testid="governance-nodes">
          <div class="panel-head"><div><h2>{t('governance.nodes.title')}</h2><p>{t('governance.nodes.description')}</p></div></div>
          <Feedback source={nodes} id="governance-nodes" />
          {nodeRows().length ? (
            <table class="gov-table" aria-label={t('governance.nodes.title')}>
              <thead><tr><th scope="col">{t('table.node')}</th><th scope="col">{t('table.status')}</th><th scope="col">{t('table.generation')}</th></tr></thead>
              <tbody>{nodeRows().map(node => (
                <tr data-node={node.id}>
                  <th scope="row"><strong>{node.name}</strong>
                    <span class="muted small" title={node.id}>{label(node, nodeRows().length)} · {at(node.lastSeenAt)}</span>
                  </th>
                  <td data-label={t('table.status')}><Status code={node.status} state={nodeState(node, nodes.stale())} /></td>
                  <td data-label={t('table.generation')}>{number(node.generation)}</td>
                </tr>
              ))}</tbody>
            </table>
          ) : nodes.data() ? <p class="panel-pad">{t('common.noNodes')}</p> : null}
        </section>
      </div>
      <div class="callout">{t('governance.footnote.before')} <strong>{t('status.unknown')}</strong>{t('governance.footnote.after')}</div>
    </div>
  );
}
