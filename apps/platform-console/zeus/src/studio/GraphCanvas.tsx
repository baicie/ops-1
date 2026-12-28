import { createEffect, createSignal, For, onCleanup, type JSXValue } from '@zeus-js/zeus';
import type { PipelineNode, PipelinePort } from '@opsweave/platform-client/contracts';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import type { GraphEdge, GraphNode } from '../../../src/studio/ir/types';
import { locale, t } from '../messages';
import { bindCanvas, type Hint } from './graph-canvas-controller';
import type { Connection } from './graph-canvas-geometry';
import './graph-canvas.css';

export type { Connection };
export interface GraphCanvasProps {
  nodes: GraphNode[];
  edges: GraphEdge[];
  selectedId?: string | null;
  onNodesChange: (nodes: GraphNode[]) => void;
  onEdgesChange: (edges: GraphEdge[]) => void;
  onDeleteNodes?: (nodes: GraphNode[], edges: GraphEdge[]) => void;
  onConnectAttempt: (connection: Connection) => { ok: boolean; error?: string };
  onSelect: (nodeId: string | null) => void;
  readOnly?: boolean;
  layoutNonce?: number;
  direction?: 'horizontal' | 'vertical';
  viewMode?: 'readable' | 'all';
}

export function describeNode(node: PipelineNode) {
  const config = node.config;
  switch (node.type) {
    case 'builtin.source.http_json':
      return { type: 'source', label: t('studio.nodeType.httpSource'), icon: 'M1 8h3l2-6 4 12 2-6h3',
        summary: config.endpoint ? String(config.endpoint) : t('studio.nodeSummary.endpointMissing') };
    case 'builtin.parse.json':
      return { type: 'transform', label: t('studio.nodeType.parseJson'), icon: 'M6 3H4v4L2 8l2 1v4h2M10 3h2v4l2 1-2 1v4h-2',
        summary: t('studio.nodeSummary.jsonParse') };
    case 'builtin.map.fields':
      return { type: 'transform', label: t('studio.nodeType.mapFields'), icon: 'M2 4h10m-2-2 2 2-2 2M14 12H4m2 2-2-2 2-2',
        summary: config.mappings ? t('studio.nodeSummary.mappedFields', {
          count: new Intl.NumberFormat(locale()).format(Object.keys(config.mappings as object).length),
        }) : t('studio.nodeSummary.defaultMapping') };
    case 'builtin.filter.predicate':
      return { type: 'transform', label: t('studio.nodeType.filter'), icon: 'M2 3h12L9 9v4l-2 1V9Z',
        summary: config.field ? String(config.field) + ' ' + String(config.op || 'eq') : t('studio.nodeSummary.noPredicate') };
    case 'builtin.validate.schema':
      return { type: 'validate', label: t('studio.nodeType.validate'), icon: 'M2 8l4 4 8-9',
        summary: t('studio.nodeSummary.schemaPin') };
    case 'builtin.sink.dataset':
      return { type: 'sink', label: t('studio.nodeType.datasetSink'), icon: 'M2 8l2-5h8l2 5v5H2ZM2 8h4l1 2h2l1-2h4',
        summary: t(config.datasetId ? 'studio.nodeSummary.datasetConfigured' : 'studio.nodeSummary.datasetMissing') };
    default:
      return { type: 'transform', label: node.type.split('.').at(-1) || t('studio.nodeType.unknown'),
        icon: 'M8 1l6 4v6l-6 4-6-4V5ZM2 5l6 4 6-4M8 9v6', summary: t('studio.nodeType.custom') };
  }
}

function Port(props: { id: string; item: PipelinePort; output: boolean; vertical: boolean; position: number }): JSXValue {
  const side = () => props.output ? 'output' : 'input';
  const direction = () => props.vertical ? props.output ? 'bottom' : 'top' : props.output ? 'right' : 'left';
  const label = () => [props.id, t(props.output ? 'studio.port.output' : 'studio.port.input'),
    props.item.name, props.item.dataType].join(' · ');
  return (
    <span class={'studio-graph-port ' + side()}>
      <span class="port-label">{props.item.name}</span><span class="port-type">{props.item.dataType}</span>
      <button type="button" class={'zeus-flow__handle zeus-flow__handle-' + direction() + (props.output ? ' source' : ' target')}
        data-side={side()} data-nodeid={props.id} data-handleid={props.item.name}
        data-testid={props.output ? 'canvas-output' : 'canvas-input'}
        style={props.vertical ? 'left:' + props.position + '%' : ''}
        aria-label={label()} aria-pressed="false" title={label()} />
    </span>
  );
}

