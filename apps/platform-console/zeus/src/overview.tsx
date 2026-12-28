import { reportHealth, failureState } from './health';
import { verdict, validCounts, validDeployment, type Deployment, type Counts, type Snapshot } from './overview-model';
export { verdict } from './overview-model';
import { createEffect, createMemo, createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { Link, useLocation } from '@zeus-js/router';
import type { AttentionItem, AuditEvent } from '@opsweave/platform-client/contracts';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { read, readError, useSession } from './session';
import { auditEmptyKind } from '@opsweave/platform-client/audit-scope';
import { localizeAttentionDetail, localizeAttentionTitle } from '@opsweave/platform-client/kernel-messages';
import { statusForCode } from '@opsweave/ui/status-tone';
import { eventLabelKey } from '../../src/overview-events';
import { locale, t } from './messages';
import { at, number as count } from './nodes/model';
import { useNodeRead, type Resource } from './nodes/read';
import { parseAudit, subjectLink } from './activity-model';
import { isUuid } from './jobs/model';
import { validPipelineId } from './pipelines-model';
import { pluginId } from './plugins/model';
import { allowed as mayInstall } from './plugins/write';
import { parseDiagnostics } from './settings-model';
import { Button } from './ui/button';
import './overview.css';

type Kernel = { version: string; database: string };
const INTERVAL = 10_000;

const labels: Record<ReturnType<typeof verdict>, MessageKey> = {
  READY: 'topbar.health.ready', DEGRADED: 'overview.health.degraded', ATTENTION: 'overview.health.attention',
  NOT_CONFIGURED: 'state.notConfigured', UNKNOWN: 'overview.health.unknown',
  PARTIAL: 'state.partial', NO_DATA: 'state.noData',
};

function kernelSummary(value: unknown): Kernel | null {
  const kernel = parseDiagnostics(value)?.kernel;
  return kernel?.version && kernel.database ? { version: kernel.version, database: kernel.database } : null;
}

// Kernel attention rows use legacy paths. Admit only the known detail destinations,
// never a server-supplied URL, arbitrary admin route or the installation wizard.
function attentionTarget(link: string) {
  const path = link.startsWith('/admin/') ? link.slice('/admin'.length) : link;
  if (path === '/nodes') return '/admin/nodes';
  const [, kind, id, ...extra] = path.split('/');
  if (!path.startsWith('/') || extra.length) return null;
  if (kind === 'nodes' && isUuid(id)) return subjectLink('node', id);
  if (kind === 'plugins' && pluginId(id) && id.toLowerCase() !== 'install') return subjectLink('plugin', id);
  return null;
}

function setup(data: Counts) {
  // Empty live deployments include an informational "no nodes" item and therefore report ATTENTION.
  return verdict(data) === 'NOT_CONFIGURED' || (data.health === 'ATTENTION' && !data.nodesTotal
    && !data.pluginsInstalled && !data.instancesTotal && data.attention.length === 1
    && data.attention[0].severity === 'info' && attentionTarget(data.attention[0].link) === '/admin/nodes');
}

function Metric(props: { label: MessageKey; value: number; total?: number; to: string }): JSXValue {
  return (
    <div class="console-metric">
      <dt><Link to={props.to} class="text-link">{t(props.label)}</Link></dt>
      <dd>{props.total === 0 ? <span>{t('state.notConfigured')}</span> : <>{count(props.value)}
        {props.total === undefined ? null : <span> / {count(props.total)}</span>}</>}</dd>
    </div>
  );
}

const severity: Record<AttentionItem['severity'], MessageKey> = {
  critical: 'overview.severity.critical', warning: 'overview.severity.warning', info: 'overview.severity.info',
};

function Issue(props: { item: AttentionItem }): JSXValue {
  const target = () => attentionTarget(props.item.link);
  const title = () => localizeAttentionTitle(props.item.title, t);
  const detail = () => localizeAttentionDetail(props.item.detail, t);
  return (
    <li class="attention-item" data-severity={props.item.severity}>
      <span class="status-indicator">{t(severity[props.item.severity])}</span>
      <div class="attention-item-copy">
        <strong>{title().source === 'catalog' ? title().text : t('overview.health.attention')}</strong>
        {detail().source === 'catalog' ? <p>{detail().text}</p> : target() ? <p><code>{target()!.split('/').pop()}</code></p> : null}
      </div>
      {target() ? <Link class="text-link" to={target()!}>{t('overview.attention.inspect')}</Link> : null}
    </li>
  );
}

function Attention(props: { data: Counts; admin: boolean }): JSXValue {
  const empty = () => setup(props.data);
  const rows = () => props.data.attention;
  const none = () => {
    const value = verdict(props.data);
    if (value === 'DEGRADED' && props.data.health === 'READY') return t('overview.health.countsConflict');
    return t(value === 'READY' ? 'overview.attention.empty.title' : labels[value]);
  };
  return (
    <section class="panel" id="attention" aria-labelledby="overview-attention-title">
      <div class="panel-head">
        <h2 id="overview-attention-title">{t(empty() ? 'overview.setup.title' : 'overview.attention.title')}</h2>
        {empty() ? null : <span class="panel-count">{t('overview.attention.count', { count: count(rows().length) })}</span>}
      </div>
      {empty() ? (
        <div class="setup-block" data-testid="overview-setup">
          <ol class="console-steps" aria-label={t('overview.setup.aria')}>
            <li><strong>{t('overview.setup.step1')}</strong><p>{t('overview.setup.step1.detail')}</p></li>
            <li><strong>{t('overview.setup.step2')}</strong><p>{t('overview.setup.step2.detail')}</p></li>
            <li><strong>{t('overview.setup.step3')}</strong><p>{t('overview.setup.step3.detail')}</p></li>
          </ol>
          <p>{props.admin ? t('kernel.attention.noNodes.detail') : <>
            {t('nodes.join.submit')} · {t('nodes.join.adminRequired')}
          </>}</p>
          <div class="setup-actions"><Link class="text-link" to="/admin/nodes">
            {t(props.admin ? 'overview.setup.cta' : 'nav.nodes')}
          </Link></div>
        </div>
      ) : rows().length ? (
        <ul class="attention-list">{rows().map(item => <Issue item={item} />)}</ul>
      ) : (
        <p class="panel-pad" data-testid={verdict(props.data) === 'READY' ? 'overview-attention-clear' : 'overview-attention-status'}>
          {none()}
        </p>
      )}
    </section>
  );
}

function eventTarget(event: AuditEvent) {
  if (event.subjectType === 'job' && isUuid(event.subjectId)) return subjectLink('job', event.subjectId);
  if (event.subjectType !== 'pipeline' && event.subjectType !== 'pipeline_draft') return null;
  const id = event.details.pipelineId ?? event.subjectId;
  return validPipelineId(id) ? subjectLink('pipeline', id) : null;
}

interface Row { event: AuditEvent; href: string | null; repeat: number }

function eventDays(events: AuditEvent[]) {
  const days: { day: string; rows: Row[] }[] = [];
  for (const event of events) {
    const day = new Date(event.occurredAt).toISOString().slice(0, 10);
    if (days.at(-1)?.day !== day) days.push({ day, rows: [] });
    const rows = days.at(-1)!.rows;
    const last = rows.at(-1);
    const href = eventTarget(event);
    if (last && last.href === href && last.event.eventType === event.eventType && last.event.result === event.result
      && last.event.subjectType === event.subjectType && last.event.subjectId === event.subjectId) last.repeat++;
    else rows.push({ event, href, repeat: 1 });
  }
  return days;
}

// Lazily allocate only the current locale's UTC formats, even for a long
// audit feed. Formatted values and event data stay scoped to the view.
let eventFormats: { language: string; clock: Intl.DateTimeFormat; day: Intl.DateTimeFormat } | undefined;
function utcFormats() {
  const language = locale();
  if (eventFormats?.language !== language) {
    eventFormats = {
      language,
      clock: new Intl.DateTimeFormat(language, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC' }),
      day: new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeZone: 'UTC' }),
    };
  }
  return eventFormats;
}

