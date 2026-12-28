import { createEffect, createMemo, createSignal, For, type JSXValue } from '@zeus-js/zeus';
import { useRouter } from '@zeus-js/router';
import type { PluginDetail, PluginSummary } from '@opsweave/platform-client/contracts';
import { shortDigest } from '@opsweave/platform-client/format';
import { filterPlugins, isAbnormal, matchesQuickFilter, type QuickFilter } from '../../src/plugins-filter';
import { t } from './messages';
import { useSession } from './session';
import { Button } from './ui/button';
import { Copy, Feedback, Status } from './nodes/common';
import { at, number } from './nodes/model';
import { useNodeRead } from './nodes/read';
import { PLUGINS, readyTarget, summaries } from './plugins/model';
import { Installation } from './plugins/installation';
import { useFacts } from './plugins/facts';
import { allowed, eligible, type Intent } from './plugins/write';
import { actionLabels, PluginDialog } from './plugins/dialog';
import './nodes.css';
import './plugins.css';
export { PluginDetailPage } from './plugins/detail';

const cards = ['installed', 'upgradeable', 'abnormal'] as const;
const labels = { installed: 'plugins.summary.installed', upgradeable: 'plugins.summary.upgradeable', abnormal: 'plugins.summary.abnormal' } as const;
const hints = {
  installed: 'plugins.summary.installed.definition', upgradeable: 'plugins.summary.upgradeable.definition',
  abnormal: 'plugins.summary.abnormal.definition',
} as const;
const filters = ['ALL', 'INSTALLED', 'STAGED', 'DISABLED', 'AVAILABLE'] as const;
const verbs = ['disable', 'enable', 'rollback', 'uninstall'] as const;
const filterLabels = {
  ALL: 'common.all', INSTALLED: 'status.installed', STAGED: 'status.staged',
  DISABLED: 'status.disabled', AVAILABLE: 'status.available',
} as const;

