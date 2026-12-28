import { reportHealth, failureState } from './health';
import { createMemo, type JSXValue } from '@zeus-js/zeus';
import { Link } from '@zeus-js/router';
import { ageMessage } from '@opsweave/platform-client/age';
import type { NodeView } from '@opsweave/platform-client/contracts';
import {
  deriveInstallationState, INDICATOR_STATE_BY_KIND, LABEL_KEY_BY_KIND, readinessOf,
} from '@opsweave/platform-client/installation-state';
import { locale, t } from './messages';
import { useSession } from './session';
import { Button } from './ui/button';
import { Feedback, Status, bytes } from './nodes/common';
import { at, nodeState, number } from './nodes/model';
import { useOpsCenter } from './ops-center-model';
import './ops-center.css';

function Missing(): JSXValue {
  return (
    <span class="value-token value-token--no-data" data-value="NO_DATA" title={t('ui.noData.detail')}>
      {t('state.noData')}
    </span>
  );
}

function Memory(props: { node: NodeView }): JSXValue {
  const value = () => {
    const { memoryUsedBytes: used, memoryTotalBytes: total } = props.node.resourceSnapshot ?? {};
    return typeof used === 'number' && Number.isFinite(used) && used >= 0 && typeof total === 'number'
      && Number.isFinite(total) && total >= used ? bytes(used) + ' / ' + bytes(total) : null;
  };
  return <span class="ops-node-metric">{value() ?? <Missing />}</span>;
}

function Installation(props: { code: string; stale: boolean }): JSXValue {
  const kind = () => deriveInstallationState({ state: props.code }).kind;
  return (
    <span class="nd-status" data-status={props.code} data-indicator={props.stale ? 'stale' : INDICATOR_STATE_BY_KIND[kind()]}>
      <span aria-hidden="true" class="state-count-dot" />
      {props.stale ? t('state.stale') : t(LABEL_KEY_BY_KIND[kind()])}
    </span>
  );
}

function Replicas(props: { ready: number; total: number }): JSXValue {
  const pair = () => readinessOf(props.ready, props.total);
  return (
    <span class="ops-readiness">
      {pair()?.total ? t('opsCenter.plugins.readyCount', { ready: props.ready, total: props.total }) : <Missing />}
    </span>
  );
}

