import { createEffect, createMemo, createSignal, For, type JSXValue } from '@zeus-js/zeus';
import { useRouter } from '@zeus-js/router';
import type { NodeView } from '@opsweave/platform-client/contracts';
import { t } from './messages';
import { useSession } from './session';
import { Button } from './ui/button';
import { Copy, Feedback, Status, bytes } from './nodes/common';
import { NodeDialog, type Intent } from './nodes/dialog';
import { NODES, at, label, nodeList, nodeState, number, percent, ratio, states, type Filter } from './nodes/model';
import { useNodeRead } from './nodes/read';
import { mayWrite } from './nodes/write';
import './nodes.css';
export { NodeDetailPage } from './nodes/detail';

const stateKeys = {
  all: 'nodes.summary.total', ready: 'state.ready', stale: 'state.stale',
  unreachable: 'state.unreachable', revoked: 'state.revoked',
} as const;

function NodeRow(props: {
  node: NodeView; stale: boolean; resources: boolean; count: number; admin: boolean; open: (path: string) => void;
  revoke: (node: NodeView) => void;
}): JSXValue {
  const node = () => props.node;
  const snapshot = () => node().resourceSnapshot;
  const url = () => '/admin/nodes/' + node().id;
  const restricted = () => !props.admin || Boolean(node().revokedAt);
  let menu: HTMLDetailsElement | null = null;
  function onExit(event: FocusEvent) {
    if (menu && event.relatedTarget && !menu.contains(event.relatedTarget as Node)) menu.open = false;
  }
  function hide() {
    if (!menu?.open) return;
    menu.open = false;
    menu.querySelector('summary')?.focus();
  }
  return (
    <tr data-node-state={nodeState(node(), props.stale)} onClick={(event: MouseEvent) => {
      if (!(event.target as Element).closest('a,button,details,summary')) props.open(url());
    }}>
      <td data-identity-key={node().id}>
        <a class="text-link" href={url()}>{node().name}</a>
        <div class="nd-meta"><code title={node().id}>{label(node(), props.count)}</code>
          <span>{node().os}/{node().arch}</span>
          <span>{t('nodes.table.generation', { generation: number(node().generation) })}</span>
        </div>
        <time class="muted" datetime={node().lastSeenAt ?? undefined}>{at(node().lastSeenAt)}</time>
      </td>
      <td data-label={t('table.status')}>
        <a href={url()} data-status-entity={node().id} title={t('nodes.status.openEntity', { name: node().name })}>
          <Status code={node().status} state={nodeState(node(), props.stale)} />
        </a>
      </td>
      <td data-label={t('table.instances')}><strong>{number(node().instancesReady)}/{number(node().instancesTotal)}</strong>
        <span class="muted"> {t('status.ready')}</span></td>
      {props.resources ? (
        <td data-resource="resources" data-label={t('table.resources')}>
          {snapshot() ? (
            <div class="nd-meta">
              <strong data-resource="cpu">{t('table.cpu')} {percent(ratio(snapshot()!.cpuUtilization, 1))}</strong>
              <strong data-resource="memory">{t('table.memory')} {percent(ratio(snapshot()!.memoryUsedBytes, snapshot()!.memoryTotalBytes))}</strong>
              <span data-resource="capacity">{bytes(snapshot()!.memoryUsedBytes)} / {bytes(snapshot()!.memoryTotalBytes)}</span>
              <time data-resource="sampled-at" datetime={snapshot()!.sampledAt}>{at(snapshot()!.sampledAt)}</time>
            </div>
          ) : <span class="muted" data-resource="absent">{t('nodes.resource.missingSnapshot')}</span>}
        </td>
      ) : null}
      <td class="nd-actions">
        <details ref={(element: HTMLDetailsElement | null) => {
          menu?.removeEventListener('focusout', onExit);
          menu = element;
          menu?.addEventListener('focusout', onExit);
        }} onKeyDown={(event: KeyboardEvent) => { if (event.key === 'Escape') hide(); }}>
          <summary data-testid="row-actions" aria-label={t('nodes.action.menu', { name: node().name })}>
            <svg width="18" height="18" viewBox="0 0 18 18" fill="currentColor" aria-hidden="true">
              <circle cx="3" cy="9" r="1.5" /><circle cx="9" cy="9" r="1.5" /><circle cx="15" cy="9" r="1.5" />
            </svg>
          </summary>
          <div class="nd-popover">
            <div data-action="copy-id"><Copy label="nodes.action.copyId" text={node().id} testId="node-copy-id" /></div>
            <a href={url()} data-action="details">{t('nodes.action.open')}</a>
            <a href={url() + '#instances'} data-action="instances">{t('nodes.action.instances')}</a>
            <button type="button" data-action="revoke" disabled={restricted()}
              onClick={() => { hide(); if (!restricted()) props.revoke(node()); }}>{t('action.revoke')}</button>
            {restricted() ? <span class="muted">{t(props.stale ? 'state.stale' : props.admin ? 'nodes.action.alreadyRevoked' : 'nodes.action.adminOnly')}</span> : null}
          </div>
        </details>
      </td>
    </tr>
  );
}

