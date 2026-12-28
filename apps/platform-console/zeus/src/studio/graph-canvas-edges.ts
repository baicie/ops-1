import type { GraphEdge } from '../../../src/studio/ir/types';
import { t } from '../messages';
import { anchor, route, type Point, type Port, type Shape } from './graph-canvas-geometry';

function svg<K extends keyof SVGElementTagNameMap>(tag: K, name: string) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  element.setAttribute('class', name);
  return element;
}

function edgeElements(root: SVGSVGElement, id: string) {
  const group = svg('g', 'zeus-flow__edge');
  group.dataset.id = id;
  group.dataset.testid = 'graph-edge-' + id;
  group.setAttribute('role', 'button');
  group.setAttribute('tabindex', '0');
  const line = svg('path', 'zeus-flow__edge-path');
  const hit = svg('path', 'zeus-flow__edge-interaction');
  const label = svg('text', 'zeus-flow__edge-text');
  const box = svg('rect', 'zeus-flow__edge-textbg');
  box.setAttribute('rx', '4');
  box.setAttribute('height', '16');
  box.setAttribute('y', '-8');
  label.setAttribute('text-anchor', 'middle');
  label.setAttribute('dy', '0.34em');
  group.append(line, hit, box, label);
  root.append(group);
  return { group, line, hit, label, box };
}

// Stay in the SVG namespace and keep the focusable group stable across moves.
export function edgeLayer(root: SVGSVGElement) {
  const preview = svg('path', 'zeus-flow__connection-path');
  const lines = new Map<string, ReturnType<typeof edgeElements>>();
  root.append(preview);
  function draw(edges: GraphEdge[], shapes: Map<string, Shape>, vertical: boolean, selected: string | null) {
    const unused = new Set(lines.keys());
    for (const edge of edges) {
      const source = shapes.get(edge.source), target = shapes.get(edge.target);
      if (!source || !target) continue;
      const start = anchor(source, 'output', edge.sourceHandle ?? edge.data.ir.fromPort);
      const end = anchor(target, 'input', edge.targetHandle ?? edge.data.ir.toPort);
      if (!start || !end) continue;
      const far = (box: Shape) => vertical ? box.x + box.width : box.y + box.height;
      const { d, label } = route(start, end, vertical, Math.max(far(source), far(target)) + 24);
      const item = lines.get(edge.id) ?? edgeElements(root, edge.id);
      lines.set(edge.id, item);
      unused.delete(edge.id);
      item.line.setAttribute('d', d);
      item.hit.setAttribute('d', d);
      item.group.classList.toggle('selected', selected === edge.id);
      item.group.setAttribute('aria-pressed', String(selected === edge.id));
      const type = edge.label ?? edge.data.ir.dataType;
      item.group.setAttribute('aria-label', t('studio.canvas.edgeLabel', {
        from: edge.source + '.' + edge.data.ir.fromPort, to: edge.target + '.' + edge.data.ir.toPort, type,
      }));
      const width = Math.min(52, 12 + type.length * 7);
      const position = 'translate(' + label.x + ',' + label.y + ')';
      item.box.setAttribute('width', String(width));
      item.box.setAttribute('x', String(-width / 2));
      item.box.setAttribute('transform', position);
      item.label.setAttribute('transform', position);
      item.label.textContent = type.length > 6 ? type.slice(0, 5) + '…' : type;
    }
    for (const id of unused) { lines.get(id)!.group.remove(); lines.delete(id); }
  }
  function connect(shapes: Map<string, Shape>, port: Port | null, end: Point | null, vertical: boolean) {
    const source = port && shapes.get(port.id);
    const start = source && port && anchor(source, port.side, port.name);
    if (!start || !end) { preview.removeAttribute('d'); return; }
    const span = Math.max(32, Math.abs(vertical ? end.y - start.y : end.x - start.x) / 2);
    const dx = vertical ? 0 : span, dy = vertical ? span : 0;
    preview.setAttribute('d', 'M' + [start.x, start.y] + ' C' +
      [start.x + dx, start.y + dy] + ' ' + [end.x - dx, end.y - dy] + ' ' + [end.x, end.y]);
  }
  return { draw, connect };
}
