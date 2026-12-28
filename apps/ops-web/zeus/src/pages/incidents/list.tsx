import { createMemo, createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { Link, useRouter } from '@zeus-js/router';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import {
  claimFailureNeedsRefresh, claimPayload, claimQueueState, type ClaimableIncident, type ClaimableIncidentList, type ClaimedIncident,
} from '../../../../src/incident-claims';
import {
  FILTER_ANY, OWNER_SELF, INCIDENT_COLUMN_LABEL_KEYS, INCIDENT_EMPTY_COPY, INCIDENT_STATUS_CODES, INCIDENT_SEVERITY_CODES,
  TITLE_MAX_CHARS, TITLE_MIN_CHARS, collapseIncidentRuns, incidentColumnPlan, incidentCountKnown, incidentCreateGate,
  incidentListQuery, incidentListState, incidentSourceKey, incidentsEmptyKind, ownerFilterValue, shortOwner, toIsoInstant,
  toLocalInputValue, type BusinessWorkspace, type IncidentCreateGate, type IncidentListPayload,
} from '../../../../src/incident-model';
import type { IncidentView } from '../../../../src/types.ops';
import { INCIDENTS, incidentPath, isIncident, needsReadback, route, statusOf, validId, type IncidentHost } from '../../resources/incidents';
import type { WriteFailure } from '../../resources/incidents';
import { t } from '../../i18n';
import { Button } from '../../ui/button';
import { Code, Copy, Failure, Freshness, Input, Modal, Select, button, date, number, stack, statusText, table } from './controls';

function Create(props: { host: IncidentHost; workspaces: BusinessWorkspace[]; gate: IncidentCreateGate; close(): void; refresh(): void }): JSXValue {
  const router = useRouter();
  const [title, setTitle] = createSignal('');
  const [severity, setSeverity] = createSignal('MAJOR');
  const [started, setStarted] = createSignal(toLocalInputValue(new Date()));
  const [related, setRelated] = createSignal('');
  const [workspace, setWorkspace] = createSignal('');
  const [invalid, setInvalid] = createSignal<MessageKey | null>(null);
  const [failure, setFailure] = createSignal<WriteFailure | undefined>(undefined);
  const writable = () => props.workspaces.filter(row => row.member);
  const choice = () => props.gate.kind === 'allowed' && props.gate.needsChoice;
  const close = () => { if (!props.host.pending()) props.close(); };
  const submit = async () => {
    if (props.gate.kind !== 'allowed') return;
    setFailure(undefined);
    setInvalid(null);
    if (choice() && !writable().some(row => row.workspaceId === workspace())) return setInvalid('incidents.create.workspaceRequired');
    const trimmed = title().trim();
    if (trimmed.length < TITLE_MIN_CHARS || trimmed.length > TITLE_MAX_CHARS) return setInvalid('incidents.create.titleInvalid');
    const startedAt = toIsoInstant(started());
    if (!startedAt) return setInvalid('incidents.create.startedAtInvalid');
    const result = await props.host.post<IncidentView>(INCIDENTS, {
      title: trimmed, severity: severity(), source: 'MANUAL', startedAt,
      ...(choice() ? { workspaceId: workspace() } : {}), ...(related().trim() ? { relatedEntity: related().trim() } : {}),
    }, value => validId(value?.id));
    if (!result) return;
    if (result.ok) { props.close(); void router.navigate(route(result.value.id)); }
    else { setFailure(result.error); if (needsReadback(result.error)) props.refresh(); }
  };
  return (
    <Modal title="incidents.create.title" id="incident-create" close={close}>
      <div class="grid min-w-0 gap-3" data-testid="incident-create-form">
        <p>{t('incidents.create.description')}</p>
        {choice() ? <Select id="incident-create-workspace" label="incidents.create.field.workspace" placeholder="incidents.create.workspacePlaceholder"
          value={workspace()} change={setWorkspace} options={writable().map(row => ({ value: row.workspaceId, label: row.name, id: 'incident-create-workspace-option-' + row.key }))} /> : null}
        <Input id="incident-create-title" label="incidents.create.field.title" value={title()} change={setTitle} max={TITLE_MAX_CHARS} />
        <Select id="incident-create-severity" label="table.severity" value={severity()} change={setSeverity}
          options={INCIDENT_SEVERITY_CODES.map(value => ({ value, label: statusText(value) }))} />
        <Input id="incident-create-started-at" label="incidents.create.field.startedAt" value={started()} change={setStarted} type="datetime-local" />
        <Input id="incident-create-related" label="incidents.create.field.relatedEntity" value={related()} change={setRelated} max={200} />
        <p class="text-sm text-muted-foreground" data-testid="incident-create-source-note">{t('incidents.create.sourceNote')}</p>
        {invalid() ? <p role="alert" data-testid="incident-create-field-error">{t(invalid()!)}</p> : null}
        <Failure writing={true} error={failure()} id="incident-create-error" />
        <div class="flex flex-wrap justify-end gap-2">
          <Button label={t('action.cancel')} variant="secondary" disabled={props.host.pending()} onPress={close} />
          <Button testId="incident-create-submit" label={t('incidents.create.submit')} disabled={!props.host.canAct() || !!failure() && needsReadback(failure()!)} onPress={submit} />
        </div>
      </div>
    </Modal>
  );
}

type QueueRead = { data(): ClaimableIncidentList | undefined; error(): WriteFailure | undefined; busy(): boolean; refresh(): void };
function Queue(props: { host: IncidentHost; read: QueueRead; spaces: BusinessWorkspace[] }): JSXValue {
  const router = useRouter();
  const [failure, setFailure] = createSignal<WriteFailure | undefined>(undefined);
  const state = () => claimQueueState({
    items: props.read.data()?.items ?? null, error: props.read.error(), loading: props.read.busy(),
    status: statusOf(props.read.error()) ?? null,
  });
  const claim = async (row: ClaimableIncident) => {
    if (state() !== 'ready') return;
    setFailure(undefined);
    const result = await props.host.post<ClaimedIncident>(incidentPath(row.id) + '/claim', claimPayload(row.revision),
      answer => answer?.id === row.id && answer.owner === props.host.user.id);
    if (!result) return;
    if (result.ok) void router.navigate(route(result.value.id));
    else {
      setFailure(result.error);
      if (needsReadback(result.error) || result.error.kind === 'http' && claimFailureNeedsRefresh(result.error.code)) props.read.refresh();
    }
  };
  return (
    <section class={stack} data-testid="incident-claim-queue" data-claim-state={state()}>
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2>{t('incidents.claim.title')}</h2>
        <Button label={t('incidents.claim.action.refresh')} variant="secondary" testId="incident-claim-refresh"
          disabled={props.read.busy() || props.host.pending()} onPress={() => { setFailure(undefined); props.read.refresh(); }} />
      </div>
      <p class="text-sm text-muted-foreground">{t('incidents.claim.description')}</p>
      <Failure error={failure()} id="incident-claim-error" writing={true} />
      {state() === 'loading' ? <p data-testid="incident-claim-loading">{t('incidents.claim.loadingAria')}</p>
        : state() === 'forbidden' ? <p data-testid="incident-claim-forbidden">{t('incidents.claim.error.forbidden')}</p>
        : state() === 'failed' ? <Failure error={props.read.error()} id="incident-claim-failed" />
        : state() === 'empty' ? <p data-testid="incident-claim-empty">{t('incidents.claim.empty')}</p> : (
          <table class={table} data-testid="incident-claim-table">
            <thead><tr><th>{t('table.incident')}</th><th>{t('table.severity')}</th><th>{t('table.status')}</th>
              <th>{t('incidents.claim.columnWorkspace')}</th><th>{t('table.started')}</th><th>{t('table.actions')}</th></tr></thead>
            <tbody>{(props.read.data()?.items ?? []).map(row => (
              <tr data-testid="incident-claim-row" data-incident-id={row.id}>
                <td><strong data-testid="incident-claim-title">{row.title}</strong>{row.nativeId ? <div>{row.nativeId}</div> : null}</td>
                <td><Code value={row.severity} /></td><td><Code value={row.status} /></td>
                <td data-testid="incident-claim-workspace" data-workspace-id={row.workspaceId}>
                  {props.spaces.find(space => space.workspaceId === row.workspaceId)?.name ?? shortOwner(row.workspaceId)}
                </td>
                <td>{date(row.startedAt)}</td>
                <td><button type="button" class={button} data-testid="incident-claim-button" data-incident-id={row.id}
                  disabled={!props.host.canAct()} onClick={() => void claim(row)}>{t('incidents.claim.action.claim')}</button></td>
              </tr>
            ))}</tbody>
          </table>
        )}
    </section>
  );
}

const filters = { status: FILTER_ANY, severity: FILTER_ANY, owner: FILTER_ANY, cursor: null as string | null };

export function IncidentList(props: { host: IncidentHost }): JSXValue {
  const host = props.host;
  const [query, setQuery] = createSignal(filters);
  const [creating, create] = createSignal(false);
  const [width, setWidth] = createSignal(window.innerWidth);
  const resize = () => setWidth(window.innerWidth);
  window.addEventListener('resize', resize);
  onCleanup(() => window.removeEventListener('resize', resize));
  const list = host.read<IncidentListPayload>('incidents', () => INCIDENTS + '?' + incidentListQuery({
    ...query(), owner: ownerFilterValue(query().owner, host.user.id),
  }), result => Array.isArray(result?.items) && result.items.length <= 20 && result.items.every(isIncident));
  const spaces = host.read<BusinessWorkspace[]>('incident.spaces', () => '/api/v1/business-workspaces',
    value => Array.isArray(value) && value.every(row => validId(row?.workspaceId) && typeof row.member === 'boolean'));
  const operator = host.user.role === 'admin' || host.user.role === 'operator';
  const queue = host.read<ClaimableIncidentList>('incident.queue', () => operator ? INCIDENTS + '/claimable' : null,
    value => Array.isArray(value?.items) && value.items.every(item => validId(item?.id) && Number.isSafeInteger(item.revision)));
  const refresh = () => { list.refresh(); spaces.refresh(); queue.refresh(); host.directory.refresh(); };
  const items = () => list.data()?.items ?? [];
  const filtering = () => [query().status, query().severity, query().owner].some(value => value !== FILTER_ANY);
  const state = () => incidentListState({ rows: list.error() && !items().length ? null : list.data()?.items ?? null, error: list.error(), loading: list.busy(), filtering: filtering() });
  const empty = () => incidentsEmptyKind({ scope: list.data()?.scope ?? null, filtering: filtering() });
  const gate = createMemo(() => incidentCreateGate({
    // The first list response can still narrow the workspace scope. Opening
    // the dialog before that response can discard the draft when it arrives.
    role: host.user.role, workspaces: list.data() ? spaces.data() ?? null : null,
    workspaceReadFailed: !!spaces.error() || !!list.error(), scope: list.data()?.scope ?? null,
  }));
  const blocked = () => { const why = gate(); return why.kind === 'allowed' ? '' : t(why.reason); };
  const plan = createMemo(() => incidentColumnPlan(items(), width()));
  const runs = createMemo(() => collapseIncidentRuns(items()));
  const change = (field: 'status' | 'severity' | 'owner', value: string) => setQuery(last => ({ ...last, [field]: value, cursor: null }));
  const kpis = () => [
    { name: 'open', label: t('status.open'), value: items().filter(row => row.status === 'OPEN').length },
    { name: 'investigating', label: t('status.investigating'), value: items().filter(row => row.status === 'INVESTIGATING').length },
    { name: 'critical', label: t('status.critical'), value: items().filter(row => row.severity === 'CRITICAL').length },
    { name: 'withoutEvidence', label: t('incidents.kpi.withoutEvidence'), value: items().filter(row => !row.evidenceRefs.length).length },
  ];
  return (
    <div class="page-stack" data-testid="incidents-page">
      <header class="page-header">
        <div class="page-header-copy">
          <p class="eyebrow">{t('incidents.eyebrow')}</p>
          <h1>{t('page.workspaceIncidents')}</h1>
          <p class="page-description">{t('incidents.list.description')}</p>
        </div>
        <div class="page-actions">
          {gate().kind === 'allowed' ? <Button testId="incident-create-open" label={t('incidents.action.create')} disabled={!host.canAct()} onPress={() => create(true)} />
            : <span data-testid="incident-create-blocked" data-create-blocked={gate().kind}>{blocked()}</span>}
        </div>
      </header>
      {items().length ? <section class="metric-grid" data-testid="incidents-kpi">
        {kpis().map(item => <article class="ow-metric" data-metric={'incidents-' + item.name}>
          <span class="ow-metric-label">{item.label}</span><strong class="ow-metric-value">{number(item.value)}</strong>
          <span class="ow-metric-detail">{t('incidents.workspace.openCount', { count: number(item.value), total: number(items().length) })}</span>
        </article>)}
      </section> : null}
      {operator ? <Queue host={host} read={queue} spaces={spaces.data() ?? []} /> : null}
      <section class="flex flex-wrap items-end gap-3" data-testid="incident-filters">
        <Select id="incident-filter-status" label="incidents.filter.statusAria" value={query().status} change={v => change('status', v)}
          options={[{ value: FILTER_ANY, label: t('incidents.filter.allStatuses') }, ...INCIDENT_STATUS_CODES.map(value => ({ value, label: statusText(value) }))]} />
        <Select id="incident-filter-severity" label="incidents.filter.severityAria" value={query().severity} change={v => change('severity', v)}
          options={[{ value: FILTER_ANY, label: t('incidents.filter.allSeverities') }, ...INCIDENT_SEVERITY_CODES.map(value => ({ value, label: statusText(value) }))]} />
        <Select id="incident-filter-owner" label="incidents.filter.ownerAria" value={query().owner} change={v => change('owner', v)} options={[
          { value: FILTER_ANY, label: t('incidents.filter.allOwners'), id: 'incident-filter-owner-option-all' },
          { value: OWNER_SELF, label: t('incidents.filter.onlyMine'), id: 'incident-filter-owner-option-self' },
          ...Array.from(host.names(), ([value, label]) => ({ value, label })),
        ]} />
        <Button label={t('action.refresh')} variant="secondary" testId="incident-refresh" disabled={list.busy() || host.pending()} onPress={refresh} />
        {!host.directory.data() ? <span class="text-sm" data-testid="incident-owner-directory-unavailable">{t('incidents.filter.directoryUnavailable')}</span> : null}
        {incidentCountKnown(state()) ? <span data-testid="incidents-count" data-count-known={items().length}>{t('incidents.count', { shown: number(items().length) })}</span> : null}
      </section>
      <section class={stack} data-testid="incidents-table-panel" data-list-state={state()}>
        <h2>{t('incidents.table.panelTitle')}</h2>
        <Freshness state={list.state()} />
        {state() === 'loading' ? <p data-testid="incidents-loading">{t('incidents.state.loadingAria')}</p>
          : state() === 'forbidden' ? <p data-testid="incidents-forbidden">{t('incidents.state.forbidden')}</p>
          : state() === 'conflict' ? <p data-testid="incidents-conflict">{t('incidents.state.conflict')}</p>
          : state() === 'failed' ? <div data-testid="incident-list-failed"><Failure error={list.error()} id="incident-list-error" /></div>
          : !items().length ? (
            <div data-testid="incidents-empty" data-empty-state={empty()} data-narrowed-to={list.data()?.scope?.narrowedTo ?? 'none'}>
              <h3>{t(INCIDENT_EMPTY_COPY[empty()].title)}</h3><p>{t(INCIDENT_EMPTY_COPY[empty()].description)}</p>
              {filtering() ? <Button variant="secondary" label={t('ui.clearFilters')} onPress={() => setQuery(filters)} />
                : gate().kind === 'allowed' ? <Button testId="incident-create-open-empty" label={t('incidents.action.create')} disabled={!host.canAct()} onPress={() => create(true)} />
                : <span data-testid="incident-create-blocked-empty" data-create-blocked={gate().kind}>{blocked()}</span>}
            </div>
          ) : (
            <div class="grid min-w-0 gap-3">
              <table class={table} data-testid="incidents-table">
                <thead><tr><th>{t('table.incident')}</th>{plan().visible.map(column => <th>{t(INCIDENT_COLUMN_LABEL_KEYS[column])}</th>)}<th>{t('table.actions')}</th></tr></thead>
                <tbody>{runs().map(run => (
                  <tr data-incident-row={run.head.id} data-row-key={run.key} data-run-size={run.rows.length}>
                    <td>
                      <Link to={route(run.head.id)} class="font-semibold text-primary">{run.head.title}</Link>
                      <div class="text-sm text-muted-foreground">
                        <span data-testid="incident-source" data-source={run.head.source}>{t(incidentSourceKey(run.head.source))}</span>
                        {run.head.relatedEntity ? <span data-testid="incident-related">{' · ' + run.head.relatedEntity}</span> : null}
                      </div>
                      {run.rows.length > 1 ? <div>
                        <span data-testid="incident-run" data-run-size={run.rows.length}>{t('incidents.table.runLabel', { count: number(run.rows.length) })}</span>
                        <span data-testid="incident-run-span">{t('incidents.table.runSpan', { first: date(run.firstAt), last: date(run.lastAt) })}</span>
                      </div> : null}
                    </td>
                    {plan().visible.map(column => (
                      <td>
                        <span class="md:hidden">{t(INCIDENT_COLUMN_LABEL_KEYS[column])} </span>
                        {column === 'status' || column === 'severity' ? <Code value={run.head[column]} />
                          : column === 'owner' ? <span data-testid="incident-owner">{host.names().get(run.head.owner) ?? shortOwner(run.head.owner)}</span>
                          : column === 'started' ? date(run.head.startedAt)
                          : <span data-testid="incident-evidence-count" data-evidence-refs={run.head.evidenceRefs.length}>
                            {run.head.evidenceRefs.length ? t('incidents.table.evidenceRefs', { count: number(run.head.evidenceRefs.length) }) : t('incidents.table.evidenceNone')}
                          </span>}
                      </td>
                    ))}
                    <td><Copy value={run.head.id} /></td>
                  </tr>
                ))}</tbody>
              </table>
              {plan().demoted.length ? <p data-testid="incidents-demoted-note">{t('incidents.table.demotedNote', { columns: plan().demoted.map(column => t(INCIDENT_COLUMN_LABEL_KEYS[column])).join(' · ') })}</p> : null}
              {runs().some(run => run.rows.length > 1) ? <p data-testid="incidents-run-note">{t('incidents.table.runNote')}</p> : null}
              <p class="text-sm text-muted-foreground">{t('incidents.table.evidenceNote')}</p>
            </div>
          )}
        <div class="flex flex-wrap gap-2">
          <Button testId="incidents-pagination-first" label={t('pipelines.pagination.first')} variant="secondary" disabled={!query().cursor}
            onPress={() => setQuery(last => ({ ...last, cursor: null }))} />
          <Button testId="incidents-pagination-next" label={t('pipelines.pagination.next')} variant="secondary" disabled={!list.data()?.nextCursor || list.busy() || !!list.error()}
            onPress={() => setQuery(last => ({ ...last, cursor: list.data()?.nextCursor ?? null }))} />
        </div>
      </section>
      <details class={stack} data-testid="incidents-boundary">
        <summary>{t('incidents.boundary.summary')}</summary>
        <p data-testid="incidents-boundary-collectors">{t('incidents.boundary.collectors')}</p>
        <p>{t('incidents.boundary.sources')}</p><p>{t('incidents.boundary.noAi')}</p><p>{t('incidents.boundary.search')}</p><p>{t('incidents.boundary.owner')}</p>
      </details>
      {creating() && gate().kind === 'allowed' ? <Create host={host} gate={gate()} workspaces={spaces.data() ?? []} close={() => create(false)} refresh={refresh} /> : null}
    </div>
  );
}