function EventBody(props: { row: Row }): JSXValue {
  const event = () => props.row.event;
  const label = () => eventLabelKey(event().eventType);
  const subject = () => event().subjectId;
  const status = () => statusForCode(event().result);
  return <>
    <time class="event-time" datetime={event().occurredAt} title={at(event().occurredAt)}>
      {utcFormats().clock.format(new Date(event().occurredAt))}
    </time>
    <span class="event-body">
      <span class="event-title">
        <strong>{typeof label() === 'string' ? t(label()!) : event().eventType}</strong>
        {props.row.repeat > 1 ? <span class="event-count"
          title={t('overview.events.repeated', { count: count(props.row.repeat) })}>×{count(props.row.repeat)}</span> : null}
        <span data-indicator={status()?.state ?? 'unknown'}>{status() ? t(status()!.labelKey) : event().result}</span>
      </span>
      <span class="event-subject">{event().subjectType} <code title={subject()}>
        {subject().length > 20 ? subject().slice(0, 8) + '…' + subject().slice(-4) : subject()}
      </code></span>
    </span>
  </>;
}

function Events(props: { data: Snapshot }): JSXValue {
  const list = createMemo(() => parseAudit({ events: props.data.recentEvents, scope: props.data.scope }, ''));
  const empty = () => auditEmptyKind({ scope: list()?.scope ?? null, spansSubjectTypes: true });
  return (
    <section class="panel console-main" data-testid="overview-audit" aria-labelledby="overview-events-title">
      <div class="panel-head">
        <h2 id="overview-events-title">{t('overview.events.title')}</h2>
        <Link class="text-link" to="/admin/activity" data-testid="overview-events-all">{t('overview.events.viewAll')}</Link>
      </div>
      {!list() ? <p class="panel-pad" data-testid="overview-events-missing">
        {t(props.data.recentEvents === undefined ? 'state.noData' : 'web.error.invalid')}
      </p> : !list()!.events.length ? (
        <div class="panel-pad" data-empty-state={empty()} data-testid="overview-events-empty">
          {empty() === 'restricted' ? <>
            <strong>{t('overview.events.restricted.title')}</strong>
            <p>{t('overview.events.restricted.description', { kinds: list()!.scope!.readableSubjectTypes.join(', ') })}</p>
          </> : <strong>{t('overview.events.empty.title')}</strong>}
        </div>
      ) : (
        <ol class="event-list event-ledger">
          {eventDays(list()!.events).map(group => <>
            <li class="event-day">{utcFormats().day.format(new Date(group.day + 'T00:00:00Z'))}</li>
            {group.rows.map(row => (
              <li data-event={row.event.eventType} data-event-known={typeof eventLabelKey(row.event.eventType) === 'string' ? 'true' : 'false'}>
                {row.href ? <Link class="event-row" to={row.href}><EventBody row={row} /></Link>
                  : <div class="event-row"><EventBody row={row} /></div>}
              </li>
            ))}
          </>)}
        </ol>
      )}
    </section>
  );
}

