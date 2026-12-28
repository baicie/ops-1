import { createEffect, createMemo, createSignal, For, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { Link, useLocation, useParams, useRouter } from '@zeus-js/router';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { CLUSTERS, clusterPath, type ClusterList, type ClusterView } from '../../../src/clusters/model';
import { useSession } from '../context';
import { t } from '../i18n';
import { createClusterResource, type ClusterScreen } from '../resources/clusters';
import { Button } from '../ui/button';
import { STACK_BODY, STACK_HEAD, STACK_ROW, STACK_TABLE } from '../ui/table';
import { Cell, ClusterLink, columns, control, Coverage, numeric, Outcome, relative, tableStyles, timeText } from './clusters/display';
import { Detail } from './clusters/detail';

function Failure(props: { view: ClusterScreen }): JSXValue {
  const error = createMemo(() => {
    const failure = props.view.error;
    const api = failure?.kind === 'http' ? failure : undefined;
    const unavailable = api && ['OBSERVATION_DISABLED', 'BUSINESS_ROUTE_NOT_BUILT', 'OBSERVATION_UNAVAILABLE'].includes(api.code);
    const denied = api && !unavailable && [401, 403, 404].includes(api.status);
    const message: MessageKey = unavailable ? 'clusters.unavailable'
      : denied ? api.status === 404 ? 'clusters.missing' : 'clusters.denied'
      : failure?.kind === 'timeout' ? 'clusters.timeout' : failure?.kind === 'offline' ? 'clusters.offline' : 'clusters.failed';
    return { denied, message, id: api?.requestId };
  });
  return (
    <div role="alert" class="panel flex flex-wrap items-center gap-3 p-4 [overflow-wrap:anywhere]"
      data-testid={error().denied ? 'clusters-forbidden' : props.view.stale ? 'clusters-stale' : 'clusters-error'}>
      {props.view.stale ? <strong>{t('clusters.stale')}</strong> : null}
      {props.view.error ? <span>{t(error().message)}</span> : null}
      {props.view.retry ? <span data-testid="clusters-retry">{t('clusters.retry', { seconds: numeric(props.view.retry) })}</span> : null}
      {error().id ? <span>{t('clusters.request', { id: error().id! })}</span> : null}
    </div>
  );
}

function Workspace(props: { members: ClusterView['members']; current: string | null }): JSXValue {
  const router = useRouter();
  const [open, setOpen] = createSignal(false);
  let trigger: HTMLElement | null = null;
  let root: HTMLElement | null = null;
  const items = () => [...root!.querySelectorAll<HTMLElement>('[role=option]')];
  const activate = (index: number) => {
    setOpen(true);
    queueMicrotask(() => { if (root?.isConnected && open()) items()[index]?.focus(); });
  };
  const current = () => props.members.findIndex(m => m.workspaceId === props.current);
  const leave = (event: FocusEvent) => { if (!root?.contains(event.relatedTarget as Node | null)) setOpen(false); };
  const bind = (node: HTMLElement | null) => {
    root?.removeEventListener('focusout', leave);
    root = node;
    root?.addEventListener('focusout', leave);
  };
  const choose = (id: string) => {
    setOpen(false);
    trigger?.focus();
    if (id !== props.current) void router.navigate(relative(clusterPath(id)));
  };
  const key = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && open()) {
      event.preventDefault();
      setOpen(false);
      trigger?.focus();
    } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const row = items().indexOf(document.activeElement as HTMLElement);
      const length = props.members.length;
      activate(event.key === 'Home' ? 0 : event.key === 'End' ? length - 1
        : row < 0 ? Math.max(0, current()) : (row + (event.key === 'ArrowDown' ? 1 : -1) + length) % length);
    }
  };
  return (
    <div class="relative min-w-0" ref={bind} onKeyDown={key}>
      <button class={control + ' w-36 max-w-full'} type="button"
        data-testid="clusters-workspace" aria-haspopup="listbox" aria-expanded={open() ? 'true' : 'false'}
        ref={(node: HTMLElement | null) => { trigger = node; }}
        onClick={() => open() ? setOpen(false) : activate(Math.max(0, current()))}>
        <span class="sr-only">{t('clusters.workspace')} </span>
        <span class="truncate">{props.members[current()]?.name ?? t('clusters.choose')}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {open() ? (
        <div role="listbox" aria-label={t('clusters.workspace')} class="panel absolute left-0 z-20 mt-1 grid max-h-64 w-full gap-1 overflow-auto bg-background p-1 shadow-md">
          <For each={props.members} by={member => member.workspaceId}>{member => (
            <button type="button" role="option" tabindex={-1} class="rounded-control border-0 bg-card p-2 text-left whitespace-normal [overflow-wrap:anywhere] hover:bg-muted focus:bg-muted"
              aria-selected={member.workspaceId === props.current ? 'true' : 'false'} onClick={() => choose(member.workspaceId)}>{member.name}</button>
          )}</For>
        </div>
      ) : null}
    </div>
  );
}

function Empty(props: { id: string; title: MessageKey; description: MessageKey }): JSXValue {
  return (
    <div class="panel grid gap-2 p-6 text-center" data-testid={props.id}>
      <h2 class="font-semibold">{t(props.title)}</h2>
      <p class="text-sm text-muted-foreground">{t(props.description)}</p>
    </div>
  );
}

