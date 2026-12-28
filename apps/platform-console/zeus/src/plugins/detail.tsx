import { createEffect, createMemo, createSignal, type JSXValue } from '@zeus-js/zeus';
import { useLocation, useParams, useRouter } from '@zeus-js/router';
import { auditEmptyKind } from '@opsweave/platform-client/audit-scope';
import type { DeploymentView, PackageVersion, PluginDetail } from '@opsweave/platform-client/contracts';
import { describePlacementReason, parsePlacementReason } from '@opsweave/platform-client/placement-reason';
import { t } from '../messages';
import { useSession } from '../session';
import { Button } from '../ui/button';
import { Copy, Feedback, Status, bytes } from '../nodes/common';
import { at, number } from '../nodes/model';
import { useNodeRead } from '../nodes/read';
import { Installation } from './installation';
import { canDeploy, detail, manifestFields, pathFor, pluginAudit, pluginId, readyTarget } from './model';
import { PluginDialog, actionLabels } from './dialog';
import { allowed, eligible, type Intent, type Action } from './write';

const tabs = ['overview', 'versions', 'deployments', 'capabilities', 'permissions', 'events'] as const;
type Tab = typeof tabs[number];
const titles = {
  overview: 'page.overview', versions: 'pluginDetail.tab.versions', deployments: 'common.deployments',
  capabilities: 'common.capabilities', permissions: 'table.permissions', events: 'pluginDetail.tab.events',
} as const;
const controls = ['disable', 'enable', 'uninstall'] as const;
const directions = ['provides', 'requires'] as const;
const capTitles = { provides: 'pluginDetail.capabilities.provides', requires: 'pluginDetail.capabilities.requires' } as const;
const capEmpty = { provides: 'pluginDetail.capabilities.provides.empty', requires: 'pluginDetail.capabilities.requires.empty' } as const;

function Artifact(props: { pkg: PackageVersion }): JSXValue {
  const pkg = () => props.pkg;
  return (
    <dl class="nd-facts">
      <dt>{t('table.version')}</dt><dd><code>{pkg().version}</code></dd>
      <dt>{t('table.status')}</dt><dd><Status code={pkg().status} /></dd>
      <dt>{t('table.signature')}</dt><dd><Status code={pkg().signatureState} /></dd>
      <dt>{t('pluginDetail.field.image')}</dt>
      <dd><code>{pkg().imageRef || t('state.noData')}</code>
        {pkg().imageRef ? <Copy text={pkg().imageRef!} label="action.copy" testId={'plugin-image-copy-' + pkg().version} /> : null}
      </dd>
      <dt>{t('pluginDetail.field.bundle')}</dt><dd><code>{pkg().bundleDigest || t('state.noData')}</code></dd>
      <dt>{t('pluginDetail.field.artifact')}</dt><dd><code>{pkg().artifactDigest || t('state.noData')}</code></dd>
      <dt>{t('table.published')}</dt><dd>{at(pkg().createdAt)}</dd>
    </dl>
  );
}

function Overview(props: { data: PluginDetail }): JSXValue {
  const data = () => props.data;
  const revision = () => data().activeRevision;
  const active = () => data().deployments.find(d => d.version === data().activeVersion);
  const pkg = () => data().packageVersions.find(p => p.version === data().activeVersion) ?? data().packageVersions[0];
  const fields = () => manifestFields(data());
  return (
    <div class="nd-grid">
      <section class="panel panel-pad page-stack">
        <h2>{t('pluginDetail.effectiveState.title')}</h2>
        <dl class="nd-facts">
          <dt>{t('pluginDetail.field.installation')}</dt><dd><Installation state={data().state} /></dd>
          <dt>{t('pluginDetail.field.activeVersion')}</dt><dd>{data().activeVersion ?? t('plugins.table.notActivated')}</dd>
          <dt>{t('pluginDetail.field.activeRevision')}</dt><dd>{revision() ? number(revision()!.generation) : t('state.noData')}</dd>
          <dt>{t('pluginDetail.meta.activated')}</dt><dd>{at(revision()?.activatedAt)}</dd>
          <dt>{t('pluginDetail.field.deploymentStatus')}</dt><dd>{active() ? <Status code={active()!.status} /> : t('pluginDetail.noActiveDeployment')}</dd>
          <dt>{t('field.desiredReplicas')}</dt><dd>{active() ? number(active()!.desiredReplicas) : t('state.noData')}</dd>
          <dt>{t('common.readyInstances')}</dt><dd>{active() ? number(active()!.readyInstances) + '/' + number(active()!.totalInstances) : t('state.noData')}</dd>
        </dl>
        {active() && active()!.desiredReplicas > 0 ? <progress value={active()!.readyInstances} max={active()!.desiredReplicas}
          aria-label={t('pluginDetail.readyReplicas')} /> : null}
        {data().isSystem ? <a class="text-link" href="/admin/ops-center">{t('pluginDetail.systemPlugin')}</a> : (
          <section class="page-stack" data-testid="plugin-manifest">
            <h2>{t('table.source')}</h2>
            <dl class="nd-facts">
              <dt>{t('table.version')}</dt><dd>{data().packageVersions[0]?.version ?? t('state.noData')}</dd>
              <dt>{t('table.publisher')}</dt><dd>{data().publisher ?? t('pluginDetail.unknownPublisher')}</dd>
              <dt>{t('table.schema')}</dt><dd>{fields()?.schema ?? t('state.noData')}</dd>
              <dt><code>{'kernelApiMajor'}</code></dt><dd>{fields()?.kernel ? number(fields()!.kernel!) : t('state.noData')}</dd>
              <dt><code>{'webSdkMajor'}</code></dt><dd>{fields()?.web ? number(fields()!.web!) : t('state.noData')}</dd>
            </dl>
          </section>
        )}
      </section>
      <section class="panel panel-pad page-stack">
        <h2>{t('pluginDetail.artifactTrust.title')}</h2>
        {pkg() ? <Artifact pkg={pkg()!} /> : <p>{t(data().isSystem ? 'pluginDetail.empty.systemPlugin.description' : 'state.noData')}</p>}
      </section>
    </div>
  );
}

