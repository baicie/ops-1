import { createEffect, createSignal, type JSXValue } from '@zeus-js/zeus';
import { Link, useLocation } from '@zeus-js/router';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { formatDuration, setActiveLocale } from '@opsweave/platform-client/format';
import { locale, t } from './messages';
import { useSession } from './session';
import { Copy, Feedback, Status } from './nodes/common';
import { at, number } from './nodes/model';
import { useNodeRead } from './nodes/read';
import { Button } from './ui/button';
import { parseDiagnostics, parsePolicies, settingsSections, type Policies } from './settings-model';
import './nodes.css';
import './settings.css';

const diagnostics = '/admin/settings/diagnostics';
const commands = [
  'opsctl status', 'opsctl doctor', 'opsctl nodes', 'opsctl plugins', 'opsctl plugin disable <plugin-id>',
].join('\n');

const knownPolicies = new Map<string, [MessageKey, MessageKey]>([
  ['bundle.signature', ['diagnostics.policy.signature.label', 'diagnostics.policy.signature.hint']],
  ['placement.fence', ['diagnostics.policy.fence.label', 'diagnostics.policy.fence.hint']],
]);

function Missing(props: { noData?: boolean }): JSXValue {
  return props.noData
    ? <span class="value-token value-token--no-data" data-value="NO_DATA" title={t('ui.noData.detail')}>{t('state.noData')}</span>
    : <span class="value-token value-token--unknown" data-value="UNKNOWN" title={t('ui.unknown.detail')}>{t('state.unknown')}</span>;
}

function Fact(props: { label: MessageKey; text?: string; mono?: boolean }): JSXValue {
  return <div class="kv"><dt class="kv-label">{t(props.label)}</dt>
    <dd class={props.mono ? 'kv-value mono' : 'kv-value'}>{props.text || <Missing />}</dd></div>;
}

function PanelTitle(props: { title: MessageKey; description: MessageKey }): JSXValue {
  return <div><h2>{t(props.title)}</h2><p>{t(props.description)}</p></div>;
}

function Policy(props: { name: string; value: string | number; explain: boolean }): JSXValue {
  const labels = () => props.explain ? knownPolicies.get(props.name) : undefined;
  return (
    <div class="kv">
      <dt class="kv-label">{labels() ? t(labels()![0]) : props.name}</dt>
      <dd class="kv-value"><code>{typeof props.value === 'number' ? number(props.value) : props.value}</code>
        {labels() ? <p class="muted">{t(labels()![1])}</p> : null}</dd>
    </div>
  );
}

function PolicyList(props: { data: Policies; diagnostic?: boolean }): JSXValue {
  const entries = () => Object.entries(props.data ?? {});
  return <div data-async-state={props.diagnostic ? undefined : entries().length ? 'ready' : 'empty'}>
    {entries().length ? <dl class="kv-grid">{entries().map(entry =>
      <Policy name={entry[0]} value={entry[1]} explain={!!props.diagnostic} />)}</dl>
      : <p class="pad">{t(props.diagnostic ? 'diagnostics.policies.empty' : 'settings.policies.none')}</p>}
  </div>;
}

// Keep route changes, grants, backgrounding, 401 and Retry-After under the
// same controller as node reads. Only diagnostics has a periodic refresh.
function useSettingsPath() {
  const session = useSession();
  const location = useLocation();
  const allowed = () => {
    const state = session.state();
    return state.phase === 'authenticated' && state.admin && !state.pending;
  };
  const admin = () => allowed() && session.state().role === 'admin';
  function path(resource: string, restricted = true) {
    location();
    return (restricted ? admin() : allowed()) ? resource : null;
  }
  return { session, allowed, admin, path };
}

