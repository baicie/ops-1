import { createMemo, createSignal, onCleanup } from '@zeus-js/zeus';
import type { PipelineDefinition, PipelineDraft, PipelinePreview, PipelineValidation } from '@opsweave/platform-client/contracts';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { t } from '../messages';
import { number } from '../nodes/model';
import { read, readError, type ConsoleSession } from '../session';
import { PIPELINES } from '../pipelines-model';
import { privileged } from '../jobs/model';
import { isDraft, isDraftList, isPreview, isPublication, isValidation } from './replies';
import { content, editorHistory } from './history';
import { sampleAllowed } from './scope';

export interface DocumentState {
  source: PipelineDefinition;
  draft: PipelineDraft | null;
  rows: PipelineDraft[];
  revision: number;
}
type Action = 'create' | 'save' | 'validate' | 'publish' | 'preview';
type Activity = Action | 'verify';
type Recovery = 'conflict' | 'editing' | 'unconfirmed' | null;

export function studioActions(session: ConsoleSession, doc: DocumentState, nodeId: string | null,
  open: (draftId: string) => void, published: () => void, deny: () => void) {
  const h = editorHistory(doc.source, nodeId);
  const id = doc.source.pipelineId;
  const drafts = PIPELINES + '/' + id + '/drafts';
  const [draft, setDraft] = createSignal(doc.draft);
  const [rows, setRows] = createSignal(doc.rows);
  const [busy, setBusy] = createSignal<Activity | null>(null);
  const [recovery, setRecovery] = createSignal<Recovery>(null);
  const [latest, setLatest] = createSignal<PipelineDraft | null>(null);
  const [error, setError] = createSignal<MessageKey | null>(null);
  const [notice, setNotice] = createSignal<MessageKey | null>(null);
  const [sample, setSample] = createSignal('[{"id":"1","name":"alpha","n":2}]');
  const [preview, setPreview] = createSignal<{ key: string; result: PipelinePreview } | null>(null);
  const [validation, setValidation] = createSignal<{ key: string; version: number; result: PipelineValidation } | null>(null);
  const checked = createMemo(() => {
    const value = validation();
    return value && value.version === draft()?.version && value.key === h.signature() && !h.invalid() ? value.result : null;
  });
  const previewResult = createMemo(() => preview()?.key === h.signature() && !h.invalid() ? preview()!.result : null);
  const active = () => privileged(session) && document.visibilityState !== 'hidden' && !busy();
  // Editing a conflict changes only the local graph. Keep the original base
  // and latest server version separate until an explicit discard or overwrite.
  const editable = () => active() && draft()?.status === 'DRAFT' && (!recovery() || recovery() === 'editing');
  const publishable = () => !recovery() && editable() && !h.dirty() && checked()?.valid === true && !h.issues().length;
  function keepEditing() {
    if (active() && recovery() === 'conflict' && latest()?.status === 'DRAFT') setRecovery('editing');
  }
  let controller: AbortController | undefined;
  let disposed = false;
  const hide = () => { if (document.visibilityState === 'hidden') controller?.abort(); };
  document.addEventListener('visibilitychange', hide);
  onCleanup(() => {
    disposed = true;
    controller?.abort();
    document.removeEventListener('visibilitychange', hide);
  });

  function remember(row: PipelineDraft) {
    setDraft(row);
    setRows(items => [row, ...items.filter(item => item.draftId !== row.draftId)]);
    setLatest(null);
    setRecovery(null);
    setValidation(null);
    setPreview(null);
    setError(null);
  }

  function adopt() {
    const row = latest();
    if (!row || !active() || !window.confirm(t('studio.conflict.discardConfirm'))) return;
    h.replace(row.definition);
    remember(row);
  }

  // A lost write is never replayed. Read the exact resource and let the user
  // resolve a changed version, or return to the saved draft picker.
  async function verify() {
    if (!active() || !recovery() || h.invalid()) return;
    if (recovery() === 'editing') setRecovery('conflict');
    const row = draft();
    setBusy('verify');
    setError(null);
    setLatest(null);
    controller = new AbortController();
    const reply = await read<unknown>(drafts + (row ? '/' + row.draftId : ''), controller.signal);
    if (disposed) return;
    setBusy(null);
    if (reply.kind === 'http' && reply.status === 401) return session.deny(401);
    if (reply.kind === 'http' && (reply.status === 403 || reply.status === 404)) return deny();
    if (reply.kind !== 'value') return setError(readError(reply));
    const value = reply.value;
    if (!row && isDraftList(value, id)) {
      setRows(value);
      setRecovery(null);
      setNotice('studio.drafts.title');
    } else if (row && isDraft(value, id, row.draftId) && value.version >= row.version) {
      if (value.status === 'PUBLISHED') {
        setLatest(value);
      } else if (value.version > row.version && content(value.definition) === h.signature()) {
        remember(value);
        h.setBase(value.definition);
        setNotice('studio.notice.draftSaved');
      } else setLatest(value);
    } else setError('web.error.invalid');
  }

  async function run(action: Action, overwrite = false) {
    if (!active() || h.invalid() || (recovery() && !overwrite)) return;
    const row = draft();
    const version = overwrite ? latest()?.version : row?.version;
    if (overwrite && (action !== 'save' || latest()?.status !== 'DRAFT' || !version
      || !window.confirm(t('studio.conflict.overwriteConfirm')))) return;
    if (action === 'create' && row) return;
    if (action !== 'create' && action !== 'preview' && row?.status !== 'DRAFT') return;
    if (action === 'publish' && !publishable()) return;
    if (action === 'save' && !overwrite && !h.dirty()) return;
    const definition = h.value();
    const key = h.signature();
    const ids = definition.nodes.map(node => node.nodeId);
    let url = drafts;
    let data: unknown = { baseRevision: doc.revision };
    setError(null);
    setNotice(null);
    if (action === 'preview') {
      setPreview(null);
      let value: unknown;
      try { value = JSON.parse(sample()); } catch { return setError('studio.error.sampleJson'); }
      if (!sampleAllowed(value)) return setError('studio.error.sampleBudget');
      url = PIPELINES + '/preview';
      data = { definition, sampleInput: value, maxRecords: 50 };
    } else if (action === 'validate') {
      setValidation(null);
      url = PIPELINES + '/validate';
      data = definition;
    } else if (action === 'save' || action === 'publish') {
      url += '/' + row!.draftId + (action === 'publish' ? '/publish' : '');
      data = action === 'publish' ? {} : { definition };
    }
    setBusy(action);
    controller = new AbortController();
    const reply = await session.write<unknown>(url, controller.signal, {
      method: action === 'save' ? 'PUT' : 'POST', body: JSON.stringify(data),
      draftVersion: action === 'save' || action === 'publish' ? version : undefined,
    });
    if (disposed) return;
    setBusy(null);
    if (reply.kind === 'not-sent') return setError('web.error.tryLater');
    if (reply.kind === 'http') {
      if (reply.status === 401) return;
      if (reply.status === 403 || reply.status === 404) return deny();
      if (reply.status === 409 && (action === 'save' || action === 'publish')) {
        setRecovery('conflict');
        setValidation(null);
        return verify();
      }
      if (reply.status >= 400 && reply.status < 500 && reply.status !== 408) {
        return setError(reply.status === 429 ? 'web.error.tryLater' : 'studio.error.rejected');
      }
    }
    const value = reply.kind === 'value' ? reply.value : null;
    if (action === 'preview' || action === 'validate') {
      if (action === 'preview' && isPreview(value, ids)) return setPreview({ key, result: value });
      if (action === 'validate' && isValidation(value, ids)) {
        setValidation({ key, version: row!.version, result: value });
        return;
      }
      return setError(reply.kind === 'value' ? 'web.error.invalid' : readError(reply));
    }
    if (action === 'create' && isDraft(value, id) && value.status === 'DRAFT' && value.baseRevision === doc.revision) {
      return open(value.draftId);
    }
    if (action === 'save' && isDraft(value, id, row!.draftId) && value.status === 'DRAFT'
      && value.version === version! + 1 && content(value.definition) === key) {
      remember(value);
      h.setBase(value.definition);
      return setNotice('studio.notice.draftSaved');
    }
    if (action === 'publish' && isPublication(value, id, row!.baseRevision)) {
      setValidation(null);
      return published();
    }
    setValidation(null);
    setLatest(null);
    setRecovery('unconfirmed');
    await verify();
  }

  function message() {
    if (checked()) return t(checked()!.valid ? 'studio.notice.validationPassed' : 'studio.notice.validationFailed');
    if (notice() && !h.dirty()) return t(notice()!, { version: number(draft()?.version ?? 0) });
    return '';
  }

  return { h, rows, draft, active, editable, publishable, busy, checked, message, error, recovery, latest, keepEditing, adopt, verify, run,
    previewResult, sample, changeSample: (text: string) => { setSample(text); setPreview(null); } };
}
