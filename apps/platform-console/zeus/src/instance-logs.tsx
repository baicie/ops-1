import { createEffect, createMemo, For, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { Link, useParams } from '@zeus-js/router';
import { statusForCode } from '@opsweave/ui/status-tone';
import { locale, t } from './messages';
import { useSession } from './session';
import { Button } from './ui/button';
import { Copy, Status } from './nodes/common';
import { at, validId } from './nodes/model';
import { useInstanceLogs } from './instance-logs-read';
import { LEVELS } from './instance-logs-sse';
import './instance-logs.css';

export function InstanceLogsPage(): JSXValue {
  const params = useParams();
  const session = useSession();
  const scope = createMemo(() => {
    const { epoch, admin, phase, role } = session.state();
    const id = params().id;
    if (!validId(id) || !admin || phase !== 'authenticated' || (role !== 'admin' && role !== 'operator')) return [];
    return [{ id, key: epoch + ':' + id }];
  });
  return (
    <div class="log-page console-log" data-testid="instance-logs-page">
      {!scope().length ? (
        <section class="panel panel-pad" data-testid="instance-logs-denied">
          <h1>{t('page.instanceLogs')}</h1>
          <p role="alert">{t(validId(params().id) ? 'web.error.forbidden' : 'ui.error.missing')}</p>
        </section>
      ) : null}
      <For each={scope()} by={entry => entry.key}>{entry => <LogViewer id={entry.id} />}</For>
    </div>
  );
}

function LogViewer({ id }: { id: string }): JSXValue {
  const stream = useInstanceLogs(useSession(), id);
  const { detail, status, error, rows, newer, gap, cursor, follow, level, contains, frozen } = stream;
  const displayed = createMemo(() => frozen() ?? rows());
  const visible = createMemo(() => {
    const query = contains().toLowerCase();
    return displayed().filter(row => (level() === 'ALL' || row.level === level())
      && (!query || row.message.toLowerCase().includes(query)));
  });
  const text = () => visible().map(row => row.observedAt + ' ' + row.level + ' ' + row.message).join('\n');
  const clock = createMemo(() => new Intl.DateTimeFormat(locale(), { timeStyle: 'medium', hourCycle: 'h23' }));
  const state = () => status() === 'connected' ? 'ready' : status() === 'disconnected' ? 'error' : 'loading';
  const connection = () => t(status() === 'connected' ? 'instanceLogs.connection.connected' :
    status() === 'disconnected' ? 'instanceLogs.connection.disconnected' : 'instanceLogs.connection.connecting');
  let terminal: HTMLDivElement | null = null;
  createEffect(() => {
    const lines = visible();
    if (!follow() || frozen()) return;
    let active = true;
    onCleanup(() => { active = false; });
    queueMicrotask(() => {
      if (active && terminal && lines === visible()) terminal.scrollTop = terminal.scrollHeight;
    });
  });
  return (
    <>
      <header class="page-header">
        <div class="page-header-copy">
          <h1>{t('page.instanceLogs')}</h1>
          <p class="page-description">{t('instanceLogs.description')}</p>
          {detail() ? (
            <div class="log-meta" data-testid="instance-logs-meta">
              <Link to={'/admin/plugins/' + encodeURIComponent(detail()?.pluginId ?? '')} class="text-link meta-chip">{detail()?.pluginId}</Link>
              <span class="meta-chip mono">{detail()?.version}</span>
              <span class="mono">{id}</span>
              {detail()?.nodeName ? <span>{detail()?.nodeName}</span> :
                <span class="value-token" data-value="UNKNOWN" title={t('ui.unknown.detail')}>{t('state.unknown')}</span>}
              <span>{t('instanceLogs.slot', { slot: detail()?.slot ?? '' })}</span>
              <Status code={detail()?.state ?? 'UNKNOWN'} />
              <span class="status-indicator" data-indicator={statusForCode(detail()?.nodeStatus ?? '')?.state ?? 'unknown'}>
                {t(statusForCode(detail()?.nodeStatus ?? '')?.labelKey ?? 'state.unknown')}
              </span>
              <span class="status-indicator" data-indicator={state()} data-testid="logs-status" data-connection={status()}>{connection()}</span>
            </div>
          ) : null}
        </div>
        <div class="console-actions">
          {detail() ? (
            <>
              <Button testId="logs-pause" variant="secondary" pressed={!!frozen()} onPress={stream.pause}
                label={frozen() ? t('instanceLogs.action.resume', { count: newer() }) : t('instanceLogs.action.pause')} />
              <Button testId="logs-follow" variant="secondary" pressed={follow()} onPress={() => stream.setFollow(previous => !previous)}
                label={t('instanceLogs.action.follow')} />
            </>
          ) : null}
          <Button testId="logs-reconnect" variant="secondary" onPress={() => stream.reconnect()} disabled={!detail() && !error()}
            label={t('instanceLogs.action.reconnect')} />
        </div>
      </header>
      {error() ? (
        <div class="callout" role="alert" data-testid="logs-error" data-error={error()}>
          <strong>{t('instanceLogs.error.streamTitle')}</strong><p>{t(error() ?? 'instanceLogs.error.disconnected')}</p>
        </div>
      ) : null}
      {!detail() && !error() ? <p role="status" data-testid="logs-loading">{t('state.loading')}</p> : null}
      {detail() ? (
        <>
          <div class="log-toolbar">
            <div class="search-box"><input type="search" value={contains()} aria-label={t('instanceLogs.search.aria')}
              placeholder={t('instanceLogs.search.placeholder')} data-testid="logs-search"
              onInput={(event: Event) => stream.search((event.currentTarget as HTMLInputElement).value)} /></div>
            <select aria-label={t('instanceLogs.filter.aria')} data-testid="logs-level" value={level()}
              onChange={(event: Event) => stream.setLevel((event.currentTarget as HTMLSelectElement).value)}>
              {LEVELS.map(value => <option value={value} selected={level() === value}>{value === 'ALL' ? t('common.all') : value}</option>)}
            </select>
            <span class="log-count" data-testid="logs-count" data-shown={visible().length} data-buffered={rows().length}>
              {t('instanceLogs.count', { shown: visible().length, buffered: rows().length })}
            </span>
            {visible().length ? <Copy testId="logs-copy" text={text()} label="action.copy" /> : null}
          </div>
          {frozen() ? <div class="callout" role="status" data-testid="logs-paused" data-newer={newer()}>
            <strong>{t('instanceLogs.paused.title')}</strong><p>{t('instanceLogs.paused.detail', { count: newer() })}</p>
          </div> : null}
          {gap() ? <div class="callout" role="alert" data-testid="logs-gap" data-code={gap()}>
            <strong>{t('instanceLogs.gap.title', { code: gap() })}</strong>
            <p>{t('instanceLogs.gap.defaultMessage')}</p>
            <Button testId="logs-acknowledge" variant="secondary" size="sm" label={t('instanceLogs.gap.reconnect')}
              onPress={() => stream.reconnect(true)} />
          </div> : null}
          <div class="terminal" ref={(node: HTMLDivElement | null) => { terminal = node; }} role="log"
            aria-live={frozen() ? 'off' : 'polite'} aria-relevant="additions" tabindex={0}>
            {!visible().length && (displayed().length || !error()) ? (
              <div class="empty-state" data-testid="logs-empty">
                <h2>{t(displayed().length ? 'instanceLogs.empty.filtered.title' : 'instanceLogs.empty.waiting.title')}</h2>
                <p>{t(displayed().length ? 'instanceLogs.empty.filtered.description' : 'instanceLogs.empty.waiting.description')}</p>
              </div>
            ) : null}
            <For each={visible()} by={row => [row.streamId, row.streamEpoch, row.sequence, row.eventId].join(':')}>{row => (
              <div class={'log-line level-' + row.level.toLowerCase()} data-sequence={row.sequence}>
                <span class="log-time" title={at(row.observedAt)}>{clock().format(new Date(row.observedAt))}</span>
                <span class="log-level">{row.level}</span><span class="log-channel">{row.channel}</span>
                <span class="log-message">{row.message}{row.truncated ? <span class="log-truncated"> {t('instanceLogs.truncated')}</span> : null}</span>
              </div>
            )}</For>
          </div>
          <footer class="log-footer">
            <span>{t('instanceLogs.footer.stream', { id: detail()?.streamId.slice(0, 8) ?? '' })}</span>
            {cursor() ? <span class="mono" data-testid="logs-cursor">{t('instanceLogs.footer.cursor', { cursor: cursor().slice(0, 18) })}</span> : null}
            <span>{t('instanceLogs.footer.buffer')}</span>
          </footer>
        </>
      ) : null}
    </>
  );
}
