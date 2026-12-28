import { createEffect, createMemo, createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { Link } from '@zeus-js/router';
import { TargetHistory } from './history';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import type { IndicatorState } from '@opsweave/ui/display-types';
import { coverage, type ClusterState, type Counts, type Observation, type Reason, type Target } from '../../../../src/clusters/model';
import { t, locale } from '../../i18n';
import { Button } from '../../ui/button';
import { StatusChip } from '../../ui/status-chip';
import { STACK_CELL, STACK_LABEL, STACK_VALUE } from '../../ui/table';

export const control = 'inline-flex min-h-control-md items-center justify-center gap-2 rounded-control border border-solid border-border bg-card px-3 text-sm font-medium text-foreground hover:bg-muted';
export const tableStyles = 'ow-table w-full border-collapse text-sm [&_th]:bg-surface-3 [&_th]:px-2 [&_th]:py-2 [&_th]:text-left [&_th]:text-muted-foreground '
  + '[&_tr]:border-0 [&_tr]:border-b [&_tr]:border-solid [&_tr]:border-border [&_tr:last-child]:border-b-0 [&_td]:px-2 [&_td]:align-middle '
  + '[&_tbody_tr:hover]:bg-muted [&_tr[data-state=selected]]:bg-muted [&_td]:[overflow-wrap:anywhere] ';

// The shared model emits absolute links for the clipboard. Zeus owns /app.
export const relative = (url: string) => url.slice('/app'.length);

// Router rc.8 captures `to` and aria-current on mount. Rebuild the link only
// when those values change, not whenever the surrounding snapshot refreshes.
export function ClusterLink(props: { to: string; selected?: boolean; testId: string; label: string; back?: boolean }): JSXValue {
  const href = createMemo(() => props.to);
  const selected = createMemo(() => props.selected);
  const link = () => {
    const to = href();
    const current = selected();
    return <Link to={to} class={props.back ? control : 'font-semibold text-primary [overflow-wrap:anywhere]'}
      aria-current={current === undefined ? undefined : current ? 'true' : 'false'} data-testid={props.testId}>{props.label}</Link>;
  };
  return <span class="contents">{link()}</span>;
}

export function Cell(props: { label: MessageKey; end?: boolean; children?: JSXValue }): JSXValue {
  return (
    <td class={STACK_CELL + ' tabular-nums [overflow-wrap:anywhere]'}>
      <span class={STACK_LABEL}>{t(props.label)}</span>
      <span class={STACK_VALUE + (props.end ? ' justify-end' : '')}>{props.children}</span>
    </td>
  );
}

const labels: Record<ClusterState, [IndicatorState, MessageKey]> = {
  HEALTHY: ['ready', 'clusters.healthy'], UNHEALTHY: ['error', 'clusters.unhealthy'],
  UNKNOWN: ['unknown', 'clusters.unknownCheck'], NO_DATA: ['noData', 'clusters.waitingCheck'],
  DISABLED: ['stopped', 'clusters.stopped'], PARTIAL: ['partial', 'clusters.partial'],
};

const reasons: Record<Reason, MessageKey> = {
  HTTP_OK: 'clusters.healthy', HTTP_STATUS: 'clusters.unhealthy', AWAITING_SAMPLE: 'clusters.waitingCheck',
  TARGET_DISABLED: 'clusters.stopped', COLLECTION_PAUSED: 'clusters.reason.paused',
  POLICY_UNAVAILABLE: 'clusters.reason.policy', COLLECTOR_UNAVAILABLE: 'clusters.reason.collector',
  STALE: 'clusters.reason.stale', CONNECT_ERROR: 'clusters.reason.connect', TLS_ERROR: 'clusters.reason.tls',
  TIMEOUT: 'clusters.reason.timeout', PROTOCOL_ERROR: 'clusters.reason.protocol',
  PROBE_REJECTED: 'clusters.reason.rejected', PROBE_UNAVAILABLE: 'clusters.reason.probe',
  BAD_RESULT: 'clusters.reason.invalid', CLOCK_SKEW: 'clusters.reason.clock', ATTEMPT_EXPIRED: 'clusters.reason.expired',
};

export const columns: { field: keyof Counts; label: MessageKey }[] = [
  { field: 'healthy', label: 'clusters.passing' }, { field: 'unhealthy', label: 'clusters.failing' }, { field: 'unknown', label: 'clusters.unknown' },
  { field: 'noData', label: 'clusters.waiting' }, { field: 'disabled', label: 'clusters.disabled' },
];

export function Outcome(props: { state: ClusterState; stale: boolean; reason?: Reason }): JSXValue {
  return <StatusChip state={props.stale ? 'stale' : labels[props.state][0]}
    label={t(props.stale ? 'clusters.snapshotOnly' : props.reason ? reasons[props.reason] : labels[props.state][1])} />;
}

export const numeric = (n: number) => n.toLocaleString(locale());
export const missing = () => t('clusters.emptyValue');
export const duration = (n?: number | null) => n == null ? missing() : t('clusters.ms', { value: numeric(n) });
export const timeText = (value: string) => new Intl.DateTimeFormat(locale(), {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
}).format(new Date(value));

export function Coverage(props: { counts: Counts }): JSXValue {
  const label = () => {
    const { measured, enabled } = coverage(props.counts);
    return enabled ? t('clusters.ratio', { measured: numeric(measured), enabled: numeric(enabled) }) : t('clusters.noneEnabled');
  };
  return <span class="whitespace-nowrap tabular-nums" data-testid="cluster-coverage">{label()}</span>;
}

export function measured(target: Target, stale: boolean) {
  return !stale && (target.state === 'HEALTHY' || target.state === 'UNHEALTHY');
}

function Fact(props: { item: Observation; generation: number }): JSXValue {
  const item = () => props.item;
  return (
    <dl class="m-0 grid min-w-0 gap-3 text-sm">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <dt class="text-muted-foreground">{t(reasons[item().reason])}</dt>
        <dd class="m-0 text-xl font-semibold tabular-nums">{item().httpStatus?.toLocaleString(locale()) ?? missing()}</dd>
      </div>
      <div class="flex justify-between gap-2">
        <dt class="text-muted-foreground">{t('clusters.duration')}</dt>
        <dd class="m-0 tabular-nums">{duration(item().durationMs)}</dd>
      </div>
      <div class="flex justify-between gap-2">
        <dt class="text-muted-foreground">{t('clusters.location')}</dt>
        <dd class="m-0 text-right [overflow-wrap:anywhere]">{item().collectorName}</dd>
      </div>
      <div class="flex flex-wrap justify-between gap-2">
        <dt class="text-muted-foreground">{t('clusters.generation', { generation: numeric(item().bindingGeneration) })}</dt>
        {item().bindingGeneration !== props.generation ?
          <dd class="m-0 text-warning" data-testid="target-previous">{t('clusters.previous')}</dd> : null}
      </div>
      {(['occurredAt', 'observedAt'] as const).map(field => (
        <div>
          <dt class="text-muted-foreground">{t(field === 'occurredAt' ? 'clusters.time' : 'clusters.received')}</dt>
          <dd class="m-0 mt-1 font-mono [overflow-wrap:anywhere]">
            {item()[field] ? <time datetime={item()[field]!}>{item()[field]}</time> : missing()}
          </dd>
        </div>
      ))}
    </dl>
  );
}

interface PanelProps {
  target: Target; path: string; stale: boolean; close(): void;
  preview: boolean; workspaceId: string; clusterId: string;
}

function PanelBody(props: PanelProps): JSXValue {
  const target = () => props.target;
  const current = () => measured(target(), props.stale);
  const [history, setHistory] = createSignal(false);
  const available = createMemo(() => props.preview && !props.stale);
  createEffect(() => { if (!available()) setHistory(false); });
  const [result, setResult] = createSignal<MessageKey | null>(null);
  let intent = 0;
  let close: HTMLButtonElement | null = null;
  const targetId = createMemo(() => target().targetId);
  createEffect(() => {
    const id = targetId();
    setHistory(false);
    setResult(null);
    queueMicrotask(() => { if (close?.isConnected && target().targetId === id) close.focus({ preventScroll: true }); });
    onCleanup(() => { intent++; });
  });
  const copy = async () => {
    const token = ++intent;
    try {
      await navigator.clipboard.writeText(new URL(props.path, window.location.origin).href);
      if (token === intent) setResult('clusters.copied');
    } catch {
      if (token === intent) setResult('clusters.copyError');
    }
  };
  return (
    <div class="flex max-h-full min-w-0 flex-col gap-4">
      <div class="flex items-center justify-between gap-3">
        <h2 id="cluster-fact-heading" class="text-lg font-semibold [overflow-wrap:anywhere]">{target().name}</h2>
        <button type="button" class={control + ' shrink-0'} ref={(node: HTMLElement | null) => { close = node as HTMLButtonElement | null; }}
          onClick={props.close}>{t('action.close')}</button>
      </div>
      {available() ? (
        <button type="button" class={control + ' w-full'} aria-expanded={history() ? 'true' : 'false'}
          data-testid={history() ? 'history-back' : 'history-open'} onClick={() => setHistory(!history())}>
          {t(history() ? 'clusters.history.back' : 'clusters.history.open')}
        </button>
      ) : null}
      {available() && history() ? (
        <TargetHistory workspaceId={props.workspaceId} clusterId={props.clusterId} targetId={targetId()}
          reason={code => t(reasons[code])} control={control} />
      ) : (
        <div class="grid min-w-0 gap-4 overflow-auto" data-testid="cluster-target-facts">
          <div><Outcome state={target().state} reason={target().reason} stale={props.stale} /></div>
          <div>
            <h3 class="mb-3 text-base font-semibold">{t(current() ? 'clusters.current' : 'clusters.lastAttempt')}</h3>
            {target().lastAttempt ? <Fact item={target().lastAttempt!} generation={target().bindingGeneration} />
              : <p class="text-muted-foreground">{t('clusters.noAttempt')}</p>}
          </div>
          {!current() ? (
            <section class="rounded-control bg-muted p-3" data-testid="target-history">
              <h3 class="mb-3 text-base font-semibold">{t('clusters.lastHttp')}</h3>
              {target().lastHttp ? <Fact item={target().lastHttp!} generation={target().bindingGeneration} />
                : <p class="text-muted-foreground">{t('clusters.noPrior')}</p>}
            </section>
          ) : null}
        </div>
      )}
      <div class="grid gap-2">
        <Button onPress={copy} testId="target-copy" label={t('clusters.copy')} />
        {result() ? <p role="status" class="text-sm">{t(result()!)}</p> : null}
      </div>
    </div>
  );
}

export function TargetPanel(props: PanelProps): JSXValue {
  const media = window.matchMedia?.('(max-width: 1279px)');
  const [compact, setCompact] = createSignal(media?.matches ?? false);
  const resize = () => setCompact(media.matches);
  media?.addEventListener('change', resize);
  onCleanup(() => media?.removeEventListener('change', resize));
  const escape = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      props.close();
    }
  };
  return (
    <div onKeyDown={escape} class="shrink-0">
      {compact() ? (
        <dialog role="dialog" aria-labelledby="cluster-fact-heading" class="panel fixed inset-y-0 right-0 m-0 ml-auto h-full max-h-full w-full max-w-full p-4 text-foreground sm:w-96"
          ref={(node: HTMLElement | null) => {
            const dialog = node as HTMLDialogElement | null;
            queueMicrotask(() => { if (dialog?.isConnected && !dialog.open) dialog.showModal(); });
          }}
          onCancel={(event: Event) => { event.preventDefault(); props.close(); }}>
          <PanelBody preview={props.preview} workspaceId={props.workspaceId} clusterId={props.clusterId} target={props.target} stale={props.stale} path={props.path} close={props.close} />
        </dialog>
      ) : (
        <aside class={props.preview ? 'panel w-96 max-h-[80vh] p-4' : 'panel w-80 p-4'} aria-labelledby="cluster-fact-heading">
          <PanelBody preview={props.preview} workspaceId={props.workspaceId} clusterId={props.clusterId} target={props.target} stale={props.stale} path={props.path} close={props.close} />
        </aside>
      )}
    </div>
  );
}
