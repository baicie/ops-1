import { createEffect, createMemo, createSignal, For, onCleanup, type JSXValue } from '@zeus-js/zeus';
import { Link, useParams, useRouter } from '@zeus-js/router';
import type { BusinessWorkspace, JobView } from '@opsweave/platform-client/contracts';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { t } from './messages';
import { useSession } from './session';
import { Feedback } from './nodes/common';
import { number } from './nodes/model';
import { useNodeRead } from './nodes/read';
import { Button } from './ui/button';
import { RecentJobs } from './pipelines-detail';
import { isJob, jobsPath, PIPELINES, pipelineDetail, published, recentJobs, validPipelineId } from './pipelines-model';
import './pipelines.css';

const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
type Space = Pick<BusinessWorkspace, 'workspaceId' | 'name' | 'member'>;
function members(rows: unknown): Space[] | null {
  if (!Array.isArray(rows) || !rows.every(row => row && typeof row.workspaceId === 'string' && uuid.test(row.workspaceId)
    && typeof row.member === 'boolean' && typeof row.name === 'string' && row.name.trim())
    || new Set(rows.map(row => row.workspaceId.toLowerCase())).size !== rows.length) return null;
  return rows.filter(row => row.member);
}

export function JobSubmitPage(): JSXValue {
  const session = useSession();
  const params = useParams();
  const id = () => params().pipelineId ?? '';
  const scope = createMemo(() => {
    const { admin, role, phase, epoch } = session.state();
    if (!admin || phase !== 'authenticated' || (role !== 'admin' && role !== 'operator') || !validPipelineId(id())) return [];
    return [{ epoch, pipelineId: id() }];
  });
  return (
    <div class="page-stack pl-page" data-testid="job-submit-page">
      <header class="page-header">
        <div class="page-header-copy">
          <p class="eyebrow">{t('jobs.eyebrow')}</p><h1>{t('page.runPipeline')}</h1>
          {scope().length ? <p class="page-description">{t('jobs.submit.description', { pipelineId: id() })}</p> : null}
        </div>
        <Link class="text-link" to={validPipelineId(id()) ? '/admin/pipelines/' + id() : '/admin/pipelines'}
          data-testid="job-back">{t(validPipelineId(id()) ? 'page.pipelineDetail' : 'pipelines.action.all')}</Link>
      </header>
      {!scope().length && !session.state().pending ? <p role="alert" data-testid="job-denied">
        {t(validPipelineId(id()) ? 'state.forbidden' : 'ui.error.missing')}
      </p> : null}
      <For each={scope()} by={row => row.epoch + '/' + row.pipelineId}>
        {row => <SubmitForm pipelineId={row.pipelineId} epoch={row.epoch} />}
      </For>
    </div>
  );
}

