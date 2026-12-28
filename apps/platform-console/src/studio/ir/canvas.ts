import type { GraphNode } from './types';

/** Measurement and position updates from the canvas controller. */
export interface CanvasChange {
  /** Updates without a matching node are ignored. */
  id?: string;
  type: string;
  position?: { x: number; y: number };
  dragging?: boolean;
  dimensions?: { width: number; height: number };
}

/**
 * Keep node sizes in sync with DOM measurements. Only commit settled positions
 * to avoid recording every frame of a drag in the editor's history.
 * Return null for duplicate observations so rendering can settle.
 */
export function applyCanvasChanges(nodes: GraphNode[], changes: CanvasChange[]): GraphNode[] | null {
  const next = [...nodes];
  let changed = false;
  for (const change of changes) {
    const index = next.findIndex((node) => node.id === change.id);
    if (index < 0) continue;
    const current = next[index];
    if (change.type === 'position' && change.position && !change.dragging) {
      if (current.position.x !== change.position.x || current.position.y !== change.position.y) {
        next[index] = { ...current, position: change.position };
        changed = true;
      }
    } else if (change.type === 'dimensions' && change.dimensions) {
      const measured = current.measured;
      if (!measured || measured.width !== change.dimensions.width || measured.height !== change.dimensions.height) {
        next[index] = { ...current, measured: { ...change.dimensions } };
        changed = true;
      }
    }
  }
  return changed ? next : null;
}
