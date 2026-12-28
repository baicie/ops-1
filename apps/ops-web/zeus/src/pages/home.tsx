import type { JSXValue } from '@zeus-js/zeus';
import { Link } from '@zeus-js/router';
import { useSession } from '../context';
import { t } from '../i18n';
import { capabilities, NavIcon } from '../shell/navigation';
import { HomeCards } from './home-cards';

const tasks = [
  { id: 'awaiting', capability: 'incidents', title: 'workspace.tasks.awaiting.title', description: 'workspace.tasks.awaiting.description' },
  { id: 'investigations', capability: 'investigations', title: 'workspace.tasks.investigations.title', description: 'workspace.tasks.investigations.description' },
  { id: 'services', capability: 'resources', title: 'workspace.tasks.services.title', description: 'workspace.tasks.services.description' },
  { id: 'evidence', capability: 'sources', title: 'workspace.tasks.evidence.title', description: 'workspace.tasks.evidence.description' },
] as const;

function isShipped(id: keyof typeof capabilities) {
  return id === 'incidents' || id === 'investigations' || id === 'observability';
}

function Task({ item }: { item: typeof tasks[number] }): JSXValue {
  const { id, capability, title, description } = item;
  const { detail } = capabilities[capability];
  const shipped = isShipped(capability);
  // Evidence work happens in investigations. The registry still needs platform access.
  const destination = id === 'evidence' ? capabilities.investigations : capabilities[capability];
  return (
    <section class="panel task-panel" data-testid={'home-' + id} data-task={id} data-source-status={shipped ? 'available' : 'unavailable'}
      data-missing-capability={shipped ? undefined : capability} aria-labelledby={'workspace-task-' + id}>
      <div class="panel-head">
        <div><h3 id={'workspace-task-' + id}>{t(title)}</h3>
          <p>{t(description)}</p>
        </div>
        <NavIcon id={capability} />
      </div>
      <div class="business-state" data-state={shipped ? 'ready' : 'unavailable'}>
        <div class="business-state-copy">
          <p class="business-state-title">{shipped ? t('workspace.home.taskSpace.shippedTitle') : t('workspace.state.notConnected')}</p>
          <p class="business-state-detail">
            {shipped ? null : t('workspace.notYet.missingLabel') + ' '}
            {t(detail)}
            {id === 'services' ? <span class="task-scope">{t('workspace.tasks.services.scope')}</span> : null}
          </p>
        </div>
        <Link class="task-link" to={destination.to}>{t('workspace.tasks.open', { name: t(destination.label) })}</Link>
      </div>
    </section>
  );
}

function TaskSpace(): JSXValue {
  return (
    <section class="task-space" aria-labelledby="workspace-task-space">
      <div class="task-space-head">
        <h2 id="workspace-task-space">{t('workspace.home.taskSpace.title')}</h2>
        <p>{t('workspace.home.taskSpace.description')}</p>
      </div>
      <div class="task-grid">
        {tasks.map(item => <Task item={item} />)}
      </div>
    </section>
  );
}

function Account(): JSXValue {
  const session = useSession();
  const fields = [
    ['access.field.displayName', () => session.state().user?.displayName],
    ['login.field.email', () => session.state().user?.email],
    ['table.role', () => session.state().user?.role],
    ['common.capabilities', () => session.state().access.capabilities.join(', ') || t('workspace.home.account.none')],
  ] as const;
  return (
    <section class="panel" aria-labelledby="workspace-account">
      <div class="panel-head"><div>
        <h2 id="workspace-account">{t('workspace.home.account.title')}</h2>
        <p>{t('workspace.home.account.description')}</p>
      </div></div>
      <dl class="kv-grid">
        {fields.map(field => (
          <div class="kv"><dt class="kv-label">{t(field[0])}</dt><dd class="kv-value">{field[1]() ?? t('badge.value.unknown')}</dd></div>
        ))}
      </dl>
    </section>
  );
}

function Capability({ id }: { id: keyof typeof capabilities }): JSXValue {
  const { to, detail } = capabilities[id];
  const shipped = isShipped(id);
  return (
    <li data-capability={id} data-surface-status={shipped ? 'shipped' : 'not-shipped'}>
      <NavIcon id={id} />
      <Link to={to}>{t(capabilities[id].label)}</Link>
      <span class="capability-status-code">{shipped ? t('workspace.home.capabilities.shipped') : t('workspace.home.capabilities.status')}</span>
      <span class="capability-status-missing">{t(detail)}</span>
    </li>
  );
}

function Capabilities(): JSXValue {
  const names = Object.keys(capabilities) as (keyof typeof capabilities)[];
  return (
    <section class="panel" aria-labelledby="workspace-capabilities">
      <div class="panel-head"><div>
        <h2 id="workspace-capabilities">{t('workspace.home.capabilities.title')}</h2>
        <p>{t('workspace.home.capabilities.description')}</p>
      </div></div>
      <ul class="capability-status-list">
        {names.map(id => <Capability id={id} />)}
      </ul>
    </section>
  );
}

export function HomePage(): JSXValue {
  return (
    <div class="page-stack" data-testid="workspace-home">
      <div class="page-header">
        <div class="page-header-copy">
          <p class="eyebrow">{t('workspace.home.eyebrow')}</p>
          <h1>{t('page.workspaceHome')}</h1>
        </div>
        <Link class="task-link" to="/observability" data-testid="home-observability">
          {t('workspace.tasks.open', { name: t('workspace.nav.observability') })}
        </Link>
      </div>
      <TaskSpace />
      <HomeCards />
      <Account />
      <Capabilities />
    </div>
  );
}

function SurfaceNotYet({ capability }: { capability: 'resources' | 'reports' }): JSXValue {
  const { detail } = capabilities[capability];
  return (
    <div class="page-stack">
      <div class="page-header"><div class="page-header-copy">
        <p class="eyebrow">{t('workspace.notYet.eyebrow')}</p>
        <h1>{t(capabilities[capability].label)}</h1>
        <p class="page-description">{t(detail)}</p>
      </div></div>
      <section class="panel" data-testid="surface-not-yet" data-surface-status="not-shipped" data-capability={capability}>
        <div class="panel-head"><div>
          <h2 data-testid="surface-not-yet-status">{t('workspace.notYet.status')}</h2>
          <p>{t('workspace.notYet.description')}</p>
        </div></div>
        <div class="callout"><NavIcon id={capability} /><p>{t('workspace.notYet.missingLabel')} {t(detail)}</p></div>
        <div class="empty-state">
          <h3>{t('workspace.notYet.empty.title')}</h3>
          <p>{t('workspace.notYet.empty.description')}</p>
          <Link class="task-link" to="/home" data-testid="back-to-workspace">{t('workspace.notYet.back')}</Link>
        </div>
      </section>
    </div>
  );
}

export function ResourcesPage(): JSXValue { return <SurfaceNotYet capability="resources" />; }
export function ReportsPage(): JSXValue { return <SurfaceNotYet capability="reports" />; }