function Card(props: { node: GraphNode; vertical: boolean }): JSXValue {
  const ir = () => props.node.data.ir;
  const meta = () => describeNode(ir());
  return (
    <div class="zeus-flow__node zeus-flow__node-pipeline" role="group" tabindex={0}
      data-id={props.node.id} data-testid={'graph-node-' + props.node.id}
      aria-label={meta().label + ' · ' + props.node.id} aria-keyshortcuts="Enter Space Delete Backspace">
      <div class={'studio-graph-node node-' + meta().type}>
        <div class="studio-graph-node-head">
          <span class="node-type-icon">
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <path d={meta().icon} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" />
            </svg>
          </span>
          <div class="node-title"><strong>{meta().label}</strong><small title={ir().nodeId}>{ir().nodeId}</small></div>
        </div>
        <p class="node-summary" title={meta().summary}>{meta().summary}</p>
        <div class="studio-graph-ports">
          {ir().inputs.map((item, index) => <Port id={props.node.id} item={item} output={false}
            vertical={props.vertical} position={100 * (index + 1) / (ir().inputs.length + 1)} />)}
          {ir().outputs.map((item, index) => <Port id={props.node.id} item={item} output
            vertical={props.vertical} position={100 * (index + 1) / (ir().outputs.length + 1)} />)}
        </div>
      </div>
    </div>
  );
}

function Control(props: { action: 'in' | 'out' | 'fit'; label: MessageKey; path: string }): JSXValue {
  return (
    <button type="button" class="zeus-flow__controls-button" data-control={props.action}
      data-testid={'canvas-' + props.action} aria-label={t(props.label)} title={t(props.label)}>
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <path d={props.path} fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" />
      </svg>
    </button>
  );
}

let canvasId = 0;
export function GraphCanvas(props: GraphCanvasProps): JSXValue {
  const help = 'studio-canvas-help-' + ++canvasId;
  const [hint, setHint] = createSignal<Hint>(null);
  let controller: ReturnType<typeof bindCanvas> | undefined;
  let live = true;
  const attach = (element: HTMLElement | null) => {
    if (element) queueMicrotask(() => {
      if (live && element.isConnected) controller = bindCanvas(element, props, setHint);
    });
  };
  createEffect(() => {
    props.nodes; props.edges; props.selectedId; props.layoutNonce; props.direction; props.viewMode; locale();
    controller?.schedule();
  });
  onCleanup(() => { live = false; controller?.dispose(); });
  return (
    <div class="studio-graph-wrap zeus-canvas zeus-flow" ref={attach} role="region" tabindex={0}
      aria-label={t('studio.canvas.ariaLabel')} aria-describedby={help}
      data-testid="graph-canvas" data-direction={props.direction ?? 'horizontal'}>
      <span class="canvas-help" id={help}>{t('studio.canvas.keyboardHelp')}</span>
      <div class="zeus-flow__pane">
        <div class="zeus-flow__viewport">
          <svg class="zeus-flow__edges" width="100%" height="100%" />
          <For each={props.nodes} by={(node: GraphNode) => node.id}>
            {(node: GraphNode) => <Card node={node} vertical={props.direction === 'vertical'} />}
          </For>
        </div>
        <div class="zeus-flow__selection" hidden />
      </div>
      <div class="zeus-flow__controls">
        <Control action="out" label="studio.canvas.zoomOut" path="M3 8h10" />
        <span data-zoom-label="" />
        <Control action="in" label="studio.canvas.zoomIn" path="M3 8h10M8 3v10" />
        <Control action="fit" label="studio.action.fitAllTitle" path="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" />
      </div>
      <div class="canvas-status" role="status" aria-live="polite">
        {hint() ? t(hint()!.key, { port: hint()?.port ?? '' }) : null}
      </div>
    </div>
  );
}