function ClusterRows(props: { list: ClusterList; stale: boolean }): JSXValue {
  return (
    <div class="panel overflow-x-auto" data-testid="clusters-list">
      <table class={tableStyles + STACK_TABLE} aria-label={t('clusters.title')}>
        <thead class={STACK_HEAD}>
          <tr>
            <th>{t('clusters.name')}</th><th>{t('clusters.status')}</th><th>{t('clusters.coverage')}</th>
            {columns.map(column => <th class="!text-right">{t(column.label)}</th>)}
          </tr>
        </thead>
        <tbody class={STACK_BODY}>
          <For each={props.list.items} by={row => row.clusterId}>{row => (
            <tr class={STACK_ROW} data-cluster-id={row.clusterId}>
              <td>
                <Link to={relative(clusterPath(props.list.workspaceId, row.clusterId))} class="font-semibold text-primary [overflow-wrap:anywhere]" data-testid="cluster-link">{row.name}</Link>
              </td>
              <Cell label="clusters.status"><Outcome state={row.state} stale={props.stale} /></Cell>
              <Cell label="clusters.coverage"><Coverage counts={row.counts} /></Cell>
              {columns.map(column => (
                <Cell label={column.label} end={true}>
                  <span class={!props.stale && column.field === 'unhealthy' && row.counts[column.field] ? 'font-semibold text-destructive' : ''}>{numeric(row.counts[column.field])}</span>
                </Cell>
              ))}
            </tr>
          )}</For>
        </tbody>
      </table>
    </div>
  );
}

export function ClustersPage(): JSXValue {
  const router = useRouter();
  const location = useLocation();
  const params = useParams();
  const cluster = createMemo(() => params().clusterId);
  const workspace = createMemo(() => {
    const query = new URLSearchParams(location().search);
    return query.getAll('workspaceId').length > 1 ? '' : query.get('workspaceId');
  });
  const resource = createClusterResource(useSession(), workspace, cluster);
  const view = resource.state;
  const members = createMemo(() => view().data?.members);
  const snapshot = createMemo(() => view().data?.snapshot);
  const detail = createMemo(() => {
    const value = snapshot();
    return value && 'cluster' in value ? value : null;
  });
  const list = createMemo(() => {
    const value = snapshot();
    return value && 'items' in value ? value : null;
  });
  const auto = createMemo(() => workspace() === null && members()?.length === 1 ? members()![0].workspaceId : null);
  createEffect(() => {
    const id = auto();
    if (!id) return;
    let live = true;
    onCleanup(() => { live = false; });
    queueMicrotask(() => {
      if (!live) return;
      const next = new URLSearchParams(location().search);
      next.set('workspaceId', id);
      void router.navigate({ pathname: location().pathname, search: '?' + next }, { replace: true });
    });
  });

  const title = () => detail()?.cluster.name ?? t('clusters.title');
  const original = document.title;
  createEffect(() => { document.title = title() + ' · OpsWeave'; });
  onCleanup(() => { document.title = original; });
  const hasDetail = createMemo(() => !!detail());
  const hasMembers = createMemo(() => !!members()?.length);
  const back = () => cluster() ? relative(snapshot() ? clusterPath(snapshot()!.workspaceId) : CLUSTERS) : '/observability';
  return (
    <div class="page-stack" data-testid="clusters-page">
      <header class="page-header">
        <div class="page-header-copy min-w-0">
          <p class="eyebrow">{t('observability.eyebrow')}</p>
          <h1 class="[overflow-wrap:anywhere]">{title()}</h1>
          <p class="page-description">{snapshot() ? t('clusters.asOf', { time: timeText(snapshot()!.asOf) }) : t('clusters.intro')}</p>
        </div>
        <div class="page-actions">
          <ClusterLink to={back()} back={true} testId="clusters-back" label={t(cluster() ? 'clusters.title' : 'clusters.fleet')} />
          {hasMembers() ? <Workspace members={members()!} current={workspace()} /> : null}
          <Button testId="clusters-refresh" label={t('action.refresh')} variant="secondary" disabled={view().busy} onPress={resource.refresh} />
        </div>
      </header>
      {view().error || view().stale ? <Failure view={view()} /> : null}
      {(!view().data && view().busy) || auto() ? <div class="panel p-4" data-testid="clusters-loading" role="status">{t('clusters.loading')}</div> : null}
      {members() && !auto() && !snapshot() ? (
        <Empty id={hasMembers() ? 'clusters-choose' : 'clusters-no-membership'}
          title={hasMembers() ? 'clusters.choose' : 'clusters.noMembership'}
          description={hasMembers() ? 'clusters.chooseHint' : 'clusters.membershipHint'} />
      ) : null}
      {list() ? list()!.items.length ? <ClusterRows list={list()!} stale={view().stale} />
        : <Empty id="clusters-empty" title="clusters.empty" description="clusters.emptyHint" /> : null}
      {hasDetail() ? <Detail detail={detail()!} stale={view().stale} /> : null}
    </div>
  );
}