function Row(props: {
  item: PluginSummary; facts?: PluginDetail; known: boolean; checked: boolean; manage: boolean; fresh: boolean; admin: boolean;
  toggle: (id: string) => void; open: (path: string) => void; confirm: (intent: Intent) => void;
}): JSXValue {
  const row = () => props.item;
  const url = () => row().isSystem ? '/admin/ops-center' : '/admin/plugins/' + row().id;
  const deployment = () => props.facts?.deployments[0];
  const digest = () => props.facts?.packageVersions[0]?.bundleDigest;
  const rollback = () => props.facts?.deployments.find(d => readyTarget(props.facts!, d.version))?.version;
  const target = () => props.facts ?? row();
  const reason = (action: typeof verbs[number]) => {
    if (!props.fresh) return t('state.stale');
    if (row().isSystem) return t('plugins.verb.system');
    if (action === 'uninstall' && !props.admin) return t('plugins.verb.adminOnly');
    if (eligible(target(), action, rollback())) return '';
    if (action === 'rollback') return t(props.facts ? 'plugins.verb.noRollbackTarget' : 'plugins.verb.noDetail');
    if (action === 'enable') return t('plugins.verb.notDisabled');
    if (action === 'uninstall') return t('status.uninstalled');
    return t(row().state === 'DISABLED' ? 'plugins.verb.alreadyDisabled' : 'plugins.verb.notActivated');
  };
  let menu: HTMLDetailsElement | null = null;
  function hide() {
    if (menu?.open) {
      menu.open = false;
      menu.querySelector('summary')?.focus();
    }
  }
  function onExit(event: FocusEvent) {
    if (menu && event.relatedTarget && !menu.contains(event.relatedTarget as Node)) menu.open = false;
  }
  return (
    <tr data-plugin={row().id} data-abnormal={isAbnormal(row()) ? 'true' : undefined}
      onClick={(e: MouseEvent) => {
        if (!(e.target as Element).closest('a,button,details,input,summary')) props.open(url());
      }}>
      {props.manage ? <td class="pg-check">{!row().isSystem ? (
        <input type="checkbox" checked={props.checked} disabled={!props.fresh} data-testid={'plugins-select-' + row().id}
          aria-label={t('plugins.batch.select', { name: row().name })} onChange={() => props.toggle(row().id)} />
      ) : null}</td> : null}
      <td data-identity-key={row().id}>
        <a class="text-link" href={url()}>{row().name}</a>
        <div><code>{row().id}</code></div>
        <div class="muted">{row().isSystem ? t('common.tag.system') : row().publisher || t('pluginDetail.unknownPublisher')}</div>
        <a href={url()} data-status-entity={row().id} title={t('plugins.status.openEntity', { name: row().name })}>
          <Installation state={row().state} />
        </a>
      </td>
      <td data-label={t('table.version')}>
        <strong>{row().activeVersion ?? t('plugins.table.notActivated')}</strong>
        {matchesQuickFilter(row(), 'upgradeable') ? <div>{t('plugins.upgrade.available', { version: row().latestVersion! })}</div>
          : !row().activeVersion ? <div>{row().latestVersion ?? t('state.noData')}</div> : null}
        {props.facts?.activeRevision ? <div class="muted">{t('plugins.table.generation', {
          generation: number(props.facts!.activeRevision!.generation),
        })}</div> : null}
      </td>
      <td data-label={t('table.deployment')}>{deployment() ? (
        <a href={url() + '?tab=deployments'} data-status-entity={row().id}>
          <Status code={deployment()!.status} /><div class="muted"><time datetime={deployment()!.updatedAt}>{at(deployment()!.updatedAt)}</time></div>
        </a>) : <span class="muted">{t(props.facts || row().isSystem ? 'common.none' : 'state.noData')}</span>}
      </td>
      {props.known ? <td data-label={t('table.readyReplicas')}>
        {row().totalInstances ? number(row().readyInstances) + '/' + number(row().totalInstances) : t('plugins.replicas.none')}
      </td> : null}
      {props.known ? <td data-label={t('table.digest')}>
        <code title={digest()}>{digest() ? shortDigest(digest(), 12) : t('state.noData')}</code>
        <div>{row().isSystem ? t('common.tag.system') : <Status code={row().signatureState ?? ''} />}</div>
      </td> : null}
      <td class="nd-actions">
        <details ref={(el: HTMLDetailsElement | null) => {
          menu?.removeEventListener('focusout', onExit);
          menu = el;
          menu?.addEventListener('focusout', onExit);
        }} onKeyDown={(e: KeyboardEvent) => { if (e.key === 'Escape') hide(); }}>
          <summary data-testid="row-actions" aria-label={t('plugins.action.menu', { name: row().name })}>
            <svg width="18" height="18" viewBox="0 0 18 18" fill="currentColor" aria-hidden="true">
              <circle cx="3" cy="9" r="1.5" /><circle cx="9" cy="9" r="1.5" /><circle cx="15" cy="9" r="1.5" />
            </svg>
          </summary>
          <div class="nd-popover">
            <div data-action="copy-id"><Copy label="plugins.action.copyId" text={row().id} testId={'plugin-copy-id-' + row().id} /></div>
            <a data-action="details" class="text-link" href={url()}>{t('plugins.action.details')}</a>
            {props.manage ? verbs.map(action => (
              <button type="button" data-action={action} disabled={Boolean(reason(action))} title={reason(action)}
                onClick={() => {
                  if (reason(action)) return;
                  hide();
                  props.confirm({ action, targets: [target()], version: action === 'rollback' ? rollback() : undefined, fromList: true });
                }}>{t(actionLabels[action])}</button>
            )) : null}
          </div>
        </details>
      </td>
    </tr>
  );
}

