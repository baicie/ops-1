import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSignal, render } from '@zeus-js/zeus';
import type { PipelineNode } from '@opsweave/platform-client/contracts';
import type { GraphNode, GraphEdge } from '../../src/studio/ir/types';
import { GraphCanvas, type Connection } from '../src/studio/GraphCanvas';
import { edgeFor, fit, route, world, zoomAt } from '../src/studio/graph-canvas-geometry';
import { setLocale, t } from '../src/messages';

const input = { name: 'raw', dataType: 'json', required: true };
const output = { name: 'records', dataType: 'json', nullable: false };
const start = { side: 'output', id: 'source', name: output.name } as const;
const end = { side: 'input', id: 'parse', name: input.name } as const;
function node(id: string, type: string, x: number, inputs = [input], outputs = [output]): GraphNode {
  const ir: PipelineNode = { nodeId: id, type, typeVersion: 1, inputs, outputs, config: {} };
  return { id, type: 'pipeline', position: { x, y: 40 }, data: { ir } };
}
function graph() {
  return [
    node('source', 'builtin.source.http_json', 30, []),
    node('parse', 'builtin.parse.json', 290),
    node('sink', 'builtin.sink.dataset', 550, [input], []),
  ];
}
const root = () => document.querySelector<HTMLElement>('[data-testid="graph-canvas"]')!;
const query = (selector: string) => root().querySelector<HTMLElement>(selector)!;
const card = (id: string) => query('.zeus-flow__node[data-id="' + id + '"]');
const handle = (id: string, side: string) => query('[data-nodeid="' + id + '"][data-side="' + side + '"]');
const from = () => handle('source', 'output');
const to = () => handle('parse', 'input');
const line = () => query('.zeus-flow__edge');
const zoom = () => Number(root().dataset.zoom);
const transform = () => query('.zeus-flow__viewport').style.transform;
let dispose: (() => void) | undefined;
let frame: { width: number; height: number };
let resize: () => void;
let serial = 0;
const disconnect = vi.fn();
const scheduled = new Map<number, FrameRequestCallback>();

async function flush() {
  for (let count = 0; count < 6; ++count) {
    await Promise.resolve();
    const callbacks = Array.from(scheduled.values());
    scheduled.clear();
    for (const callback of callbacks) callback(100);
  }
  expect(scheduled.size, 'frame loop must settle').toBe(0);
}

async function mount(options: { connected?: boolean; selected?: string; fallback?: boolean; empty?: boolean } = {}) {
  const host = document.body.appendChild(document.createElement('div'));
  const [nodes, setNodes] = createSignal<GraphNode[]>(options.empty ? [] : graph());
  const [edges, setEdges] = createSignal<GraphEdge[]>(options.connected ? [edgeFor(nodes(), start, end)!] : []);
  const [selected, select] = createSignal<string | null>(options.selected ?? null);
  const [mode, setMode] = createSignal<'readable' | 'all'>('readable');
  const [direction, setDirection] = createSignal<'horizontal' | 'vertical'>('horizontal');
  const [nonce, setNonce] = createSignal(0);
  const change = vi.fn((value: GraphNode[]) => { setNodes(value); });
  const update = vi.fn((value: GraphEdge[]) => { setEdges(value); });
  const remove = vi.fn((remaining: GraphNode[], links: GraphEdge[]) => { setNodes(remaining); setEdges(links); });
  const connect = vi.fn((_proposal: Connection) => ({ ok: true }));
  const pick = vi.fn((id: string | null) => { select(id); });
  const stop = render(() => <GraphCanvas nodes={nodes()} edges={edges()} selectedId={selected()}
    onNodesChange={change} onEdgesChange={update} onDeleteNodes={options.fallback ? undefined : remove}
    onSelect={pick} onConnectAttempt={connect} direction={direction()} viewMode={mode()} layoutNonce={nonce()} />, host);
  dispose = () => { stop(); host.remove(); dispose = undefined; };
  await flush();
  return { nodes, setNodes, edges, setEdges, selected, select, pick, remove, connect, change, update, setMode, setDirection, setNonce };
}

function key(element: Element, value: string, shiftKey = false) {
  element.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: value, shiftKey }));
}
function pointer(element: Element, action: string, x: number, y: number, id = 1, pointerType = 'mouse') {
  const event = new MouseEvent('pointer' + action, { bubbles: true, clientX: x, clientY: y, button: 0 });
  Object.defineProperties(event, { pointerId: { value: id }, pointerType: { value: pointerType } });
  element.dispatchEvent(event);
}