type State = 'ready' | 'degraded' | 'unknown' | 'loading' | 'notConfigured';
const states: Record<State, MessageKey> = {
  ready: 'state.ready', degraded: 'status.degraded', unknown: 'state.unknown',
  loading: 'state.loading', notConfigured: 'state.notConfigured',
};
function Module(props: { id: string; label: MessageKey; state: State; detail: string; to?: string }): JSXValue {
  const body = () => <>
    <span class="module-card-head"><span class="module-card-name">{t(props.label)}</span>
      <span data-indicator={props.state}>{t(states[props.state])}</span></span>
    <span class="module-card-detail">{props.detail}</span>
  </>;
  return <li class="module-row">{props.to ? (
    <Link class="module-card" to={props.to} data-module={props.id} data-indicator={props.state}>{body()}</Link>
  ) : <div class="module-card" data-module={props.id} data-indicator={props.state}>{body()}</div>}</li>;
}

function summaryHealth(data: Counts, admin: boolean, diag: Resource<Kernel>) {
  const value = verdict(data);
  if (value !== 'READY' || !admin) return value;
  if (diag.error() || diag.stale()) return 'PARTIAL';
  if (!diag.data()) return 'UNKNOWN';
  return diag.data()!.database === 'connected' ? 'READY' : 'DEGRADED';
}

