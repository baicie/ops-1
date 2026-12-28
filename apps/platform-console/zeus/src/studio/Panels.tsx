import { createEffect, createMemo, createSignal, For, onCleanup, type JSXValue } from '@zeus-js/zeus';
import type { PipelineDefinition, PipelineNode, PipelinePreview, PreviewIssue } from '@opsweave/platform-client/contracts';
import { statusForCode } from '@opsweave/ui/status-tone';
import { definitionDiff } from '../../../src/studio/ir/diff';
import { locale, t } from '../messages';
import { Button } from '../ui/button';
import './panels.css';

const count = (n: number) => new Intl.NumberFormat(locale()).format(n);

interface ConfigProps {
  node: PipelineNode;
  readOnly: boolean;
  onChange: (key: string, value: unknown) => void;
  onValidityChange: (invalid: boolean) => void;
}

function ConfigField(props: {
  name: string; type: string; value: unknown; readOnly: boolean;
  change: (name: string, value: unknown) => void;
  validity: (name: string, invalid: boolean) => void;
}): JSXValue {
  const name = props.name;
  const id = props.type + '-' + name;
  const initial = props.value;
  const numeric = typeof initial === 'number';
  const checkbox = typeof initial === 'boolean';
  const json = !numeric && !checkbox && typeof initial !== 'string';
  const text = (value: unknown) => json ? JSON.stringify(value, null, 2) : String(value);
  const [invalid, setInvalid] = createSignal(false);
  let field: HTMLInputElement | HTMLTextAreaElement | null = null;
  let accepted = JSON.stringify(initial);
  const bind = (control: typeof field) => {
    field = control;
    if (control && json) control.value = text(initial);
  };
  function validity(value: boolean) {
    setInvalid(value);
    props.validity(name, value);
  }

  // The editor replaces the graph on each valid edit. Its echo must not
  // replace a focused input or reformat JSON while the caret is inside it.
  createEffect(() => {
    const value = props.value;
    const next = JSON.stringify(value);
    if (next === accepted || !field) return;
    accepted = next;
    if (checkbox) (field as HTMLInputElement).checked = value === true;
    else field.value = text(value);
    validity(false);
  });
  onCleanup(() => props.validity(name, false));

  function edit(event: Event) {
    if (props.readOnly || !field || event.currentTarget !== field) return;
    let parsed: unknown = field.value;
    if (checkbox) parsed = (field as HTMLInputElement).checked;
    if (numeric) {
      parsed = (field as HTMLInputElement).valueAsNumber;
      if (!Number.isFinite(parsed)) { validity(true); return; }
    }
    if (json) {
      try {
        parsed = JSON.parse(field.value, (_, value: unknown) => {
          if (typeof value === 'number' && !Number.isFinite(value)) throw new RangeError();
          return value;
        });
      }
      catch { validity(true); return; }
    }
    validity(false);
    const next = JSON.stringify(parsed);
    if (next === accepted) return;
    accepted = next;
    props.change(name, parsed);
  }

  return (
    <label for={id} class={checkbox ? 'config-checkbox' : ''}>
      {!checkbox ? <span>{json ? t('studio.config.jsonLabel', { label: name }) : name}</span> : null}
      {checkbox ? <input id={id} ref={bind} data-config-key={name} type="checkbox"
        checked={initial === true} disabled={props.readOnly} onChange={edit} /> : json ?
        <textarea id={id} ref={bind} data-config-key={name} rows={5} disabled={props.readOnly}
          spellcheck={false} aria-invalid={invalid() ? 'true' : 'false'}
          aria-describedby={invalid() ? id + '-error' : undefined} onInput={edit} />
        : <input id={id} ref={bind} data-config-key={name} type={numeric ? 'number' : 'text'} value={text(initial)}
          step={numeric ? 'any' : undefined} disabled={props.readOnly} aria-invalid={invalid() ? 'true' : 'false'}
          aria-describedby={invalid() ? id + '-error' : undefined} onInput={edit} />}
      {checkbox ? <span>{name}</span> : null}
      {invalid() ? <span class="text-danger small" id={id + '-error'} role="alert">
        {t(numeric ? 'studio.config.invalidNumber' : 'studio.config.invalidJson')}
      </span> : null}
    </label>
  );
}