export function SettingsPage(): JSXValue {
  const { session, allowed, admin, path } = useSettingsPath();
  const policies = useNodeRead(session, () => path('/api/v1/settings/runtime-policies'), parsePolicies, 0);
  const sections = useNodeRead(session, () => path('/api/v1/extensions', false), settingsSections, 0);
  const items = () => sections.data() ?? [];
  const canRecover = () => admin() || (allowed() && session.state().role === 'operator');
  return (
    <section class="page-stack settings-page" data-testid="settings-page">
      <header class="page-header" data-testid="page-header">
        <div class="page-header-copy">
          <p class="eyebrow">{t('settings.eyebrow')}</p>
          <h1>{t('page.settings')}</h1><p class="page-description">{t('settings.description')}</p>
        </div>
        {admin() ? <Link class="text-link" to={diagnostics}>{t('page.diagnostics')}</Link> : null}
      </header>
      <div class="summary-grid">
        <section class="panel">
          <div class="panel-head"><PanelTitle title="settings.general.title" description="settings.general.description" /></div>
          <dl class="kv-grid">
            <Fact label="settings.field.workspace" text="default" />
            <Fact label="settings.field.kernelApi" text="v1" />
            <Fact label="common.runtimeProtocol" text="http-json-v1" mono />
            <Fact label="settings.field.signedPublisherPolicy" text={t('settings.value.trustedAllowlist')} />
            <Fact label="settings.field.frontendModel" text={t('settings.value.trustedSignedRemotes')} />
            <Fact label="settings.field.productionHa" text={t('settings.value.notClaimed')} />
          </dl>
        </section>
        <section class="panel" data-testid="settings-policies">
          <div class="panel-head">
            <PanelTitle title="common.runtimePolicies" description="settings.policies.description" />
            {admin() && Object.keys(policies.data() ?? {}).length > 0
              ? <Copy text={JSON.stringify(policies.data(), null, 2)} label="settings.policies.copy" testId="settings-copy" /> : null}
          </div>
          {admin() ? <><Feedback source={policies} id="settings-policies" />
            {policies.data() ? <PolicyList data={policies.data()!} /> : null}</>
            : <p class="pad" data-async-state={session.state().pending ? 'loading' : 'forbidden'}>
              {t(session.state().pending ? 'state.loading' : 'settings.policies.adminOnly')}</p>}
        </section>
      </div>
      <section class="panel" data-testid="settings-extensions">
        <div class="panel-head"><PanelTitle title="settings.extensions.title" description="settings.extensions.description" /></div>
        <Feedback source={sections} id="settings-extensions" />
        {allowed() && sections.data() ? (items().length ? <ul class="contribution-list">
          {items().map(item => <li><span class="tag">{item.pluginId}</span><code>{item.path}</code>
            <Link class="text-link" to={item.href}>{t('settings.extensions.open')}</Link></li>)}
        </ul> : <p class="muted pad" data-async-state="empty">{t('settings.extensions.empty')}</p>) : null}
      </section>
      <section class="panel">
        <div class="panel-head"><PanelTitle title="settings.recovery.title" description="settings.recovery.description" /></div>
        <div class="quick-grid">
          {admin() ? <Link to={diagnostics} class="quick-card"><div>
            <strong>{t('common.bootstrapDiagnostics')}</strong><span>{t('settings.recovery.diagnostics.description')}</span>
          </div></Link> : null}
          {canRecover() ? <a href="/bootstrap" class="quick-card"><div>
            <strong>{t('settings.recovery.bootstrap.title')}</strong><span>{t('settings.recovery.bootstrap.description')}</span>
          </div></a> : null}
          <Link to="/admin/activity" class="quick-card"><div>
            <strong>{t('settings.recovery.audit.title')}</strong><span>{t('settings.recovery.audit.description')}</span>
          </div></Link>
        </div>
      </section>
    </section>
  );
}

type Snapshot = NonNullable<ReturnType<typeof parseDiagnostics>>;

function duration(seconds?: number) {
  setActiveLocale(locale());
  return seconds == null ? undefined : formatDuration(seconds) ?? undefined;
}

function count(value?: number) {
  return value == null ? undefined : number(value);
}

function Metric(props: { label: MessageKey; value?: string; status?: string; api?: string }): JSXValue {
  return <div class="health-strip-item">
    <span class="health-strip-label">{t(props.label)}</span>
    <strong data-status={props.status}>{props.value || <Missing />}</strong>
    {props.label === 'diagnostics.kernel' ? <span class="muted">{t('settings.field.kernelApi')} {props.api ? 'v' + props.api : <Missing />}</span> : null}
  </div>;
}

function Health(props: { data: Snapshot }): JSXValue {
  const kernel = () => props.data.kernel;
  const database = () => kernel().database;
  const status = () => database() === 'connected' ? 'READY' : database() === 'unavailable' ? 'FAILED' : 'UNKNOWN';
  return (
    <section class="health-strip">
      <Metric label="diagnostics.kernel" value={kernel().version} api={count(kernel().apiMajor)} />
      <Metric label="diagnostics.field.database" value={database()} status={status()} />
      <Metric label="diagnostics.uptime" value={duration(kernel().uptimeSeconds)} />
      <Metric label="diagnostics.packages" value={count(props.data.counts?.packages)} />
      <Metric label="common.readyInstances" value={count(props.data.counts?.readyInstances)} />
      <Metric label="common.deployments" value={count(props.data.counts?.deployments)} />
    </section>
  );
}

function ObservedTime(props: { value?: string | null }): JSXValue {
  const relative = () => {
    const seconds = Math.round((Date.parse(props.value!) - Date.now()) / 1000);
    const fmt = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto', style: 'short' });
    for (const [step, unit] of [[86400, 'day'], [3600, 'hour'], [60, 'minute']] as const) {
      if (Math.abs(seconds) >= step) return fmt.format(Math.trunc(seconds / step), unit);
    }
    return fmt.format(seconds, 'second');
  };
  return <span>{props.value ? <time datetime={props.value} title={at(props.value)}>{relative()}</time> : <Missing noData />}</span>;
}

