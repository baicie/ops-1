import { createEffect, createMemo, createSignal, For, provide, type JSXValue } from '@zeus-js/zeus';
import { Link } from '@zeus-js/router';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import type { IncidentEvidenceList, IncidentList, IncidentTimeline, IncidentTimelineEvent, IncidentView } from '../../../../src/types.ops';
import {
  INCIDENT_STATUS_CODES, closurePanelState, evidenceKindKey, evidencePanelState, evidenceTrustKey, incidentCapabilities,
  incidentEvidenceKpiStates, incidentFacts, incidentSourceKey, kernelVerifiedCount, newIdempotencyKey, partitionEvidence, shortOwner, timelineEventFacts,
  timelineEventKey, verdictPanelState, verdictSnapshotState, type IncidentKpiState,
} from '../../../../src/incident-model';
import { INCIDENTS, incidentPath, isEvidence, isIncident, route, statusOf, validId, type IncidentHost } from '../../resources/incidents';
import { IncidentScopeLost } from '../../resources/investigation-scope';
import { t } from '../../i18n';
import { Button } from '../../ui/button';
import { ValueToken } from '../../ui/status-chip';
import { CloseForm, Ownership, TransferForm, VerdictForm, type Actions, type HandoverReceipt } from './actions';
import { Code, Copy, Failure, Freshness, button, date, number, stack, statusText } from './controls';
import { InvestigationLayout, useCompactLayout, type Pane, type PaneId } from './layout';
import { Evidence, Viewer } from './evidence';
import { InvestigationPanel } from '../investigations';

function Rail(props: { host: IncidentHost; id: string }): JSXValue {
  const read = props.host.read<IncidentList>('incident.rail', () => INCIDENTS + '?limit=50',
    result => Array.isArray(result?.items) && result.items.length <= 50 && result.items.every(isIncident));
  const [filter, setFilter] = createSignal('ALL');
  const items = () => read.data()?.items ?? [];
  const matches = (value: string) => items().filter(item => value === 'ALL' || item.status === value);
  return (
    <section class={stack + ' investigation-rail'} data-testid="investigation-rail" data-region="rail">
      <h2>{t('incidents.rail.title')}</h2>
      <div class="flex flex-wrap gap-1" data-testid="investigation-rail-filter" aria-label={t('incidents.rail.filterAria')}>
        {['ALL', ...INCIDENT_STATUS_CODES].map(code => (
          <button type="button" class={button + ' aria-pressed:bg-accent'} data-filter-status={code} aria-pressed={filter() === code ? 'true' : 'false'} onClick={() => setFilter(code)}>
            {code === 'ALL' ? t('incidents.rail.all') : statusText(code)}
            <span data-filter-count={matches(code).length}>{number(matches(code).length)}</span>
          </button>
        ))}
      </div>
      {read.error() ? <div data-testid="investigation-rail-unavailable">
        <p>{t('incidents.rail.unavailable.title')}</p>
        <Button label={t('action.retry')} testId="investigation-rail-retry" onPress={read.refresh} />
      </div> : read.busy() ? <p data-testid="investigation-rail-loading">{t('incidents.rail.loading')}</p>
        : !items().length ? <p data-testid="investigation-rail-empty">{t('incidents.rail.empty.title')}</p>
        : !matches(filter()).length ? <p data-testid="investigation-rail-empty-filter">{t('incidents.rail.emptyFiltered', { status: statusText(filter()) })}</p>
        : <ul class="investigation-rail-list" data-testid="investigation-rail-list">
          {matches(filter()).map(row => <li>
            <Link to={route(row.id)} class="grid gap-1 rounded-control p-2 hover:bg-muted aria-[current=page]:bg-accent"
              aria-current={row.id === props.id ? 'page' : 'false'} data-rail-incident={row.id} data-rail-status={row.status}>
              <strong>{row.title}</strong><span>{statusText(row.status)} · {date(row.startedAt)}</span>
            </Link>
          </li>)}
        </ul>}
    </section>
  );
}