export function OpsCenterPage(): JSXValue {
  const session = useSession();
  const { overview, nodes, plugins, health, description, refresh, busy } = useOpsCenter(session);
  reportHealth('/admin/ops-center', () => ({
    state: !overview.data() ? failureState(overview.error()) : health(),
    critical: overview.stale() ? 0 : overview.data()?.attention.filter(row => row.severity === 'critical').length ?? 0,
  }));
  const role = createMemo(() => {
    const user = session.state();
    return user.admin && user.phase === 'authenticated' && !user.pending ? user.role : '';
  });
  const tone = () => health() === 'READY' ? 'ok' : health() === 'DEGRADED' ? 'danger' : 'warn';
  const nodeRows = () => nodes.data() ?? [];
  const pluginRows = () => plugins.data() ?? [];

  return (
    <div class="page-stack ops-center" data-testid="ops-center-page">
      <header class="page-header">
        <div class="page-header-copy">
          <p class="eyebrow">{t('opsCenter.eyebrow')}</p><h1>{t('page.opsCenter')}</h1>
          <p class="page-description">{t('opsCenter.description')}</p>
        </div>
        <div class="console-actions">
          <Link class="text-link" to="/admin/settings/diagnostics" data-testid="ops-center-diagnostics">{t('common.bootstrapDiagnostics')}</Link>
          <Button testId="ops-center-refresh" variant="secondary" label={t('action.refresh')} onPress={refresh} disabled={busy()} />
        </div>
      </header>

      <Feedback source={overview} id="ops-center-overview" />
      {overview.data() ? (
        <section class={'attention-banner tone-' + tone()} data-health={health()} data-testid="ops-center-health">
          <span class="attention-icon" aria-hidden="true">{health() === 'READY' ? '✓' : '!'}</span>
          <div class="attention-copy">
            <h2>{health() === 'READY' ? t('opsCenter.health.ok.title') : t('opsCenter.health.attention.title')}</h2>
            <p>{description()}</p>
            <time class="muted small" datetime={overview.receivedAt()}>
              {t('overview.sources.overview', { at: at(overview.receivedAt()) })}
            </time>
          </div>
          <Link class="text-link" to="/admin/activity" data-testid="ops-center-audit">{t('opsCenter.action.auditTimeline')}</Link>
        </section>
      ) : null}

      <div class="summary-grid">
        <section class="panel" data-testid="ops-center-nodes">
          <div class="panel-head">
            <div><h2>{t('opsCenter.nodes.title')}</h2><p>{t('opsCenter.nodes.description')}</p></div>
            <Link class="text-link" to="/admin/nodes">{t('opsCenter.nodes.all')} <span aria-hidden="true">→</span></Link>
          </div>
          <Feedback source={nodes} id="ops-center-nodes" />
          {nodes.data() && nodeRows().length === 0 ? (
            <div class="empty-state" data-testid="ops-center-nodes-empty">
              <h3>{t('common.noNodes')}</h3><p>{t('opsCenter.nodes.empty.description')}</p>
            </div>
          ) : null}
          <div class="ops-node-list" data-observed-at={nodes.receivedAt()}>
            {nodeRows().map(node => (
              <Link to={'/admin/nodes/' + encodeURIComponent(node.id)} class="ops-node" data-node-id={node.id}>
                <span class="ops-node-name">
                  <strong title={node.name}>{node.name}</strong>
                  <span class="muted small">{node.os}/{node.arch} · {t('nodes.table.generation', { generation: number(node.generation) })}</span>
                </span>
                <Status code={node.status} state={nodeState(node, nodes.stale())} />
                <Memory node={node} />
                <span class="muted small" title={at(node.lastSeenAt)}>{ageMessage(locale(), node.lastSeenAt) || t('time.never')}</span>
              </Link>
            ))}
          </div>
        </section>
        <section class="panel" data-testid="ops-center-plugins">
          <div class="panel-head">
            <div><h2>{t('opsCenter.plugins.title')}</h2><p>{t('opsCenter.plugins.description')}</p></div>
            <Link class="text-link" to="/admin/plugins">{t('opsCenter.plugins.all')} <span aria-hidden="true">→</span></Link>
          </div>
          <Feedback source={plugins} id="ops-center-plugins" />
          {plugins.data() && pluginRows().length === 0 ? (
            <div class="empty-state" data-testid="ops-center-plugins-empty">
              <h3>{t('opsCenter.plugins.empty.title')}</h3><p>{t('opsCenter.plugins.empty.description')}</p>
            </div>
          ) : null}
          <div class="ops-plugin-list" data-observed-at={plugins.receivedAt()}>
            {pluginRows().map(plugin => (
              <Link to={'/admin/plugins/' + encodeURIComponent(plugin.id)} class="ops-plugin" data-plugin-id={plugin.id}>
                <span>
                  <strong title={plugin.name}>{plugin.name}</strong>
                  <span class="muted small mono">{plugin.activeVersion || plugin.latestVersion || t('state.noData')}</span>
                </span>
                <Replicas ready={plugin.readyInstances} total={plugin.totalInstances} />
                <Installation code={plugin.state} stale={plugins.stale()} />
              </Link>
            ))}
          </div>
        </section>
      </div>
      <section class="panel">
        <div class="panel-head"><div><h2>{t('opsCenter.shortcuts.title')}</h2><p>{t('opsCenter.shortcuts.description')}</p></div></div>
        <div class="quick-grid">
          {role() === 'admin' ? (
            <Link to="/admin/nodes" class="quick-card" data-testid="ops-center-join">
              <div><strong>{t('common.joinNode')}</strong><span>{t('opsCenter.shortcuts.joinNode.description')}</span></div>
            </Link>
          ) : null}
          <Link to="/admin/activity" class="quick-card" data-testid="ops-center-failures">
            <div><strong>{t('opsCenter.shortcuts.failures.title')}</strong><span>{t('opsCenter.shortcuts.failures.description')}</span></div>
          </Link>
          {role() === 'admin' || role() === 'operator' ? (
            <Link to="/admin/plugins/install" class="quick-card" data-testid="ops-center-install">
              <div><strong>{t('opsCenter.shortcuts.deploy.title')}</strong><span>{t('opsCenter.shortcuts.deploy.description')}</span></div>
            </Link>
          ) : null}
        </div>
      </section>
      <div class="callout"><p>{t('opsCenter.footnote.before')} <code>opsctl</code> {t('opsCenter.footnote.after')}</p></div>
    </div>
  );
}