export function PluginsPage(): JSXValue {
  const session = useSession();
  const router = useRouter();
  const [query, setQuery] = createSignal('');
  const [state, setState] = createSignal<string>('ALL');
  const [quick, setQuick] = createSignal<QuickFilter | null>(null);
  const [selected, setSelected] = createSignal<string[]>([]);
  const [intent, setIntent] = createSignal<Intent | null>(null);
  const [writing, setWriting] = createSignal(false);
  const source = useNodeRead(session, () => writing() ? null : PLUGINS, summaries, 8_000);
  const facts = useFacts(session, source.data);
  const rows = createMemo(() => source.data() ?? []);
  const visible = createMemo(() => filterPlugins(rows(), { query: query(), state: state(), quickFilter: quick() }));
  const systems = createMemo(() => rows().filter(p => p.isSystem).length);
  const available = createMemo(() => rows().length > 0);
  const known = createMemo(() => visible().some(row => facts(row.id)));
  const hasRows = createMemo(() => visible().length > 0);
  const selectable = createMemo(() => visible().filter(row => !row.isSystem).map(row => row.id));
  const chosen = createMemo(() => rows().filter(row => !row.isSystem && selected().includes(row.id)));
  const all = () => selectable().length > 0 && selectable().every(id => selected().includes(id));
  const fresh = () => allowed(session) && source.data() !== null && !source.error() && !source.stale();
  const confirm = (value: Intent) => { if (fresh() && !intent() && allowed(session, value.action)) setIntent(value); };
  const epoch = createMemo(() => session.state().epoch);
  const toggle = (id: string) => setSelected(old => old.includes(id) ? old.filter(v => v !== id) : [...old, id]);
  let search: HTMLInputElement | null = null;
  function reset() {
    setQuery('');
    if (search) search.value = '';
    setState('ALL');
    setQuick(null);
  }
  createEffect(() => {
    epoch();
    reset();
    setIntent(null);
  });
  createEffect(() => {
    const ids = selectable();
    setSelected(old => old.filter(id => ids.includes(id)));
  });
  return (
    <section class="page-stack nd-page pg-page" data-testid="plugins-page">
      <header class="page-header">
        <h1 tabindex={-1}>{t('page.plugins')}</h1>
        <div class="console-actions">
          <Button variant="secondary" label={t('action.refresh')} testId="plugins-refresh"
            disabled={source.busy() || writing()} onPress={source.refresh} />
          {allowed(session) ? <a class="text-link" href="/admin/plugins/install">{t('plugins.action.installPackage')}</a> : null}
        </div>
      </header>
      <Feedback source={source} id="plugins" />
      {available() ? (
        <div class="page-stack">
          <section class="stat-block" aria-label={t('plugins.summary.aria')} data-testid="plugins-summary">
            <div class="ow-summary pg-cards">
              {cards.map(card => (
                <button type="button" class={quick() === card ? 'ow-summary-card is-active' : 'ow-summary-card'}
                  data-summary-key={card} data-summary={t(labels[card])} aria-pressed={quick() === card ? 'true' : 'false'}
                  onClick={() => { const next = quick() === card ? null : card; reset(); setQuick(next); }}>
                  <span class="ow-summary-label">{t(labels[card])}</span>
                  <strong class="ow-summary-value" data-summary-value={card}>{number(rows().filter(row => matchesQuickFilter(row, card)).length)}</strong>
                  <span class="ow-summary-definition">{t(hints[card])}</span>
                </button>
              ))}
            </div>
            {systems() ? <p data-testid="plugins-system-note" class="muted">{t('plugins.summary.systemNote', { count: number(systems()) })}</p> : null}
          </section>
          <div class="console-actions">
            <input type="search" data-testid="plugins-search" placeholder={t('plugins.search.placeholder')}
              aria-label={t('plugins.search.aria')} value={query()} ref={(el: HTMLInputElement | null) => { search = el; }}
              onInput={(e: Event) => setQuery((e.currentTarget as HTMLInputElement).value)} />
            <div class="console-actions" role="group" data-testid="plugins-filter" aria-label={t('plugins.filter.aria')}>
              {filters.map(filter => <button type="button" data-filter={filter} aria-pressed={state() === filter ? 'true' : 'false'}
                onClick={() => { setQuick(null); setState(filter); }}>{t(filterLabels[filter])}</button>)}
            </div>
            <span role="status">{t('plugins.count.summary', { filtered: number(visible().length), total: number(rows().length) })}</span>
          </div>
          {quick() ? (
            <div class="console-actions" data-testid="plugins-quick-filter" data-quick-filter={quick()} role="status">
              {t('plugins.quickFilter.active', { label: t(labels[quick()!]), count: number(visible().length) })}
              <Button variant="ghost" label={t('plugins.quickFilter.clear')} onPress={() => setQuick(null)} />
            </div>
          ) : null}
          {allowed(session) && chosen().length ? (
            <div class="console-actions panel panel-pad" data-testid="plugins-batch" role="region" aria-label={t('plugins.batch.aria')}>
              <strong>{t('plugins.batch.selected', { count: number(chosen().length) })}</strong>
              <Button variant="danger" label={t('action.disable')} testId="plugins-batch-disable"
                disabled={!fresh() || !chosen().every(row => eligible(row, 'disable'))}
                onPress={() => confirm({ action: 'disable', targets: chosen() })} />
              <Button variant="secondary" label={t('action.enable')} testId="plugins-batch-enable"
                disabled={!fresh() || !chosen().every(row => eligible(row, 'enable'))}
                onPress={() => confirm({ action: 'enable', targets: chosen() })} />
              <Button variant="ghost" label={t('plugins.batch.clear')} onPress={() => setSelected([])} />
            </div>
          ) : null}
          {hasRows() ? (
            <div class="page-stack">
              <p class="muted" data-table-note="demoted">{t(known() ? 'plugins.table.note' : 'plugins.table.noteNoFacts')}</p>
              <div class="panel pg-list">
                <table class="nd-table" aria-label={t('page.plugins')}>
                  <thead><tr>
                    {allowed(session) ? <th class="pg-check" scope="col"><input type="checkbox" checked={all()}
                      aria-label={t('plugins.batch.selectAll')} data-testid="plugins-select-all"
                      disabled={!fresh() || !selectable().length} onChange={() => setSelected(all() ? [] : selectable())} /></th> : null}
                    <th scope="col" class="pg-name">{t('table.plugin')}</th><th scope="col">{t('table.version')}</th>
                    <th scope="col">{t('table.deployment')}</th>{known() ? <th scope="col">{t('table.readyReplicas')}</th> : null}
                    {known() ? <th scope="col">{t('table.digest')}</th> : null}<th scope="col" class="nd-actions" aria-label={t('table.actions')} />
                  </tr></thead>
                  <tbody>
                    <For each={visible()} by={(item: PluginSummary) => item.id}>
                      {(item: PluginSummary) => <Row item={item} known={known()} facts={facts(item.id)} checked={selected().includes(item.id)}
                        toggle={toggle} fresh={fresh()} admin={allowed(session, 'uninstall')} manage={allowed(session)}
                        open={path => void router.navigate(path)} confirm={confirm} />}
                    </For>
                  </tbody>
                </table>
              </div>
            </div>
          ) : <div class="panel panel-pad" data-empty-state="filtered">
            <h2>{t('plugins.empty.filtered.title')}</h2><p>{t('plugins.empty.filtered.description')}</p>
            <Button label={t('ui.clearFilters')} onPress={reset} />
          </div>}
        </div>
      ) : source.data() ? <div class="panel panel-pad" data-empty-state="none">
        <h2>{t('plugins.empty.none.title')}</h2><p>{t('plugins.empty.none.description')}</p>
      </div> : null}
      {intent() ? <PluginDialog session={session} intent={intent()!} writing={setWriting} fresh={fresh} close={() => setIntent(null)} /> : null}
    </section>
  );
}