function Visual(props: { data: Snapshot }): JSXValue {
  const data = () => props.data;
  const kernel = () => data().kernel;
  const nodes = () => data().nodes ?? [];
  const events = () => data().recentEvents ?? [];
  return (
    <div class="page-stack" data-testid="diagnostics-visual">
      <div class="summary-grid">
        <section class="panel">
          <div class="panel-head"><PanelTitle title="diagnostics.facts.title" description="diagnostics.facts.description" />
            <Copy text={JSON.stringify(data())} testId="diagnostics-copy" label="diagnostics.copy" /></div>
          <dl class="kv-grid">
            <Fact label="table.version" text={kernel().version} />
            <Fact label="diagnostics.field.apiMajor" text={count(kernel().apiMajor)} />
            <Fact label="common.runtimeProtocol" text={kernel().runtimeProtocol} mono />
            <Fact label="diagnostics.field.database" text={kernel().database} />
            <Fact label="diagnostics.field.dataDir" text={kernel().dataDir} mono />
            <Fact label="diagnostics.field.webDist" text={kernel().webDist} mono />
          </dl>
        </section>
        <section class="panel">
          <div class="panel-head"><PanelTitle title="diagnostics.commands.title" description="diagnostics.commands.description" />
            <Copy text={commands} testId="diagnostics-commands-copy" label="action.copy" /></div>
          <div class="command-block"><pre>{commands}</pre></div>
          <p class="callout">{data().bootstrap?.note || t('diagnostics.bootstrap.noteMissing')}</p>
        </section>
      </div>
      <section class="panel">
        <div class="panel-head"><PanelTitle title="diagnostics.nodes.title" description="diagnostics.nodes.description" /></div>
        {!data().nodes ? <p class="pad"><Missing /></p> : !nodes().length ? <p class="pad">{t('diagnostics.nodes.empty')}</p>
          : <table class="nd-table"><thead><tr>
            <th scope="col">{t('table.node')}</th><th scope="col">{t('table.status')}</th><th scope="col">{t('table.lastObserved')}</th>
          </tr></thead><tbody>
            {nodes().map(node => <tr>
              <td data-label={t('table.node')}><strong>{node.name}</strong><br /><code>{node.id}</code></td>
              <td data-label={t('table.status')}><Status code={node.status} /></td>
              <td data-label={t('table.lastObserved')}><ObservedTime value={node.lastSeenAt} /></td>
            </tr>)}
          </tbody></table>}
      </section>
      <section class="panel">
        <div class="panel-head"><PanelTitle title="common.runtimePolicies" description="diagnostics.policies.description" /></div>
        {data().policies ? <PolicyList data={data().policies!} diagnostic /> : <p class="pad"><Missing /></p>}
      </section>
      <section class="panel">
        <div class="panel-head"><PanelTitle title="diagnostics.audit.title" description="diagnostics.audit.description" /></div>
        {!data().recentEvents ? <p class="pad"><Missing /></p> : !events().length ? <p class="pad">{t('diagnostics.audit.empty')}</p>
          : <ul class="event-list">{events().map(event => <li><div class="event-copy">
            <div class="event-title"><strong>{event.eventType}</strong><Status code={event.result} /></div>
            <p>{event.subjectType} <code>{event.subjectId}</code></p></div><ObservedTime value={event.occurredAt} /></li>)}</ul>}
      </section>
    </div>
  );
}

export function DiagnosticsPage(): JSXValue {
  const { session, admin, path } = useSettingsPath();
  const source = useNodeRead(session, () => path('/api/v1/diagnostics'), parseDiagnostics, 8_000);
  const [raw, setRaw] = createSignal(false);
  createEffect(() => { if (!source.data()) setRaw(false); });
  // Child bindings can run during disposal. Pass a single immutable sample
  // to the whole subtree instead of dereferencing a just-cleared resource.
  const observation = () => {
    const data = source.data();
    if (!admin() || !data) return null;
    return <div class="page-stack" data-async-state="ready">
      <Health data={data} />
      {raw() ? <section class="panel">
        <div class="panel-head"><PanelTitle title="diagnostics.raw.title" description="diagnostics.raw.description" /></div>
        <pre class="json-view" data-testid="diagnostics-raw">{JSON.stringify(data, null, 2)}</pre>
      </section> : <Visual data={data} />}
    </div>;
  };
  return (
    <section class="page-stack settings-page" data-testid="diagnostics-page">
      <header class="page-header" data-testid="page-header">
        <div class="page-header-copy">
          <p class="eyebrow">{t('diagnostics.eyebrow')}</p>
          <h1>{t('page.diagnostics')}</h1><p class="page-description">{t('diagnostics.description')}</p>
        </div>
        {admin() && source.data() ? <div class="console-actions">
          <Button testId="diagnostics-toggle" variant="secondary" pressed={raw()} onPress={() => setRaw(!raw())}
            label={t(raw() ? 'diagnostics.action.visualView' : 'diagnostics.action.rawJson')} />
          <Button testId="diagnostics-refresh" variant="secondary" disabled={source.busy()} onPress={source.refresh}
            label={t('action.refresh')} />
        </div> : null}
      </header>
      {admin() ? <Feedback source={source} id="diagnostics" />
        : <p role="status" data-async-state={session.state().pending ? 'loading' : 'forbidden'}>
          {t(session.state().pending ? 'state.loading' : 'web.error.forbidden')}</p>}
      {observation()}
    </section>
  );
}