function DeploymentInfo(props: { build: Deployment; health: keyof typeof labels }): JSXValue {
  const commit = () => props.build.commitSha?.slice(0, 7) ?? t('badge.value.unknown');
  const deployed = () => props.build.buildTime ?? props.build.startedAt;
  return <dl class="overview-deployment" data-testid="deployment-version"
    aria-label={t('badge.railLabel', { environment: props.build.environment, commit: commit(), deployedAt: at(deployed()), status: t(labels[props.health]) })}>
    <div data-version-field="environment"><dt>{t('badge.environment')}</dt><dd><strong>{props.build.environment}</strong></dd></div>
    <div data-version-field="commit"><dt>{t('badge.commit')}</dt><dd><strong title={props.build.commitSha ?? undefined}>{commit()}</strong></dd></div>
    <div data-version-field="deployedAt"><dt>{t('badge.deployedAt')}</dt><dd><time datetime={deployed()}>{at(deployed())}</time></dd></div>
    <div data-version-field="status"><dt>{t('badge.status')}</dt><dd><strong>{t(labels[props.health])}</strong></dd></div>
  </dl>;
}

function Summary(props: { build: Deployment | null; data: Snapshot; receivedAt: string; diagnostics: Resource<Kernel>; admin: boolean }): JSXValue {
  const data = () => props.data;
  const diag = props.diagnostics;
  const source = () => diag.error() || diag.stale() ? 'missing' : diag.data() ? 'answered' : 'pending';
  const kernel = (): State => !props.admin || source() === 'missing' ? 'unknown' : source() === 'pending'
    ? 'loading' : diag.data()!.database === 'connected' ? 'ready' : 'degraded';
  const detail = () => {
    if (!props.admin) return t('overview.module.kernel.denied');
    if (source() === 'missing') return t(diag.error() ?? 'state.stale');
    if (!diag.data()) return t('ui.notObserved');
    return t('overview.module.kernel.detail', { version: diag.data()!.version,
      database: t(kernel() === 'ready' ? 'overview.module.kernel.dbConnected' : 'overview.module.kernel.dbUnavailable') });
  };
  const health = () => summaryHealth(data(), props.admin, diag);
  const first = () => !setup(data()) && data().attention.length ? attentionTarget(data().attention[0].link) : null;
  const readiness = (ready: number, total: number): State => !total ? 'notConfigured' : ready === total ? 'ready' : 'degraded';
  return (
    <div class="page-stack">
      <section class="panel" aria-label={t('overview.health.aria')} data-health={health()} data-kernel-health={data().health}>
        <div class="panel-head">
          <h2 class="console-verdict" role="status">{t(labels[health()])}</h2>
          {first() ? <Link class="text-link" to={first()!} data-testid="overview-fix-first">{t('overview.action.fixIssue')}</Link> : null}
          {!setup(data()) && data().attention.length ? <a class="text-link" href="#attention">{t('overview.action.reviewIssues')}</a> : null}
        </div>
        <dl aria-label={t('overview.kpi.aria')} class="console-metrics">
          <Metric label="overview.kpi.healthyNodes" value={data().nodesReady} total={data().nodesTotal} to="/admin/nodes" />
          <Metric label="overview.kpi.installedPlugins" value={data().pluginsInstalled} to="/admin/plugins" />
          <Metric label="common.readyInstances" value={data().instancesReady} total={data().instancesTotal} to="/admin/plugins" />
          <Metric label="overview.kpi.activeDeployments" value={data().activeDeployments} to="/admin/plugins" />
        </dl>
        {props.build ? <DeploymentInfo build={props.build} health={health()} /> : null}
        <div class="console-actions overview-times" data-testid="overview-sources" aria-label={t('overview.sources.aria')}>
          <time datetime={props.receivedAt} data-source="overview" data-source-state="answered"
            data-testid="overview-observed" data-observed-at={props.receivedAt}>
            {t('overview.sources.overview', { at: at(props.receivedAt) })}
          </time>
          {props.admin ? <span data-source="diagnostics" data-source-state={source()} data-observed-at={diag.receivedAt()}>
            {source() === 'answered' ? t('overview.sources.diagnostics', { at: at(diag.receivedAt()) })
              : t('overview.sources.diagnosticsPending')}
          </span> : null}
        </div>
      </section>
      <div class="console-grid">
        <div class="console-aside">
          <Attention data={data()} admin={props.admin} />
          <section class="panel" data-testid="overview-modules" aria-labelledby="overview-modules-title">
            <div class="panel-head"><h2 id="overview-modules-title">{t('overview.modules.title')}</h2></div>
            <ul class="module-strip" aria-label={t('overview.modules.aria')}>
              <Module id="kernel" label="overview.module.kernel" state={kernel()} detail={detail()}
                to={props.admin ? '/admin/settings/diagnostics' : undefined} />
              <Module id="nodes" label="overview.module.nodes" to="/admin/nodes" state={readiness(data().nodesReady, data().nodesTotal)}
                detail={data().nodesTotal ? t('overview.module.nodes.detail', { ready: count(data().nodesReady), total: count(data().nodesTotal) })
                  : t('overview.module.nodes.none')} />
              <Module id="runtime" label="overview.module.runtime" to="/admin/plugins"
                state={readiness(data().instancesReady, data().instancesTotal)}
                detail={data().instancesTotal ? t('overview.module.runtime.detail', { ready: count(data().instancesReady),
                  total: count(data().instancesTotal), deployments: count(data().activeDeployments) }) : t('overview.module.runtime.none')} />
              <Module id="catalog" label="overview.module.catalog" to="/admin/plugins" state="unknown"
                detail={t('overview.module.catalog.unavailable')} />
            </ul>
            {props.admin && source() === 'missing' ? <p class="callout" role="status" data-notice="partial">
              {t('state.partial')} · {t('ui.partial.sources', { ok: count(1), total: count(2) })}
            </p> : null}
          </section>
        </div>
        <Events data={data()} />
      </div>
    </div>
  );
}

