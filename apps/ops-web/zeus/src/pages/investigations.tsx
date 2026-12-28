import { createEffect, createMemo, createSignal, For, provide, type JSXValue } from '@zeus-js/zeus';
import { Link, useParams, useRouter } from '@zeus-js/router';
import { incidentSourceKey, shortOwner } from '../../../src/incident-model';
import type { IncidentView } from '../../../src/types.ops';
import { useSession } from '../context';
import { t } from '../i18n';
import { investigationRead, readIncidents } from '../resources/investigation-read';
import { IncidentScopeLost } from '../resources/investigation-scope';
import { Button } from '../ui/button';
import { age, failureText, utcTime } from '../ui/format';
import { indicatorForCode, StatusChip } from '../ui/status-chip';
import { InvestigationLayout, type Pane, type PaneId } from './incidents/layout';
import { EntityContext } from './investigations/entity';
import { InvestigationPanel } from './investigations/panel';

export { InvestigationPanel };

function Context({ incident }: { incident: IncidentView }): JSXValue {
  return (
    <section class="panel pad" data-testid="investigation-workspace-context">
      <h2>{t('investigations.workspace.context')}</h2>
      <p class="investigation-statement">{incident.title}</p>
      <dl class="kv-grid">
        <div class="kv"><dt>{t('table.status')}</dt><dd><StatusChip state={indicatorForCode(incident.status)} label={incident.status} /></dd></div>
        <div class="kv"><dt>{t('table.severity')}</dt><dd><StatusChip state={indicatorForCode(incident.severity)} label={incident.severity} /></dd></div>
        <div class="kv"><dt>{t('table.owner')}</dt><dd>{shortOwner(incident.owner)}</dd></div>
        <div class="kv"><dt>{t('table.started')}</dt><dd title={utcTime(incident.startedAt)}>{age(incident.startedAt)}</dd></div>
        <div class="kv"><dt>{t('table.evidence')}</dt><dd>{t('incidents.table.evidenceRefs', { count: incident.evidenceRefs.length })}</dd></div>
      </dl>
      <EntityContext incidentId={incident.id} asOf={incident.startedAt} relatedEntity={incident.relatedEntity} />
      <p class="muted small">{t('investigations.workspace.contextNote')}</p>
      <Link class="task-link" to={'/incidents/' + encodeURIComponent(incident.id)} data-testid="investigation-open-incident">
        {t('investigations.workspace.openIncident')}
      </Link>
    </section>
  );
}