export function NodesPage(): JSXValue {
  const router = useRouter();
  const session = useSession();
  const [writing, setWriting] = createSignal(false);
  const source = useNodeRead(session, () => writing() ? null : NODES, nodeList);
  const [state, setState] = createSignal<Filter>('all');
  const [os, setOs] = createSignal('');
  const [intent, setIntent] = createSignal<Intent | null>(null);
  const epoch = createMemo(() => session.state().epoch);
  const nodes = createMemo(() => source.data() ?? []);
  const available = createMemo(() => nodes().length > 0);
  const systems = createMemo(() => Array.from(new Set(nodes().map(node => node.os).filter(Boolean))).sort());
  const visible = createMemo(() => nodes().filter(node =>
    (state() === 'all' || nodeState(node, source.stale()) === state()) && (!os() || os() === node.os)));
  const samples = createMemo(() => visible().filter(node => node.resourceSnapshot).length);
  const resources = createMemo(() => samples() > visible().length / 2);
  const hasRows = createMemo(() => visible().length > 0);
  const canChange = () => mayWrite(session) && !source.stale() && !source.error() && source.data() !== null;
  const join = () => { if (canChange()) setIntent({ kind: 'join' }); };
  function reset() {
    setOs('');
    setState('all');
  }
  createEffect(() => {
    epoch();
    reset();
    setIntent(null);
  });
  return (
    <section class="page-stack nd-page" data-testid="nodes-page">
      <header class="page-header">
        <h1>{t('page.nodes')}</h1>
        <div class="console-actions">
          <Button label={t('action.refresh')} variant="secondary" testId="nodes-refresh"
            disabled={source.busy()} onPress={source.refresh} />
          <Button label={t('nodes.join.action')} testId="nodes-join" disabled={!canChange()} onPress={join} />
        </div>
      </header>
      {session.state().role !== 'admin' ? <p class="muted">{t('nodes.join.adminRequired')}</p> : null}
      <Feedback source={source} id="nodes" />
      {available() ? (
        <div class="page-stack">
          <section class="stat-block" aria-label={t('nodes.summary.aria')} data-testid="nodes-summary">
            <div class="ow-summary nd-summary">
              {states.map(item => (
                <button type="button" class={state() === item ? 'ow-summary-card is-active' : 'ow-summary-card'}
                  data-filter={item} aria-pressed={state() === item ? 'true' : 'false'}
                  onClick={() => setState(previous => previous === item ? 'all' : item)}>
                  <span class="ow-summary-label">{t(stateKeys[item])}</span>
                  <strong class="ow-summary-value">{number(nodes().filter(node => item === 'all' || nodeState(node, source.stale()) === item).length)}</strong>
                  {item === 'all' ? <span class="ow-summary-definition">{t('nodes.summary.definition')}</span> : null}
                </button>
              ))}
            </div>
          </section>
          <div class="console-actions">
            <label class="nd-meta">{t('nodes.filter.os')}
              <select aria-label={t('nodes.filter.os')} data-testid="nodes-os" value={os()}
                onChange={(event: Event) => setOs((event.currentTarget as HTMLSelectElement).value)}>
                <option value="" selected={!os()}>{t('nodes.filter.os.all')}</option>
                {systems().map(system => <option value={system} selected={os() === system}>{system}</option>)}
              </select>
            </label>
            <span role="status">{t('nodes.count.summary', { filtered: number(visible().length), total: number(nodes().length) })}</span>
            {state() !== 'all' || os() ? <Button label={t('ui.clearFilters')} testId="nodes-clear" variant="ghost" onPress={reset} /> : null}
          </div>
          {hasRows() ? (
            <div class="panel nd-list">
              <p class="panel-pad muted" data-table-note="resources">
                {resources() ? t('nodes.table.note') : samples() === 0 ? t('nodes.resource.none') : null}
                {samples() < visible().length ? t('nodes.resource.coverage', {
                  total: number(visible().length), missing: number(visible().length - samples()),
                }) : null}
              </p>
              <table class="nd-table" aria-label={t('page.nodes')}>
                <thead><tr>
                  <th scope="col">{t('table.node')}</th><th scope="col">{t('table.status')}</th>
                  <th scope="col">{t('table.instances')}</th>
                  {resources() ? <th scope="col">{t('table.resources')}</th> : null}
                  <th scope="col" class="nd-actions" aria-label={t('table.actions')} />
                </tr></thead>
                <tbody>
                  <For each={visible()} by={(node: NodeView) => node.id}>
                    {(node: NodeView) => (
                      <NodeRow node={node} stale={source.stale()} admin={canChange()} resources={resources()} count={visible().length}
                        open={path => void router.navigate(path)} revoke={target => setIntent({ kind: 'revoke', node: target })} />
                    )}
                  </For>
                </tbody>
              </table>
            </div>
          ) : <p class="panel panel-pad" data-empty-state="filtered">{t('state.noData')}</p>}
        </div>
      ) : source.data() ? (
        <div class="panel panel-pad page-stack" data-empty-state="none">
          <h2>{t('nodes.empty.title')}</h2>
          <p>{t('nodes.empty.description')}</p>
          <div><Button label={t('nodes.empty.action')} disabled={!canChange()} testId="node-first" onPress={join} /></div>
        </div>
      ) : null}
      {intent() ? <NodeDialog intent={intent()!} session={session} setWriting={setWriting} close={() => setIntent(null)} /> : null}
    </section>
  );
}
