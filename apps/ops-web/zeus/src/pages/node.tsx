import { createEffect, createMemo, createSignal, onCleanup } from '@zeus-js/zeus';
import type { JSXValue } from '@zeus-js/zeus';
import { Link, useParams } from '@zeus-js/router';
import type { AuditEvent, InstanceView } from '@opsweave/platform-client/contracts';
import { useSession, useSource } from '../context';
import { t } from '../i18n';
import { CopyIdentifier, mayOpenPlatform, triageLabels } from './triage';
import { visible } from '../shell/visibility';
import { Button, ToolbarRefresh } from '../ui/button';
import { StatusChip, ValueToken, indicatorForCode } from '../ui/status-chip';
import {
  STACK_BODY,
  STACK_CELL,
  STACK_HEAD,
  STACK_LABEL,
  STACK_ROW,
  STACK_TABLE,
  STACK_VALUE,
} from '../ui/table';
import { age, failureText, formatBytes, percent, utcTime } from '../ui/format';
import { HistorySeries } from '../ui/series';
import { createReadPort, createRequestLimiter } from '../resources/read-port';
import type { ReadFailure, ReadPortHandle, ReadState } from '../resources/read-port';
import { expectedRunningInstances } from '../resources/observability';
import type { HistoryWindowResult } from '../resources/observability';
import {
  HISTORY_WINDOWS,
  METRIC_LABEL_KEYS,
  buildHistorySeries,
  entityState,
  foldEvents,
  indicatorForEntityState,
  maxGapFor,
  nodeReadings,
  networkReading,
  sampleIsStale,
  stateCanReport,
  type FleetNode,
  type HistoryWindowHours,
  type MetricKey,
  type Reading,
} from '../../../src/observability-model';

export const NODE_POLL_MS = 10_000;
const NODE_RESOURCE = 'observability.node';
const INSTANCES_RESOURCE = 'observability.node.instances';
const HISTORY_RESOURCE = 'observability.node.history';
const AUDIT_RESOURCE = 'audit.node';

function forbiddenFailure(): ReadFailure {
  return { kind: 'http', status: 403, code: 'FORBIDDEN' };
}

function missingFailure(): ReadFailure {
  return { kind: 'http', status: 404, code: 'NOT_FOUND' };
}

function NetworkRates(props: { reading: ReturnType<typeof networkReading> }): JSXValue {
  return (
    <section class="panel flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3"
      data-testid="reading-network" data-reading={props.reading.kind}>
      <strong>{t('observabilityEntity.network.title')}</strong>
      {props.reading.kind === 'reading' ? (
        <>
          <span class="ow-tnum" data-testid="reading-network-rx">
            {t('observabilityEntity.network.receive', { rate: formatBytes(props.reading.rx)! })}
          </span>
          <span class="ow-tnum" data-testid="reading-network-tx">
            {t('observabilityEntity.network.send', { rate: formatBytes(props.reading.tx)! })}
          </span>
        </>
      ) : (
        <ValueToken token={props.reading.kind === 'noData' ? 'NO_DATA' : 'UNKNOWN'}
          detail={t(props.reading.kind === 'noData' ? 'observability.noData.detail' : 'observability.unknown.detail')} />
      )}
    </section>
  );
}

function ReadingTile(props: { metric: MetricKey; reading: Reading; capacity: string }): JSXValue {
  return (
    <article class="ow-metric" data-testid={'reading-' + props.metric} data-reading={props.reading.kind}>
      <span class="ow-metric-label">{t(METRIC_LABEL_KEYS[props.metric])}</span>
      {props.reading.kind === 'reading' ? (
        <span class="ow-metric-value ow-tnum">{percent(props.reading.value)}</span>
      ) : (
        <span class="ow-metric-value ow-metric-value--sm">
          <ValueToken
            token={props.reading.kind === 'noData' ? 'NO_DATA' : 'UNKNOWN'}
            detail={t(props.reading.kind === 'noData' ? 'observability.noData.detail' : 'observability.unknown.detail')}
          />
        </span>
      )}
      <span class="ow-metric-detail">{props.capacity}</span>
    </article>
  );
}

/**
 * `/observability/nodes/:nodeId` — node detail (Z14) and history (Z15).
 *
 * Four independent reads: the node and its instances poll every 10s, the audit
 * trail and the history are one-shot (first read on entry or window change plus
 * the manual refresh). A 403/404 of the main object invalidates the whole detail
 * scope first and cancels the other reads; an audit denial closes only its panel.
 */
