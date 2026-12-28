import { applyCanvasChanges, type CanvasChange } from '../../../src/studio/ir/canvas';
import type { GraphCanvasProps } from './GraphCanvas';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { locale, t } from '../messages';
import { anchorKey, delta, edgeFor, fit, offset, readable, reveal, world, zoomAt,
  type Point, type Port, type Shape, type Size } from './graph-canvas-geometry';
import { edgeLayer } from './graph-canvas-edges';

export type Hint = { key: MessageKey; port?: string } | null;
const nodeSelector = '.zeus-flow__node';
const edgeSelector = '.zeus-flow__edge';
const portSelector = '.zeus-flow__handle';
const target = (e: Event) => e.target instanceof Element ? e.target : null;
const center = (frame: Size) => ({ x: frame.width / 2, y: frame.height / 2 });
const portOf = (element: Element | null): Port | null => {
  const button = element?.closest<HTMLElement>(portSelector);
  const id = button?.dataset.nodeid, name = button?.dataset.handleid;
  return button && id && name ? { id, name, side: button.dataset.side === 'output' ? 'output' : 'input' } : null;
};

type Gesture = { start: Point; moved: boolean } & (
  { kind: 'pan'; origin: Point } | { kind: 'box' } | { kind: 'drag'; origins: Map<string, Point> } |
  { kind: 'wire'; port: Port } | { kind: 'pinch'; zoom: number; distance: number; anchor: Point }
);

