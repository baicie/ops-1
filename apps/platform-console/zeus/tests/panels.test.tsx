import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSignal, render } from '@zeus-js/zeus';
import type { PipelineDefinition, PipelineNode, PipelinePreview } from '@opsweave/platform-client/contracts';
import { ConflictDiff, NodeConfigForm, PreviewPanel } from '../src/studio/Panels';
import { setLocale, t } from '../src/messages';
import { definitionDiff } from '../../src/studio/ir/diff';

const node: PipelineNode = {
  nodeId: 'example', type: 'builtin.parse.json', typeVersion: 1,
  inputs: [{ name: 'raw', dataType: 'json', required: true }],
  outputs: [{ name: 'records', dataType: 'json', nullable: true }],
  config: { timeoutSeconds: 15, enabled: true, name: 'some', mappings: { id: 'id' }, rules: [1], other: null },
};
const definition: PipelineDefinition = {
  pipelineId: 'sample', name: 'sample', digest: '', status: 'DRAFT', revision: 1, nodes: [node], edges: [],
  schemaVersion: 'pipeline.opsweave.io/v1', createdAt: '2026-01-01T00:00:00Z',
};
const output = {
  nodeId: node.nodeId, nodeType: node.type, inputCount: 3, outputCount: 2, durationMs: 5,
  errors: [], sampleRows: [{ value: '<b>sample</b>' }],
};
const preview: PipelinePreview = {
  previewId: 'sample', status: 'COMPLETED', processedRecords: 3, elapsedMs: 8,
  truncated: false, errors: [], nodeOutputs: [output],
};
const query = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const field = (name: string) => query('[data-config-key="' + name + '"]') as HTMLInputElement;
const byId = (id: string) => query('[data-testid="' + id + '"]');
const body = () => document.body.textContent ?? '';
let root: HTMLDivElement;
let stop: () => void;

function edit(control: HTMLInputElement | HTMLTextAreaElement, value: string) {
  control.value = value;
  control.dispatchEvent(new Event('input', { bubbles: true }));
}

async function settle() {
  for (let i = 0; i < 4; ++i) await Promise.resolve();
}

function mountForm(readOnly = false) {
  const [current, setCurrent] = createSignal(node);
  const [locked, setLocked] = createSignal(readOnly);
  const change = vi.fn((key: string, value: unknown) => {
    setCurrent({ ...current(), config: { ...current().config, [key]: value } });
  });
  const validity = vi.fn<(invalid: boolean) => void>();
  stop = render(() => <NodeConfigForm node={current()} readOnly={locked()} onChange={change} onValidityChange={validity} />, root);
  return { current, setCurrent, change, validity, setLocked };
}

function mountPreview() {
  const [sample, setSample] = createSignal('[]');
  const [result, setResult] = createSignal<PipelinePreview | null>(null);
  const [busy, setBusy] = createSignal(false);
  const [disabled, setDisabled] = createSignal(false);
  const run = vi.fn(() => setBusy(true));
  const select = vi.fn();
  const input = vi.fn((value: string) => setSample(value));
  stop = render(() => <PreviewPanel sample={sample()} result={result()} busy={busy()} disabled={disabled()}
    onSample={input} onRun={run} onSelect={select} />, root);
  return { sample, input, setSample, setResult, setBusy, setDisabled, run, select };
}

async function runPreview() {
  const button = byId('preview-run') as HTMLElementTagNameMap['zw-button'];
  await button.componentOnReady();
  button.querySelector('button')!.click();
  await settle();
}

