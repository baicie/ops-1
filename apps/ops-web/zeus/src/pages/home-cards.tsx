import { createMemo, For, type JSXValue } from '@zeus-js/zeus';
import { Link } from '@zeus-js/router';
import { canEnterSurface, surfaceEntryPath } from '@opsweave/platform-client/core/access';
import { useSession } from '../context';
import { locale, t } from '../i18n';
import { createWorkspaceReads } from '../resources/workspace';
import type { ReadState } from '../resources/read-port';
import { Button } from '../ui/button';

const platformKeys = {
  loading: { title: 'workspace.home.platform.loading.title', detail: 'workspace.home.platform.loading.description' },
  stale: { title: 'workspace.home.platform.stale.title', detail: 'workspace.home.platform.stale.description' },
  notFound: { title: 'workspace.home.platform.notFound.title', detail: 'workspace.home.platform.notFound.description' },
  unavailable: { title: 'workspace.home.platform.unavailable.title', detail: 'workspace.home.platform.unavailable.description' },
} as const;

const pluginsKeys = {
  partial: { title: 'workspace.home.plugins.partial.title', detail: null },
  loading: { title: 'workspace.home.plugins.loading.title', detail: 'workspace.home.plugins.loading.description' },
  empty: { title: 'workspace.home.plugins.empty.title', detail: 'workspace.home.plugins.empty.description' },
  forbidden: { title: 'workspace.home.plugins.forbidden.title', detail: 'workspace.home.plugins.forbidden.description' },
  unavailable: { title: 'workspace.home.plugins.unavailable.title', detail: 'workspace.home.plugins.unavailable.description' },
} as const;

function reason(state: ReadState<unknown>): string | null {
  if (!('error' in state)) return null;
  if (state.error.kind === 'timeout') return t('web.error.timeout');
  if (state.error.kind === 'offline') return t('ui.error.unreachable');
  if (state.error.kind === 'invalid') return t('web.error.invalid');
  if (state.error.kind === 'http' && state.error.status === 429) return t('ui.error.rateLimited');
  return null;
}

export function HomeCards(): JSXValue {
  const session = useSession();
  const { platform, plugins, retryVersion, retryPlugins } = createWorkspaceReads();
  const canReachAdmin = createMemo(() => canEnterSurface(session.state().access, 'admin'));
  const entries = createMemo(() => {
    const state = plugins();
    return state.phase === 'ready' ? state.value.entries : [];
  });
  const pluginStatus = createMemo(() => {
    const state = plugins();
    switch (state.phase) {
      case 'ready': return state.value.refused ? 'partial' : 'ready';
      case 'idle': case 'loading': return 'loading';
      case 'empty': return 'empty';
      case 'denied': return 'forbidden';
      default: return 'unavailable';
    }
  });
  const pluginCopy = () => {
    const state = pluginStatus();
    if (state === 'ready') return null;
    const { title, detail } = pluginsKeys[state];
    return { title: t(title), detail: detail ? reason(plugins()) ?? t(detail) : null };
  };
  const status = createMemo(() => {
    switch (platform().phase) {
      case 'idle': case 'loading': return 'loading';
      case 'stale': return 'stale';
      case 'ready': return 'ready';
      case 'missing': return 'notFound';
      case 'denied': return 'forbidden';
      default: return 'unavailable';
    }
  });
  const version = createMemo(() => {
    const state = platform();
    return state.phase === 'ready' || state.phase === 'stale' ? state : null;
  });
  const observed = () => {
    const read = version();
    return read ? new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeStyle: 'medium' })
      .format(new Date(read.receivedAt)) : t('workspace.home.platform.never');
  };
  const platformCopy = () => {
    const state = status();
    if (state === 'ready') return null;
    if (state === 'forbidden') return { title: t('workspace.state.forbidden'), detail: t('web.error.forbidden') };
    return {
      title: t(platformKeys[state].title),
      detail: reason(platform()) ?? t(platformKeys[state].detail),
    };
  };

  return (
    <section class="panel" aria-labelledby="workspace-available">
      <div class="panel-head"><div>
        <h2 id="workspace-available">{t('workspace.home.available.title')}</h2>
        <p>{t('workspace.home.available.description')}</p>
      </div></div>
      <div class="business-card-grid">
        <div class="business-card-slot">
          <h3>{t('workspace.home.plugins.title')}</h3>
          <p class="business-card-hint">{t('workspace.home.plugins.description')}</p>
          <div class="business-card" data-testid="business-plugins" data-state={pluginStatus()}>
            {pluginCopy() ? <div class="business-state" data-state={pluginStatus()}>
              <div class="business-state-copy" role="status">
                <p class="business-state-title">{pluginCopy()?.title}</p>
                {pluginCopy()?.detail ? <p class="business-state-detail">{pluginCopy()?.detail}</p> : null}
              </div>
              {pluginStatus() === 'unavailable' || pluginStatus() === 'forbidden' || pluginStatus() === 'partial'
                ? <Button label={t('action.retry')} variant="secondary" size="sm" testId="business-plugins-retry" onPress={retryPlugins} />
                : null}
            </div> : null}
            {entries().length ? <ul class="business-entry-list">
              <For each={entries()} by={entry => entry.href}>{entry =>
                <li><Link to={entry.href.slice('/app'.length)} data-entry-plugin={entry.key}>
                  <span>{entry.pluginId} / {entry.id}</span>
                </Link></li>}
              </For>
            </ul> : null}
          </div>
        </div>
        <div class="business-card-slot">
          <h3>{t('workspace.home.platform.title')}</h3>
          <p class="business-card-hint">{t('workspace.home.platform.description')}</p>
          <div class="business-card" data-testid="business-platform" data-state={status()}>
            {platformCopy() ? (
              <div class="business-state" data-state={status()}>
                <div class="business-state-copy" role="status">
                  <p class="business-state-title">{platformCopy()?.title}</p>
                  <p class="business-state-detail">{platformCopy()?.detail}</p>
                </div>
                {status() !== 'loading'
                  ? <Button label={t('action.retry')} variant="secondary" size="sm" testId="business-platform-retry" onPress={retryVersion} />
                  : null}
              </div>
            ) : null}
            {version() ? (
              <dl class="business-kv">
                <div><dt>{t('table.version')}</dt><dd class="mono">{version()?.value.version ?? t('badge.value.unknown')}</dd></div>
                <div><dt>{t('workspace.home.platform.observedLabel')}</dt><dd>{observed()}</dd></div>
              </dl>
            ) : null}
          </div>
        </div>
        <div class="business-card-slot">
          <h3>{t('workspace.home.surface.title')}</h3>
          <p class="business-card-hint">{t('workspace.home.surface.description')}</p>
          {canReachAdmin() ? (
            <a class="business-surface-card" href={surfaceEntryPath('admin')} data-testid="workspace-to-admin">
              <div><strong>{t('surface.admin.name')}</strong><span>{t('workspace.home.surface.openAdmin')}</span></div>
            </a>
          ) : <p class="callout" data-testid="workspace-no-admin">{t('workspace.home.surface.noAdmin')}</p>}
        </div>
      </div>
    </section>
  );
}
