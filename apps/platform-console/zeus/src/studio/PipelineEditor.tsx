import { createMemo, createSignal, For, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { getPipelineExecutionOrder } from '../../../src/studio/ir/topology';
import { at, number } from '../nodes/model';
import { t } from '../messages';
import { useSession } from '../session';
import { Button } from '../ui/button';
import { studioActions, type DocumentState } from './actions';
import { ConflictDiff, NodeConfigForm, PreviewPanel } from './Panels';
import { describeNode, GraphCanvas } from './GraphCanvas';
import './editor.css';

interface EditorProps {
  doc: DocumentState;
  node: string | null;
  manage: boolean;
  open: (draft: string) => void;
  published: () => void;
  deny: () => void;
}

export function PipelineEditor({ doc, node, manage, open, published, deny }: EditorProps): JSXValue {
  const s = studioActions(useSession(), doc, node, open, published, deny);
  const { h } = s;
  const [preview, setPreview] = createSignal(false);
  const [list, setList] = createSignal(false);
  const order = createMemo(() => {
    if (!list()) return [];
    const { orderedNodes, topologyStatus } = getPipelineExecutionOrder(h.value());
    return orderedNodes.map((node, i) => ({ node, position: topologyStatus === 'VALID' ? i + 1 : null }));
  });
  const locked = () => !s.editable() || h.invalid();
  const historyLocked = () => h.invalid() || !!s.busy() || (!!s.recovery() && !s.editable());
  const select = (next: string | null) => { if (!h.invalid()) h.select(next); };
  const prompt = () => (!h.dirty() && !s.busy()) || window.confirm(t('studio.error.leave'));
  const unload = (event: BeforeUnloadEvent) => {
    if (!h.dirty() && !s.busy()) return;
    event.preventDefault();
    event.returnValue = '';
  };
  const confirmLeave = (event: Event) => {
    if (!event.defaultPrevented && !prompt()) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  const leave = (event: MouseEvent) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey
      || !(event.target instanceof Element) || !event.target.closest('a[href]')) return;
    confirmLeave(event);
  };
  document.addEventListener('opsweave:command-navigation', confirmLeave);
  document.addEventListener('click', leave, true);
  window.addEventListener('beforeunload', unload);
  onCleanup(() => {
    document.removeEventListener('opsweave:command-navigation', confirmLeave);
    document.removeEventListener('click', leave, true);
    window.removeEventListener('beforeunload', unload);
  });
  const pick = (event: Event) => {
    const target = event.currentTarget as HTMLSelectElement;
    if (!s.busy() && prompt()) open(target.value);
    else target.value = s.draft()?.draftId ?? '';
  };
  const draft = () => s.draft()?.status === 'DRAFT';
  const direction = () => h.current().direction;
  const known = (id?: string | null) => !!id && h.value().nodes.some(node => node.nodeId === id);
  const problems = createMemo(() => [
    ...h.issues().map(issue => ({ code: issue.code, nodeId: issue.nodeId, detail: issue.message })),
    ...(s.checked()?.errors ?? []).map(issue => ({
      code: issue.code, nodeId: issue.nodeId, detail: t('studio.inspector.serverRejected'),
    })),
  ]);
  return (
    <div class="page-stack" data-testid="studio-ready">
      <div class="z-stage-heading">
        <div class="z-stage-summary">
          <strong>{doc.source.name}</strong>
          <code>{doc.source.pipelineId}</code>
          <span>{t('studio.meta.revision', { revision: number(h.base().revision) })}</span>
          <span>{draft() ? t('studio.header.draftVersion', { version: number(s.draft()!.version) })
            : t('studio.header.publishedReadOnly')}</span>
          {draft() ? <strong data-testid="studio-save-state" data-dirty={String(h.dirty())}>
            {t(h.dirty() ? 'studio.header.unsavedChanges' : 'studio.header.saved')}</strong> : null}
        </div>
        {manage && s.rows().length ? <label class="z-picker">
          <span>{t('studio.drafts.title')} · {number(s.rows().length)}</span>
          <select aria-label={t('studio.drafts.pickerLabel')} disabled={!!s.busy()} onChange={pick} data-testid="studio-draft">
            <option value="" selected={!s.draft()}>{t('studio.drafts.openPublished')}</option>
            <For each={s.rows()} by={row => row.draftId + '/' + row.version}>{row =>
              <option value={row.draftId} selected={row.draftId === s.draft()?.draftId}>
                {row.draftId.slice(0, 8)} · {t('studio.drafts.option', { version: number(row.version), age: at(row.updatedAt) })}
              </option>}
            </For>
          </select>
        </label> : null}
      </div>
      <div role="group" aria-label={t('studio.toolbar.aria')} class="z-stage-actions">
        <Button variant="secondary" label={t('studio.action.undo')} testId="studio-undo" disabled={!h.past().length || historyLocked()} onPress={h.undo} />
        <Button variant="secondary" label={t('studio.action.redo')} testId="studio-redo" disabled={!h.future().length || historyLocked()} onPress={h.redo} />
        <Button variant="secondary" label={t('studio.action.autoLayout')} testId="studio-layout" disabled={h.invalid()} onPress={() => h.layout(direction())} />
        <Button variant="secondary" label={t(direction() === 'vertical' ? 'studio.action.horizontal' : 'studio.action.vertical')} testId="studio-rotate"
          disabled={h.invalid()} onPress={() => h.layout(direction() === 'vertical' ? 'horizontal' : 'vertical')} />
        <Button variant="secondary" label={t('studio.action.readable')} pressed={h.mode() === 'readable'} onPress={() => h.focus('readable')} />
        <Button variant="secondary" label={t('studio.action.fitAll')} testId="studio-fit" pressed={h.mode() === 'all'} onPress={() => h.focus('all')} />
        {manage ? <Button variant="secondary" label={t('studio.action.preview')} pressed={preview()} testId="studio-preview"
          onPress={() => setPreview(value => !value)} /> : null}
        {manage && !s.draft() ? <Button variant="primary" label={t('studio.action.createDraft')} testId="studio-create"
          disabled={!s.active() || !!s.recovery()} onPress={() => void s.run('create')} /> : null}
        {draft() ? <div class="z-draft-actions">
          <Button variant="secondary" label={t(s.busy() === 'save' ? 'studio.action.saving' : 'studio.action.saveDraft')}
            testId="studio-save" disabled={locked() || !!s.recovery() || !h.dirty()} onPress={() => void s.run('save')} />
          <Button variant="secondary" label={t(s.busy() === 'validate' ? 'studio.action.validating' : 'studio.action.validate')}
            testId="studio-validate" disabled={locked() || !!s.recovery()} onPress={() => void s.run('validate')} />
          <Button variant="primary" label={t(s.busy() === 'publish' ? 'studio.action.publishing' : 'studio.action.publish')}
            testId="studio-publish" disabled={!s.publishable()} onPress={() => void s.run('publish')} />
        </div> : null}
      </div>
      {s.message() ? <p class="z-studio-notice" data-testid="studio-notice" role="status">{s.message()}</p> : null}
      {s.error() ? <p role="alert" data-testid="studio-failure">{t(s.error()!)}</p> : null}
      {s.recovery() ? <section class="panel panel-pad z-conflict" data-testid="studio-conflict">
        <h2 role="alert">{t(s.recovery() === 'unconfirmed' ? 'studio.error.unconfirmed' : 'ui.conflict.title')}</h2>
        <p>{t('studio.conflict.localPreserved', {
          version: s.latest() ? number(s.latest()!.version) : t('studio.conflict.unknownVersion'),
        })}</p>
        {s.latest() ? <ConflictDiff local={h.value()} server={s.latest()!.definition} /> : null}
        <div class="z-stage-actions">
          {s.recovery() === 'conflict' && s.latest()?.status === 'DRAFT' ? (
            <Button variant="secondary" label={t('studio.action.keepEditing')} testId="studio-keep-editing"
              disabled={!s.active()} onPress={s.keepEditing} />
          ) : null}
          <Button variant="secondary" label={t('action.refresh')} testId="studio-check" disabled={!s.active() || h.invalid()} onPress={() => void s.verify()} />
          {s.latest() ? <Button variant="secondary" label={t('studio.action.reloadLatest')} testId="studio-discard" disabled={!s.active()} onPress={s.adopt} /> : null}
          {s.latest()?.status === 'DRAFT' ? <Button variant="secondary" label={t('studio.action.useLocalRetry')} testId="studio-overwrite"
            disabled={!s.active() || h.invalid()} onPress={() => void s.run('save', true)} /> : null}
        </div>
      </section> : null}
      {preview() && manage ? <PreviewPanel sample={s.sample()} onSample={s.changeSample} result={s.previewResult()}
        busy={s.busy() === 'preview'} disabled={!s.active() || h.invalid() || !!s.recovery()}
        onRun={() => void s.run('preview')} onSelect={select} /> : null}
      <div class="z-graph-grid">
        <section class="panel panel-pad z-palette">
          <h2>{t('studio.palette.title')}</h2>
          <p class="muted small">{t('studio.palette.description')}</p>
          <For each={h.graph().nodes} by={row => row.id}>{row =>
            <button type="button" data-node={row.id} disabled={h.invalid()} aria-pressed={h.selected()?.nodeId === row.id ? 'true' : 'false'}
              onClick={() => select(row.id)}><strong>{describeNode(row.data.ir).label}</strong><small>{row.id}</small></button>}
          </For>
        </section>
        <section class="panel z-graph" aria-label={t('studio.canvas.ariaLabel')}>
          <div class="z-view" role="group" aria-label={t('studio.canvas.viewGroupAria')}>
            <Button variant="secondary" label={t('studio.canvas.viewNodes')} pressed={list()} testId="studio-list" onPress={() => setList(true)} />
            <Button variant="secondary" label={t('studio.canvas.viewCanvas')} pressed={!list()} testId="studio-graph" onPress={() => setList(false)} />
          </div>
          {list() ? <div class="z-palette panel-pad">
            <For each={order()}>{row =>
              <button type="button" data-mobile-node={row.node.nodeId} disabled={h.invalid()}
                aria-pressed={h.selected()?.nodeId === row.node.nodeId ? 'true' : 'false'} onClick={() => select(row.node.nodeId)}>
                <strong>{row.position === null
                  ? <span class="value-token" data-value="UNKNOWN" title={t('ui.unknown.detail')}>{t('state.unknown')}</span>
                  : <span data-testid="studio-order">{number(row.position)}</span>} · {describeNode(row.node).label}</strong>
                <small>{row.node.nodeId} · {t('studio.canvas.nodeOutCount', { count: number(row.node.outputs.length) })}</small>
              </button>}
            </For>
          </div> : <GraphCanvas nodes={h.graph().nodes} edges={h.graph().edges} direction={direction()} selectedId={h.selected()?.nodeId}
            viewMode={h.mode()} layoutNonce={h.layoutNonce()} readOnly={locked()} onSelect={select}
            onNodesChange={h.move} onEdgesChange={edges => { if (!locked()) h.edit({ ...h.graph(), edges }); }}
            onDeleteNodes={(nodes, edges) => { if (!locked()) h.edit({ nodes, edges }); }}
            onConnectAttempt={link => locked() ? { ok: false } : h.connect(link)} />}
          {h.connectionError() ? <p role="alert">{h.connectionError()}</p> : null}
          <p class="muted small">{t(draft() ? 'studio.canvas.note' : 'studio.inspector.needsDraft')}</p>
        </section>
        <section class="panel panel-pad z-inspector" data-testid="studio-inspector">
          <h2>{t('studio.inspector.title')}</h2>
          {!h.selected() ? <p class="muted">{t('studio.inspector.selectNode')}</p> : null}
          <For each={h.selected() ? [h.selected()!] : []} by={row => row.nodeId + '/' + h.reset()}>
            {row => <div>
              <strong data-testid="studio-selection">{row.nodeId}</strong>
              <h3>{t('studio.inspector.configuration')}</h3>
              <NodeConfigForm node={row} readOnly={!s.editable()} onChange={h.configure} onValidityChange={h.setInvalid} />
            </div>}
          </For>
          <h3>{t('studio.inspector.validation')}</h3>
          {!h.invalid() && !problems().length ? <p class="muted small" data-testid="studio-valid">{t('studio.inspector.noErrors')}</p> : null}
          <For each={problems()}>{issue => <p>
            <code>{issue.code}</code> {issue.detail}{' '}
            {known(issue.nodeId) ? <button type="button" class="text-link" data-issue-node={issue.nodeId}
              disabled={h.invalid()} onClick={() => select(issue.nodeId!)}>{issue.nodeId}</button> : null}
          </p>}</For>
          {s.checked()?.valid ? <p>{t('studio.inspector.serverValidated', { digest: s.checked()?.planDigest ?? '' })}</p> : null}
          <For each={s.checked()?.warnings ?? []}>{issue => <p><code>{issue.code}</code></p>}</For>
        </section>
      </div>
    </div>
  );
}
