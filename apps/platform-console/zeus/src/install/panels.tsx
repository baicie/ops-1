import type { JSXValue } from '@zeus-js/zeus';
import { describePlacementReason, parsePlacementReason } from '@opsweave/platform-client/placement-reason';
import { t } from '../messages';
import { Status } from '../nodes/common';
import { at, number } from '../nodes/model';
import { compatible, ready, type Observation, type Package } from './model';

export function Review(props: { pkg: Package }): JSXValue {
  const pkg = props.pkg;
  const { permissions, backend, frontend, resources, compatibility } = pkg.manifest;
  const contributions = frontend?.contributions ?? [];
  return (
    <div class="page-stack" data-testid="install-review">
      <section class="panel panel-pad page-stack">
        <div class="console-actions">
          <h2>{t('install.trust.title')}</h2>
          <strong class="nd-status" data-status={pkg.signatureState} data-indicator="ready">{t('install.trust.badge')}</strong>
        </div>
        <p>{t('install.trust.description')}</p>
        <dl class="nd-facts">
          <dt>{t('table.plugin')}</dt><dd><code>{pkg.pluginId}</code></dd>
          <dt>{t('table.version')}</dt><dd>{pkg.version}</dd>
          <dt>{t('table.publisher')}</dt><dd>{pkg.publisher}</dd>
          <dt>{t('install.field.packageStatus')}</dt><dd><Status code={pkg.status} /></dd>
          <dt>{t('install.field.bundleDigest')}</dt><dd><code>{pkg.bundleDigest}</code></dd>
          <dt>{t('install.field.artifactDigest')}</dt><dd><code>{pkg.artifactDigest}</code></dd>
          <dt>{t('install.field.backendImage')}</dt><dd><code>{pkg.imageRef ?? t('state.noData')}</code></dd>
          <dt>{t('install.field.frontend')}</dt><dd>{frontend
            ? t('install.field.frontend.count', { count: number(contributions.length) }) : t('common.none')}</dd>
        </dl>
        <p class="callout">{t('install.trust.okNote')}</p>
      </section>
      <div class="nd-grid">
        <section class="panel panel-pad page-stack">
          <h2>{t('common.requestedPermissions')}</h2>
          <p>{t('install.permissions.description')}</p>
          {permissions.length ? <ul>{permissions.map(permission => <li><code>{permission}</code></li>)}</ul>
            : <p>{t('install.permissions.empty')}</p>}
        </section>
        <section class="panel panel-pad page-stack">
          <h2>{t('install.compat.title')}</h2>
          <p>{t('install.compat.description')}</p>
          <dl class="nd-facts">
            <dt>{t('install.field.kernelApiMajor')}</dt><dd>{number(compatibility.kernelApiMajor)}</dd>
            <dt>{t('install.field.webSdkMajor')}</dt><dd>{number(compatibility.webSdkMajor)}</dd>
            <dt>{t('install.field.runtime')}</dt><dd>{backend
              ? <code>{backend.protocol.name}/v{backend.protocol.version}</code> : t('install.field.runtime.frontendOnly')}</dd>
            <dt>{t('install.field.apiPrefix')}</dt><dd><code>{backend?.apiPrefix ?? t('common.none')}</code></dd>
            <dt>{t('table.cpu')}</dt><dd>{t('install.field.cpu.value', { value: number(resources.cpuMillis) })}</dd>
            <dt>{t('table.memory')}</dt><dd>{t('install.field.memory.value', { value: number(resources.memoryMiB) })}</dd>
          </dl>
          {!compatible(pkg) ? <p role="alert" data-testid="install-incompatible">
            {t(backend ? 'state.conflict' : 'install.field.runtime.frontendOnly')}
          </p> : null}
        </section>
      </div>
      {contributions.length ? <section class="panel panel-pad page-stack">
        <h2>{t('install.contributions.title')}</h2>
        <p>{t('install.contributions.description')}</p>
        <ul>{contributions.map(c => <li class="nd-meta"><strong>{c.kind}</strong><code>{c.path}</code></li>)}</ul>
      </section> : null}
    </div>
  );
}

export function Readiness(props: { deployment: Observation; stale: boolean }): JSXValue {
  const d = () => props.deployment;
  const reason = () => parsePlacementReason(d().statusReason) ? describePlacementReason(d().statusReason, t)?.title : null;
  const note = () => {
    if (props.stale) return t('state.stale');
    if (ready(d())) return t('install.ready.note');
    if (d().status === 'ACTIVE') return t('status.active');
    if (['READY', 'DEGRADED', 'FAILED', 'DISABLED'].includes(d().status)) return t('install.blocked.note');
    return t('install.waiting.note');
  };
  return (
    <section class="panel panel-pad page-stack" data-testid="install-readiness">
      <div class="console-actions">
        <h2>{t('install.readiness.title')}</h2><Status code={d().status} state={props.stale ? 'stale' : undefined} />
      </div>
      <p>{t('install.readiness.description')}</p>
      <div class="nd-meta">
        <code>{d().pluginId}@{d().version}</code><code>{d().id}</code>
        <span>{t('table.generation')} {number(d().generation)}</span>
        <time datetime={d().updatedAt}>{at(d().updatedAt)}</time>
      </div>
      <div class="nd-meta">
        <strong>{number(d().readyInstances)} / {number(d().desiredReplicas)}</strong>{t('install.readiness.replicasReady')}
      </div>
      {d().desiredReplicas > 0 ? <progress max={d().desiredReplicas} value={d().readyInstances}
        aria-label={t('install.readiness.progressLabel')} /> : null}
      {reason() ? <p>{reason()}</p> : null}
      <ul>
        {d().instances.map(instance => (
          <li class="nd-meta">
            <code>#{number(instance.slot)}</code><strong>{instance.nodeName ?? instance.nodeId}</strong>
            <Status code={instance.state} state={props.stale ? 'stale' : undefined} />
            <span>{t('install.restarts', { count: number(instance.restartCount) })}</span>
            <time datetime={instance.observedAt ?? undefined}>{at(instance.observedAt)}</time>
          </li>
        ))}
      </ul>
      <p role="status" class="callout">{note()}</p>
    </section>
  );
}