function Deployment(props: { value: DeploymentView; active: boolean }): JSXValue {
  const d = () => props.value;
  const reason = () => parsePlacementReason(d().statusReason) ? describePlacementReason(d().statusReason, t)?.title : t('state.unknown');
  return (
    <section class="page-stack" data-deployment={d().id}>
      <div class="console-actions">
        <h2>{d().version}</h2><Status code={d().status} />
        {props.active ? <strong>{t('common.tag.effective')}</strong> : null}
      </div>
      <dl class="nd-facts">
        <dt>{t('pluginDetail.deployment.fieldId')}</dt><dd><code>{d().id}</code></dd>
        <dt>{t('table.generation')}</dt><dd>{number(d().generation)}</dd>
        <dt>{t('table.readyReplicas')}</dt><dd>{number(d().readyInstances)}/{number(d().desiredReplicas)}</dd>
        <dt>{t('pluginDetail.deployment.cpuMemory')}</dt>
        <dd>{number(d().resources.cpuMillis / 1000)} / {bytes(d().resources.memoryMiB * 1024 ** 2)}</dd>
        <dt>{t('table.created')}</dt><dd>{at(d().createdAt)}</dd>
        <dt>{t('table.updated')}</dt><dd>{at(d().updatedAt)}</dd>
        <dt>{t('pluginDetail.deployment.fieldReason')}</dt><dd>{d().statusReason ? reason() : t('common.none')}</dd>
      </dl>
      {d().instances.length ? (
        <table class="nd-table" aria-label={t('table.instances')}>
          <thead><tr>
            <th scope="col">{t('table.node')}</th><th scope="col">{t('table.slot')}</th>
            <th scope="col">{t('table.state')}</th><th scope="col">{t('table.container')}</th><th scope="col">{t('table.logs')}</th>
          </tr></thead>
          <tbody>{d().instances.map(instance => <tr data-instance={instance.id}>
            <td data-label={t('table.node')}><a class="text-link" href={'/admin/nodes/' + instance.nodeId}>{instance.nodeName || instance.nodeId}</a>
              <div><time datetime={instance.observedAt ?? undefined}>{at(instance.observedAt)}</time></div><div>{t('table.restarts')} {number(instance.restartCount)}</div>
            </td>
            <td data-label={t('table.slot')}>{number(instance.slot)}</td>
            <td data-label={t('table.state')}><Status code={instance.state} /></td>
            <td data-label={t('table.container')}><code>{instance.containerId?.slice(0, 12) || t('state.noData')}</code></td>
            <td data-label={t('table.logs')}><a class="text-link" href={'/admin/instances/' + instance.id + '/logs'}>{t('table.live')}</a></td>
          </tr>)}</tbody>
        </table>
      ) : <p>{t('pluginDetail.instances.empty.title')}</p>}
    </section>
  );
}

