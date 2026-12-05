import * as React from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '@opsweave/platform-client';
import { useAuth } from '@opsweave/platform-client/auth';
import { useDocumentTitle } from '@opsweave/platform-client/hooks';
import { useI18n, useT } from '@opsweave/platform-client/i18n';
import { ageMessage } from '@opsweave/platform-client/age';
import { AsyncBoundary } from '@opsweave/ui/async-boundary';
import { buttonVariants } from '@opsweave/ui/button';
import { EmptyState, KV } from '@opsweave/ui/Ui';
import { Icon } from '@opsweave/ui/icons';
import { PageHeader } from '@opsweave/ui/page-header';
import { Status } from '@opsweave/ui/status';
import {
  incidentSourceKey,
  shortOwner,
  type IncidentListPayload,
} from './incident-model';
import { InvestigationLayout, useCompactLayout, type InvestigationPaneId } from './investigation-layout';
import { InvestigationPanel } from './investigation-panel';
import { EntityContext } from './entity-context';

/**
 * /app/investigations - the standalone investigation workspace.
 *
 * This is a thin list/detail over the same InvestigationPanel used inside Incident
 * Detail. It does not own a second run model: the rail is an incident chooser, the
 * analysis pane is the shipped panel, and the context pane links back to the
 * authoritative incident record. On compact screens the three panes become the same
 * tablist as the incident workspace.
 */
export function InvestigationsPage() {
  const t = useT();
  const { locale } = useI18n();
  const { user } = useAuth();
  const { incidentId } = useParams();
  const navigate = useNavigate();
  const compact = useCompactLayout();
  useDocumentTitle(t('page.workspaceInvestigations'));

  const [data, setData] = React.useState<IncidentListPayload | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<Error | null>(null);
  const [reload, setReload] = React.useState(0);
  const [pane, setPane] = React.useState<InvestigationPaneId>('rail');

  React.useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.get<IncidentListPayload>('/api/v1/incidents?limit=20')
      .then((result) => {
        if (cancelled) return;
        setData(result);
        setError(null);
      })
      .catch((cause: Error) => {
        if (!cancelled) setError(cause);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [reload]);

  React.useEffect(() => {
    if (compact) setPane(incidentId ? 'analysis' : 'rail');
  }, [compact, incidentId]);

  const items = data?.items ?? [];
  const selected = incidentId ? items.find((incident) => incident.id === incidentId) ?? null : null;
  const canOperate = user?.role === 'operator' || user?.role === 'admin';
  const choose = (id: string) => {
    if (compact) setPane('analysis');
    navigate('/app/investigations/' + encodeURIComponent(id));
  };

  const rail = (
    <section className="panel" data-testid="investigation-incident-list">
      <div className="panel-head">
        <div>
          <h2>{t('investigations.workspace.listTitle')}</h2>
          <p className="muted small">{t('investigations.workspace.listDescription')}</p>
        </div>
        {data ? <span className="ow-table-meta">{t('incidents.count', { shown: items.length })}</span> : null}
      </div>
      <AsyncBoundary
        loading={loading && !data}
        error={!data ? error : null}
        hasData={items.length > 0}
        isEmpty={items.length === 0}
        emptyState={(
          <EmptyState
            icon="inbox"
            title={t('investigations.workspace.emptyTitle')}
            description={t('investigations.workspace.emptyDescription')}
            action={<Link className={buttonVariants({ variant: 'secondary' })} to="/app/incidents">{t('workspace.nav.incidents')}</Link>}
          />
        )}
        onRetry={() => setReload((value) => value + 1)}
        skeletonRows={4}
        report={false}
      >
        <ul className="record-list pad" data-testid="investigation-incident-options">
          {items.map((incident) => {
            const active = incident.id === incidentId;
            return (
              <li key={incident.id}>
                <button
                  type="button"
                  className="investigation-run-row"
                  data-testid="investigation-incident-option"
                  data-selected={active}
                  aria-current={active ? 'true' : undefined}
                  aria-label={t('investigations.workspace.chooseAria', { title: incident.title })}
                  onClick={() => choose(incident.id)}
                >
                  <span className="investigation-run-state">
                    <Status code={incident.status} />
                    <span className="muted small" data-source={incident.source}>{t(incidentSourceKey(incident.source))}</span>
                  </span>
                  <span className="investigation-rail-title">{incident.title}</span>
                  <span className="muted small investigation-run-when">
                    <span title={incident.startedAt}>{ageMessage(locale, incident.startedAt)}</span>
                    <span className="mono"> · {incident.id.slice(0, 8)}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </AsyncBoundary>
      {data && error ? (
        <p className="muted small pad" role="status" data-testid="investigation-list-stale">
          {t('investigations.workspace.listStale')}
        </p>
      ) : null}
    </section>
  );

  const analysis = selected ? (
    <InvestigationPanel incidentId={selected.id} canOperate={canOperate} />
  ) : (
    <section className="panel pad" data-testid="investigation-workspace-empty">
      <h2>{t('investigations.title')}</h2>
      <p className="muted">{incidentId ? t('investigations.workspace.incidentMissing') : t('investigations.workspace.selectPrompt')}</p>
      {!incidentId ? <p className="muted small">{t('investigations.workspace.selectHint')}</p> : null}
    </section>
  );

  const detail = selected ? (
    <section className="panel pad" data-testid="investigation-workspace-context">
      <h2>{t('investigations.workspace.context')}</h2>
      <p className="investigation-statement">{selected.title}</p>
      <dl className="kv-grid">
        <KV label={t('table.status')}><Status code={selected.status} /></KV>
        <KV label={t('table.severity')}><Status code={selected.severity} /></KV>
        <KV label={t('table.owner')}>{shortOwner(selected.owner)}</KV>
        <KV label={t('table.started')}>{ageMessage(locale, selected.startedAt)}</KV>
        <KV label={t('table.evidence')}>{t('incidents.table.evidenceRefs', { count: selected.evidenceRefs.length })}</KV>
      </dl>
      <EntityContext incidentId={selected.id} asOf={selected.startedAt} relatedEntity={selected.relatedEntity} />
      <p className="muted small">{t('investigations.workspace.contextNote')}</p>
      <Link className={buttonVariants({ variant: 'secondary' })} to={'/app/incidents/' + encodeURIComponent(selected.id)} data-testid="investigation-open-incident">
        <Icon name="arrowRight" size={14} /> {t('investigations.workspace.openIncident')}
      </Link>
    </section>
  ) : (
    <section className="panel pad" data-testid="investigation-workspace-context-empty">
      <h2>{t('investigations.workspace.context')}</h2>
      <p className="muted small">{t('investigations.workspace.contextEmpty')}</p>
    </section>
  );

  return (
    <div className="page-stack investigation-page" data-testid="investigations-page">
      <PageHeader
        eyebrow={t('workspace.nav.investigations')}
        title={t('page.workspaceInvestigations')}
        description={t('investigations.workspace.description')}
        actions={<Link className={buttonVariants({ variant: 'secondary' })} to="/app/incidents">{t('workspace.nav.incidents')}</Link>}
      />
      <InvestigationLayout
        label={t('investigations.workspace.aria')}
        activePane={pane}
        onPaneChange={setPane}
        initialPane="rail"
        panes={[
          { id: 'rail', label: t('workspace.nav.investigations'), count: items.length, content: rail },
          { id: 'analysis', label: t('investigations.title'), content: analysis },
          { id: 'detail', label: t('investigations.workspace.context'), content: detail },
        ]}
      />
    </div>
  );
}
