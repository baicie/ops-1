import { createEffect, createMemo, createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { ApiError } from '@opsweave/platform-client/core/transport';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { readHistory, type HistoryHours, type HistoryPage, type HistoryTarget, type Observation } from '../../../../src/clusters/model';
import { useSession } from '../../context';
import { locale, t } from '../../i18n';
import { createReadPort, type ReadFailure, type ReadState } from '../../resources/read-port';

const breaks = {
  GAP: 'clusters.history.gap', BINDING_CHANGED: 'clusters.history.binding', ROUTE_CHANGED: 'clusters.history.route',
} as const;

function failure(error: ReadFailure): MessageKey {
  if (error.kind === 'offline') return 'clusters.offline';
  if (error.kind === 'timeout') return 'clusters.timeout';
  if (error.kind === 'http') {
    if (error.status === 401 || error.status === 403) return 'clusters.denied';
    if (error.status === 404) return 'clusters.missing';
    if (error.status === 429) return 'clusters.history.limited';
    if (error.code === 'HISTORY_CURSOR_INVALID') return 'clusters.history.expired';
  }
  return 'clusters.history.failed';
}

// One request per explicit action. Store only opaque page starts, never old
// observations. The session and the selected target own the read port.
interface Query { hours: HistoryHours; cursors: string[]; asOf?: string }
export function TargetHistory(props: HistoryTarget & {
  reason: (code: Observation['reason']) => string; control: string;
}): JSXValue {
  const session = useSession();
  const [query, setQuery] = createSignal<Query>({ hours: 1, cursors: [] });
  const [result, setResult] = createSignal<ReadState<HistoryPage>>({ phase: 'idle' });
  const [limited, setLimited] = createSignal(false);
  const epoch = createMemo(() => session.state().sessionEpoch);
  const grant = createMemo(() => session.state().grantEpoch);
  const workspace = createMemo(() => props.workspaceId);
  const cluster = createMemo(() => props.clusterId);
  const targetId = createMemo(() => props.targetId);
  const key = createMemo(() => [epoch(), grant(), session.state().user?.id, workspace(), cluster(), targetId()].join('/'));
  const page = createMemo(() => {
    const current = result();
    return current.phase === 'ready' ? current.value : null;
  });
  const error = createMemo(() => {
    const current = result();
    return 'error' in current ? failure(current.error) : null;
  });
  const reset = (hours: HistoryHours) => setQuery({ hours, cursors: [] });
  const format = createMemo(() => new Intl.DateTimeFormat(locale(), {
    timeZone: 'UTC', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }));
  const time = (raw: string) => format().format(new Date(raw));
  createEffect(() => {
    key();
    reset(1);
  });
  createEffect(() => {
    const identity = key();
    const { hours, cursors, asOf } = query();
    const target = { workspaceId: workspace(), clusterId: cluster(), targetId: targetId() };
    let unlock: number | undefined;
    const port = createReadPort<HistoryPage>({
      scope: { sessionEpoch: epoch(), grantEpoch: grant(), resource: 'cluster-history', workspaceId: target.workspaceId, entityId: target.targetId },
      isCurrent: () => key() === identity,
      read: async signal => {
        try {
          const value = await readHistory(target, hours, cursors.at(-1) ?? null, asOf, signal);
          return { kind: 'value', value };
        } catch (e) {
          if (signal.aborted) throw e;
          if (e instanceof ApiError) return { kind: 'http', status: e.status, code: e.code, retryAfterMs: e.retryAfterMs };
          return { kind: e instanceof TypeError ? 'offline' : 'invalid' };
        }
      },
      onUnauthorized: scope => session.onUnauthorized(scope),
      onDenied: () => { void session.reverify(true); },
    });
    const unsubscribe = port.subscribe(state => {
      setResult(state);
      if ('error' in state && state.error.kind === 'http' && state.error.status === 429) {
        setLimited(true);
        unlock = window.setTimeout(() => setLimited(false), Math.min(state.error.retryAfterMs ?? 60000, 2147483647));
      }
    });
    void port.refresh();
    onCleanup(() => {
      unsubscribe();
      port.dispose();
      window.clearTimeout(unlock);
      setLimited(false);
    });
  });
  const move = (older: boolean) => {
    const data = page();
    if (!data) return;
    const cursors = query().cursors;
    if (older && data.nextCursor) setQuery({ hours: data.hours, asOf: data.asOf, cursors: [...cursors, data.nextCursor] });
    // Page one has no cursor. Returning there starts a new server snapshot.
    else if (!older && cursors.length === 1) reset(data.hours);
    else if (!older && cursors.length > 1) setQuery({ hours: data.hours, asOf: data.asOf, cursors: cursors.slice(0, -1) });
  };
  return (
    <section data-testid="target-timeline" aria-label={t('clusters.history.title')} class="grid min-w-0 gap-3 text-sm">
      <div class="flex flex-wrap gap-1">
        {([1, 6, 24] as const).map(h => (
          <button type="button" data-testid={'history-hours-' + h} disabled={limited()}
            class={props.control + ' flex-1 aria-pressed:bg-accent aria-pressed:text-accent-foreground'}
            aria-pressed={query().hours === h ? 'true' : 'false'} onClick={() => reset(h)}>
            {t('observabilityEntity.history.window', { hours: h.toLocaleString(locale()) })}
          </button>
        ))}
        <button type="button" class={props.control} disabled={limited()} data-testid="history-refresh" onClick={() => reset(query().hours)}>
          {t('action.refresh')}
        </button>
      </div>
      {error() ? <p role="alert" data-testid="history-error">{t(error()!)}</p>
        : !page() ? <p role="status">{t('clusters.loading')}</p> : (
          <>
            <p class="text-xs text-muted-foreground tabular-nums">{t('clusters.history.window', { from: time(page()!.from), to: time(page()!.asOf) })}</p>
            {page()!.items.length === 0 ? <p role="status" data-testid="history-empty">{t('clusters.history.empty')}</p> : (
              <ol data-testid="history-list" class="m-0 grid max-h-[42vh] min-w-0 list-none gap-2 overflow-auto p-0" tabindex={0}>
                {page()!.items.map(item => (
                  <li class="grid min-w-0 gap-1 rounded-control bg-muted p-3 [overflow-wrap:anywhere]">
                    <div class="flex flex-wrap items-baseline justify-between gap-1">
                      <strong class={item.observation.reason === 'HTTP_STATUS' ? 'text-destructive' : ''}>
                        {props.reason(item.observation.reason)} {item.observation.httpStatus?.toLocaleString(locale())}
                      </strong>
                      {item.observation.durationMs !== null ? <span class="tabular-nums">{t('clusters.ms', { value: item.observation.durationMs.toLocaleString(locale()) })}</span> : null}
                    </div>
                    <time class="tabular-nums" datetime={item.observation.observedAt} title={item.observation.observedAt}>{t('clusters.received')} {time(item.observation.observedAt)}</time>
                    {item.observation.occurredAt ? <time class="text-xs text-muted-foreground" datetime={item.observation.occurredAt} title={item.observation.occurredAt}>
                      {t('clusters.time')} {time(item.observation.occurredAt)}</time> : null}
                    <span class="text-xs text-muted-foreground">{item.observation.collectorName} · {t('clusters.generation', { generation: item.observation.bindingGeneration.toLocaleString(locale()) })}</span>
                    {item.olderBoundary ? <span class="mt-1 border-0 border-t border-dashed border-border pt-2 font-semibold" data-testid="history-boundary">
                      {t(breaks[item.olderBoundary])}</span> : null}
                  </li>
                ))}
              </ol>
            )}
            {query().cursors.length || page()!.nextCursor ? (
              <div class="flex flex-wrap gap-2">
                <button class={props.control} disabled={!query().cursors.length} type="button" data-testid="history-newer" onClick={() => move(false)}>{query().cursors.length === 1 ? t('clusters.history.latest') : t('clusters.history.newer')}</button>
                <button class={props.control} disabled={!page()!.nextCursor} type="button" data-testid="history-older" onClick={() => move(true)}>{t('clusters.history.older')}</button>
              </div>
            ) : null}
          </>
        )}
    </section>
  );
}
