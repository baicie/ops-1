import { createMemo, For, type JSXValue } from '@zeus-js/zeus';
import { Link, useParams } from '@zeus-js/router';
import type { JobList, PipelineDefinition } from '@opsweave/platform-client/contracts';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { ageMessage } from '@opsweave/platform-client/age';
import { shortDigest } from '@opsweave/platform-client/format';
import { identityDisambiguator } from '@opsweave/platform-client/identity';
import { getPipelineExecutionOrder, type TopologyStatus } from '../../src/studio/ir/topology';
import { locale, t } from './messages';
import { useSession } from './session';
import { Copy, Feedback, Status } from './nodes/common';
import { at, number } from './nodes/model';
import { useNodeRead, type Resource } from './nodes/read';
import { jobsPath, PIPELINES, pipelineDetail, published, recentJobs, validPipelineId } from './pipelines-model';

const diagnostics: Record<Exclude<TopologyStatus, 'VALID'>, MessageKey> = {
  CYCLE: 'pipelines.topology.diagnostic.cycle',
  DISCONNECTED: 'pipelines.topology.diagnostic.disconnected',
  INVALID_EDGE: 'pipelines.topology.diagnostic.invalidEdge',
  MULTIPLE_SINKS: 'pipelines.topology.diagnostic.multipleSinks',
  MULTIPLE_SOURCES: 'pipelines.topology.diagnostic.multipleSources',
  NON_LINEAR: 'pipelines.topology.diagnostic.nonLinear',
};

const nodeTypes = new Map<string, MessageKey>([
  ['builtin.source.http_json', 'pipelines.nodeType.httpSource'], ['builtin.parse.json', 'pipelines.nodeType.parseJson'],
  ['builtin.map.fields', 'pipelines.nodeType.mapFields'], ['builtin.filter.predicate', 'pipelines.nodeType.filter'],
  ['builtin.validate.schema', 'pipelines.nodeType.validate'], ['builtin.sink.dataset', 'pipelines.nodeType.datasetSink'],
]);

function Topology({ definition }: { definition: PipelineDefinition }): JSXValue {
  const execution = getPipelineExecutionOrder(definition);
  const code = execution.topologyStatus;
  if (code !== 'VALID') {
    return (
      <div class="inline-error topology-notice" role="alert" data-topology={code}>
        <div>
          <strong>{t(diagnostics[code])}</strong>
          <details class="topology-detail">
            <summary>{t('pipelines.topology.diagnostics')}</summary>
            <p class="server-quote" data-testid="analyzer-message" data-source="analyzer">
              <span class="server-source">{t('ui.textSource.analyzer')}</span> <code>{code}</code>
            </p>
            <ul>{definition.edges.map(edge => <li><code>{edge.fromNode} → {edge.toNode}</code></li>)}</ul>
          </details>
        </div>
      </div>
    );
  }
  return (
    <div class="pipeline-flow" data-topology={code} aria-label={t('pipelines.topology.aria')} tabindex={0}>
      {execution.orderedNodes.map((node, index) => (
        <>
          <div class="flow-step" data-node-id={node.nodeId}>
            <span class="flow-index">{number(index + 1)}</span>
            <strong>{node.typeVersion === 1 && nodeTypes.has(node.type)
              ? t(nodeTypes.get(node.type)!) : t('studio.validation.unknownNodeType', { type: node.type })}</strong>
            <small>{node.nodeId}</small>
          </div>
          {index + 1 < execution.orderedNodes.length ? <span class="flow-arrow" aria-hidden="true">→</span> : null}
        </>
      ))}
    </div>
  );
}

function Digest(props: { value: string; id: string }): JSXValue {
  return (
    <span class="pl-digest">
      <code title={props.value}>{shortDigest(props.value, 18)}</code>
      <Copy label="table.copyIdentifier" testId={props.id} text={props.value} />
    </span>
  );
}

export function RecentJobs(props: { source: Resource<JobList>; name: string; runPath?: string }): JSXValue {
  const jobs = props.source;
  const items = () => jobs.data()?.items ?? [];
  return (
    <section class="panel table-panel" data-testid="pipeline-jobs">
      <div class="panel-head">
        <div><h2>{t('pipelines.jobs.title')}</h2><p>{t('pipelines.jobs.description')}</p></div>
        {props.runPath ? <Link class="text-link" to={props.runPath} data-testid="pipeline-submit">{t('pipelines.jobs.submit')}</Link> : null}
      </div>
      <Feedback source={jobs} id="pipeline-jobs" />
      {jobs.data() && !items().length ? <p class="panel-pad muted small" data-testid="pipeline-jobs-empty">{t('pipelines.jobs.empty')}</p> : null}
      {items().length ? (
        <table class="pl-table job-mini-table" aria-label={t('pipelines.jobs.title')}>
          <thead><tr><th scope="col">{t('table.job')}</th><th scope="col">{t('table.status')}</th><th scope="col">{t('table.created')}</th></tr></thead>
          <tbody>{items().map(job => (
            <tr data-job-id={job.jobId}>
              <td data-identity-key={job.jobId}>
                <Link class="text-link" title={job.jobId} to={'/admin/jobs/' + job.jobId}>
                  {props.name} · {identityDisambiguator(job.jobId, items().length) || job.jobId.slice(0, 8)}
                </Link>
                <span class="mono muted small">r{number(job.pipelineRevision)}</span>
              </td>
              <td data-label={t('table.status')}><Status code={job.status} /></td>
              <td data-label={t('table.created')}><time datetime={job.createdAt} title={at(job.createdAt)}>{ageMessage(locale(), job.createdAt)}</time></td>
            </tr>
          ))}</tbody>
        </table>
      ) : null}
    </section>
  );
}

