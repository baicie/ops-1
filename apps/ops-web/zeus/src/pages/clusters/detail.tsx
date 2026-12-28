import { createEffect, createMemo, createSignal, For, type JSXValue } from '@zeus-js/zeus';
import { useLocation, useRouter } from '@zeus-js/router';
import { clusterPath, orderTargets, type ClusterDetail, type Target } from '../../../../src/clusters/model';
import { locale, t } from '../../i18n';
import { Button } from '../../ui/button';
import { STACK_BODY, STACK_HEAD, STACK_ROW, STACK_TABLE } from '../../ui/table';
import { Cell, ClusterLink, columns, control, Coverage, duration, measured, missing, numeric, Outcome, relative, tableStyles, TargetPanel, timeText } from './display';

function HttpAlerts(props: { targets: Target[]; stale: boolean }): JSXValue {
  // Authoritative lastHttp survives a failed attempt. Never retain a second
  // history in the browser or treat a previous binding as a current alarm.
  const alerts = createMemo(() => props.targets.flatMap(target => {
    const sample = target.lastHttp;
    if (target.state === 'DISABLED' || sample?.bindingGeneration !== target.bindingGeneration
      || sample.reason !== 'HTTP_STATUS' || sample.httpStatus === null || !sample.occurredAt) return [];
    return [{
      id: target.targetId, binding: target.bindingGeneration, name: target.name,
      code: sample.httpStatus, time: sample.occurredAt,
      active: !props.stale && target.state === 'UNHEALTHY' && target.reason === 'HTTP_STATUS',
    }];
  }));
  return (
    <div class="panel grid min-w-0 gap-2 px-4 py-3 empty:hidden">
      <For each={alerts()} by={item => item.id + '/' + item.binding}>{item => (
        <div role="alert" data-testid="cluster-http-alert" data-alert-target-id={item.id}
          data-state={item.active ? 'active' : 'unconfirmed'}
          class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 [overflow-wrap:anywhere]">
          <strong class={item.active ? 'text-destructive' : 'text-foreground'}>
            {t(item.active ? 'clusters.alert.active' : 'clusters.alert.unconfirmed', { name: item.name, code: numeric(item.code) })}
          </strong>
          <time class="text-sm tabular-nums text-muted-foreground" datetime={item.time} title={item.time}>
            {t('clusters.alert.sampled', { time: timeText(item.time) })}
          </time>
        </div>
      )}</For>
    </div>
  );
}

function TargetRow(props: { item: Target; path: string; selected: boolean; stale: boolean }): JSXValue {
  const row = () => props.item;
  const attempt = () => measured(row(), props.stale) ? row().lastAttempt : null;
  const anchor = () => row().state === 'NO_DATA' ? 'target-waiting'
    : row().state === 'DISABLED' ? 'target-disabled' : attempt() ? 'target-health' : 'target-gap';
  return (
    <tr class={STACK_ROW} data-state={props.selected ? 'selected' : undefined} data-target-id={row().targetId}>
      <td>
        <ClusterLink testId="target-link" to={props.path} selected={props.selected} label={row().name} />
      </td>
      <Cell label="clusters.status">
        <span data-testid={anchor()}><Outcome state={row().state} reason={row().reason} stale={props.stale} /></span>
      </Cell>
      <Cell label="clusters.code">
        <span data-testid="target-http" class={attempt()?.reason === 'HTTP_STATUS' ? 'font-semibold text-destructive' : ''}>
          {attempt()?.httpStatus?.toLocaleString(locale()) ?? missing()}
        </span>
      </Cell>
      <Cell label="clusters.duration">{duration(attempt()?.durationMs)}</Cell>
      <Cell label="clusters.time">
        {attempt()?.occurredAt ? <time datetime={attempt()!.occurredAt!}>{timeText(attempt()!.occurredAt!)}</time> : missing()}
      </Cell>
      <Cell label="clusters.location">{row().collectorName}</Cell>
    </tr>
  );
}