function Metric(props: { id: string; label: MessageKey; state: IncidentKpiState; value: string; testId?: string }): JSXValue {
  return (
    <article class="ow-metric" data-metric={props.id}>
      <span class="ow-metric-label">{t(props.label)}</span>
      <strong class="ow-metric-value" data-metric-state={props.state}>
        {props.state === 'ready' ? <span data-testid={props.testId}>{props.value}</span> : <ValueToken token={props.state === 'unknown' ? 'UNKNOWN' : 'NO_DATA'} />}
      </strong>
    </article>
  );
}

function AuditRow(props: { event: IncidentTimelineEvent; owner(id: string): string }): JSXValue {
  const event = () => props.event;
  const facts = () => timelineEventFacts(event());
  return (
    <li data-audit-event={event().eventType} data-audit-actor={event().actorId} data-audit-at={event().occurredAt}>
      <strong data-testid="audit-event-type">{t(timelineEventKey(event().eventType))}</strong>
      <code data-testid="audit-event-code">{event().eventType}</code>
      <p data-testid="audit-actor">{t('incidents.audit.actor', { name: props.owner(event().actorId) })}</p>
      <time data-testid="audit-time" datetime={event().occurredAt}>{date(event().occurredAt)}</time>
      {facts().evidenceKind ? <span>{t(evidenceKindKey(facts().evidenceKind))}</span> : null}
      {facts().verifiedTrust ? <span>{t(evidenceTrustKey(facts().verifiedTrust))}</span> : null}
      {facts().verdict ? <Code value={facts().verdict!} /> : null}
      {facts().consideredEvidenceCount != null ? <p data-testid="audit-considered">{t('incidents.audit.considered', { count: number(facts().consideredEvidenceCount!) })}</p> : null}
      {facts().fromOwner && facts().toOwner ? <p data-testid="audit-owner-change">{t('incidents.audit.ownerChange', {
        from: props.owner(facts().fromOwner!), to: props.owner(facts().toOwner!),
      })}</p> : null}
      {facts().reason ? <p data-testid="audit-reason">{t('incidents.audit.reason', { reason: facts().reason! })}</p> : null}
      {facts().closureNote ? <p data-testid="audit-note">{t('incidents.audit.note', { note: facts().closureNote! })}</p> : null}
    </li>
  );
}