export function PluginDetailPage(): JSXValue {
  const session = useSession();
  const params = useParams();
  const location = useLocation();
  const router = useRouter();
  const id = createMemo(() => params().id ?? '');
  const tab = createMemo<Tab>(() => {
    const value = new URLSearchParams(location().search).get('tab');
    return tabs.find(key => key === value) ?? 'overview';
  });
  const [writing, setWriting] = createSignal(false);
  const [intent, setIntent] = createSignal<Intent | null>(null);
  const source = useNodeRead(session, () => pluginId(id()) && id() !== 'install' && !writing() ? pathFor(id()) : null, detail, 4_000);
  const available = createMemo(() => Boolean(source.data()));
  const data = () => source.data()!;
  const active = createMemo(() => source.data() ? JSON.stringify([data().id, data().state, data().activeRevision?.generation]) : '');
  const audit = useNodeRead(session, () => active() && tab() === 'events'
    ? '/api/v1/audit?subjectType=plugin&subjectId=' + encodeURIComponent(id()) + '&limit=50' : null,
    value => pluginAudit(value, id()), 0);
  const restricted = () => auditEmptyKind({ scope: audit.data()?.scope ?? null, subjectType: 'plugin' }) === 'restricted';
  const epoch = createMemo(() => session.state().epoch);
  const manage = () => allowed(session) && available() && !data().isSystem;
  const fresh = () => manage() && !source.stale() && !source.error();
  const candidate = () => data()?.deployments.find(d => readyTarget(data(), d.version))?.version;
  const deploy = () => data()?.packageVersions.find(p => canDeploy(data(), p.version))?.version;
  const confirm = (action: Action, version?: string) => {
    if (!intent() && fresh() && allowed(session, action) && eligible(data(), action, version)) {
      setIntent({ action, version, targets: [data()] });
    }
  };
  createEffect(() => {
    id();
    epoch();
    setIntent(null);
  });
  function select(next: Tab) {
    const path = '/admin/plugins/' + encodeURIComponent(id());
    void router.navigate(path + (next === 'overview' ? '' : '?tab=' + next), { replace: true });
  }
  function move(event: KeyboardEvent) {
    const index = tabs.indexOf(tab());
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[tabs.length - 1]
      : event.key === 'ArrowRight' ? tabs[(index + 1) % tabs.length]
      : event.key === 'ArrowLeft' ? tabs[(index - 1 + tabs.length) % tabs.length] : null;
    if (!next) return;
    event.preventDefault();
    select(next);
    document.getElementById('pg-tab-' + next)?.focus();
  }
  return (
    <section class="page-stack nd-page pg-page" data-testid="plugin-detail-page">
      <header class="page-header">
        <div>
          <a class="text-link" href="/admin/plugins">{t('page.plugins')}</a>
          <h1 tabindex={-1}>{t('page.pluginDetail')}</h1>
          {available() ? <div class="nd-meta"><strong>{data().name}</strong><code>{data().id}</code>
            <Installation state={data().state} /><span>{data().activeVersion ?? t('plugins.table.notActivated')}</span>
            {data().isSystem ? <span>{t('common.tag.system')}</span> : null}
          </div> : null}
        </div>
        <div class="console-actions">
          <Button variant="secondary" label={t('action.refresh')} testId="plugin-refresh" disabled={source.busy() || writing()}
            onPress={() => { source.refresh(); audit.refresh(); }} />
          {manage() ? <div class="console-actions">
            {controls.map(action => data() && eligible(data(), action) && allowed(session, action)
              ? <Button label={t(actionLabels[action])} variant={action === 'enable' ? 'secondary' : 'danger'}
                testId={'plugin-' + action} disabled={!fresh()} onPress={() => confirm(action)} /> : null)}
            {candidate() ? <Button label={t('pluginDetail.action.activateVersion', { version: candidate()! })}
              testId="plugin-activate" disabled={!fresh()} onPress={() => confirm('activations', candidate())} /> : null}
            {deploy() ? <Button variant={candidate() ? 'secondary' : 'primary'} label={t('action.deploy')} testId="plugin-deploy" disabled={!fresh()}
              onPress={() => confirm('deployments', deploy())} /> : null}
          </div> : null}
        </div>
      </header>
      {pluginId(id()) && id() !== 'install' ? <Feedback source={source} id="plugin" /> : <p role="alert">{t('notFound.empty.title')}</p>}
      {available() ? (
        <div class="page-stack">
          <div class="console-actions" role="tablist" aria-label={t('page.pluginDetail')} onKeyDown={move}>
            {tabs.map(key => <button role="tab" type="button" id={'pg-tab-' + key} aria-controls="pg-panel"
              data-tab={key} aria-selected={tab() === key ? 'true' : 'false'} tabindex={tab() === key ? 0 : -1}
              onClick={() => select(key)}>{t(titles[key])}</button>)}
          </div>
          <div id="pg-panel" class="page-stack" role="tabpanel" tabindex={0} aria-labelledby={'pg-tab-' + tab()}>
            {tab() === 'overview' ? <Overview data={data()} /> : null}
            {tab() === 'versions' ? (
              <div class="page-stack">
                <p>{t('pluginDetail.versions.description')}</p>
                {data().packageVersions.length ? <div class="nd-grid">
                  {(data()?.packageVersions ?? []).map(pkg => (
                    <section class="panel panel-pad page-stack" data-package={pkg.version}>
                      <h2>{pkg.version} {pkg.version === data().activeVersion ? t('common.tag.active') : null}</h2>
                      <Artifact pkg={pkg} />
                      {manage() ? <div class="console-actions">
                        {eligible(data(), 'deployments', pkg.version) ? <Button variant="secondary"
                          label={t(data().deployments.some(d => d.version === pkg.version) ? 'action.redeploy' : 'action.deploy')}
                          testId={'plugin-deploy-' + pkg.version} disabled={!fresh()} onPress={() => confirm('deployments', pkg.version)} /> : null}
                        {eligible(data(), 'activations', pkg.version) ? (
                          <div class="console-actions">
                            <Button variant="secondary" label={t('action.activate')} testId={'plugin-activate-' + pkg.version}
                              disabled={!fresh()} onPress={() => confirm('activations', pkg.version)} />
                            <Button variant="secondary" label={t('action.rollback')} testId={'plugin-rollback-' + pkg.version}
                              disabled={!fresh()} onPress={() => confirm('rollback', pkg.version)} />
                          </div>
                        ) : null}
                      </div> : null}
                    </section>
                  ))}
                </div> : <p>{t('pluginDetail.versions.empty.title')}</p>}
              </div>
            ) : null}
            {tab() === 'deployments' ? (
              <div class="page-stack">
                {data().deployments.length ? (data()?.deployments ?? []).map(item => (
                  <section class="panel panel-pad page-stack">
                    <Deployment value={item} active={item.version === data().activeVersion} />
                    {manage() && eligible(data(), 'activations', item.version) ? (
                      <div class="console-actions">
                        <Button variant="secondary" label={t('action.activate')} disabled={!fresh()} onPress={() => confirm('activations', item.version)} />
                        <Button variant="secondary" label={t('action.rollback')} disabled={!fresh()} onPress={() => confirm('rollback', item.version)} />
                      </div>
                    ) : null}
                  </section>)) : <p>{t('pluginDetail.deployments.empty.title')}</p>}
              </div>
            ) : null}
            {tab() === 'capabilities' ? <div class="nd-grid">
              {directions.map(direction => <section class="panel panel-pad page-stack">
                <h2>{t(capTitles[direction])}</h2>
                {data()?.[direction].length ? (data()?.[direction] ?? []).map(c => <code>{c.name}@{number(c.major)}</code>) : <p>{t(capEmpty[direction])}</p>}
              </section>)}
            </div> : null}
            {tab() === 'permissions' ? <section class="panel panel-pad page-stack">
              <h2>{t('pluginDetail.permissions.declared')}</h2><p>{t('pluginDetail.permissions.description')}</p>
              {data().permissions.length ? (data()?.permissions ?? []).map(p => <code>{p}</code>) : <p>{t('pluginDetail.permissions.empty')}</p>}
              <p class="muted">{t('pluginDetail.permissions.note')}</p>
            </section> : null}
            {tab() === 'events' ? <section class="panel panel-pad page-stack">
              <h2>{t('pluginDetail.events.title')}</h2>
              <a class="text-link" href="/admin/activity?subjectType=plugin">{t('pluginDetail.events.global')}</a>
              <Feedback source={audit} id="plugin-events" />
              {audit.data() ? audit.data()!.events.length ? (audit.data()?.events ?? []).map(event => (
                <div class="nd-meta">
                  <strong>{event.eventType}</strong><code>{event.action}</code><Status code={event.result} />
                  <code>{event.actorType} {event.actorId.slice(0, 8)}</code><time datetime={event.occurredAt}>{at(event.occurredAt)}</time>
                </div>
              )) : <p data-empty-state={restricted() ? 'restricted' : 'none'}>
                {restricted() ? t('audit.empty.restricted.title', { subject: 'plugin' }) : t('overview.events.empty.title')}
              </p> : null}
            </section> : null}
          </div>
          {!data().activeVersion && data().state === 'INSTALLED' ? <p class="callout">{t('pluginDetail.stickyNote')}</p> : null}
        </div>
      ) : null}
      {intent() ? <PluginDialog session={session} writing={setWriting} intent={intent()!} fresh={fresh} close={show => {
        setIntent(null);
        if (show && document.visibilityState !== 'hidden') select('deployments');
      }} /> : null}
    </section>
  );
}