beforeEach(() => {
  frame = { width: 660, height: 430 };
  setLocale('en');
  disconnect.mockClear();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    scheduled.set(++serial, callback);
    return serial;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => scheduled.delete(id));
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    unobserve() {}
    disconnect() { disconnect(); }
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.matches('.zeus-canvas, .zeus-flow__pane')) return new DOMRect(0, 0, frame.width, frame.height);
    const scale = zoom() || 0.9;
    if (this.matches('.zeus-flow__handle')) {
      const output = this.dataset.side === 'output';
      const vertical = root().dataset.direction === 'vertical';
      return new DOMRect((vertical ? 101 : output ? 202 : 0) * scale - 5, (vertical ? output ? 110 : 0 : 90) * scale - 5, 10, 10);
    }
    return new DOMRect(0, 0, 202 * scale, 110 * scale);
  });
});
afterEach(() => {
  dispose?.();
  scheduled.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('measures once, renders labelled SVG and reveals the initial and subsequent external selection', async () => {
  const model = await mount({ connected: true, selected: 'sink' });
  expect(model.change).toHaveBeenCalledTimes(1);
  expect(model.nodes()[0].measured).toEqual({ width: 202, height: 110 });
  expect(card('sink').classList.contains('selected')).toBe(true);
  expect(card('sink').querySelector('.studio-graph-node.selected')).toBeTruthy();
  expect(card('sink').getAttribute('aria-current')).toBe('true');
  expect(transform()).not.toContain('translate(14px,14px)');
  expect(root().getAttribute('aria-label')).toBe(t('studio.canvas.ariaLabel'));
  expect(document.getElementById(root().getAttribute('aria-describedby')!)?.textContent).toBe(t('studio.canvas.keyboardHelp'));
  expect(line().namespaceURI).toBe('http://www.w3.org/2000/svg');
  expect(line().getAttribute('aria-label')).toContain('source.records');
  expect(query('.zeus-flow__edge-path').getAttribute('d')).toContain('M232,130');
  model.select('source');
  await flush();
  expect(card('source').classList.contains('selected')).toBe(true);
  expect(card('sink').classList.contains('selected')).toBe(false);
  expect(model.pick).not.toHaveBeenCalled();
  resize();
  await flush();
  expect(model.change).toHaveBeenCalledTimes(1);
  setLocale('zh-CN');
  await flush();
  expect(query('[data-control="in"]').getAttribute('aria-label')).toBe(t('studio.canvas.zoomIn'));
  expect(card('source').textContent).toContain(t('studio.nodeType.httpSource'));
});

it('round-trips changed node data without losing identity, projects fallback types and does not mutate IR', async () => {
  const model = await mount();
  const previous = model.nodes()[0];
  const next = { ...previous, data: { ir: { ...previous.data.ir, type: 'extension.custom' } } };
  model.setNodes([next, ...model.nodes().slice(1)]);
  await flush();
  expect(card('source').textContent).toContain('custom');
  expect(card('source').textContent).toContain(t('studio.nodeType.custom'));
  expect(previous.data.ir.type).toBe('builtin.source.http_json');
  card('source').querySelector<HTMLElement>('.studio-graph-node')!.click();
  expect(model.selected()).toBe('source');
  query('.zeus-flow__pane').click();
  expect(model.selected()).toBeNull();
});

it('waits for a nonzero frame and supports a late graph and changing orientation', async () => {
  frame.width = 0;
  const model = await mount({ empty: true });
  model.setNodes(graph());
  await flush();
  expect(model.change).not.toHaveBeenCalled();
  frame.width = 720;
  resize();
  await flush();
  expect(model.change).toHaveBeenCalledTimes(1);
  model.setDirection('vertical');
  model.setNodes(model.nodes().map((item, i) => ({ ...item, position: { x: 120, y: 40 + 150 * i } })));
  model.setEdges([edgeFor(model.nodes(), start, end)!]);
  await flush();
  expect(from().classList.contains('zeus-flow__handle-bottom')).toBe(true);
  expect(to().classList.contains('zeus-flow__handle-top')).toBe(true);
  expect(to().style.left).toBe('50%');
  expect(query('.zeus-flow__edge-path').getAttribute('d')).toContain('M221,150');
});

it('commits only the final graph-space drag and cancels an interrupted gesture without an edit', async () => {
  const model = await mount({ connected: true });
  model.change.mockClear();
  const before = query('.zeus-flow__edge-path').getAttribute('d');
  pointer(card('source'), 'down', 50, 50);
  pointer(root(), 'move', 140, 95);
  expect(card('source').style.transform).toContain('130px,90px');
  expect(query('.zeus-flow__edge-path').getAttribute('d')).not.toBe(before);
  expect(model.change).not.toHaveBeenCalled();
  pointer(root(), 'cancel', 140, 95);
  expect(card('source').style.transform).toContain('30px,40px');
  pointer(card('source'), 'down', 50, 50);
  pointer(root(), 'move', 140, 95);
  pointer(root(), 'up', 140, 95);
  await flush();
  expect(model.change).toHaveBeenCalledTimes(1);
  expect(model.nodes()[0].position).toEqual({ x: 130, y: 90 });
  expect(model.selected()).toBe('source');
  expect(model.update).not.toHaveBeenCalled();
});

it('anchors zoom at the pointer, pans, fits on demand, preserves manual movement and resets the viewport', async () => {
  const model = await mount();
  expect(zoom()).toBe(0.9);
  const wheel = new WheelEvent('wheel', { deltaY: -1000, clientX: 14, clientY: 14, cancelable: true });
  root().dispatchEvent(wheel);
  expect(wheel.defaultPrevented).toBe(true);
  expect(zoom()).toBe(1.75);
  expect(transform()).toContain('translate(14px,14px)');
  pointer(root(), 'down', 10, 10);
  pointer(root(), 'up', 43, 55);
  expect(transform()).toContain('translate(47px,59px)');
  model.setMode('all');
  await flush();
  const all = zoom();
  expect(all).toBeCloseTo(660 / (722 * 1.2));
  frame.width = 500;
  resize();
  await flush();
  expect(zoom()).toBeLessThan(all);
  query('[data-control="in"]').click();
  const manual = zoom();
  frame.width = 400;
  resize();
  await flush();
  expect(zoom()).toBe(manual);
  model.setNonce(1);
  await flush();
  expect(zoom()).toBeLessThan(manual);
  model.setMode('readable');
  await flush();
  expect(zoom()).toBe(0.9);
  key(root(), 'ArrowLeft');
  expect(transform()).toContain('translate(54px,14px)');
  key(root(), '0');
  expect(zoom()).toBeCloseTo(400 / (722 * 1.2));
  key(root(), '+');
  key(root(), '-');
  expect(zoom()).toBeCloseTo(400 / (722 * 1.2));
  expect(model.change).toHaveBeenCalledTimes(1);
});

it('pinches around the touch midpoint and does not turn a pinch into a drag commit', async () => {
  const model = await mount();
  pointer(card('source'), 'down', 100, 120, 1, 'touch');
  pointer(root(), 'down', 200, 120, 2, 'touch');
  pointer(root(), 'move', 250, 120, 2, 'touch');
  expect(zoom()).toBeCloseTo(1.35);
  pointer(root(), 'up', 250, 120, 2, 'touch');
  expect(model.change).toHaveBeenCalledTimes(1);
});

it('selects enclosed nodes in screen coordinates and cancels the next box without edits', async () => {
  const model = await mount();
  const begin = new MouseEvent('pointerdown', { clientX: 10, clientY: 10, bubbles: true, shiftKey: true });
  Object.defineProperty(begin, 'pointerId', { value: 1 });
  root().dispatchEvent(begin);
  pointer(root(), 'up', 500, 175);
  await flush();
  expect(document.querySelectorAll('.zeus-flow__node.selected')).toHaveLength(2);
  root().dispatchEvent(begin);
  pointer(root(), 'move', 200, 200);
  expect(query('.zeus-flow__selection').hidden).toBe(false);
  key(root(), 'Escape');
  expect(query('.zeus-flow__selection').hidden).toBe(true);
  expect(model.change).toHaveBeenCalledTimes(1);
  expect(model.update).not.toHaveBeenCalled();
});

it('selects two output/input ports with the keyboard and delegates every legal proposal to the editor', async () => {
  const model = await mount();
  key(to(), 'Enter');
  expect(root().textContent).toContain(t('studio.canvas.portDirection'));
  expect(model.connect).not.toHaveBeenCalled();
  key(from(), 'Enter');
  expect(from().getAttribute('aria-pressed')).toBe('true');
  key(to(), 'Enter');
  await flush();
  expect(model.connect).toHaveBeenCalledWith({ source: 'source', target: 'parse', sourceHandle: 'records', targetHandle: 'raw' });
  expect(model.edges()).toEqual([edgeFor(model.nodes(), start, end)]);
  expect(model.update).toHaveBeenCalledTimes(1);
  from().click();
  to().click();
  expect(model.update).toHaveBeenCalledTimes(1);
  expect(root().textContent).toContain(t('studio.canvas.duplicateEdge'));
  key(from(), ' ');
  key(from(), 'Escape');
  expect(from().getAttribute('aria-pressed')).toBe('false');
});

it('rejects reverse drags and editor refusals and makes an approved connection only once', async () => {
  const model = await mount();
  pointer(to(), 'down', 200, 10);
  pointer(from(), 'up', 10, 10);
  expect(model.connect).not.toHaveBeenCalled();
  model.connect.mockReturnValueOnce({ ok: false });
  pointer(from(), 'down', 10, 10);
  pointer(root(), 'move', 180, 80);
  expect(query('.zeus-flow__connection-path').hasAttribute('d')).toBe(true);
  pointer(to(), 'up', 200, 100);
  expect(model.update).not.toHaveBeenCalled();
  expect(query('.zeus-flow__connection-path').hasAttribute('d')).toBe(false);
  pointer(from(), 'down', 10, 10);
  pointer(to(), 'up', 200, 100);
  expect(model.update).toHaveBeenCalledTimes(1);
});

it('moves nodes by keyboard and confirms one atomic multi-selection deletion with incident edges', async () => {
  const model = await mount({ connected: true });
  const ask = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
  key(card('source'), 'Enter');
  key(card('source'), 'ArrowRight', true);
  await flush();
  expect(model.nodes()[0].position).toEqual({ x: 40, y: 40 });
  key(card('parse'), 'Enter', true);
  await flush();
  expect(document.querySelectorAll('.zeus-flow__node.selected')).toHaveLength(2);
  key(card('parse'), 'Delete');
  expect(ask).toHaveBeenCalledWith(t('studio.canvas.deleteConfirm.many', { count: 2 }));
  expect(model.remove).not.toHaveBeenCalled();
  key(card('parse'), 'Backspace');
  await flush();
  expect(model.remove).toHaveBeenCalledTimes(1);
  expect(model.nodes().map(item => item.id)).toEqual(['sink']);
  expect(model.edges()).toEqual([]);
  expect(model.selected()).toBeNull();
  expect(model.update).not.toHaveBeenCalled();
});

it('supports the original deletion callbacks and removes a focused selected edge independently', async () => {
  const model = await mount({ connected: true, fallback: true });
  key(line(), 'Enter');
  key(line(), 'Delete');
  await flush();
  expect(model.edges()).toEqual([]);
  expect(model.nodes()).toHaveLength(3);
  model.setEdges([edgeFor(model.nodes(), start, end)!]);
  await flush();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  card('source').click();
  key(card('source'), 'Delete');
  expect(model.nodes()).toHaveLength(2);
  expect(model.edges()).toEqual([]);
  expect(model.update).toHaveBeenCalledTimes(2);
});

it('cancels observers, scheduled layout and late pointer and key events on disposal', async () => {
  const model = await mount();
  const saved = root();
  pointer(card('source'), 'down', 0, 0);
  pointer(root(), 'move', 20, 10);
  resize();
  expect(scheduled.size).toBe(1);
  dispose?.();
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(scheduled.size).toBe(0);
  resize();
  pointer(saved, 'up', 40, 20);
  key(saved, 'Delete');
  await flush();
  expect(model.change).toHaveBeenCalledTimes(1);
  expect(model.pick).not.toHaveBeenCalled();
});

it('keeps the zoom anchor invariant and supports backward routes, missing ports and empty fit', () => {
  const view = { x: 14, y: -29, zoom: 0.9 };
  const cursor = { x: 156, y: 200 };
  const after = zoomAt(view, cursor, 1.3);
  expect(world(cursor, after).x).toBeCloseTo(world(cursor, view).x);
  expect(world(cursor, after).y).toBeCloseTo(world(cursor, view).y);
  expect(fit([], frame).zoom).toBe(0.9);
  expect(route(cursor, { x: 20, y: 5 }, false, 350).d).toContain('350');
  expect(edgeFor(graph(), start, { ...end, name: 'missing' })).toBeNull();
});