export function InvestigationsPage(): JSXValue {
  const session = useSession();
  const params = useParams();
  const router = useRouter();
  const id = createMemo(() => params().incidentId ?? '');
  const [active, setActive] = createSignal<PaneId>(id() ? 'analysis' : 'rail');
  const list = investigationRead(() => 'incidents:20', readIncidents);
  // /auth/me cannot confirm membership of one incident. Discard the entire
  // snapshot, including the title in the rail, until a new list GET succeeds.
  provide(IncidentScopeLost, (incidentId, error) => {
    if (incidentId !== id()) return;
    list.deny(error.status, error.code);
    setActive('rail');
  });
  const items = createMemo(() => list.data()?.items ?? []);
  const selected = createMemo(() => items().find(incident => incident.id === id()));
  const canOperate = createMemo(() => {
    const role = session.state().user?.role;
    return list.state().phase === 'ready' && (role === 'admin' || role === 'operator');
  });
  const failure = () => {
    const state = list.state();
    return 'error' in state ? failureText(state.error) : null;
  };
  createEffect(() => { setActive(id() ? 'analysis' : 'rail'); });
  function choose(incidentId: string) {
    setActive('analysis');
    if (id() !== incidentId) void router.navigate('/investigations/' + encodeURIComponent(incidentId));
  }

  function Rail(): JSXValue {
    return (
      <section class="panel" data-testid="investigation-incident-list">
        <div class="panel-head">
          <div><h2>{t('investigations.workspace.listTitle')}</h2><p class="muted small">{t('investigations.workspace.listDescription')}</p></div>
          {list.data() ? <span class="ow-table-meta">{t('incidents.count', { shown: items().length })}</span> : null}
        </div>
        {failure() ? (
          <div class="pad" role="status">
            {list.data() ? <p data-testid="investigation-list-stale">{t('investigations.workspace.listStale')}</p> : null}
            <p>{failure()}</p>
            <Button label={t('action.retry')} variant="secondary" testId="investigation-list-retry" onPress={() => void list.refresh()} />
          </div>
        ) : null}
        {list.state().phase === 'loading' ? <p class="pad" role="status">{t('aria.loading')}</p> : null}
        {list.data() && !items().length ? (
          <div class="empty-state">
            <h3>{t('investigations.workspace.emptyTitle')}</h3>
            <p>{t('investigations.workspace.emptyDescription')}</p>
            <Link to="/incidents">{t('workspace.nav.incidents')}</Link>
          </div>
        ) : null}
        {items().length > 0 ? (
          <ul class="record-list pad" data-testid="investigation-incident-options">
            {items().map(incident => (
              <li>
                <button type="button" class="investigation-run-row ow-incident-option" data-testid="investigation-incident-option"
                  data-selected={id() === incident.id ? 'true' : 'false'} aria-current={id() === incident.id ? 'true' : undefined}
                  title={t('investigations.workspace.chooseAria', { title: incident.title })} onClick={() => choose(incident.id)}>
                  <span class="investigation-run-state">
                    <StatusChip state={indicatorForCode(incident.status)} label={incident.status} />
                    <span class="muted small" data-source={incident.source}>{t(incidentSourceKey(incident.source))}</span>
                  </span>
                  <span class="investigation-rail-title">{incident.title}</span>
                  <span class="muted small investigation-run-when">
                    <span title={utcTime(incident.startedAt)}>{age(incident.startedAt)}</span>
                    <span class="mono"> · {incident.id.slice(0, 8)}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    );
  }

  function Analysis(): JSXValue {
    return (
      <div>
        {selected() ? <InvestigationPanel incidentId={id()} canOperate={canOperate()} /> : (
          <section class="panel pad" data-testid="investigation-workspace-empty">
            <h2>{t('investigations.title')}</h2>
            <p class="muted">{!list.data() ? failure() ?? t('aria.loading')
              : id() ? t('investigations.workspace.incidentMissing') : t('investigations.workspace.selectPrompt')}</p>
            {!id() ? <p class="muted small">{t('investigations.workspace.selectHint')}</p> : null}
          </section>
        )}
      </div>
    );
  }
  function Detail(): JSXValue {
    let version = 0;
    const selection = createMemo(() => {
      const incident = selected();
      return incident ? [{ version: ++version, incident }] : [];
    });
    return (
      <div>
        {selected() ? (
          <For each={selection()} by={item => item.version}>{item => <Context incident={item.incident} />}</For>
        ) : (
          <section class="panel pad" data-testid="investigation-workspace-context-empty">
            <h2>{t('investigations.workspace.context')}</h2><p class="muted small">{t('investigations.workspace.contextEmpty')}</p>
          </section>
        )}
      </div>
    );
  }
  const panes: Pane[] = [
    { id: 'rail', get label() { return t('workspace.nav.investigations'); }, get count() { return items().length; }, content: Rail },
    { id: 'analysis', get label() { return t('investigations.title'); }, content: Analysis },
    { id: 'detail', get label() { return t('investigations.workspace.context'); }, content: Detail },
  ];
  return (
    <div class="page-stack investigation-page" data-testid="investigations-page">
      <div class="page-header">
        <div class="page-header-copy">
          <p class="eyebrow">{t('workspace.nav.investigations')}</p><h1>{t('page.workspaceInvestigations')}</h1>
          <p class="page-description">{t('investigations.workspace.description')}</p>
        </div>
        <Link class="task-link" to="/incidents">{t('workspace.nav.incidents')}</Link>
      </div>
      <InvestigationLayout label={t('investigations.workspace.aria')} active={active()} onChange={setActive} panes={panes} />
    </div>
  );
}
