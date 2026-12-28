import { expect, it } from 'vitest';
import data from '../../src/studio/ir/fixtures/pipeline-definition.json';
import type { PipelineDefinition } from '@opsweave/platform-client/contracts';
import { content, editorHistory } from '../src/studio/history';

const source = data as PipelineDefinition;

it('does not persist measurements, drag, selection or layout and keeps the IR order', () => {
  const input = { ...source, nodes: [...source.nodes].reverse() };
  const h = editorHistory(input, null);
  h.select(input.nodes[0].nodeId);
  h.move(h.graph().nodes.map(n => ({ ...n, measured: { width: 10, height: 10 }, position: { x: 99, y: 88 } })));
  expect(h.past()).toHaveLength(0);
  h.layout('horizontal');
  expect(h.dirty()).toBe(false);
  expect(h.value().nodes).toEqual(input.nodes);
  expect(h.value().digest).toBe('');
  expect(h.value().status).toBe('DRAFT');
  h.undo();
  expect(h.current().direction).toBe('vertical');
  expect(h.graph().nodes[0].measured?.height).toBe(10);
  h.redo();
  expect(h.current().direction).toBe('horizontal');
  expect(content(h.value())).toBe(content(input));
});

it('limits history, restores deletions in one step and isolates draft replacements', () => {
  const h = editorHistory(source, source.nodes[0].nodeId);
  for (let n = 0; n < 35; n++) h.configure('local', n);
  expect(h.past()).toHaveLength(30);
  h.edit({ nodes: [], edges: [] });
  expect(h.selected()).toBeNull();
  h.undo();
  expect(h.graph().nodes).toHaveLength(source.nodes.length);
  expect(h.graph().edges).toHaveLength(source.edges.length);
  expect(h.dirty()).toBe(true);
  h.setInvalid(true);
  h.redo();
  expect(h.graph().nodes.length).toBeGreaterThan(0);
  h.replace(source);
  expect(h.dirty()).toBe(false);
  expect(h.past()).toHaveLength(0);
  expect(h.future()).toHaveLength(0);
});

it('rejects duplicate ports and missing handles while allowing disconnected edge repair', () => {
  const h = editorHistory(source, null);
  const first = h.graph().edges[0];
  const connection = { source: first.source, target: first.target, sourceHandle: first.sourceHandle!, targetHandle: first.targetHandle! };
  expect(h.connect(connection).ok).toBe(false);
  h.edit({ nodes: h.graph().nodes, edges: [] });
  expect(h.connect({ ...connection, sourceHandle: null }).ok).toBe(false);
  expect(h.connect(connection).ok).toBe(true);
});