export function bindCanvas(root: HTMLElement, props: GraphCanvasProps, announce: (hint: Hint) => void) {
  const pane = root.querySelector<HTMLElement>('.zeus-flow__pane')!;
  const stage = root.querySelector<HTMLElement>('.zeus-flow__viewport')!;
  const selection = root.querySelector<HTMLElement>('.zeus-flow__selection')!;
  const lines = edgeLayer(root.querySelector<SVGSVGElement>('.zeus-flow__edges')!);
  const zoomText = root.querySelector<HTMLElement>('[data-zoom-label]')!;
  const shapes = new Map<string, Shape>();
  const cards = new Map<string, HTMLElement>();
  const pointers = new Map<number, Point>();
  const captures = new Map<number, Element>();
  const selected = new Set<string>();
  let selectedEdge: string | null = null;
  let reported: string | null = null;
  let pending: Port | null = null;
  let gesture: Gesture | null = null;
  let frame: Size = { width: 0, height: 0 };
  let view = readable();
  let autoFit = false;
  let mode = '';
  let ignoreClick = false;
  let disposed = false;
  let raf: number | undefined;
  const vertical = () => props.direction === 'vertical';
  const point = (event: MouseEvent) => {
    const rect = root.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  function viewport() {
    stage.style.transform = 'translate(' + view.x + 'px,' + view.y + 'px) scale(' + view.zoom + ')';
    root.style.backgroundPosition = view.x + 'px ' + view.y + 'px';
    root.style.backgroundSize = Math.max(6, 18 * view.zoom) + 'px ' + Math.max(6, 18 * view.zoom) + 'px';
    root.dataset.zoom = String(view.zoom);
    zoomText.textContent = new Intl.NumberFormat(locale(), { style: 'percent' }).format(view.zoom);
  }
  function paint() {
    for (const [id, card] of cards) {
      const box = shapes.get(id);
      if (!box) continue;
      card.style.transform = 'translate(' + box.x + 'px,' + box.y + 'px)';
      card.classList.toggle('selected', selected.has(id));
      card.setAttribute('aria-current', String(selected.has(id)));
      card.firstElementChild?.classList.toggle('selected', selected.has(id));
      for (const port of card.querySelectorAll<HTMLElement>(portSelector)) {
        port.setAttribute('aria-pressed', String(id === pending?.id && port.dataset.side === pending?.side
          && port.dataset.handleid === pending?.name));
      }
    }
    lines.draw(props.edges, shapes, vertical(), selectedEdge);
  }
  function show(id: string | null) {
    const box = id && shapes.get(id);
    if (!box || !frame.width || !frame.height) return;
    view = reveal(view, box, frame);
    viewport();
  }

  // Only measured dimensions round-trip. View and transient drag positions
  // never enter the definition or generate edit history.
  function measure() {
    raf = undefined;
    if (disposed || document.hidden || !root.isConnected) return;
    const rect = pane.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    frame = { width: rect.width, height: rect.height };
    const nodes = new Map(props.nodes.map(node => [node.id, node]));
    const changes: CanvasChange[] = [];
    const found = new Set<string>();
    for (const card of stage.querySelectorAll<HTMLElement>(nodeSelector)) {
      const id = card.dataset.id!;
      const node = nodes.get(id);
      if (!node) continue;
      found.add(id);
      if (cards.get(id) !== card) {
        const previous = cards.get(id);
        if (previous) observer?.unobserve(previous);
        observer?.observe(card);
        cards.set(id, card);
      }
      const bounds = card.getBoundingClientRect();
      const width = card.offsetWidth || Math.round(bounds.width / view.zoom);
      const height = card.offsetHeight || Math.round(bounds.height / view.zoom);
      if (!width || !height) continue;
      const anchors = new Map<string, Point>();
      for (const handle of card.querySelectorAll<HTMLElement>(portSelector)) {
        const port = portOf(handle);
        if (!port) continue;
        const box = handle.getBoundingClientRect();
        anchors.set(anchorKey(port.side, port.name), {
          x: (box.left + box.width / 2 - bounds.left) / view.zoom,
          y: (box.top + box.height / 2 - bounds.top) / view.zoom,
        });
      }
      const current = shapes.get(id);
      const position = gesture?.kind === 'drag' && gesture.origins.has(id) && current ? current : node.position;
      shapes.set(id, { x: position.x, y: position.y, width, height, anchors });
      if (width !== node.measured?.width || height !== node.measured?.height) {
        changes.push({ id, type: 'dimensions', dimensions: { width, height } });
      }
    }
    for (const [id, card] of cards) {
      if (!found.has(id)) { observer?.unobserve(card); cards.delete(id); shapes.delete(id); selected.delete(id); }
    }
    const nextMode = [props.layoutNonce ?? 0, props.viewMode ?? 'readable', vertical()].join('/');
    const reset = nextMode !== mode && shapes.size > 0;
    if (reset) {
      if (mode) cancel();
      mode = nextMode;
      autoFit = props.viewMode === 'all';
      view = readable();
    }
    if (autoFit) view = fit(shapes.values(), frame);
    const primary = props.selectedId ?? null;
    const changed = primary !== reported;
    if (changed) {
      selected.clear();
      selectedEdge = null;
      if (primary && nodes.has(primary)) selected.add(primary);
      reported = primary;
    }
    if (pending && !nodes.get(pending.id)?.data.ir.outputs.some(port => port.name === pending?.name)) stopWire();
    if (selectedEdge && !props.edges.some(edge => edge.id === selectedEdge)) selectedEdge = null;
    if (!autoFit && (changed || reset)) show(primary);
    viewport();
    paint();
    const next = changes.length ? applyCanvasChanges(props.nodes, changes) : null;
    if (next) props.onNodesChange(next);
  }

  function schedule() {
    if (!disposed && raf === undefined && !document.hidden) raf = requestAnimationFrame(measure);
  }
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
  observer?.observe(pane);

  function choose(id: string | null, multi = false) {
    if (!multi) selected.clear();
    selectedEdge = null;
    if (id) {
      if (multi && selected.has(id)) selected.delete(id);
      else selected.add(id);
    }
    reported = id && selected.has(id) ? id : Array.from(selected).at(-1) ?? null;
    paint();
    props.onSelect(reported);
  }

  function stopWire(hint: Hint = null) {
    pending = null;
    lines.connect(shapes, null, null, vertical());
    announce(hint);
  }
  function wire(start: Port, end: Port) {
    if (props.readOnly) return;
    stopWire();
    if (start.side !== 'output' || end.side !== 'input') { announce({ key: 'studio.canvas.portDirection' }); return; }
    const edge = edgeFor(props.nodes, start, end);
    if (!edge) { announce({ key: 'studio.canvas.handleMissing' }); return; }
    const result = props.onConnectAttempt({
      source: start.id, sourceHandle: start.name, target: end.id, targetHandle: end.name,
    });
    if (!result.ok || disposed) return;
    if (props.edges.some(item => item.id === edge.id)) { announce({ key: 'studio.canvas.duplicateEdge' }); return; }
    props.onEdgesChange([...props.edges, edge]);
  }
  function selectPort(port: Port) {
    if (props.readOnly) return;
    if (port.side === 'output') {
      if (pending?.id === port.id && pending.name === port.name) stopWire();
      else { pending = port; announce({ key: 'studio.canvas.pickPort', port: port.id + '.' + port.name }); }
    } else if (pending) wire(pending, port);
    else stopWire({ key: 'studio.canvas.portDirection' });
    paint();
  }

  function remove() {
    if (props.readOnly) return;
    if (selectedEdge) {
      const edges = props.edges.filter(edge => edge.id !== selectedEdge);
      selectedEdge = null;
      if (edges.length !== props.edges.length) props.onEdgesChange(edges);
    } else if (selected.size) {
      const nodes = props.nodes.filter(node => !selected.has(node.id));
      const count = props.nodes.length - nodes.length;
      if (!count || !window.confirm(t(count === 1 ? 'studio.canvas.deleteConfirm.one' : 'studio.canvas.deleteConfirm.many',
        { count: new Intl.NumberFormat(locale()).format(count) }))) return;
      const edges = props.edges.filter(edge => !selected.has(edge.source) && !selected.has(edge.target));
      if (props.onDeleteNodes) props.onDeleteNodes(nodes, edges);
      else { props.onNodesChange(nodes); props.onEdgesChange(edges); }
    } else return;
    stopWire();
    choose(null);
    root.focus({ preventScroll: true });
  }

  function controls(action: string, at = center(frame)) {
    autoFit = action === 'fit';
    if (autoFit) view = fit(shapes.values(), frame);
    else view = zoomAt(view, at, action === 'in' ? 1.2 : 1 / 1.2);
    viewport();
  }

  function click(event: MouseEvent) {
    if (ignoreClick && event.detail) { ignoreClick = false; return; }
    const element = target(event);
    const action = element?.closest<HTMLElement>('[data-control]')?.dataset.control;
    if (action) { controls(action); return; }
    const port = portOf(element);
    if (port) { selectPort(port); return; }
    stopWire();
    const edge = element?.closest<SVGGElement>(edgeSelector);
    if (edge) {
      selected.clear();
      reported = null;
      selectedEdge = edge.dataset.id!;
      edge.focus({ preventScroll: true });
      paint();
      props.onSelect(null);
      return;
    }
    const card = element?.closest<HTMLElement>(nodeSelector);
    (card ?? root).focus({ preventScroll: true });
    choose(card?.dataset.id ?? null, !!card && (event.shiftKey || event.ctrlKey || event.metaKey));
  }

  function key(event: KeyboardEvent) {
    if (event.defaultPrevented || event.altKey || event.isComposing) return;
    const element = target(event);
    if (event.key === 'Escape') {
      event.preventDefault();
      if (gesture || pending) cancel();
      else choose(null);
      return;
    }
    if (element?.closest('[data-control]') || gesture) return;
    const port = portOf(element);
    const card = element?.closest<HTMLElement>(nodeSelector);
    const edge = element?.closest<SVGGElement>(edgeSelector);
    if (event.key === 'Enter' || event.key === ' ') {
      if (!(card || edge)) return;
      event.preventDefault();
      if (!event.repeat) {
        if (port) selectPort(port);
        else if (edge) edge.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        else choose(card!.dataset.id!, event.shiftKey || event.ctrlKey || event.metaKey);
      }
      return;
    }
    if (event.ctrlKey || event.metaKey) return;
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      if (port || event.repeat || (edge && edge.dataset.id !== selectedEdge)
        || (card && !selected.has(card.dataset.id!))) return;
      remove();
      return;
    }
    if (['+', '=', '-', '0'].includes(event.key)) {
      event.preventDefault();
      controls(event.key === '0' ? 'fit' : event.key === '-' ? 'out' : 'in');
      return;
    }
    const arrows: Record<string, Point> = {
      ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 }, ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 },
    };
    const direction = arrows[event.key];
    if (!direction || port || edge) return;
    event.preventDefault();
    autoFit = false;
    if (card && !selected.has(card.dataset.id!)) choose(card.dataset.id!);
    if (selected.size) {
      const step = event.shiftKey ? 10 : 1;
      const changes = props.nodes.filter(node => selected.has(node.id)).map(node => ({
        type: 'position', id: node.id, position: offset(node.position, { x: direction.x * step, y: direction.y * step }),
      }));
      const next = applyCanvasChanges(props.nodes, changes);
      if (next) {
        const lead = next.find(node => node.id === (card?.dataset.id ?? reported));
        const shape = lead && shapes.get(lead.id);
        if (shape && lead) { view = reveal(view, { ...shape, ...lead.position }, frame); viewport(); }
        props.onNodesChange(next);
      }
    } else {
      view = { ...view, x: view.x - direction.x * 40, y: view.y - direction.y * 40 };
      viewport();
    }
  }

  function release() {
    gesture = null;
    selection.hidden = true;
    pointers.clear();
    root.removeAttribute('data-gesture');
    for (const [id, element] of captures) {
      if (element.hasPointerCapture?.(id)) element.releasePointerCapture(id);
    }
    captures.clear();
  }
  function cancel() {
    if (gesture?.kind === 'drag') {
      for (const [id, origin] of gesture.origins) Object.assign(shapes.get(id) ?? {}, origin);
    }
    ignoreClick = !!gesture?.moved;
    release();
    stopWire();
    paint();
  }
  function pinch() {
    const [a, b] = pointers.values();
    return { midpoint: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
  }

  function down(event: PointerEvent) {
    ignoreClick = false;
    const element = target(event);
    if (!element || element.closest('.zeus-flow__controls') || (event.button !== 0 && event.button !== 1)) return;
    if (pointers.size >= 2 || (pointers.size && event.pointerType !== 'touch')) return;
    const start = point(event);
    pointers.set(event.pointerId, start);
    if (element.setPointerCapture) {
      try {
        element.setPointerCapture(event.pointerId);
        captures.set(event.pointerId, element);
      } catch { /* Pointer already released. The gesture still works inside the pane. */ }
    }
    if (pointers.size === 2) {
      const { midpoint, distance } = pinch();
      if (gesture?.kind === 'drag') {
        for (const [id, origin] of gesture.origins) Object.assign(shapes.get(id) ?? {}, origin);
      }
      stopWire();
      selection.hidden = true;
      gesture = { kind: 'pinch', start, moved: true, zoom: view.zoom, distance, anchor: world(midpoint, view) };
      paint();
      return;
    }
    const port = portOf(element);
    const id = element.closest<HTMLElement>(nodeSelector)?.dataset.id;
    if (port && !props.readOnly && event.button === 0) gesture = { kind: 'wire', start, moved: false, port };
    else if (id && event.button === 0) {
      const origins = new Map<string, Point>();
      for (const node of props.nodes) {
        if (selected.has(id) ? selected.has(node.id) : node.id === id) origins.set(node.id, node.position);
      }
      gesture = { kind: 'drag', start, moved: false, origins };
    } else if (event.shiftKey && event.button === 0) gesture = { kind: 'box', start, moved: false };
    else gesture = { kind: 'pan', start, moved: false, origin: view };
  }

  function move(event: PointerEvent) {
    const active = gesture;
    if (!active || !pointers.has(event.pointerId)) return;
    const cursor = point(event);
    pointers.set(event.pointerId, cursor);
    const shift = delta(cursor, active.start);
    if (!active.moved && Math.hypot(shift.x, shift.y) < 3) return;
    active.moved = true;
    root.dataset.gesture = active.kind;
    if (active.kind === 'box') {
      selection.hidden = false;
      selection.style.left = Math.min(cursor.x, active.start.x) + 'px';
      selection.style.top = Math.min(cursor.y, active.start.y) + 'px';
      selection.style.width = Math.abs(shift.x) + 'px';
      selection.style.height = Math.abs(shift.y) + 'px';
      return;
    }
    if (active.kind === 'wire') {
      lines.connect(shapes, active.port, world(cursor, view), vertical());
      return;
    }
    autoFit = false;
    if (active.kind === 'pinch') {
      const { midpoint, distance } = pinch();
      view = zoomAt(view, midpoint, active.zoom / view.zoom * distance / active.distance, active.anchor);
    } else if (active.kind === 'pan') view = { zoom: view.zoom, ...offset(active.origin, shift) };
    else {
      for (const [id, origin] of active.origins) {
        const box = shapes.get(id);
        if (box) Object.assign(box, offset(origin, { x: shift.x / view.zoom, y: shift.y / view.zoom }));
      }
      paint();
    }
    viewport();
  }

  function up(event: PointerEvent) {
    const active = gesture;
    if (!active || !pointers.has(event.pointerId)) return;
    move(event);
    release();
    if (!active.moved) return;
    ignoreClick = true;
    if (active.kind === 'box') {
      const a = world(active.start, view), b = world(point(event), view);
      stopWire();
      selected.clear();
      selectedEdge = null;
      for (const [id, box] of shapes) {
        if (box.x >= Math.min(a.x, b.x) && box.y >= Math.min(a.y, b.y)
          && box.x + box.width <= Math.max(a.x, b.x) && box.y + box.height <= Math.max(a.y, b.y)) selected.add(id);
      }
      reported = Array.from(selected).at(-1) ?? null;
      paint();
      props.onSelect(reported);
    } else if (active.kind === 'wire') {
      const hit = document.elementFromPoint?.(event.clientX, event.clientY) ?? target(event);
      const end = hit && root.contains(hit) ? portOf(hit) : null;
      if (end) wire(active.port, end);
      else stopWire();
      paint();
    } else if (active.kind === 'drag') {
      const shift = delta(point(event), active.start);
      const changes = Array.from(active.origins, ([id, origin]) => ({
        id, type: 'position', position: offset(origin, { x: shift.x / view.zoom, y: shift.y / view.zoom }),
      }));
      const next = applyCanvasChanges(props.nodes, changes);
      if (next) props.onNodesChange(next);
      if (active.origins.size === 1) choose(changes[0].id);
    }
  }

  function wheel(event: WheelEvent) {
    event.preventDefault();
    if (gesture || !Number.isFinite(event.deltaY)) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? frame.height : 1;
    autoFit = false;
    view = zoomAt(view, point(event), Math.exp(-event.deltaY * unit * 0.002));
    viewport();
  }
  const focus = (event: FocusEvent) => {
    if (!gesture) show(target(event)?.closest<HTMLElement>(nodeSelector)?.dataset.id ?? null);
  };
  const visibility = () => { if (document.hidden) cancel(); else schedule(); };
  const handlers = new AbortController();
  const signal = handlers.signal;
  root.addEventListener('click', click, { signal });
  root.addEventListener('dblclick', event => {
    if (!target(event)?.closest('.zeus-flow__controls, .zeus-flow__node, .zeus-flow__edge')) {
      controls(event.shiftKey ? 'out' : 'in', point(event));
    }
  }, { signal });
  root.addEventListener('keydown', key, { signal });
  root.addEventListener('pointerdown', down, { signal });
  root.addEventListener('pointermove', move, { signal });
  root.addEventListener('pointerup', up, { signal });
  root.addEventListener('pointercancel', cancel, { signal });
  root.addEventListener('lostpointercapture', () => { if (gesture) cancel(); }, { signal });
  root.addEventListener('focusin', focus, { signal });
  root.addEventListener('wheel', wheel, { passive: false, signal });
  window.addEventListener('resize', schedule, { signal });
  window.addEventListener('blur', cancel, { signal });
  document.addEventListener('visibilitychange', visibility, { signal });
  schedule();
  return {
    schedule,
    dispose() {
      disposed = true;
      if (raf !== undefined) cancelAnimationFrame(raf);
      observer?.disconnect();
      handlers.abort();
      release();
      cards.clear();
      shapes.clear();
    },
  };
}