export function NodeConfigForm(props: ConfigProps): JSXValue {
  const keys = () => Object.keys(props.node.config);
  const errors = new Set<string>();
  function validity(key: string, invalid: boolean) {
    const previous = errors.size > 0;
    if (invalid) errors.add(key);
    else errors.delete(key);
    if (previous !== (errors.size > 0)) props.onValidityChange(!previous);
  }
  return (
    <div class="studio-node-config" data-testid="node-config">
      <div class="config-form">
        {!keys().length ? <p class="muted small">{t('studio.config.empty')}</p> : null}
        <For each={keys()} by={(key: string) => key}>
          {(key: string) => <ConfigField name={key} type={props.node.type} value={props.node.config[key]}
            readOnly={props.readOnly} change={props.onChange} validity={validity} />}
        </For>
      </div>
      <details class="advanced">
        <summary>{t('studio.inspector.advanced')}</summary>
        <p class="mono small">{props.node.type} · {t('studio.inspector.typeVersion', { version: count(props.node.typeVersion) })}</p>
        <pre>{JSON.stringify(props.node.config, null, 2)}</pre>
      </details>
      <h3>{t('studio.inspector.ports')}</h3>
      <ul class="port-list">
        {props.node.inputs.map(port => <li><span>{port.name}</span><code>{port.dataType}</code>
          <small>{t(port.required ? 'studio.port.inputRequired' : 'studio.port.input')}</small></li>)}
        {props.node.outputs.map(port => <li><span>{port.name}</span><code>{port.dataType}</code>
          <small>{t(port.nullable ? 'studio.port.outputNullable' : 'studio.port.output')}</small></li>)}
      </ul>
    </div>
  );
}

interface PreviewProps {
  sample: string;
  onSample: (next: string) => void;
  result: PipelinePreview | null;
  busy: boolean;
  disabled: boolean;
  onRun: () => void;
  onSelect?: (nodeId: string) => void;
}

function issueCode(issue: PreviewIssue) {
  return /^[A-Z][A-Z0-9_]{0,95}$/.test(issue.code) ? issue.code : '';
}

function previewStatus(status: string) {
  if (status === 'INVALID') return t('studio.inspector.serverRejected');
  if (status === 'PARTIAL') return t('state.partial');
  if (status === 'NO_DATA') return t('state.noData');
  return t(statusForCode(status)?.labelKey ?? 'status.unknown');
}

function PreviewResult(props: { result: PipelinePreview; select?: (nodeId: string) => void }): JSXValue {
  const result = props.result;
  const elapsed = () => new Intl.NumberFormat(locale(), { style: 'unit', unit: 'millisecond', unitDisplay: 'short' }).format(result.elapsedMs);
  return (
    <div>
      <div class="preview-summary" data-status={result.status} data-records={result.processedRecords}
        data-node-count={result.nodeOutputs.length}>
        <strong>{previewStatus(result.status)}</strong>
        <span>{t('studio.preview.recordCount', { count: count(result.processedRecords) })}</span>
        <span>{elapsed()}</span>
        {result.truncated ? <span class="tag">{t('studio.preview.truncated')}</span> : null}
      </div>
      {result.errors.length ? <ul class="validation-list">
        {result.errors.map(issue => <li>
          <button type="button" disabled={!issue.nodeId || !props.select} data-testid="preview-issue"
            onClick={() => { if (issue.nodeId) props.select?.(issue.nodeId); }}>
            <strong>{issueCode(issue)}</strong>
            <span>{issue.nodeId} {t('studio.inspector.serverRejected')}</span>
          </button>
        </li>)}
      </ul> : null}
      <div class="preview-grid">
        {result.nodeOutputs.map(node => <article class="panel preview-node" data-node-id={node.nodeId}
          data-output-count={node.outputCount} data-input-count={node.inputCount} data-error-count={node.errors.length}>
          <div class="pipeline-node-head"><strong>{node.nodeId}</strong><span class="tag">{count(node.outputCount)}</span></div>
          <small class="mono">{node.nodeType}</small>
          <p class="muted small">{t('studio.preview.nodeFlow', {
            input: count(node.inputCount), output: count(node.outputCount), ms: count(node.durationMs),
          })}</p>
          {node.errors.map(issue => <p class="text-danger small"><code>{issueCode(issue)}</code> {t('status.failed')}</p>)}
          <pre>{JSON.stringify(node.sampleRows, null, 2)}</pre>
        </article>)}
      </div>
    </div>
  );
}

