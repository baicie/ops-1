import { createMemo, createSignal } from '@zeus-js/zeus';
import type { PipelineDefinition } from '@opsweave/platform-client/contracts';
import { fromGraph, toGraph, type LayoutDirection } from '../../../src/studio/ir/adapter';
import type { GraphNode, StudioGraph } from '../../../src/studio/ir/types';
import { validatePipeline } from '../../../src/studio/ir/validation';
import { t, locale } from '../messages';
import { edgeFor, type Connection } from './graph-canvas-geometry';

interface Frame { graph: StudioGraph; direction: LayoutDirection }
const frame = (data: PipelineDefinition, direction: LayoutDirection): Frame => ({ graph: toGraph(data, direction), direction });

// Key order in PostgreSQL JSONB need not match a browser edit. Array order
// remains significant for both node and edge digests.
export function content(data: PipelineDefinition) {
  return JSON.stringify([data.nodes, data.edges], (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
}

export function editorHistory(source: PipelineDefinition, nodeId: string | null) {
  const [base, setBase] = createSignal(source);
  const [current, setCurrent] = createSignal(frame(source, 'vertical'));
  const [past, setPast] = createSignal<Frame[]>([]);
  const [future, setFuture] = createSignal<Frame[]>([]);
  const [selection, select] = createSignal(nodeId);
  const [reset, setReset] = createSignal(0);
  const [layoutNonce, setLayoutNonce] = createSignal(0);
  const [mode, setMode] = createSignal<'all' | 'readable'>('readable');
  const [invalid, setInvalid] = createSignal(false);
  const graph = () => current().graph;
  const value = createMemo(() => fromGraph(base(), graph()));
  const signature = createMemo(() => content(value()));
  const dirty = createMemo(() => invalid() || signature() !== content(base()));
  const selected = createMemo(() => value().nodes.find(n => n.nodeId === selection()) ?? null);
  const issues = createMemo(() => { locale(); return validatePipeline(value()).errors; });
  const [connectionError, setConnectionError] = createSignal('');

  function focus(view: 'readable' | 'all' = mode()) {
    setMode(view);
    setLayoutNonce(n => n + 1);
  }

  function restore(next: Frame) {
    setInvalid(false);
    setCurrent(next);
    if (!next.graph.nodes.some(node => node.id === selection())) select(null);
    setReset(n => n + 1);
    setConnectionError('');
    focus();
  }

  function edit(next: StudioGraph, direction = current().direction) {
    setPast(rows => [...rows.slice(-29), current()]);
    setFuture([]);
    setCurrent({ graph: next, direction });
    setConnectionError('');
  }

  function layout(direction: LayoutDirection) {
    edit(toGraph(value(), direction), direction);
    focus();
  }

  function move(nodes: GraphNode[]) {
    // Dragged positions and measurements are local to this frame.
    setCurrent({ ...current(), graph: { ...graph(), nodes } });
  }

  function configure(key: string, input: unknown) {
    const nodes = graph().nodes.map(node => {
      if (node.id !== selection()) return node;
      const ir = node.data.ir;
      return { ...node, data: { ir: { ...ir, config: { ...ir.config, [key]: input } } } };
    });
    edit({ ...graph(), nodes });
  }

  function undo() {
    const row = past().at(-1);
    if (!row || invalid()) return;
    setFuture(rows => [current(), ...rows]);
    setPast(rows => rows.slice(0, -1));
    restore(row);
  }

  function redo() {
    const row = future()[0];
    if (!row || invalid()) return;
    setPast(rows => [...rows, current()]);
    setFuture(rows => rows.slice(1));
    restore(row);
  }

  function replace(data: PipelineDefinition) {
    setBase(data);
    setPast([]);
    setFuture([]);
    restore(frame(data, current().direction));
  }

  function connect(c: Connection) {
    const edge = edgeFor(graph().nodes, { side: 'output', id: c.source, name: c.sourceHandle ?? '' },
      { side: 'input', id: c.target, name: c.targetHandle ?? '' });
    let error = '';
    if (!edge) error = t('studio.canvas.handleMissing');
    else if (graph().edges.some(row => row.id === edge.id)) error = t('studio.canvas.duplicateEdge');
    else {
      const next = { nodes: graph().nodes, edges: [...graph().edges, edge] };
      // Allow repairing one broken edge at a time. Existing unrelated errors
      // must not make a disconnected draft impossible to repair.
      const existing = new Set(issues().map(row => JSON.stringify(row)));
      const failure = validatePipeline(fromGraph(base(), next)).errors.find(row => !existing.has(JSON.stringify(row)));
      if (failure) error = failure.message;
    }
    setConnectionError(error);
    return { ok: !error, error };
  }

  return { value, base, setBase, dirty, signature, current, graph, select, selected, edit, move, configure, invalid,
    setInvalid, layout, mode, focus, layoutNonce, reset, issues, connectionError, connect, replace, past, future, undo, redo };
}