export function PipelineDetailPage(): JSXValue {
  const session = useSession();
  const params = useParams();
  const id = createMemo(() => params().pipelineId ?? '');
  const source = useNodeRead(session, () => validPipelineId(id()) ? PIPELINES + '/' + id() : null, pipelineDetail, 0);
  const data = source.data;
  const latest = () => data()?.latest;
  const root = () => '/admin/pipelines/' + id();
  const jobs = useNodeRead(session, () => data()?.pipelineId === id() ? jobsPath(id()) : null, recentJobs, 0);
  const first = () => jobs.data()?.items[0];
  const canRun = () => {
    const role = session.state().role;
    return (role === 'admin' || role === 'operator') && !source.stale() && published(data()).length > 0;
  };
  let version = 0;
  const graph = createMemo(() => {
    const row = latest();
    return row ? [{ version: ++version, definition: row.definition }] : [];
  });
  return (
    <div class="page-stack pl-page" data-testid="pipeline-detail-page">
      <header class="page-header">
        <div class="page-header-copy">
          <p class="eyebrow">{t('pipelines.eyebrow')}</p><h1>{t('page.pipelineDetail')}</h1>
          {data() ? <p class="pipeline-identity"><strong>{data()?.name}</strong><span class="mono">{id()}</span></p> : null}
        </div>
        <div class="console-actions">
          <Link class="text-link" to="/admin/pipelines" data-testid="pipeline-all">{t('pipelines.action.all')}</Link>
          {data() ? <Link class="text-link" to={root() + '/editor'} data-testid="pipeline-studio">{t('pipelines.action.openStudio')}</Link> : null}
          {canRun() ? <Link class="pl-primary" to={root() + '/run'} data-testid="pipeline-run">{t('pipelines.action.run')}</Link> : null}
        </div>
      </header>
      {validPipelineId(id()) ? <Feedback source={source} id="pipeline" /> : <p role="alert">{t('ui.error.missing')}</p>}
      {data() ? (
        <>
          <dl class="console-metrics panel" data-testid="pipeline-stats">
            <div class="console-metric"><dt>{t('pipelines.metric.latestRevision')}</dt>
              <dd>{data()?.latestRevision ? 'r' + number(data()!.latestRevision) : t('state.noData')}</dd>
            </div>
            <div class="console-metric"><dt>{t('pipelines.metric.nodes')}</dt>
              <dd>{latest() ? number(latest()!.definition.nodes.length) : t('state.noData')}</dd>
            </div>
            <div class="console-metric"><dt>{t('pipelines.metric.latestRun')}</dt>
              <dd data-testid="pipeline-last-run">{first() ? <Status code={first()?.status ?? 'UNKNOWN'} /> :
                jobs.data() ? t('common.noRuns') : t('state.unknown')}</dd>
            </div>
            <div class="console-metric"><dt>{t('pipelines.metric.updated')}</dt>
              <dd title={at(latest()?.publishedAt)}>{ageMessage(locale(), latest()?.publishedAt) || t('state.noData')}</dd>
            </div>
          </dl>
          {latest() ? (
            <section class="panel">
              <div class="panel-head">
                <div><h2>{t('pipelines.latestRevision.title')}</h2><p class="muted small">{latest()?.definition.name}</p>
                  <Digest value={latest()?.digest ?? ''} id="pipeline-latest-copy" />
                </div>
                <span class="tag">{latest()?.definition.status === 'DRAFT' ? t('status.draft') : t('pipelines.badge.immutable')}</span>
              </div>
              <div class="panel-pad">
                <For each={graph()} by={entry => entry.version}>{entry => <Topology definition={entry.definition} />}</For>
              </div>
            </section>
          ) : <p class="empty-state" data-testid="pipeline-no-definition">{t('pipelines.empty.noPublishedRevision')}</p>}
          <section class="panel">
            <div class="panel-head"><div><h2>{t('pipelines.history.title')}</h2><p>{t('pipelines.history.description')}</p></div></div>
            {data()?.revisions.length ? (
              <div class="panel-pad">
                <ul class="revision-list">{(data()?.revisions ?? []).map(item => (
                  <li data-revision={item.revision}>
                    <span class="mono">r{number(item.revision)}</span>
                    <Digest value={item.digest} id={'pipeline-copy-' + item.revision} />
                    <Status code={item.revision === latest()?.revision ? latest()!.definition.status : item.status} />
                    <time datetime={item.publishedAt} title={at(item.publishedAt)}>{ageMessage(locale(), item.publishedAt)}</time>
                  </li>
                ))}</ul>
              </div>
            ) : <p class="panel-pad">{t('pipelines.history.empty')}</p>}
          </section>
          <RecentJobs source={jobs} name={data()?.name ?? ''} runPath={canRun() ? root() + '/run' : undefined} />
          <p class="table-footnote">{t('pipelines.footnote')}</p>
        </>
      ) : null}
    </div>
  );
}
