import { createEffect, createMemo, createSignal, For, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { Link, useLocation, useParams, useRouter } from '@zeus-js/router';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import type { PipelineDraft } from '@opsweave/platform-client/contracts';
import { read, readError, useSession } from '../session';
import { PIPELINES, pipelineDetail, validPipelineId } from '../pipelines-model';
import { t } from '../messages';
import { isUuid } from '../jobs/model';
import { Button } from '../ui/button';
import { definition, identifier } from './scope';
import { isDraft, isDraftList } from './replies';
import type { DocumentState } from './actions';
import { PipelineEditor } from './PipelineEditor';

export function PipelineEditorPage(): JSXValue {
  const session = useSession();
  const params = useParams();
  const location = useLocation();
  const scope = createMemo(() => {
    const { phase, epoch, admin, role } = session.state();
    const id = params().pipelineId;
    const search = new URLSearchParams(location().search);
    const drafts = search.getAll('draft');
    const selection = search.getAll('node');
    if (phase !== 'authenticated' || !admin || !validPipelineId(id)
      || drafts.length > 1 || (drafts.length && !isUuid(drafts[0]))
      || selection.length > 1 || (selection.length && !identifier(selection[0]))) return [];
    return [{ epoch, id, draft: drafts[0] ?? null, node: selection[0] ?? null, manage: role === 'operator' || role === 'admin' }];
  });
  return (
    <div class="page-stack pl-page z-studio" data-testid="pipeline-editor-page">
      <header class="page-header">
        <div class="page-header-copy">
          <p class="eyebrow">{t('studio.eyebrow')}</p>
          <h1>{t('studio.pageTitle')}</h1>
          <p class="page-description">{t('studio.description')}</p>
        </div>
        <Link class="text-link" to={scope().length ? '/admin/pipelines/' + scope()[0]?.id : '/admin/pipelines'}
          data-testid="studio-detail">{t('studio.action.detail')}</Link>
      </header>
      {!scope().length ? <p role="alert">{t('ui.error.missing')}</p> : null}
      <For each={scope()} by={row => [row.epoch, row.id, row.draft, row.node].join('/')}>
        {row => <StudioSource id={row.id} node={row.node} draft={row.draft} manage={row.manage} />}
      </For>
    </div>
  );
}

interface Address { id: string; node: string | null; draft: string | null; manage: boolean }
function StudioSource({ id, node, draft, manage }: Address): JSXValue {
  const session = useSession();
  const router = useRouter();
  const root = '/admin/pipelines/' + id;
  const path = PIPELINES + '/' + id;
  const [doc, setDoc] = createSignal<DocumentState | null>(null);
  const [error, setError] = createSignal<MessageKey | null>(null);
  let active: AbortController | undefined;
  let disposed = false;
  const deny = () => { setDoc(null); setError('state.forbidden'); };
  const open = (next: string) => {
    void router.navigate(root + '/editor' + (next ? '?draft=' + next : ''), { replace: !draft && !!next });
  };

  async function load() {
    if (active || disposed || doc() || session.state().pending || document.visibilityState === 'hidden') return;
    if (draft && !manage) return deny();
    setError(null);
    const controller = active = new AbortController();
    const { signal } = controller;
    async function get(suffix: string) {
      const result = await read<unknown>(path + suffix, signal);
      if (signal.aborted || disposed) return;
      if (result.kind === 'value') return result.value;
      if (result.kind === 'http' && result.status === 401) session.deny(401);
      else if (result.kind === 'http' && (result.status === 403 || result.status === 404)) deny();
      else setError(readError(result));
    }
    try {
      const pipeline = pipelineDetail(await get(''), path);
      if (signal.aborted || error()) return;
      if (!pipeline) return setError('web.error.invalid');
      let rows: PipelineDraft[] = [];
      let selected: PipelineDraft | null = null;
      if (manage) {
        const items = await get('/drafts');
        if (signal.aborted || error()) return;
        if (!isDraftList(items, id)) return setError('web.error.invalid');
        rows = items;
        if (draft) {
          const value = await get('/drafts/' + draft);
          if (signal.aborted || error()) return;
          if (!isDraft(value, id, draft)) return setError('web.error.invalid');
          selected = value;
          rows = [value, ...rows.filter(row => row.draftId !== draft)];
        }
      }
      const source = selected?.definition ?? pipeline.latest?.definition;
      if (!source || (!selected && pipeline.latest?.status !== 'PUBLISHED')) return setError('studio.error.noSource');
      if (!definition(source, id)) return setError('web.error.invalid');
      setDoc({ source, draft: selected, rows, revision: pipeline.latestRevision });
    } finally {
      if (active === controller) active = undefined;
    }
  }

  const resume = () => {
    if (document.visibilityState === 'hidden') {
      active?.abort();
      active = undefined;
    } else if (!error()) void load();
  };
  createEffect(() => { if (!session.state().pending) queueMicrotask(() => { if (!disposed) resume(); }); });
  document.addEventListener('visibilitychange', resume);
  onCleanup(() => {
    disposed = true;
    active?.abort();
    document.removeEventListener('visibilitychange', resume);
  });
  return (
    <div class="page-stack">
      {error() ? <div role="alert" data-testid="studio-error">{t(error()!)}
        <Button label={t('action.retry')} testId="studio-retry" disabled={session.state().pending}
          onPress={() => void load()} /></div> : null}
      {!doc() && !error() ? <p role="status">{t('state.loading')}</p> : null}
      <For each={doc() ? [doc()!] : []} by={item => item.source.digest}>
        {item => <PipelineEditor doc={item} node={node} manage={manage} open={open}
          published={() => { void router.navigate(root); }} deny={deny} />}
      </For>
    </div>
  );
}
