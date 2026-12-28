import { ExtensionMenu } from '@opsweave/ui/zeus/extension-host';
import { useLocation, useRouter } from '@zeus-js/router';
import type { JSXValue } from '@zeus-js/zeus';
import { t } from '../i18n';

export const capabilities = {
  incidents: { label: 'workspace.nav.incidents', to: '/incidents', detail: 'workspace.capabilities.incidents.shipped' },
  investigations: { label: 'workspace.nav.investigations', to: '/investigations', detail: 'workspace.capabilities.investigations.shipped' },
  observability: { label: 'workspace.nav.observability', to: '/observability', detail: 'workspace.capabilities.observability.shipped' },
  resources: { label: 'workspace.nav.resources', to: '/resources', detail: 'workspace.notYet.resources.missing' },
  sources: { label: 'workspace.nav.sources', to: '/sources', detail: 'workspace.notYet.sources.missing' },
  reports: { label: 'workspace.nav.reports', to: '/reports', detail: 'workspace.notYet.reports.missing' },
} as const;

const groups = [
  { title: 'nav.section.work', items: ['home', 'incidents', 'investigations'] },
  { title: 'nav.section.discover', items: ['observability', 'resources'] },
  { title: 'nav.section.results', items: ['reports'] },
] as const;

const icons = {
  home: 'M3 10 12 3l9 7v11h-6v-7H9v7H3Z',
  incidents: 'M12 3 2 21h20L12 3ZM12 10v4m0 3v.1',
  investigations: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',
  observability: 'M2 12h5l3-9 4 18 3-9h5',
  resources: 'M3 4h18v6H3zm0 10h18v6H3zm4-7h1m-1 10h1',
  reports: 'M5 3h10l4 4v14H5zm4 8h6m-6 5h6',
  sources: 'M4 6q8-6 16 0v12q-8 6-16 0Zm0 0q8 6 16 0M4 12q8 6 16 0',
};

export function NavIcon({ id }: { id: keyof typeof icons }): JSXValue {
  return <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d={icons[id]} /></svg>;
}

function NavItem({ id }: { id: typeof groups[number]['items'][number] }): JSXValue {
  const location = useLocation();
  const to = id === 'home' ? '/home' : capabilities[id].to;
  const key = id === 'home' ? 'workspace.nav.home' : capabilities[id].label;
  const router = useRouter();
  const href = router.createHref(to);
  const active = () => location().pathname === to || location().pathname.startsWith(to + '/');
  function navigate(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.currentTarget as HTMLAnchorElement;
    if ((anchor.target && anchor.target !== '_self') || anchor.hasAttribute('download') || anchor.origin !== window.location.origin) return;
    event.preventDefault();
    void router.navigate(to);
  }
  // The destinations are fixed. Only the active marker and label change.
  return (
    <div>
      <a href={href} data-testid={'nav-' + id} aria-current={active() ? 'page' : undefined} onClick={navigate}>
        <NavIcon id={id} />{t(key)}
      </a>
    </div>
  );
}

export function Navigation(): JSXValue {
  return (
    <nav class="ops-nav" id="workspace-sidebar" aria-label={t('nav.aria.main')} data-testid="workspace-sidebar">
      {groups.map(group => (
        <section>
          <h2>{t(group.title)}</h2>
          {group.items.map(id => <NavItem id={id} />)}
        </section>
      ))}
      <ExtensionMenu />
    </nav>
  );
}