export function Detail(props: { detail: ClusterDetail; stale: boolean }): JSXValue {
  const location = useLocation();
  const router = useRouter();
  const query = createMemo(() => new URLSearchParams(location().search));
  const attention = createMemo(() => query().get('attention') === '1');
  const selected = createMemo(() => {
    const ids = query().getAll('targetId');
    return ids.length === 1 ? props.detail.targets.find(row => row.targetId === ids[0]) : undefined;
  });
  const selectedId = createMemo(() => selected()?.targetId);
  const update = (key: string, value?: string) => {
    const next = new URLSearchParams(query());
    if (value) next.set(key, value);
    else next.delete(key);
    void router.navigate({ pathname: location().pathname, search: '?' + next }, { replace: true });
  };
  const close = () => update('targetId');
  const cluster = () => props.detail.cluster;
  const path = (id: string) => clusterPath(props.detail.workspaceId, cluster().clusterId, id);

  // Keep the row under the keyboard stable as a new snapshot changes priority.
  const [pinned, pin] = createSignal<string[]>([]);
  const rows = createMemo(() => {
    const items = orderTargets(props.detail.targets, locale())
      .filter(row => !attention() || row.state === 'UNKNOWN' || row.state === 'UNHEALTHY');
    const rank = new Map(pinned().map((id, index) => [id, index]));
    return rank.size ? items.sort((a, b) => (rank.get(a.targetId) ?? rank.size) - (rank.get(b.targetId) ?? rank.size)) : items;
  });
  const hasRows = createMemo(() => rows().length > 0);
  let table: HTMLElement | null = null;
  const enter = (event: FocusEvent) => { if (!table?.contains(event.relatedTarget as Node | null)) pin(rows().map(row => row.targetId)); };
  const leave = (event: FocusEvent) => { if (!table?.contains(event.relatedTarget as Node | null)) pin([]); };
  const bind = (node: HTMLElement | null) => {
    table?.removeEventListener('focusin', enter);
    table?.removeEventListener('focusout', leave);
    table = node;
    table?.addEventListener('focusin', enter);
    table?.addEventListener('focusout', leave);
  };
  let previous: string | undefined;
  createEffect(() => {
    const id = selectedId();
    const origin = previous;
    previous = id;
    if (origin && !query().has('targetId')) {
      queueMicrotask(() => {
        // origin came from the validated snapshot, never a raw query string.
        if (table?.isConnected && !selectedId()) table.querySelector<HTMLElement>('[data-target-id="' + origin + '"] a')?.focus({ preventScroll: true });
      });
    }
  });

  return (
    <>
      <section class="panel flex flex-wrap items-center justify-between gap-4 p-4" aria-live="polite">
        <Outcome state={cluster().state} stale={props.stale} />
        <div class="flex min-w-0 flex-1 flex-wrap items-center justify-around gap-4 max-md:grid max-md:basis-full max-md:grid-cols-3">
          <div>
            <div class="mb-1 text-sm text-muted-foreground">{t('clusters.coverage')}</div>
            <strong class="text-xl"><Coverage counts={cluster().counts} /></strong>
          </div>
          {columns.map(column => (
            <div>
              <div class="mb-1 text-sm text-muted-foreground">{t(column.label)}</div>
              <strong class={(!props.stale && column.field === 'unhealthy' && cluster().counts[column.field] ? 'text-destructive ' : '') + 'text-xl tabular-nums'}>
                {numeric(cluster().counts[column.field])}
              </strong>
            </div>
          ))}
        </div>
      </section>
      <HttpAlerts targets={props.detail.targets} stale={props.stale} />
      {query().has('targetId') && !selectedId() ? (
        <div class="panel flex items-center justify-between gap-2 p-4" role="alert" data-testid="target-missing">
          <span>{t('clusters.missingTarget')}</span>
          <Button variant="ghost" size="sm" label={t('action.close')} onPress={close} />
        </div>
      ) : null}
      <div class="flex min-w-0 items-start gap-4">
        <section class="panel min-w-0 flex-1 overflow-x-auto" data-testid="cluster-detail">
          <div class="flex flex-wrap items-center justify-between gap-2 p-3">
            <h2 class="text-lg font-semibold">{t('clusters.targets')}</h2>
            <button type="button" data-testid="clusters-attention" class={control + ' aria-pressed:bg-accent aria-pressed:text-accent-foreground'}
              aria-pressed={attention() ? 'true' : 'false'} onClick={() => update('attention', attention() ? undefined : '1')}>{t('clusters.attention')}</button>
          </div>
          {!hasRows() ? (
            <div class="grid justify-items-center gap-3 p-4" data-testid="clusters-no-match">
              <p>{t('clusters.noMatch')}</p>
              <Button variant="secondary" label={t('clusters.clear')} onPress={() => update('attention')} />
            </div>
          ) : (
            <table class={tableStyles + STACK_TABLE} aria-label={t('clusters.targets')} ref={bind}>
              <thead class={STACK_HEAD}>
                <tr>
                  <th>{t('clusters.target')}</th><th>{t('clusters.status')}</th><th>{t('clusters.code')}</th>
                  <th>{t('clusters.duration')}</th><th>{t('clusters.time')}</th><th>{t('clusters.location')}</th>
                </tr>
              </thead>
              <tbody class={STACK_BODY}>
                <For each={rows()} by={row => row.targetId}>{row => (
                  <TargetRow item={row} selected={row.targetId === selectedId()} stale={props.stale}
                    path={relative(path(row.targetId)) + (attention() ? '&attention=1' : '')} />
                )}</For>
              </tbody>
            </table>
          )}
        </section>
        {selectedId() ? <TargetPanel workspaceId={props.detail.workspaceId} clusterId={cluster().clusterId}
          preview={props.detail.historyEnabled === true} target={selected()!} path={path(selectedId()!)} stale={props.stale} close={close} /> : null}
      </div>
    </>
  );
}
