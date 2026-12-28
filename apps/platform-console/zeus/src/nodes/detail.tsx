import { createEffect, createMemo, createSignal, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { useLocation, useParams } from '@zeus-js/router';
import { auditEmptyKind } from '@opsweave/platform-client/audit-scope';
import type { NodeView } from '@opsweave/platform-client/contracts';
import { t } from '../messages';
import { useSession } from '../session';
import { Button } from '../ui/button';
import { Feedback, Status, bytes } from './common';
import { NodeDialog, type Intent } from './dialog';
import {
  NODES, at, audit, historyPath, instances, nodeDetail, nodeState, number, percent,
  ratio, samples, segments, validId, type Sample,
} from './model';
import { useNodeRead } from './read';
import { mayWrite } from './write';

function Usage(props: { name: string; used?: number | null; total?: number | null; cpu?: boolean }): JSXValue {
  const amount = () => ratio(props.used, props.cpu ? 1 : props.total);
  return (
    <div class="nd-usage">
      <div class="resource-row">
        <span>{props.name}</span>
        <strong>{props.cpu ? percent(amount()) : bytes(props.used) + ' / ' + bytes(props.total)}</strong>
      </div>
      {amount() !== null ? <progress aria-label={props.name} value={amount()!} max={1} /> : null}
    </div>
  );
}

function Identity(props: { node: NodeView; stale: boolean }): JSXValue {
  const node = () => props.node;
  const snapshot = () => node().resourceSnapshot;
  return (
    <div class="page-stack">
      <div class="console-actions">
        <Status code={node().status} state={nodeState(node(), props.stale)} />
        {node().stale ? <span>{t('nodeDetail.staleSince')} {at(node().lastSeenAt)}</span> : null}
        <span>{t('nodeDetail.enrolled', { at: at(node().enrolledAt) })}</span>
        <span>{node().runtimeAdapterVersion || t('nodeDetail.adapterUnknown')}</span>
      </div>
      <div class="nd-grid">
        <section class="panel">
          <div class="panel-head"><div><h2>{t('nodeDetail.control.title')}</h2><p>{t('nodeDetail.control.description')}</p></div></div>
          <dl class="nd-facts panel-pad">
            <dt>{t('table.status')}</dt><dd><Status code={node().status} state={nodeState(node(), props.stale)} /></dd>
            <dt>{t('table.lastObserved')}</dt><dd>{at(node().lastSeenAt)}</dd>
            <dt>{t('table.generation')}</dt><dd>{number(node().generation)}</dd>
            <dt>{t('nodeDetail.field.dataEndpoint')}</dt><dd><code>{node().dataEndpoint || t('nodeDetail.notRegistered')}</code></dd>
            <dt>{t('common.capabilities')}</dt><dd>{node().capabilities.join(', ') || t('state.noData')}</dd>
            <dt>{t('nodeDetail.field.labels')}</dt>
            <dd>{Object.entries(node().labels).map(entry => entry.join('=')).join(', ') || t('state.noData')}</dd>
          </dl>
        </section>
        <section class="panel">
          <div class="panel-head"><div><h2>{t('nodeDetail.resources.title')}</h2><p>{t('nodeDetail.resources.description')}</p></div></div>
          {snapshot() ? (
            <div class="panel-pad page-stack">
              <Usage name={t('nodeDetail.resource.cpuUtilization')} cpu used={snapshot()!.cpuUtilization} />
              <Usage name={t('table.memory')} used={snapshot()!.memoryUsedBytes} total={snapshot()!.memoryTotalBytes} />
              <Usage name={t('table.filesystem')} used={snapshot()!.filesystemUsedBytes} total={snapshot()!.filesystemTotalBytes} />
              <time class="muted" datetime={snapshot()!.sampledAt}>{t('nodeDetail.resources.sampledAt', { at: at(snapshot()!.sampledAt) })}</time>
            </div>
          ) : <p class="panel-pad muted">{t('nodeDetail.resources.empty')}</p>}
        </section>
      </div>
    </div>
  );
}

function History(props: { items: Sample[]; hours: number }): JSXValue {
  const lines = createMemo(() => segments(props.items, props.hours));
  return (
    <div class="panel-pad page-stack">
      {lines().length ? (
        <svg class="nd-chart" viewBox="0 0 400 80" role="img" aria-label={t('nodeDetail.history.chartAria')} preserveAspectRatio="none">
          {lines().map(line => line.length > 1
            ? <polyline points={line.join(' ')} stroke="currentColor" stroke-width="2" fill="none" vector-effect="non-scaling-stroke" />
            : <circle cx={line[0].split(',')[0]} cy={line[0].split(',')[1]} r="2" fill="currentColor" />)}
        </svg>
      ) : <p>{t('nodes.resource.missingSnapshot')}</p>}
      <p class="muted">
        {t(props.items.length === 1 ? 'nodeDetail.history.one' : 'nodeDetail.history.many', {
          count: number(props.items.length), at: at(props.items[0].observedAt),
        })}{' '}{t('nodeDetail.generation', { generation: number(props.items[0].generation) })}
      </p>
      <table class="nd-table">
        <thead><tr>
          <th>{t('table.observed')}</th><th>{t('table.cpu')}</th><th>{t('table.memory')}</th><th>{t('table.filesystem')}</th>
        </tr></thead>
        <tbody>
          {props.items.slice(0, 20).map(sample => (
            <tr data-observation={sample.observedAt}>
              <td><time datetime={sample.observedAt}>{at(sample.observedAt)}</time></td>
              <td data-label={t('table.cpu')}>{percent(ratio(sample.cpuUtilization, 1))}</td>
              <td data-label={t('table.memory')}>{bytes(sample.memoryUsedBytes)} / {bytes(sample.memoryTotalBytes)}</td>
              <td data-label={t('table.filesystem')}>{bytes(sample.filesystemUsedBytes)} / {bytes(sample.filesystemTotalBytes)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function NodeDetailPage(): JSXValue {
  const params = useParams();
  const location = useLocation();
  const session = useSession();
  const id = createMemo(() => params().id ?? '');
  const [windowHours, setWindowHours] = createSignal(1);
  const [intent, setIntent] = createSignal<Intent | null>(null);
  const epoch = createMemo(() => session.state().epoch);
  const [writing, setWriting] = createSignal(false);
  const main = useNodeRead(session, () => !writing() && validId(id()) ? NODES + '/' + id() : null, nodeDetail);
  const node = main.data;
  const active = createMemo(() => node()?.id ?? '');
  const available = createMemo(() => Boolean(active()));
  const placements = useNodeRead(session, () => active() ? NODES + '/' + active() + '/instances' : null, instances);
  const history = useNodeRead(session, () => active() ? historyPath(active(), windowHours()) : null, samples, 0);
  const events = useNodeRead(session, () => active() ? '/api/v1/audit?subjectType=node&subjectId=' + active() + '&limit=20' : null, audit, 0);
  const restricted = () => auditEmptyKind({ scope: events.data()?.scope ?? null, subjectType: 'node' }) === 'restricted';
  const refresh = () => {
    main.refresh();
    placements.refresh();
    history.refresh();
    events.refresh();
  };
  createEffect(() => {
    id();
    epoch();
    setWindowHours(1);
    setIntent(null);
  });
  createEffect(() => {
    if (!available() || location().hash !== '#instances') return;
    const timer = setTimeout(() => document.getElementById('instances')?.focus(), 0);
    onCleanup(() => clearTimeout(timer));
  });

  return (
    <section class="page-stack nd-page" data-testid="node-detail-page">
      <header class="page-header">
        <div>
          <a href="/admin/nodes">{t('nav.nodes')}</a>
          <h1>{t('nodeDetail.title')}</h1>
          {available() ? <p class="nd-meta"><strong>{node()!.name}</strong> <code>{node()!.id}</code>
            <span>{t('nodeDetail.generation', { generation: number(node()!.generation) })}</span>
            <span>{node()!.os}/{node()!.arch}</span></p> : null}
        </div>
        <div class="console-actions">
          <Button testId="node-refresh" label={t('action.refresh')} variant="secondary" disabled={main.busy()} onPress={refresh} />
          {session.state().role === 'admin' && available() ? (
            <Button testId="node-revoke" label={t('action.revoke')} variant="danger"
              disabled={!mayWrite(session) || Boolean(node()!.revokedAt) || main.stale()}
              onPress={() => { if (node() && !node()!.revokedAt) setIntent({ kind: 'revoke', node: node()! }); }} />
          ) : null}
        </div>
      </header>
      {validId(id()) ? <Feedback source={main} id="node" /> : <p role="alert">{t('notFound.empty.title')}</p>}
      {available() ? (
        <div class="page-stack">
          <Identity node={node()!} stale={main.stale()} />
          <section class="panel" data-testid="node-resource-history">
            <div class="panel-head">
              <div><h2>{t('nodeDetail.history.title')}</h2><p>{t('nodeDetail.history.description')}</p></div>
              <div class="console-actions" role="group" aria-label={t('nodeDetail.history.aria')}>
                {[1, 6, 24].map(hours => (
                  <Button size="sm" label={t('nodeDetail.history.hours', { hours: number(hours) })}
                    variant={hours === windowHours() ? 'primary' : 'secondary'} pressed={hours === windowHours()}
                    testId={'node-history-' + hours} onPress={() => setWindowHours(hours)} />
                ))}
              </div>
            </div>
            <Feedback source={history} id="node-history" />
            {history.data()?.length ? <History items={history.data()!} hours={windowHours()} />
              : history.data() ? <div class="panel-pad"><h3>{t('nodeDetail.history.empty.title')}</h3>
                <p>{t('nodeDetail.history.empty.description')}</p></div> : null}
          </section>
          <section id="instances" tabindex={-1} class="panel" data-testid="node-instances">
            <div class="panel-head"><div><h2>{t('nodeDetail.instances.title')}</h2><p>{t('nodeDetail.instances.description')}</p></div></div>
            <Feedback source={placements} id="node-instances" />
            {placements.data()?.length ? (
              <table class="nd-table">
                <thead><tr><th>{t('table.plugin')}</th><th>{t('table.version')}</th><th>{t('table.state')}</th>
                  <th>{t('table.container')}</th><th>{t('table.logs')}</th></tr></thead>
                <tbody>
                  {placements.data()!.map(instance => (
                    <tr>
                      <td><strong>{instance.pluginId}</strong>
                        <p class="muted">{t('table.slot')} {number(instance.slot)} · {t('table.restarts')} {number(instance.restartCount)}</p></td>
                      <td data-label={t('table.version')}>{instance.version}</td>
                      <td data-label={t('table.state')}><Status code={instance.state} state={placements.stale() ? 'stale' : undefined} />
                        <p class="muted">{at(instance.observedAt)}</p></td>
                      <td data-label={t('table.container')}><code>{instance.containerId?.slice(0, 12) || t('state.noData')}</code></td>
                      <td data-label={t('table.logs')}><a href={'/admin/instances/' + instance.id + '/logs'}>{t('table.live')}</a></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : placements.data() ? <div class="panel-pad"><h3>{t('nodeDetail.instances.empty.title')}</h3>
              <p>{t('nodeDetail.instances.empty.description')}</p></div> : null}
          </section>
          <section class="panel" data-testid="node-events">
            <div class="panel-head"><div><h2>{t('nodeDetail.events.title')}</h2><p>{t('nodeDetail.events.description')}</p></div></div>
            <Feedback source={events} id="node-audit" />
            {events.data()?.events.length ? (
              <ul class="panel-pad page-stack">
                {events.data()!.events.map(event => (
                  <li class="console-actions"><strong>{event.eventType}</strong><Status code={event.result} />
                    <span>{event.action}</span><time datetime={event.occurredAt}>{at(event.occurredAt)}</time></li>
                ))}
              </ul>
            ) : events.data() ? (
              <div class="panel-pad" data-empty-state={restricted() ? 'restricted' : 'none'}>
                {restricted() ? <div><h3>{t('audit.empty.restricted.title', { subject: 'node' })}</h3>
                  <p>{t('audit.empty.restricted.detail')}</p></div> : <p>{t('nodeDetail.events.empty.title')}</p>}
              </div>
            ) : null}
          </section>
        </div>
      ) : null}
      {intent() ? <NodeDialog session={session} intent={intent()!} setWriting={setWriting} close={() => setIntent(null)} /> : null}
    </section>
  );
}