beforeEach(() => {
  root = document.body.appendChild(document.createElement('div'));
  setLocale('en');
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  stop?.();
  root.remove();
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it('preserves field types, current focus and typed JSON formatting across controlled updates', async () => {
  const model = mountForm();
  expect(field('timeoutSeconds').type).toBe('number');
  expect(field('enabled').type).toBe('checkbox');
  expect(field('mappings').tagName).toBe('TEXTAREA');
  expect(JSON.parse(field('mappings').value)).toEqual({ id: 'id' });
  expect(field('other').value).toBe('null');
  expect(field('name').labels?.[0].textContent).toBe('name');
  edit(field('timeoutSeconds'), '0');
  field('enabled').click();
  const name = field('name');
  name.focus();
  edit(name, 'some text');
  name.setSelectionRange(4, 4);
  await settle();
  expect(document.activeElement).toBe(name);
  expect(name.selectionStart).toBe(4);
  const mappings = field('mappings');
  mappings.focus();
  const raw = '{  "next": 2 }';
  edit(mappings, raw);
  edit(field('other'), '["test"]');
  await settle();
  expect(document.activeElement).toBe(mappings);
  expect(mappings.value).toBe(raw);
  expect(model.current().config).toEqual({
    timeoutSeconds: 0, enabled: false, name: 'some text', mappings: { next: 2 }, rules: [1], other: ['test'],
  });
  expect(model.change).toHaveBeenCalledTimes(5);
  expect(model.validity).not.toHaveBeenCalled();
  expect(query('.advanced pre').textContent).toContain('some text');
  expect(query('.port-list').textContent).toContain(t('studio.port.inputRequired'));
  expect(query('.port-list').textContent).toContain(t('studio.port.outputNullable'));
});

it('tracks all invalid fields together and never promotes an empty number to a measured zero', async () => {
  const model = mountForm();
  edit(field('timeoutSeconds'), '');
  edit(field('mappings'), '{');
  edit(field('rules'), 'bad');
  edit(field('rules'), '[1e999]');
  await settle();
  expect(model.change).not.toHaveBeenCalled();
  expect(model.current().config.timeoutSeconds).toBe(15);
  expect(model.validity.mock.calls).toEqual([[true]]);
  expect(document.querySelectorAll('[aria-invalid="true"]')).toHaveLength(3);
  expect(body()).toContain(t('studio.config.invalidNumber'));
  edit(field('rules'), '[3]');
  edit(field('name'), 'second');
  edit(field('timeoutSeconds'), '10.5');
  setLocale('zh-CN');
  await settle();
  expect(model.validity.mock.calls).toEqual([[true]]);
  expect(field('mappings').value).toBe('{');
  expect(body()).toContain(t('studio.config.invalidJson'));
  expect(document.getElementById(field('mappings').getAttribute('aria-describedby')!)?.textContent).toBe(t('studio.config.invalidJson'));
  edit(field('mappings'), '{}');
  await settle();
  expect(model.current().config.timeoutSeconds).toBe(10.5);
  expect(model.validity.mock.calls).toEqual([[true], [false]]);
  expect(query('[role="alert"]')).toBeNull();
});

it('keeps published values read-only and accepts a fresh editor state without replaying changes', async () => {
  const model = mountForm(true);
  expect(Array.from(document.querySelectorAll<HTMLInputElement>('[data-config-key]')).every(el => el.disabled)).toBe(true);
  edit(field('name'), 'injected');
  expect(model.change).not.toHaveBeenCalled();
  model.setLocked(false);
  model.setCurrent({ ...node, config: { ...node.config, name: 'restored', timeoutSeconds: 16 } });
  await settle();
  expect(field('name').value).toBe('restored');
  expect(field('timeoutSeconds').value).toBe('16');
  expect(model.change).not.toHaveBeenCalled();
  edit(field('rules'), '{broken');
  model.setCurrent({ ...node, config: {} });
  await settle();
  expect(model.validity.mock.calls).toEqual([[true], [false]]);
  expect(body()).toContain(t('studio.config.empty'));
  expect(query('[data-config-key]')).toBeNull();
});

it('treats samples as controlled text, locks a pending request and never sends requests directly', async () => {
  const model = mountPreview();
  const text = byId('preview-input') as HTMLTextAreaElement;
  expect(text.value).toBe('[]');
  expect(body()).toContain(t('studio.preview.notAJob'));
  model.setDisabled(true);
  await runPreview();
  expect(model.run).not.toHaveBeenCalled();
  edit(text, '[{"value":4}]');
  expect(model.input).toHaveBeenLastCalledWith('[{"value":4}]');
  expect(model.sample()).toBe('[{"value":4}]');
  model.setDisabled(false);
  await runPreview();
  await runPreview();
  expect(model.run).toHaveBeenCalledTimes(1);
  expect(text.disabled).toBe(true);
  expect(query('.studio-preview').getAttribute('aria-busy')).toBe('true');
  edit(text, 'ignored');
  expect(model.input).toHaveBeenCalledTimes(1);
  model.setBusy(false);
  model.setSample('[]');
  await settle();
  expect(text.value).toBe('[]');
});

it('keeps wire facts on the preview and never renders sample strings as markup', async () => {
  const model = mountPreview();
  model.setResult(preview);
  await settle();
  expect(query('.preview-summary').dataset).toMatchObject({ status: 'COMPLETED', records: '3', nodeCount: '1' });
  expect(query('.preview-node').dataset).toMatchObject({ nodeId: 'example', inputCount: '3', outputCount: '2', errorCount: '0' });
  expect(query('.preview-node pre b')).toBeNull();
  expect(query('.preview-node pre').textContent).toContain('<b>sample</b>');
  setLocale('zh-CN');
  await settle();
  expect(body()).toContain(t('status.completed'));
  model.setResult({ ...preview, truncated: true, processedRecords: 0, nodeOutputs: [] });
  await settle();
  expect(query('.preview-summary').dataset.records).toBe('0');
  expect(query('.preview-node')).toBeNull();
  expect(body()).toContain(t('studio.preview.truncated'));
  model.setResult(null);
  await settle();
  expect(query('.preview-summary')).toBeNull();
});

it('shows only safe error codes and localized failures, including broken previews and issue selection', async () => {
  const model = mountPreview();
  const errors = [{ code: 'PREVIEW_TRANSFORM_FAILED', message: 'do not render', nodeId: 'map' },
    { code: 'do not render', message: 'do not render' }];
  model.setResult({ ...preview, status: 'FAILED', errors, nodeOutputs: [{ ...output, errors }] });
  await settle();
  expect(body()).not.toContain('do not render');
  expect(body()).toContain('PREVIEW_TRANSFORM_FAILED');
  expect(query('.preview-node').dataset.errorCount).toBe('2');
  byId('preview-issue').click();
  expect(model.select).toHaveBeenCalledWith('map');
  model.setResult({ ...preview, status: 'INVALID', errors, nodeOutputs: [] });
  await settle();
  expect(query('.preview-summary').textContent).toContain(t('studio.inspector.serverRejected'));
  model.setResult({ ...preview, status: 'UNFAMILIAR' });
  await settle();
  expect(query('.preview-summary').textContent).toContain(t('status.unknown'));
});

it('compares local and server facts through the original redaction rules and responds to locale changes', async () => {
  const [server, setServer] = createSignal<PipelineDefinition>({ ...definition, nodes: [{ ...node,
    config: { timeoutSeconds: 29, token: 'sensitive-test-value', mappings: { endpoint: 'hidden' } },
  }] });
  stop = render(() => <ConflictDiff local={definition} server={server()} />, root);
  expect(query('.diff-field')).toBeTruthy();
  expect(body()).toContain(t('studio.diff.changed'));
  expect(body()).toContain(t('studio.diff.absent'));
  expect(body()).toContain('timeoutSeconds');
  expect(body()).toContain('29');
  expect(body()).toContain('[REDACTED]');
  expect(body()).not.toContain('sensitive-test-value');
  expect(body()).not.toContain('hidden');
  setLocale('zh-CN');
  await settle();
  expect(body()).toContain(t('studio.diff.absent'));
  expect(body()).toContain(t('studio.nodeType.parseJson'));
  expect(definitionDiff(definition, definition).nodes).toEqual([]);
  setServer(definition);
  await settle();
  expect(body()).toContain(t('studio.conflict.noDifference'));
  expect(query('.diff-node')).toBeNull();
});

it('labels both node and edge directions without exposing node configurations', () => {
  const edge = { fromNode: 'a', fromPort: 'out', toNode: 'b', toPort: 'in', dataType: 'json' };
  const local = { ...definition, edges: [edge], nodes: [{ ...node, nodeId: 'a' }] };
  const server = { ...definition, edges: [{ ...edge, toNode: 'c' }], nodes: [{ ...node, nodeId: 'c' }] };
  stop = render(() => <ConflictDiff local={local} server={server} />, root);
  expect(query('[data-node-id="a"] .diff-added').textContent).toBe(t('studio.diff.added'));
  expect(query('[data-node-id="c"] .diff-removed').textContent).toBe(t('studio.diff.removed'));
  expect(body()).toContain(t('studio.conflict.edgesLocalOnly'));
  expect(body()).toContain(t('studio.conflict.edgesServerOnly'));
  expect(body()).not.toContain('some');
});