export function NodePage(): JSXValue {
  const session = useSession();
  const source = useSource();
  const params = useParams();
  const nodeId = () => params().nodeId ?? '';

  const [nodeState, setNodeState] = createSignal<ReadState<FleetNode>>({ phase: 'idle' });
  const [instancesState, setInstancesState] = createSignal<ReadState<InstanceView[]>>({ phase: 'idle' });
  const [historyState, setHistoryState] = createSignal<ReadState<HistoryWindowResult>>({ phase: 'idle' });
  const [auditState, setAuditState] = createSignal<ReadState<AuditEvent[]>>({ phase: 'idle' });
  const [mainDenied, setMainDenied] = createSignal<'none' | 'denied' | 'missing'>('none');
  const [hours, setHours] = createSignal<HistoryWindowHours>(1);

  const limiter = createRequestLimiter();
  let nodePort: ReadPortHandle<FleetNode> | undefined;
  let instancesPort: ReadPortHandle<InstanceView[]> | undefined;
  let historyPort: ReadPortHandle<HistoryWindowResult> | undefined;
  let auditPort: ReadPortHandle<AuditEvent[]> | undefined;
  let scopeAlive = false;
  let liveScope = '';
  let liveHours: HistoryWindowHours = hours();

  const sessionEpoch = createMemo(() => session.state().sessionEpoch);
  const grantEpoch = createMemo(() => session.state().grantEpoch);
  const currentId = createMemo(() => nodeId());

  let isVisible = visible();
  let wasVisible = isVisible;

  function allPorts(): Array<ReadPortHandle<unknown>> {
    const ports: Array<ReadPortHandle<unknown>> = [];
    if (nodePort) ports.push(nodePort);
    if (instancesPort) ports.push(instancesPort);
    if (historyPort) ports.push(historyPort);
    if (auditPort) ports.push(auditPort);
    return ports;
  }

  function makeHistoryPort(
    id: string,
    epoch: number,
    grant: number,
    windowHours: HistoryWindowHours,
  ): ReadPortHandle<HistoryWindowResult> {
    return createReadPort<HistoryWindowResult>({
      scope: {
        sessionEpoch: epoch,
        grantEpoch: grant,
        resource: HISTORY_RESOURCE,
        entityId: id,
        variant: String(windowHours),
      },
      timeoutMs: 5_000,
      limiter,
      isCurrent: () => scopeAlive
        && session.state().sessionEpoch === epoch
        && session.state().grantEpoch === grant
        && nodeId() === id
        && hours() === windowHours,
      read: (signal) => source.history(id, windowHours, signal),
      onUnauthorized: (failed) => session.onUnauthorized({ sessionEpoch: failed.sessionEpoch }),
      onDenied: () => { void session.reverify(true); },
    });
  }

  createEffect(() => {
    const nowVisible = visible();
    isVisible = nowVisible;
    if (nowVisible === wasVisible) return;
    wasVisible = nowVisible;
    if (!nowVisible) {
      for (const port of allPorts()) port.pause();
      return;
    }
    // Visible again: re-verify the session, then refresh immediately. Deferred to a
    // microtask so this effect never writes (or reads) session state while it is running.
    queueMicrotask(() => {
      void session.reverify(true).then(() => {
        if (visible()) for (const port of allPorts()) port.resume();
      });
    });
  });

  createEffect(() => {
    const id = currentId();
    const epoch = sessionEpoch();
    const grant = grantEpoch();
    const key = [id, epoch, grant].join('|');
    setMainDenied('none');
    setNodeState({ phase: 'idle' });
    setInstancesState({ phase: 'idle' });
    setHistoryState({ phase: 'idle' });
    setAuditState({ phase: 'idle' });
    scopeAlive = false;
    liveScope = key;
    if (!id) return;

    scopeAlive = true;
    let alive = true;
    const current = (): boolean => alive && scopeAlive && liveScope === key
      && session.state().sessionEpoch === epoch
      && session.state().grantEpoch === grant
      && nodeId() === id;

    const invalidate = (kind: 'denied' | 'missing'): void => {
      if (!alive) return;
      alive = false;
      scopeAlive = false;
      nodePort?.dispose();
      instancesPort?.dispose();
      historyPort?.dispose();
      auditPort?.dispose();
      nodePort = undefined;
      instancesPort = undefined;
      historyPort = undefined;
      auditPort = undefined;
      setNodeState(kind === 'denied'
        ? { phase: 'denied', error: forbiddenFailure() }
        : { phase: 'missing', error: missingFailure() });
      setInstancesState({ phase: 'idle' });
      setHistoryState({ phase: 'idle' });
      setAuditState({ phase: 'idle' });
      setMainDenied(kind);
      // An authorization denial is re-checked against the session (not the object).
      if (kind === 'denied') void session.reverify(true);
    };

    const nodeCreated = createReadPort<FleetNode>({
      scope: { sessionEpoch: epoch, grantEpoch: grant, resource: NODE_RESOURCE, entityId: id },
      intervalMs: NODE_POLL_MS,
      timeoutMs: 5_000,
      limiter,
      isCurrent: current,
      read: (signal) => source.node(id, signal),
      onUnauthorized: (failed) => session.onUnauthorized({ sessionEpoch: failed.sessionEpoch }),
      onDenied: () => invalidate('denied'),
      onMissing: () => invalidate('missing'),
    });
    nodePort = nodeCreated;
    nodeCreated.subscribe((next) => {
      if (alive && nodePort === nodeCreated) setNodeState(next);
    });

    const instancesCreated = createReadPort<InstanceView[]>({
      scope: { sessionEpoch: epoch, grantEpoch: grant, resource: INSTANCES_RESOURCE, entityId: id },
      intervalMs: NODE_POLL_MS,
      timeoutMs: 5_000,
      limiter,
      isCurrent: current,
      read: (signal) => source.instances(id, signal),
      onUnauthorized: (failed) => session.onUnauthorized({ sessionEpoch: failed.sessionEpoch }),
      onDenied: () => { void session.reverify(true); },
    });
    instancesPort = instancesCreated;
    instancesCreated.subscribe((next) => {
      if (alive && instancesPort === instancesCreated) setInstancesState(next);
    });

    // The audit trail is one-shot: an event that already happened does not change.
    // Its 403/404 closes only this panel — the node and its instances keep reading.
    const auditCreated = createReadPort<AuditEvent[]>({
      scope: { sessionEpoch: epoch, grantEpoch: grant, resource: AUDIT_RESOURCE, entityId: id },
      timeoutMs: 5_000,
      limiter,
      isCurrent: current,
      read: (signal) => source.audit(id, signal),
      onUnauthorized: (failed) => session.onUnauthorized({ sessionEpoch: failed.sessionEpoch }),
    });
    auditPort = auditCreated;
    auditCreated.subscribe((next) => {
      if (alive && auditPort === auditCreated) setAuditState(next);
    });

    // `liveHours` is a plain variable (updated by the window effect) so this scope
    // effect never tracks the window signal and never rebuilds the 10s reads on a window switch.
    const historyCreated = makeHistoryPort(id, epoch, grant, liveHours);
    historyPort = historyCreated;
    historyCreated.subscribe((next) => {
      if (alive && historyPort === historyCreated) setHistoryState(next);
    });

    onCleanup(() => {
      alive = false;
      if (liveScope === key) scopeAlive = false;
      nodeCreated.dispose();
      instancesCreated.dispose();
      auditCreated.dispose();
      historyPort?.dispose();
      if (nodePort === nodeCreated) nodePort = undefined;
      if (instancesPort === instancesCreated) instancesPort = undefined;
      if (auditPort === auditCreated) auditPort = undefined;
      if (historyPort === historyCreated) historyPort = undefined;
    });

    if (isVisible) {
      void nodeCreated.refresh();
      void instancesCreated.refresh();
      void auditCreated.refresh();
      void historyCreated.refresh();
    }
  });

  // Window switch replaces ONLY the history read; node/instances/audit are untouched.
  createEffect(() => {
    const windowHours = hours();
    const key = [currentId(), sessionEpoch(), grantEpoch()].join('|');
    const previousHours = liveHours;
    liveHours = windowHours;
    if (!scopeAlive || key !== liveScope) return;
    // The scope effect already created the history port for this window on first run.
    if (previousHours === windowHours && historyPort && historyPort.scope.variant === String(windowHours)) return;
    historyPort?.dispose();
    setHistoryState({ phase: 'idle' });
    const id = currentId();
    const epoch = sessionEpoch();
    const grant = grantEpoch();
    const current = makeHistoryPort(id, epoch, grant, windowHours);
    historyPort = current;
    current.subscribe((next) => {
      if (scopeAlive && historyPort === current) setHistoryState(next);
    });
    if (isVisible) void current.refresh();
  });

  function refreshAll(): void {
    void nodePort?.refresh();
    void instancesPort?.refresh();
    void historyPort?.refresh();
    void auditPort?.refresh();
  }

  const nodeValue = createMemo((): FleetNode | null => {
    const state = nodeState();
    return state.phase === 'ready' || state.phase === 'stale' ? state.value : null;
  });
  // Polling updates facts in place. Only mounting or losing the main object
  // should recreate the surrounding panels, including the focused window switch.
  const hasNode = createMemo(() => nodeValue() !== null);
  const entity = createMemo(() => {
    const node = nodeValue();
    return node ? entityState(node) : 'unknown';
  });
  const reportable = () => stateCanReport(entity());
  const readings = createMemo(() => {
    const node = nodeValue();
    return node ? nodeReadings(node) : null;
  });
  const snapshot = () => nodeValue()?.resourceSnapshot ?? null;
  const sampleStale = () => sampleIsStale(snapshot()?.sampledAt);
  const network = createMemo(() => {
    const state = nodeState();
    return state.phase === 'ready' ? networkReading(state.value) : { kind: 'unknown' as const };
  });

  function readingFor(metric: MetricKey): Reading {
    const current = readings();
    if (!current) return { kind: 'unknown' };
    return current[metric];
  }

  function capacityFor(metric: MetricKey): string {
    const node = nodeValue();
    const snap = node?.resourceSnapshot;
    if (!reportable() || !snap) return t('observabilityEntity.reading.noCapacity');
    if (metric === 'memory' && snap.memoryTotalBytes) {
      return (formatBytes(snap.memoryUsedBytes) ?? '') + ' / ' + (formatBytes(snap.memoryTotalBytes) ?? '');
    }
    if (metric === 'filesystem' && snap.filesystemTotalBytes) {
      return (formatBytes(snap.filesystemUsedBytes) ?? '') + ' / ' + (formatBytes(snap.filesystemTotalBytes) ?? '');
    }
    if (metric === 'cpu') {
      const cores = (snap as { cpuCores?: number | null }).cpuCores;
      return typeof cores === 'number' && cores > 0
        ? t('observabilityEntity.reading.cores', { count: cores })
        : t('observabilityEntity.reading.noCapacity');
    }
    return t('observabilityEntity.reading.noCapacity');
  }

  const instancesValue = createMemo((): InstanceView[] | null => {
    const state = instancesState();
    return state.phase === 'ready' || state.phase === 'stale' ? state.value : null;
  });
  const expectedInstances = createMemo((): InstanceView[] | null => {
    const value = instancesValue();
    return value === null ? null : expectedRunningInstances(value);
  });
  const instanceLabels = createMemo(() => triageLabels(expectedInstances() ?? []));
  const expectedReady = () => (expectedInstances() ?? []).filter((instance) => instance.state === 'READY').length;

  // Freshness and the three plots must describe the same response. Build each
  // bounded series once per accepted window, outside the individual JSX bindings.
  const historyValue = createMemo(() => {
    const state = historyState();
    return state.phase === 'ready' || state.phase === 'stale' ? state.value : null;
  });
  const historySummary = createMemo(() => {
    const value = historyValue();
    if (!value) return null;
    const window = { fromMs: value.fromMs, toMs: value.toMs };
    const gap = maxGapFor(value.hours);
    const series = buildHistorySeries(value.samples, window, gap);
    const newest = series.map((entry) => entry.newest?.at ?? null).filter(Boolean).sort().at(-1) ?? null;
    return {
      series, window, newest,
      samples: value.samples.length,
      gaps: Math.max(...series.map((entry) => entry.gaps)),
      truncated: value.truncated,
    };
  });

  const auditRuns = createMemo(() => {
    const state = auditState();
    return state.phase === 'ready' || state.phase === 'stale' ? foldEvents(state.value) : [];
  });

  const nodeFailureText = () => {
    const state = nodeState();
    return state.phase === 'error' || state.phase === 'stale' || state.phase === 'denied' || state.phase === 'missing'
      ? failureText(state.error)
      : '';
  };

  return (
    <div class="page-stack" data-testid="observability-entity">
      <header class="page-header" data-testid="page-header">
        <div class="page-header-copy">
          <p class="eyebrow">{t('observabilityEntity.eyebrow')}</p>
          <h1>{t('page.observabilityNodeDetail')}</h1>
          <p class="page-description">
            {nodeValue()
              ? <><strong>{nodeValue()!.name}</strong> · {t('observabilityEntity.description', { os: nodeValue()!.os ?? '', arch: nodeValue()!.arch ?? '' })}</>
              : t('observabilityEntity.descriptionLoading')}
          </p>
        </div>
        <div class="page-actions">
          <ToolbarRefresh testId="node-refresh" onPress={refreshAll} />
          <Link class="btn-secondary" to="/observability" data-testid="back-to-observability">{t('observabilityEntity.action.back')}</Link>
        </div>
      </header>

      {mainDenied() === 'missing' ? (
        <section role="status" data-testid="node-missing">
          <p><StatusChip state="unknown" /></p>
          <h2>{t('notFound.title')}</h2>
          <p>{nodeFailureText()}</p>
          <p><Link to="/observability">{t('web.notFound.back')}</Link></p>
        </section>
      ) : null}

      {mainDenied() === 'denied' ? (
        <section role="alert" data-testid="node-denied">
          <p><StatusChip state="forbidden" /></p>
          <h2>{t('web.error.forbidden')}</h2>
          <p>{nodeFailureText()}</p>
          <p><Link to="/observability">{t('web.notFound.back')}</Link></p>
        </section>
      ) : null}

      {mainDenied() === 'none' && !nodeValue() && nodeState().phase !== 'error' ? (
        <p role="status" aria-busy="true" data-testid="node-loading">{t('aria.loading')}</p>
      ) : null}

      {mainDenied() === 'none' && !nodeValue() && nodeState().phase === 'error' ? (
        <div role="alert" data-testid="node-load-error">
          <p><StatusChip state="error" /><strong> {t('error.loadTitle')}</strong></p>
          <p>{nodeFailureText()}</p>
          <Button label={t('action.retry')} variant="secondary" size="sm" testId="node-load-retry" onPress={refreshAll} />
        </div>
      ) : null}

      {mainDenied() === 'none' && hasNode() ? (
        <>
          <section class="ow-entity-state" data-entity-state={entity()} data-testid="node-state">
            <StatusChip state={indicatorForEntityState(entity())} />
            <span class="ow-entity-fact">
              {t('observability.table.observedAt', {
                at: nodeValue()!.lastSeenAt ? age(nodeValue()!.lastSeenAt) : t('time.never'),
              })}
            </span>
            <code class="mono break-all">{nodeValue()!.id}</code>
            <CopyIdentifier id={nodeValue()!.id} label="observabilityEntity.copyId" testId="node-copy-id" />
          </section>

          {nodeState().phase === 'stale' ? (
            <p role="status" data-testid="node-stale-note">
              <StatusChip state="stale" /> {t('ui.stale.title')} · {nodeFailureText()} · {t('ui.stale.detail', {
                at: utcTime((nodeState() as { receivedAt: string }).receivedAt),
              })}
            </p>
          ) : null}

          {entity() === 'revoked' ? (
            <p role="status" data-testid="node-notice-revoked">
              <StatusChip state="revoked" /> <strong>{t('observability.notice.revoked.title')}</strong> · {t('observabilityEntity.notice.revoked.detail')}
            </p>
          ) : entity() === 'unknown' ? (
            <p role="status" data-testid="node-notice-unknown">
              <StatusChip state="unknown" /> {t('observability.unknown.detail')}
            </p>
          ) : entity() === 'unreachable' ? (
            <p role="status" data-testid="node-notice-unreachable">
              <StatusChip state="unreachable" /> <strong>{t('observability.notice.unreachable.title')}</strong> · {t('observabilityEntity.notice.unreachable.detail')}
            </p>
          ) : entity() === 'degraded' ? (
            <p role="status" data-testid="observability-entity-degraded">
              <StatusChip state="degraded" /> <strong>{t('observability.notice.degraded.title')}</strong> · {t('observabilityEntity.notice.degraded.detail')}
            </p>
          ) : sampleStale() ? (
            <p role="status" data-testid="node-notice-stale-sample">
              <StatusChip state="stale" /> <strong>{t('observability.notice.staleSamples.title')}</strong> · {t('observabilityEntity.notice.stale.detail', {
                at: snapshot()?.sampledAt ? age(snapshot()!.sampledAt) : '',
              })}
            </p>
          ) : null}

          <section class="metric-grid" aria-label={t('observabilityEntity.current.title')} data-region="current">
            {(['cpu', 'memory', 'filesystem'] as const).map((metric) => (
              <ReadingTile metric={metric} reading={readingFor(metric)} capacity={capacityFor(metric)} />
            ))}
            <article class="ow-metric" data-testid="reading-instances">
              <span class="ow-metric-label">{t('observabilityEntity.instances.title')}</span>
              {reportable() && expectedInstances() !== null ? (
                <span class="ow-metric-value ow-tnum">
                  {expectedReady()}<span class="ow-metric-den">/{expectedInstances()!.length}</span>
                </span>
              ) : (
                <span class="ow-metric-value ow-metric-value--sm">
                  <ValueToken token="UNKNOWN" detail={t('observabilityEntity.instances.unavailable')} />
                </span>
              )}
              <span class="ow-metric-detail">
                {reportable() ? t('observabilityEntity.instances.detail') : t('observabilityEntity.instances.unavailable')}
              </span>
            </article>
          </section>

          <NetworkRates reading={network()} />

          <section class="panel" data-testid="observability-history" data-region="history" aria-labelledby="ow-history">
            <div class="panel-head ow-history-head">
              <div>
                <h2 id="ow-history">{t('observabilityEntity.history.title')}</h2>
                <p>{t('observabilityEntity.history.description')}</p>
              </div>
              <div class="ow-window-switch" role="group" aria-label={t('observabilityEntity.history.windowAria')}>
                {HISTORY_WINDOWS.map((option) => (
                  <button
                    type="button"
                    aria-pressed={hours() === option ? 'true' : 'false'}
                    data-window={option}
                    data-testid={'window-' + option}
                    onClick={() => setHours(option)}
                  >
                    {t('observabilityEntity.history.window', { hours: option })}
                  </button>
                ))}
              </div>
            </div>

            {historySummary() ? (
              <p
                class="stat-note"
                data-testid="observability-entity-freshness"
                data-window={hours()}
                data-samples={historySummary()!.samples}
                data-gaps={historySummary()!.gaps}
              >
                {t('observabilityEntity.freshness', {
                  hours: hours(),
                  samples: historySummary()!.samples,
                  gaps: historySummary()!.gaps,
                  at: historySummary()!.newest ? age(historySummary()!.newest as string) : t('time.never'),
                })}
              </p>
            ) : null}

            {historySummary() && historySummary()!.truncated ? (
              <p class="stat-note" role="status" data-testid="history-truncated">{t('web.history.truncated')}</p>
            ) : null}

            {!historySummary() && (
              historyState().phase === 'error'
              || historyState().phase === 'denied'
              || historyState().phase === 'missing'
            ) ? (
              <div role="alert" class="ow-series-failed" data-testid="history-failed">
                <StatusChip state="error" />
                <p>{t('observabilityEntity.history.failed')}</p>
                <p>{failureText((historyState() as { error: ReadFailure }).error)}</p>
                <Button label={t('action.retry')} variant="secondary" size="sm" testId="history-retry" onPress={() => void historyPort?.refresh()} />
              </div>
            ) : null}

            {!historySummary() && (historyState().phase === 'idle' || historyState().phase === 'loading') ? (
              <p class="stat-note ow-series-pending" role="status" data-testid="history-loading">{t('observabilityEntity.history.loading')}</p>
            ) : null}

            {historySummary() ? (
              <HistorySeries series={historySummary()!.series} window={historySummary()!.window} />
            ) : null}

            {historySummary() && historyState().phase === 'stale' ? (
              <p class="stat-note" role="status" data-testid="history-stale">
                {failureText((historyState() as { error: ReadFailure }).error)}
              </p>
            ) : null}
          </section>

          <section class="panel table-panel" data-testid="observability-instances" data-region="instances" aria-labelledby="ow-instances">
            <div class="panel-head">
              <div>
                <h2 id="ow-instances">{t('observabilityEntity.instances.title')}</h2>
                <p>{t('observabilityEntity.instances.description')}</p>
              </div>
            </div>
            {!reportable() ? (
              <div class="pad" data-testid="observability-instances-unavailable">
                <p><strong>{t('observabilityEntity.instances.unavailable')}</strong></p>
                <p class="muted small">{t('observabilityEntity.instances.unavailable.description')}</p>
              </div>
            ) : !instancesValue() && (
              instancesState().phase === 'error'
              || instancesState().phase === 'denied'
              || instancesState().phase === 'missing'
            ) ? (
              <div class="pad" role="alert" data-testid="observability-instances-unavailable">
                <p><strong>{t('observabilityEntity.instances.unavailable.title')}</strong></p>
                <p class="muted small">{t('observabilityEntity.instances.unavailable.description')}</p>
                <p class="muted small">{failureText((instancesState() as { error: ReadFailure }).error)}</p>
                <Button label={t('action.retry')} variant="secondary" size="sm" testId="instances-retry" onPress={() => void instancesPort?.refresh()} />
              </div>
            ) : !instancesValue() && (instancesState().phase === 'idle' || instancesState().phase === 'loading') ? (
              <p class="muted small pad" aria-busy="true" data-testid="observability-instances-loading">{t('aria.loading')}</p>
            ) : expectedInstances()!.length === 0 ? (
              <div class="empty-state" data-testid="observability-instances-empty">
                <h3>{t('observabilityEntity.instances.empty.title')}</h3>
                <p>{t('observabilityEntity.instances.empty.description')}</p>
              </div>
            ) : (
              <>
                {instancesState().phase === 'stale' ? (
                  <p class="muted small pad" role="status" data-testid="observability-instances-stale">
                    {failureText((instancesState() as { error: ReadFailure }).error)}
                  </p>
                ) : null}
                <table class={`ow-table ${STACK_TABLE}`}>
                  <thead class={STACK_HEAD}>
                    <tr class="text-left">
                      <th>{t('table.instance')}</th>
                      <th>{t('table.status')}</th>
                      <th class="whitespace-nowrap min-[769px]:px-3">{t('observabilityEntity.table.restarts')}</th>
                      <th>{t('table.lastObserved')}</th>
                    </tr>
                  </thead>
                  <tbody class={STACK_BODY}>
                    {expectedInstances()!.map((instance) => (
                      <tr class={STACK_ROW} data-testid={'instance-' + instance.id}>
                        <td data-label={t('table.instance')} class={`${STACK_CELL} min-[769px]:w-full`}>
                          <span class={STACK_LABEL}>{t('table.instance')}</span>
                          <span class={STACK_VALUE}>
                            <strong>{instance.nodeName || t('observabilityEntity.table.slot', { slot: instance.slot })}</strong>
                            {instance.nodeName ? <span class="ow-key">{t('observabilityEntity.table.slot', { slot: instance.slot })}</span> : null}
                            <code class="ow-cell-meta break-all" title={instance.id} data-testid={'node-instance-id-' + instance.id}>
                              {instanceLabels().get(instance.id)}
                            </code>
                            <CopyIdentifier id={instance.id} label="table.copyIdentifier" testId={'node-instance-copy-' + instance.id} />
                            {mayOpenPlatform(session) && instance.nodeId === nodeId() && nodeValue()?.id === nodeId()
                              && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(instance.id) ? (
                              <a class="text-link" data-testid={'node-logs-' + instance.id}
                                aria-label={t('table.logs') + ' · ' + instance.id}
                                href={'/admin/instances/' + instance.id + '/logs'}>{t('table.logs')}</a>
                            ) : null}
                          </span>
                        </td>
                        <td data-label={t('table.status')} class={STACK_CELL}>
                          <span class={STACK_LABEL}>{t('table.status')}</span>
                          <span class={STACK_VALUE}><StatusChip state={indicatorForCode(instance.state)} /></span>
                        </td>
                        <td
                          data-label={t('observabilityEntity.table.restarts')}
                          class={`${STACK_CELL} min-[769px]:whitespace-nowrap`}
                        >
                          <span class={STACK_LABEL}>{t('observabilityEntity.table.restarts')}</span>
                          <span class={`${STACK_VALUE} ow-tnum`}>{instance.restartCount}</span>
                        </td>
                        <td data-label={t('table.lastObserved')} class={`${STACK_CELL} min-[769px]:whitespace-nowrap`}>
                          <span class={STACK_LABEL}>{t('table.lastObserved')}</span>
                          <span class={STACK_VALUE}>
                            {instance.observedAt
                              ? <span class="ow-tnum">{age(instance.observedAt)}</span>
                              : <ValueToken token="UNKNOWN" detail={t('observabilityEntity.table.neverObserved')} />}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </section>

          <section class="panel table-panel" data-testid="observability-events" data-region="events" aria-labelledby="ow-events">
            <div class="panel-head">
              <div>
                <h2 id="ow-events">{t('observabilityEntity.events.title')}</h2>
                <p>{t('observabilityEntity.events.description')}</p>
              </div>
            </div>
            {auditState().phase === 'denied' || auditState().phase === 'missing' ? (
              <div class="pad" role="alert" data-testid="observability-events-unavailable">
                <p><strong>{t('observabilityEntity.events.unavailable.title')}</strong></p>
                <p class="muted small">{t('observabilityEntity.events.unavailable.description')}</p>
                <p class="muted small">{failureText((auditState() as { error: ReadFailure }).error)}</p>
              </div>
            ) : auditState().phase === 'error' ? (
              <div class="pad" role="alert" data-testid="observability-events-unavailable">
                <p><strong>{t('observabilityEntity.events.unavailable.title')}</strong></p>
                <p class="muted small">{t('observabilityEntity.events.unavailable.description')}</p>
                <p class="muted small">{failureText((auditState() as { error: ReadFailure }).error)}</p>
                <Button label={t('action.retry')} variant="secondary" size="sm" testId="events-retry" onPress={() => void auditPort?.refresh()} />
              </div>
            ) : !auditRuns().length && (auditState().phase === 'idle' || auditState().phase === 'loading') ? (
              <p class="muted small pad" aria-busy="true" data-testid="observability-events-loading">{t('aria.loading')}</p>
            ) : !auditRuns().length ? (
              <div class="empty-state" data-testid="observability-events-empty">
                <h3>{t('observabilityEntity.events.empty.title')}</h3>
                <p>{t('observabilityEntity.events.empty.description')}</p>
              </div>
            ) : (
              <>
                {auditState().phase === 'stale' ? (
                  <p class="muted small pad" role="status" data-testid="observability-events-stale">
                    {failureText((auditState() as { error: ReadFailure }).error)}
                  </p>
                ) : null}
                <table class={`ow-table ${STACK_TABLE}`}>
                  <thead class={STACK_HEAD}>
                    <tr class="text-left">
                      <th>{t('table.event')}</th>
                      <th>{t('table.result')}</th>
                      <th>{t('table.occurred')}</th>
                    </tr>
                  </thead>
                  <tbody class={STACK_BODY}>
                    {auditRuns().map((run) => (
                      <tr class={STACK_ROW} data-testid={'event-' + run.event.id}>
                        <td data-label={t('table.event')} class={`${STACK_CELL} min-[769px]:w-full`}>
                          <span class={STACK_LABEL}>{t('table.event')}</span>
                          <span class={STACK_VALUE}>
                            <strong>{run.event.eventType}</strong>
                            <span class="ow-key">{run.event.action}</span>
                            {run.count > 1 ? <span class="ow-run-count">{t('observabilityEntity.events.run', { count: run.count })}</span> : null}
                          </span>
                        </td>
                        <td data-label={t('table.result')} class={STACK_CELL}>
                          <span class={STACK_LABEL}>{t('table.result')}</span>
                          <span class={STACK_VALUE}><StatusChip state={indicatorForCode(run.event.result)} label={run.event.result} /></span>
                        </td>
                        <td data-label={t('table.occurred')} class={`${STACK_CELL} min-[769px]:whitespace-nowrap`}>
                          <span class={STACK_LABEL}>{t('table.occurred')}</span>
                          <span class={STACK_VALUE}>
                            <span class="ow-tnum">{age(run.firstAt)}</span>
                            {run.count > 1 && run.lastAt !== run.firstAt ? (
                              <span class="ow-cell-meta">{t('observabilityEntity.events.span', { at: age(run.lastAt) })}</span>
                            ) : null}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