export function IncidentDetail(props: { host: IncidentHost; id: string }): JSXValue {
  const host = props.host;
  const id = props.id;
  const base = incidentPath(id);
  provide(IncidentScopeLost, (incidentId, error) => {
    if (incidentId === id) host.invalidate(error);
  });
  const [released, setReleased] = createSignal<true | HandoverReceipt | undefined>(undefined);
  const [failure, report] = createSignal<ReturnType<Actions['failure']>>(null);
  const [notice, setNotice] = createSignal<MessageKey | null>(null);
  const [opened, select] = createSignal('');
  const [pane, changePane] = createSignal<PaneId>('analysis');
  const compact = useCompactLayout();
  const [access, retain] = createSignal(true);
  // Detach every binding to the row before invalidating the reader it consumes.
  const relinquish = (result: HandoverReceipt | true) => { select(''); setReleased(result); retain(false); };
  const main = host.read<IncidentView>('incident', () => access() ? base : null, value => isIncident(value) && value.id === id);
  const ready = createMemo(() => !!main.data() && !released());
  const evidence = host.read<IncidentEvidenceList>('incident.evidence', () => ready() ? base + '/evidence' : null,
    value => Array.isArray(value?.items) && value.items.every(item => isEvidence(item, id)));
  const audit = host.read<IncidentTimeline>('incident.timeline', () => ready() ? base + '/timeline' : null,
    value => Array.isArray(value?.items) && value.items.every(item => validId(item?.id) && typeof item.eventType === 'string'));
  const row = () => main.data()!;
  const owner = (userId: string) => host.names().get(userId) ?? shortOwner(userId);
  const capabilities = () => incidentCapabilities({ incident: row(), userId: host.user.id, role: host.user.role });
  const phase = () => ready() ? 'ready' : statusOf(main.error()) === 404 ? 'not-found'
    : statusOf(main.error()) === 403 ? 'denied' : main.error() ? 'failed' : 'loading';
  const rows = () => evidence.data()?.items ?? [];
  const panel = () => evidencePanelState(evidence.data()?.items ?? null, !!evidence.error(), statusOf(evidence.error()));
  const auditState = () => audit.error() ? 'unavailable' : audit.data() ? 'ready' : 'loading';
  const kpis = () => incidentEvidenceKpiStates(panel(), rows().length);
  const verdict = () => row().humanVerdict;
  const partition = () => partitionEvidence(rows(), verdict());
  const facts = () => incidentFacts(row(), partition().considered);
  const after = () => partition().afterVerdict.length;
  const selected = createMemo(() => {
    if (!opened() || main.error() || evidence.error() || !ready()) return [];
    return rows().filter(item => item.id === opened());
  });
  createEffect(() => {
    if (selected().length && compact()) changePane('detail');
  });
  const refresh = () => {
    if (!host.current() || released()) return;
    select('');
    main.refresh();
    evidence.refresh();
    audit.refresh();
  };
  // A readback can replace the form. Keep a close key scoped to the same
  // record, revision and note across that readback, until its owner leaves.
  let intent: { value: string; key: string } | undefined;
  const actions: Actions = {
    host, row, capabilities, refresh, relinquish, failure, report,
    closeKey(note) {
      const value = JSON.stringify([id, row().revision, note.trim()]);
      if (intent?.value !== value) intent = { value, key: newIdempotencyKey() };
      return intent.key;
    },
    locked: () => !host.canAct() || !ready() || main.busy() || !!main.error() || evidence.busy() || !!evidence.error(),
    success: key => { report(null); setNotice(key); refresh(); },
  };

  const analysis = () => (
    <>
      <section class="summary-grid incident-kpis" data-region="kpi">
        <Metric id="incidentEvidence" label="table.evidence" testId="incident-detail-evidence-count" state={kpis().evidence} value={number(rows().length)} />
        <Metric id="incidentVerified" label="incidents.kpi.verified" state={kpis().verified} value={number(kernelVerifiedCount(rows())) + ' / ' + number(rows().length)} />
        <Metric id="incidentTimeline" label="incidents.kpi.timeline" state="ready" value={number(facts().length)} />
        <Metric id="incidentAudit" label="incidents.kpi.audit" state={auditState() === 'ready' ? 'ready' : auditState() === 'loading' ? 'noData' : 'unknown'}
          value={number(audit.data()?.items.length ?? 0)} />
      </section>
      <section class={stack} data-testid="incident-timeline" data-region="timeline">
        <h2>{t('incidents.timeline.title')}</h2>
        <p class="text-sm">{t('incidents.timeline.description')}</p>
        {!facts().length ? <p data-testid="incident-timeline-empty">{t('incidents.timeline.empty')}</p>
          : <ol class="timeline" data-testid="incident-timeline-list">{facts().map(fact => (
            <li data-fact-kind={fact.kind} data-fact-at={fact.at}>
              <span class={'timeline-dot ow-fact-dot ow-fact-dot--' + fact.kind} aria-hidden="true" />
              <div>
                <strong>{t(fact.kind === 'started' ? 'incidents.timeline.started' : fact.kind === 'verdict' ? 'incidents.timeline.verdict' : 'incidents.timeline.evidence')}</strong>
                {fact.evidence ? <span>{t(evidenceKindKey(fact.evidence.kind))}</span> : null}
                {fact.verdict ? <Code value={fact.verdict.verdict} /> : null}
                <time data-testid="fact-time" datetime={fact.at}>{date(fact.at)}</time>
              </div>
            </li>
          ))}</ol>}
      </section>
      <Evidence actions={actions} state={panel()} rows={rows()} failed={evidence.error()} open={select} />
      <InvestigationPanel incidentId={id} canOperate={capabilities().canAddEvidence} className="ow-ai-panel" />
    </>
  );
  const detail = () => (
    <>
      <For each={selected()} by={item => item.id}>{item => (
        <Viewer host={host} id={id} row={item} close={() => { select(''); if (compact()) changePane('analysis'); }} />
      )}</For>
      {!selected().length && rows().length ? <p data-testid="incident-evidence-idle">{t('incidents.detail.evidence.idle.description')}</p> : null}
      <section class={stack + ' ow-verdict-panel'} data-region="verdict" data-testid="incident-verdict" data-verdict-state={verdictPanelState(row())}>
        <h2 id="incident-verdict-heading">{t('incidents.verdict.title')}</h2>
        {verdict() ? <div data-testid="incident-verdict-record" data-verdict-value={verdict()!.verdict}>
          <Code value={verdict()!.verdict} />
          <p>{verdict()!.rationale}</p>
          <p data-testid="incident-verdict-attribution">{t('incidents.verdict.decidedBy', { id: owner(verdict()!.decidedBy) })} · {date(verdict()!.decidedAt)}</p>
          <p class="text-sm" data-testid="incident-verdict-final">{t('incidents.verdict.writeOnce')}</p>
          <p data-testid="incident-verdict-considered" data-snapshot-kind={verdict()!.snapshotKind} data-considered-count={verdict()!.consideredEvidenceCount}>
            {verdictSnapshotState(verdict()!) === 'recorded' ? t('incidents.verdict.considered.recorded', { count: number(verdict()!.consideredEvidenceCount) })
              : t('incidents.verdict.considered.unknown')}
          </p>
          {verdict()!.consideredEvidenceDigest ? <code data-testid="incident-verdict-digest">{verdict()!.consideredEvidenceDigest}</code> : null}
          {after() ? <p data-testid="incident-verdict-after" data-after-count={after()}>{t('incidents.verdict.considered.after', { count: number(after()) })}</p> : null}
        </div> : capabilities().canRecordVerdict ? <VerdictForm actions={actions} hasEvidence={!!rows().length} />
          : <p data-testid="incident-verdict-readonly">{t('incidents.permission.writeBlocked')}</p>}
        {row().status === 'CLOSED' ? <p data-testid="incident-verdict-sealed">{t('incidents.verdict.sealed')}</p> : null}
      </section>
      <section class={stack} data-testid="incident-lifecycle" data-lifecycle-state={closurePanelState(row())}>
        <h2 id="incident-close-heading">{t('incidents.close.title')}</h2>
        {row().status === 'CLOSED' ? <div data-testid="incident-closure-record" data-closed-at={row().closedAt ?? ''}>
          <p>{t('incidents.close.record.closedBy')} · {row().closedBy ? owner(row().closedBy!) : t('state.unknown')}</p>
          <p>{t('incidents.close.record.closedAt')} · {date(row().closedAt)}</p>
          <p data-testid="incident-closure-note">{row().closureNote}</p>
          <p class="text-sm" data-testid="incident-closure-final">{t('incidents.close.record.writeOnce')}</p>
        </div> : capabilities().canClose ? <CloseForm actions={actions} />
          : <p data-testid="incident-close-blocked" data-blocked-reason={capabilities().closeBlockedReason ?? ''}>{t(capabilities().closeBlockedReason ?? 'incidents.close.blocked.notConcluded')}</p>}
        {capabilities().canTransferOwner ? <TransferForm actions={actions} />
          : <p data-testid="incident-transfer-blocked">{t(capabilities().transferBlockedReason ?? 'incidents.permission.writeBlocked')}</p>}
      </section>
      <section class={stack} data-testid="incident-audit" data-region="audit" data-audit-state={auditState()}>
        <h2>{t('incidents.audit.title')}</h2>
        {audit.error() ? <p data-testid="incident-audit-unavailable">{t('incidents.audit.unavailable')}</p>
          : !audit.data() ? <p data-testid="incident-audit-loading">{t('aria.loading')}</p>
          : !audit.data()!.items.length ? <p data-testid="incident-audit-empty">{t('incidents.audit.empty')}</p>
          : <ol class="grid gap-3" data-testid="incident-audit-list">{audit.data()!.items.map(event => <AuditRow event={event} owner={owner} />)}</ol>}
        {audit.data()?.truncated ? <p data-testid="incident-audit-truncated">{t('incidents.audit.truncated')}</p> : null}
      </section>
      <section class={stack} data-testid="incident-identity" data-region="identity">
        <h2>{t('incidents.workspace.identity')}</h2>
        <div><code data-testid="incident-id">{id}</code><Copy value={id} /></div>
        <p>{t('table.owner')} · <span data-testid="incident-detail-owner">{owner(row().owner)}</span></p>
        <p>{t('incidents.owner.since')} · <span data-testid="incident-owner-since">{date(row().ownerAssignedAt)}</span></p>
        <p>{t('incidents.revision')} · <span data-testid="incident-revision" data-revision={row().revision}>{number(row().revision)}</span></p>
        <p>{t('table.relatedEntity')} · {row().relatedEntity ?? t('common.none')}</p>
      </section>
    </>
  );
  const panes: Pane[] = [
    { id: 'rail', get label() { return t('incidents.rail.title'); }, content: () => <Rail host={host} id={id} /> },
    { id: 'analysis', get label() { return t('incidents.pane.analysis'); }, content: analysis },
    { id: 'detail', get label() { return t('incidents.pane.detail'); }, content: detail },
  ];
  const handover = () => { const result = released(); return result && result !== true ? result : null; };
  return (
    <div class="page-stack investigation-page" data-testid="incident-detail" data-incident-id={ready() ? id : undefined}
      data-route-id={id} data-detail-state={phase()}>
      <header class="page-header">
        <div class="page-header-copy min-w-0">
          <p class="eyebrow">{t('incidents.eyebrow')}</p>
          <h1>{t('page.workspaceIncidents')}</h1>
          {ready() ? <div class="grid min-w-0 gap-2">
            <strong class="[overflow-wrap:anywhere]">{row().title}</strong>
            <p class="page-description">{t('incidents.detail.headerMeta', { started: date(row().startedAt), updated: date(row().updatedAt) })}</p>
            <div class="flex flex-wrap items-center gap-2">
              <Code value={row().status} testId="incident-detail-status" /><Code value={row().severity} testId="incident-detail-severity" />
              <span data-testid="incident-header-owner" data-owner={row().owner}>{t('incidents.detail.ownerChip', { owner: owner(row().owner) })}</span>
              <span data-testid="incident-detail-source" data-source={row().source}>{t(incidentSourceKey(row().source))}</span>
              {row().claimable ? <span data-testid="incident-unclaimed-badge">{t('incidents.claim.unclaimedBadge')}</span> : null}
            </div>
          </div> : null}
        </div>
        <div class="page-actions">
          {!released() ? <Button label={t('action.refresh')} testId="incident-refresh" variant="secondary" disabled={main.busy() || host.pending()}
            onPress={() => { setNotice(null); report(null); refresh(); }} /> : null}
          <Link to="/incidents" class={button}>{t('incidents.action.backToList')}</Link>
        </div>
      </header>
      {released() ? <section class={stack} data-testid="incident-handover-complete">
        <h2>{t('incidents.transfer.done.title')}</h2>
        {handover() ? <>
          <p>{t('incidents.transfer.done.description', { owner: shortOwner(handover()!.toOwner) })}</p>
          <p data-testid="incident-handover-at">{t('incidents.transfer.done.at')} · <time datetime={handover()!.at}>{date(handover()!.at)}</time></p>
          <p class="[overflow-wrap:anywhere]" data-testid="incident-handover-reason">{t('incidents.transfer.done.reason')} · {handover()!.reason}</p>
        </> : null}
        <p data-testid="incident-handover-scope-lost">{t('incidents.transfer.done.scope')}</p>
      </section> : ready() ? (
        <>
          {notice() ? <p role="status">{t(notice()!)}</p> : null}
          <Freshness state={evidence.error() && !main.error() ? evidence.state() : main.state()} />
          {capabilities().readOnlyReason ? <section class={stack} data-testid="incident-readonly-notice" data-role={host.user.role}>
            <h2>{t('incidents.permission.title')}</h2><p data-testid="incident-readonly-reason">{t(capabilities().readOnlyReason!)}</p>
          </section> : null}
          {capabilities().canClaim || capabilities().canRelease ? <Ownership actions={actions} /> : null}
          <InvestigationLayout label={t('incidents.workspace.aria', { title: row().title })} panes={panes} active={pane()} onChange={changePane} />
        </>
      ) : <section class={stack}>
        {phase() === 'loading' ? <p>{t('incidents.detail.loadingAria')}</p>
          : phase() === 'not-found' ? <p data-testid="incident-not-found">{t('incidents.detail.missing.title')}</p>
          : phase() === 'denied' ? <p data-testid="incident-denied">{t('incidents.detail.denied.title')}</p> : null}
        <Failure error={main.error()} id="incident-detail-error" />
      </section>}
    </div>
  );
}