function SubmitForm({ pipelineId, epoch }: { pipelineId: string; epoch: number }): JSXValue {
  const session = useSession();
  const router = useRouter();
  const owner = new AbortController();
  const details = useNodeRead(session, () => PIPELINES + '/' + pipelineId, pipelineDetail, 0);
  const spaces = useNodeRead(session, () => '/api/v1/business-workspaces', members, 0);
  const revisions = createMemo(() => published(details.data()));
  const [revision, setRevision] = createSignal<number | null>(null);
  const [workspace, setWorkspace] = createSignal('');
  // Zeus binds a textarea value attribute, but only the live property clears an
  // edited field. Keep the draft solely in this component, never in markup.
  let editor: HTMLTextAreaElement | null = null;
  let input = '{}';
  function clearInput() {
    input = '{}';
    if (editor) editor.value = input;
  }
  function bindEditor(node: HTMLTextAreaElement | null) {
    editor = node;
    if (editor) editor.value = input;
  }
  const [error, setError] = createSignal<MessageKey | null>(null);
  const [posting, setPosting] = createSignal(false);
  const [review, setReview] = createSignal(false);
  const [cooldown, setCooldown] = createSignal(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => { clearTimeout(timer); owner.abort(); });

  const uncertain = () => error() === 'jobs.submit.unconfirmed';
  const jobs = useNodeRead(session, () => uncertain() ? jobsPath(pipelineId) : null, recentJobs, 0);
  const locked = () => posting() || review() || uncertain() || session.state().pending;
  const selected = () => !details.busy() && !details.stale() && !spaces.busy() && !spaces.stale()
    && !!spaces.data()?.some(item => item.workspaceId === workspace()) && revisions().some(row => row.revision === revision());
  const valid = () => !locked() && !cooldown() && selected();

  createEffect(() => {
    const data = details.data();
    if (!data) return;
    const available = revisions();
    const latest = available.find(row => row.revision === data.latestRevision) ?? available[0];
    setRevision(previous => available.some(row => row.revision === previous) ? previous : latest?.revision ?? null);
  });
  let lastWorkspace = '';
  function selectSpace(id: string) {
    if (lastWorkspace !== id) clearInput();
    lastWorkspace = id;
    setWorkspace(id);
  }
  createEffect(() => {
    const rows = spaces.data();
    if (!rows) return;
    selectSpace(rows.length === 1 ? rows[0].workspaceId : rows.some(row => row.workspaceId === lastWorkspace) ? lastWorkspace : '');
  });

  async function submit() {
    if (owner.signal.aborted || session.state().epoch !== epoch || !valid()) return;
    const pipelineRevision = revision();
    const workspaceId = workspace();
    let parsed: unknown;
    try { parsed = JSON.parse(input); }
    catch { setError('jobs.submit.invalidJson'); return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length > 32) {
      setError('jobs.submit.inputShape');
      return;
    }
    let body: string;
    try { body = JSON.stringify({ pipelineId, pipelineRevision, workspaceId, input: parsed }); }
    catch { setError('jobs.submit.invalidJson'); return; }
    setError(null);
    setPosting(true);
    const reply = await session.write<JobView>('/api/v1/jobs', owner.signal, {
      method: 'POST', body,
      validate: (value): value is JobView => isJob(value, pipelineId) && uuid.test(value.jobId)
        && value.pipelineRevision === pipelineRevision && !!value.status.trim()
        && (!('workspaceId' in value) || value.workspaceId === workspaceId),
    });
    if (owner.signal.aborted || session.state().epoch !== epoch) return;
    if (reply.kind === 'value' && reply.value && !session.state().pending && selected()
      && workspaceId === workspace() && pipelineRevision === revision()) {
      clearInput();
      void router.navigate('/admin/jobs/' + reply.value.jobId);
      return;
    }
    if (reply.kind === 'not-sent') {
      setReview(true);
    } else if (reply.kind === 'http' && reply.status >= 400 && reply.status < 500 && reply.status !== 408) {
      if ([403, 404, 409].includes(reply.status)) setReview(true);
      if (reply.status === 429) {
        setCooldown(true);
        timer = setTimeout(() => setCooldown(false), Math.min(2_147_483_647, reply.retryAfterMs ?? 5_000));
      }
      setError(reply.status === 403 ? 'state.forbidden' : reply.status === 404 ? 'ui.error.missing' :
        reply.status === 409 ? 'ui.error.conflict' : reply.status === 429 ? 'ui.error.rateLimited' : 'ui.error.rejected');
    } else {
      // No idempotency binding is returned by the job list. Never infer success or replay the write.
      setError('jobs.submit.unconfirmed');
    }
    setPosting(false);
  }

  return (
    <>
      <Feedback source={details} id="job-pipeline" />
      <Feedback source={spaces} id="job-workspaces" />
      {error() ? <p class="inline-error" role="alert" data-testid="job-error" data-error={error()}>{t(error()!)}</p> : null}
      {review() ? <Button testId="job-reverify" variant="secondary" label={t('web.gate.reverify')}
        disabled={session.state().pending} onPress={() => {
          setError(null);
          void session.verify().then(() => { if (!owner.signal.aborted) setReview(false); });
        }} /> : null}
      {details.data() && !revisions().length ? <p class="empty-state" data-testid="job-no-revision">{t('pipelines.empty.noPublishedRevision')}</p> : null}
      {spaces.data()?.length === 0 ? <p class="empty-state" data-testid="job-no-workspace">{t('incidents.empty.workspace.title')}</p> : null}
      {revisions().length && spaces.data()?.length ? (
        <section class="panel panel-pad run-panel">
          <strong>{details.data()?.name}</strong>
          <label>
            <span>{t('jobs.submit.publishedRevision')}</span>
            <select value={String(revision() ?? '')} data-testid="job-revision" disabled={locked()}
              onChange={(event: Event) => setRevision(Number((event.currentTarget as HTMLSelectElement).value))}>
              {revisions().map(row => <option value={String(row.revision)} selected={revision() === row.revision}>
                r{number(row.revision)} · {t('status.published')}
              </option>)}
            </select>
          </label>
          <label>
            <span>{t('jobs.submit.workspace')}</span>
            <select data-testid="job-workspace" value={workspace()} disabled={locked()}
              onChange={(event: Event) => selectSpace((event.currentTarget as HTMLSelectElement).value)}>
              {(spaces.data()?.length ?? 0) > 1 ? <option value="" selected={!workspace()}>{t('jobs.submit.workspacePlaceholder')}</option> : null}
              {(spaces.data() ?? []).map(row => <option value={row.workspaceId} selected={workspace() === row.workspaceId}>{row.name}</option>)}
            </select>
          </label>
          <label>
            <span>{t('jobs.submit.inputJson')}</span>
            <textarea data-testid="job-input" rows={10} ref={bindEditor} disabled={locked()} spellcheck={false}
              onInput={(event: Event) => { input = (event.currentTarget as HTMLTextAreaElement).value; }} />
          </label>
          <div class="console-actions">
            <Button testId="job-submit" disabled={!valid()} label={t(posting() ? 'jobs.submit.submitting' : 'pipelines.jobs.submit')}
              onPress={() => void submit()} />
          </div>
          <p class="muted small">{t('jobs.submit.note')}</p>
        </section>
      ) : null}
      {uncertain() ? (
        <>
          <div class="console-actions">
            <Button testId="job-history-refresh" variant="secondary" label={t('action.refresh')} disabled={jobs.busy()} onPress={jobs.refresh} />
          </div>
          <RecentJobs source={jobs} name={details.data()?.name ?? pipelineId} />
        </>
      ) : null}
    </>
  );
}