interface Sample { data: Snapshot; receivedAt: string }

export function OverviewPage(): JSXValue {
  const session = useSession();
  const location = useLocation();
  const admin = () => session.state().role === 'admin';
  const diagnostics = useNodeRead(session, () => {
    location();
    return admin() ? '/api/v1/diagnostics' : null;
  }, kernelSummary, 30_000);
  const [visible, setVisible] = createSignal(document.visibilityState !== 'hidden');
  const [build, setBuild] = createSignal<Deployment | null>(null);
  const [sample, setSample] = createSignal<Sample | null>(null);
  const [failure, setFailure] = createSignal<MessageKey | null>(null);
  const [pending, setPending] = createSignal(true);
  reportHealth('/admin/overview', () => {
    const data = sample()?.data;
    return data && !failure() ? {
      state: summaryHealth(data, admin(), diagnostics),
      critical: data.attention.filter(row => row.severity === 'critical').length,
    } : { state: failureState(failure()), critical: 0 };
  });
  const visibility = () => setVisible(document.visibilityState !== 'hidden');
  document.addEventListener('visibilitychange', visibility);
  onCleanup(() => document.removeEventListener('visibilitychange', visibility));
  let refresh = () => {};
  let pausedUntil = 0;

  // A scope lives for a single grant, identity and route. Backgrounding or a
  // session recheck closes it before the next read may commit any counts.
  createEffect(() => {
    const { epoch, admin, pending: checking } = session.state();
    location();
    setBuild(null);
    setSample(null);
    setFailure(null);
    setPending(true);
    if (!admin || checking || !visible()) return;
    const owner = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let running = false;
    let failures = 0;

    function schedule(delay: number) {
      clearTimeout(timer);
      timer = setTimeout(() => void load(), Math.min(delay, 2_147_483_647));
    }

    async function load() {
      if (running || owner.signal.aborted || document.visibilityState === 'hidden') return;
      if (Date.now() < pausedUntil) {
        setFailure('web.error.tryLater');
        setPending(true);
        schedule(pausedUntil - Date.now());
        return;
      }
      clearTimeout(timer);
      running = true;
      setPending(true);
      const result = await read<Snapshot>('/api/v1/overview', owner.signal, { validate: validCounts });
      if (owner.signal.aborted || session.state().epoch !== epoch) return;
      running = false;
      if (result.kind === 'http' && (result.status === 401 || result.status === 403)) {
        session.deny(result.status);
        return;
      }
      if (result.kind === 'value' && result.value) {
        failures = 0;
        setFailure(null);
        // Overview has no server sample field. This is the completed client read.
        setSample({ data: result.value, receivedAt: new Date().toISOString() });
      } else {
        failures++;
        setSample(null);
        if (result.kind === 'http' && result.status === 429) {
          pausedUntil = Date.now() + (result.retryAfterMs ?? INTERVAL);
          setFailure('web.error.tryLater');
        } else setFailure(readError(result));
      }
      setPending(Date.now() < pausedUntil);
      schedule(Math.max(pausedUntil - Date.now(), Math.min(60_000, INTERVAL * 2 ** failures)));
    }

    refresh = () => void load();
    void load();
    // Optional identity is scoped to this grant, independent of health polling.
    void read<Deployment>('/api/v1/version', owner.signal, { validate: validDeployment }).then(result => {
      if (!owner.signal.aborted && session.state().epoch === epoch && result.kind === 'value') {
        setBuild(result.value ?? null);
      }
    });
    onCleanup(() => {
      refresh = () => {};
      clearTimeout(timer);
      owner.abort();
    });
  });

  return (
    <section class="page-stack" data-testid="overview-page">
      <div class="page-header">
        <h1>{t('nav.overview')}</h1>
        <div class="console-actions">
          {sample() && setup(sample()!.data) ? (
            <Link to="/admin/nodes" class="text-link" data-testid="overview-primary-join">
              {t(admin() ? 'common.joinNode' : 'nav.nodes')}
            </Link>
          ) : sample() && mayInstall(session) ? (
            <Link to="/admin/plugins/install" class="text-link">{t('overview.action.installPlugin')}</Link>
          ) : null}
          <Button testId="overview-refresh" variant="secondary" disabled={pending()}
            label={failure() || diagnostics.error() ? t('action.retry') : t('action.refresh')}
            onPress={() => {
              if (diagnostics.error() === 'web.error.forbidden') void session.verify();
              else { refresh(); diagnostics.refresh(); }
            }} />
        </div>
      </div>
      {failure() ? <div role="alert" class="panel panel-pad" data-testid="overview-error">{t(failure()!)}</div>
        : sample() ? <Summary build={build()} data={sample()!.data} receivedAt={sample()!.receivedAt} diagnostics={diagnostics} admin={admin()} />
          : <p role="status" data-testid="overview-loading">{t('aria.loading')}</p>}
    </section>
  );
}
