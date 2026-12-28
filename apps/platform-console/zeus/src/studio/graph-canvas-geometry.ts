import type { GraphEdge, GraphNode } from '../../../src/studio/ir/types';
import { edgeId, findPort } from '../../../src/studio/ir/adapter';

export type Point = GraphNode['position'];
export type Size = NonNullable<GraphNode['measured']>;
export type Box = Point & Size;
export type View = Point & { zoom: number };
export type Port = { id: string; name: string; side: 'input' | 'output' };
export type Shape = Box & { anchors: Map<string, Point> };
export type Connection = { source: string; sourceHandle: string | null; target: string; targetHandle: string | null };

export const readable = (): View => ({ x: 14, y: 14, zoom: 0.9 });
export const world = (p: Point, view: View): Point => ({ x: (p.x - view.x) / view.zoom, y: (p.y - view.y) / view.zoom });
export const offset = (p: Point, d: Point): Point => ({ x: p.x + d.x, y: p.y + d.y });
export const delta = (to: Point, from: Point): Point => ({ x: to.x - from.x, y: to.y - from.y });

export function zoomAt(view: View, cursor: Point, multiplier: number, anchor = world(cursor, view)): View {
  // A fit may place a very long graph below the normal interactive floor.
  const zoom = Math.max(Math.min(view.zoom, 0.25), Math.min(1.75, view.zoom * multiplier));
  return { zoom, x: cursor.x - anchor.x * zoom, y: cursor.y - anchor.y * zoom };
}

export function fit(shapes: Iterable<Box>, frame: Size): View {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const { x, y, width, height } of shapes) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + width);
    bottom = Math.max(bottom, y + height);
  }
  if (left === Infinity || !frame.width || !frame.height) return readable();
  const zoom = Math.max(0.05, Math.min(1.75, frame.width / ((right - left) * 1.2), frame.height / ((bottom - top) * 1.2)));
  return { x: (frame.width - (left + right) * zoom) / 2, y: (frame.height - (top + bottom) * zoom) / 2, zoom };
}

export function reveal(view: View, node: Box, frame: Size): View {
  function shift(start: number, span: number, space: number) {
    if (span > space - 28) return 14 - start;
    return start < 14 ? 14 - start : Math.min(0, space - 14 - start - span);
  }
  return {
    zoom: view.zoom,
    x: view.x + shift(view.x + node.x * view.zoom, node.width * view.zoom, frame.width),
    y: view.y + shift(view.y + node.y * view.zoom, node.height * view.zoom, frame.height),
  };
}

export function anchorKey(side: Port['side'], name: string) { return side + ':' + name; }
export function anchor(shape: Shape, side: Port['side'], name: string) {
  const local = shape.anchors.get(anchorKey(side, name));
  return local && offset(shape, local);
}

// Plan one orthogonal route. The same algorithm handles both layouts by
// exchanging axes, including backward edges and loops in invalid drafts.
export function route(start: Point, end: Point, vertical: boolean, detour: number) {
  const swap = (p: Point) => vertical ? { x: p.y, y: p.x } : p;
  const a = swap(start), b = swap(end);
  const middle = (a.x + b.x) / 2;
  const forward = b.x - a.x >= 20;
  const points = forward
    ? [a, { x: middle, y: a.y }, { x: middle, y: b.y }, b]
    : [a, { x: a.x + 18, y: a.y }, { x: a.x + 18, y: detour },
      { x: b.x - 18, y: detour }, { x: b.x - 18, y: b.y }, b];
  const label = swap({ x: middle, y: forward ? (a.y + b.y) / 2 : detour });
  const path = points.map(swap);
  const pair = (p: Point) => p.x + ',' + p.y;
  let d = 'M' + pair(start);
  for (let i = 1; i < path.length - 1; ++i) {
    const corner = path[i];
    const into = delta(path[i - 1], corner);
    const out = delta(path[i + 1], corner);
    const radius = Math.min(7, Math.hypot(into.x, into.y) / 2, Math.hypot(out.x, out.y) / 2);
    const trim = (v: Point) => offset(corner, { x: Math.sign(v.x) * radius, y: Math.sign(v.y) * radius });
    if (radius) d += ' L' + pair(trim(into)) + ' Q' + pair(corner) + ' ' + pair(trim(out));
  }
  return { d: d + ' L' + pair(end), label };
}

export function edgeFor(nodes: GraphNode[], start: Port, end: Port): GraphEdge | null {
  if (start.side !== 'output' || end.side !== 'input') return null;
  const source = nodes.find(node => node.id === start.id);
  const target = nodes.find(node => node.id === end.id);
  if (!source || !target) return null;
  const from = findPort(source.data.ir, start.name, 'output');
  const to = findPort(target.data.ir, end.name, 'input');
  if (!from || !to) return null;
  const ir = { fromNode: source.id, fromPort: from.name, toNode: target.id, toPort: to.name, dataType: from.dataType };
  return {
    id: edgeId(ir), source: source.id, target: target.id, sourceHandle: from.name, targetHandle: to.name,
    label: from.dataType, data: { ir },
  };
}