export function PreviewPanel(props: PreviewProps): JSXValue {
  const disabled = () => props.busy || props.disabled;
  let sample: HTMLTextAreaElement | null = null;
  const bind = (element: HTMLTextAreaElement | null) => {
    sample = element;
    if (element) element.value = props.sample;
  };
  createEffect(() => {
    const value = props.sample;
    if (sample && sample.value !== value) sample.value = value;
  });
  function edit(event: Event) {
    if (!props.busy) props.onSample((event.currentTarget as HTMLTextAreaElement).value);
  }
  const output = () => {
    const result = props.result;
    return result ? <PreviewResult result={result} select={props.onSelect} />
      : <p class="muted small">{t('studio.preview.notAJob')}</p>;
  };
  return (
    <section class="panel panel-pad studio-preview zeus-preview" aria-label={t('studio.preview.ariaLabel')}
      aria-busy={props.busy ? 'true' : 'false'}>
      <div class="panel-head">
        <div><h2>{t('studio.preview.title')}</h2><p class="muted small">{t('studio.preview.description')}</p></div>
        <Button testId="preview-run" variant="secondary" size="sm" disabled={disabled()}
          label={props.busy ? t('studio.preview.running') : t('studio.preview.run')}
          onPress={() => { if (!disabled()) props.onRun(); }} />
      </div>
      <label class="preview-input"><span>{t('studio.preview.sampleLabel')}</span>
        <textarea rows={6} ref={bind} data-testid="preview-input" disabled={props.busy} onInput={edit} />
      </label>
      {output()}
    </section>
  );
}

export function ConflictDiff(props: { local: PipelineDefinition; server: PipelineDefinition }): JSXValue {
  const diff = createMemo(() => definitionDiff(props.local, props.server, locale()));
  const empty = () => !diff().nodes.length && !diff().edgesAdded.length && !diff().edgesRemoved.length;
  return (
    <div class="conflict-diff zeus-diff" role="region" aria-label={t('studio.conflict.ariaLabel')} tabindex={0}>
      {empty() ? <p class="muted small">{t('studio.conflict.noDifference')}</p> : null}
      {diff().nodes.map(node => <div class="diff-node" data-node-id={node.nodeId}>
        <div class="diff-node-head">
          <strong>{node.label}</strong><span class="mono">{node.nodeId}</span>
          <span class={'tag diff-' + node.kind}>{t(node.kind === 'changed' ? 'studio.diff.changed'
            : node.kind === 'added' ? 'studio.diff.added' : 'studio.diff.removed')}</span>
        </div>
        {node.changes.map(change => <div class="diff-field">
          <code>{change.path}</code>
          <span><em>{t('studio.conflict.yours')}</em> {change.local}</span>
          <span><em>{t('studio.conflict.server')}</em> {change.server}</span>
        </div>)}
      </div>)}
      {diff().edgesAdded.length ? <p class="small"><strong>{t('studio.conflict.edgesServerOnly')}</strong> {diff().edgesAdded.join(', ')}</p> : null}
      {diff().edgesRemoved.length ? <p class="small"><strong>{t('studio.conflict.edgesLocalOnly')}</strong> {diff().edgesRemoved.join(', ')}</p> : null}
    </div>
  );
}
