import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import { createSession } from '../src/session';
import { ConsoleRoot } from '../src/router';
import { JobDetailPage, JobsPage } from '../src/jobs';
import { execution, isJob, jobList, listPath, terminalResult, timeline } from '../src/jobs/model';
import { locale, setLocale, t } from '../src/messages';

const ME = '/api/v1/auth/me';
const JOBS = '/api/v1/jobs';
const PAGE = JOBS + '?limit=20';
const ID = '10000000-0000-4000-8000-000000000001';
const NEXT = '20000000-0000-4000-8000-000000000002';
const API = JOBS + '/' + ID;
const DIAG = API + '/diagnostics';
const RESULT = API + '/result';
const CANCEL = API + '/cancel';
const LIST = '/admin/jobs';
const DETAIL = LIST + '/' + ID;
const NOW = '2026-12-26T01:00:00Z';
const identity = {
  user: { id: 'user-1', displayName: 'Local Test', role: 'admin' }, csrfToken: 'local-fixture',
  access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
  applications: { applications: [], denied: [] },
};
const job = {
  jobId: ID, pipelineId: 'sample-flow', pipelineRevision: 4, status: 'RUNNING', currentFence: 2,
  attempts: 2, maxAttempts: 3, currentLeaseId: 'lease-7', startedAt: NOW, createdAt: NOW, updatedAt: NOW,
};
const second = { ...job, jobId: NEXT, pipelineId: 'other-flow' };
const complete = { ...job, status: 'SUCCEEDED', finishedAt: '2026-12-26T01:00:10Z' };
const diag = {
  jobId: ID, truncated: true,
  events: [{ eventId: 2, eventType: 'JOB_STARTED', occurredAt: NOW, toStatus: 'RUNNING', details: { hidden: 'private details' } }],
  attempts: [{ attemptNumber: 2, nodeId: NEXT, status: 'RUNNING', fencingSequence: 2, startedAt: NOW }],
  checkpoints: [{ checkpointId: NEXT, attemptNumber: 2, sequence: 1, inputCursor: 'private cursor', stateDigest: 'sha256:' + 'a'.repeat(64) }],
  leases: [], result: { output: { hidden: 'private result' } },
};
const result = {
  jobId: ID, status: 'SUCCEEDED', output: { records: 17 }, completedAt: NOW, errorMessage: 'private diagnostic',
  resultDigest: 'sha256:' + 'b'.repeat(64),
};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const fetcher = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
const calls = () => fetcher.mock.calls.map(([path]) => path);
const byId = (id: string) => document.querySelector<HTMLElement>('[data-testid="' + id + '"]');
const query = (selector: string) => document.querySelector<HTMLElement>(selector);
let dispose: (() => void) | undefined;

async function settle() {
  for (let i = 0; i < 5; i++) {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise(resolve => setTimeout(resolve, 0));
  }
}

function visibility(value: 'hidden' | 'visible') {
  Object.defineProperty(document, 'visibilityState', { value, configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}

async function signIn(role = 'admin') {
  const session = createSession();
  fetcher.mockResolvedValueOnce(json({ ...identity, user: { ...identity.user, role } }));
  await session.verify();
  return session;
}

async function mount(path = LIST, role = 'admin') {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const session = await signIn(role);
  const router = createRouter({
    routes: [
      { path: LIST, element: JobsPage }, { path: LIST + '/:jobId', element: JobDetailPage },
      { path: '/admin/other', element: () => <div /> },
    ],
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  const stop = render(() => <ConsoleRoot router={router} session={session} />, root);
  dispose = () => {
    stop();
    router.dispose();
    root.remove();
    dispose = undefined;
  };
  await settle();
  return { session, router };
}

async function press(id: string) {
  const host = byId(id) as HTMLElementTagNameMap['zw-button'];
  expect(host, id).toBeTruthy();
  const ready = host.componentOnReady();
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(30);
  await ready;
  host.querySelector('button')!.click();
  await settle();
}
async function answer(path: string) {
  if (path === ME) return json(identity);
  if (path === PAGE) return json({ items: [job, second] });
  if (path === API) return json(job);
  if (path === DIAG) return json(diag);
  if (path === RESULT) return json(result);
  return json({}, 404);
}
const posts = () => fetcher.mock.calls.filter(([, init]) => init.method === 'POST');
beforeEach(() => {
  visibility('visible');
  localStorage.clear();
  // jsdom has no modal placement or focus management.
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true, value(this: HTMLDialogElement) { this.open = true; },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true, value(this: HTMLDialogElement) { this.open = false; },
  });
  fetcher.mockReset();
  fetcher.mockImplementation(answer);
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  dispose?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('rejects malformed and cross-object data and never substitutes now for missing terminal time', () => {
  expect(isJob(job, NEXT)).toBe(false);
  expect(jobList({ items: [job, job] }, PAGE)).toBeNull();
  expect(jobList({ items: [job] }, listPath('FAILED'))).toBeNull();
  expect(jobList({ items: [], nextCursor: 'loop' }, listPath('ALL', 'loop'))).toBeNull();
  expect(terminalResult(result, job)).toBeNull();
  expect(terminalResult({ ...result, jobId: NEXT }, complete)).toBeNull();
  expect(timeline({ ...diag, events: Array(501).fill(diag.events[0]) }, ID)).toBeNull();
  expect(timeline(diag, NEXT)).toBeNull();
  expect(execution({ ...complete, finishedAt: null })).toBe(t('state.noData'));
  expect(execution(complete)).toContain('10');
});

it('filters only the current page by pipeline and ID, leaving status to the server', async () => {
  await mount();
  expect(calls()).toEqual([ME, PAGE]);
  const select = byId('jobs-pipeline') as HTMLSelectElement;
  select.value = 'other-flow';
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
  expect(document.querySelectorAll('[data-job-row]')).toHaveLength(1);
  expect(query('[data-job-row] a')?.getAttribute('href')).toBe(LIST + '/' + NEXT);
  const input = byId('jobs-search') as HTMLInputElement;
  input.value = ID;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
  expect(query('[data-empty-state="filtered"]')).toBeTruthy();
  await press('jobs-clear');
  expect(input.value).toBe('');
  expect(document.querySelectorAll('[data-job-row]')).toHaveLength(2);
  fetcher.mockResolvedValueOnce(json({ items: [] }));
  query('[data-job-filter="ALL"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  await settle();
  expect(calls()).toEqual([ME, PAGE, PAGE + '&status=QUEUED']);
  expect(query('[data-empty-state="filtered"]')).toBeTruthy();
  expect(document.activeElement?.id).toBe('job-tab-QUEUED');
});

it('encodes opaque cursors, goes back from an empty page and resets history on status change', async () => {
  const first = { items: [job], nextCursor: 'a+/b=1' };
  fetcher.mockImplementation(async path => path === PAGE ? json(first) : json({ items: [] }));
  await mount();
  await press('jobs-next');
  expect(calls().at(-1)).toBe(PAGE + '&cursor=a%2B%2Fb%3D1');
  expect(query('[data-empty-state="none"]')).toBeTruthy();
  await press('jobs-prev');
  expect(calls().at(-1)).toBe(PAGE);
  await press('jobs-next');
  query('[data-job-filter="FAILED"]')!.click();
  await settle();
  expect(calls().at(-1)).toBe(PAGE + '&status=FAILED');
  expect(byId('jobs-prev')).toBeNull();
});

it('keeps same-scope rows stale on failed refresh, recovers and preserves accessible row actions', async () => {
  await mount();
  fetcher.mockRejectedValueOnce(new TypeError('private detail'));
  await press('jobs-refresh');
  expect(query('[data-notice="stale"]')).toBeTruthy();
  expect(document.querySelectorAll('[data-job-row]')).toHaveLength(2);
  expect(document.body.textContent).not.toContain('private detail');
  await press('jobs-refresh');
  expect(query('[data-notice="stale"]')).toBeNull();
  const trigger = byId('row-actions')!;
  trigger.click();
  trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(trigger.parentElement?.hasAttribute('open')).toBe(false);
});

it('loads full identifiers, timeline and bounded attempts without rendering private diagnostics', async () => {
  const copy = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: copy }, configurable: true });
  await mount(DETAIL, 'operator');
  expect(calls()).toEqual([ME, API, DIAG]);
  expect(byId('job-short-id')?.title).toBe(ID);
  expect(byId('job-id-full')?.textContent).toBe(ID);
  byId('job-id-full-copy')!.click();
  expect(copy).toHaveBeenCalledWith(ID);
  expect(query('.timeline strong')?.title).toBe('JOB_STARTED');
  expect(query('.timeline strong')?.textContent).toBe(t('jobs.timeline.event.started'));
  expect(query('table .ow-longid-value')?.title).toBe(NEXT);
  expect(byId('job-truncated')).toBeTruthy();
  query('.detail-list .icon-btn')!.click();
  expect(copy).toHaveBeenCalledWith(diag.checkpoints[0].stateDigest);
  expect(document.body.textContent).not.toContain('private');
  expect(byId('job-result')).toBeNull();
  expect(byId('job-cancel')).toBeTruthy();
});

it('translates timeline events in place and preserves unrecognized codes only for diagnosis', async () => {
  const original = locale();
  const codes = ['JOB_SUBMITTED', 'JOB_CANCELLED', 'JOB_COMPLETED', 'FUTURE_EVENT', 'constructor'];
  const events = codes.map((eventType, eventId) => ({ eventId, eventType, occurredAt: NOW }));
  fetcher.mockImplementation(path => path === DIAG ? Promise.resolve(json({ ...diag, events })) : answer(path));
  try {
    await mount(DETAIL);
    for (const lang of ['en', 'zh-CN'] as const) {
      setLocale(lang);
      await settle();
      const labels = [...document.querySelectorAll<HTMLElement>('.timeline strong')];
      expect(labels.map(el => el.title)).toEqual(codes);
      expect(labels.map(el => el.textContent)).toEqual([
        t('jobs.timeline.event.submitted'), t('jobs.timeline.event.cancelled'), t('jobs.timeline.event.completed'),
        t('jobs.timeline.event.unknown'), t('jobs.timeline.event.unknown'),
      ]);
    }
    expect(calls()).toEqual([ME, API, DIAG]);
  } finally { setLocale(original); }
});

it('loads terminal result only from the result endpoint and stops polling after completion', async () => {
  vi.useFakeTimers();
  await mount(DETAIL);
  fetcher.mockResolvedValueOnce(json(complete));
  await vi.advanceTimersByTimeAsync(3_000);
  expect(calls()).toEqual([ME, API, DIAG, API, DIAG, RESULT]);
  expect(byId('job-result')?.textContent).toContain('records');
  expect(document.body.textContent).not.toContain('private');
  expect(byId('job-cancel')).toBeNull();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(calls()).toHaveLength(6);
});

it('never requests privileged resources for viewer sessions', async () => {
  fetcher.mockImplementation(async () => json(complete));
  await mount(DETAIL, 'viewer');
  expect(calls()).toEqual([ME, API]);
  expect(byId('job-cancel')).toBeNull();
  expect(document.body.textContent).not.toContain('lease-7');
  expect(byId('job-id-full')).toBeTruthy();
});

it.each([403, 404])('preserves %i on sensitive and summary denials and clears privileged data', async status => {
  await mount(DETAIL, 'operator');
  const code = status === 403 ? 'web.error.forbidden' : 'notFound.title';
  fetcher.mockResolvedValueOnce(json(job)).mockResolvedValueOnce(json({ message: 'private' }, status));
  await press('job-refresh');
  expect(query('[data-job-diagnostics-error]')?.dataset.jobDiagnosticsError).toBe(code);
  expect(query('.timeline')).toBeNull();
  expect(byId('job-cancel')).toBeNull();
  fetcher.mockResolvedValueOnce(json({}, status));
  await press('job-refresh');
  expect(query('[data-job-error]')?.dataset.jobError).toBe(code);
  expect(byId('job-id-full')).toBeNull();
  expect(document.body.textContent).not.toContain('private');
});

it('disallows an invalid route segment before any resource request', async () => {
  await mount(LIST + '/invalid');
  expect(calls()).toEqual([ME]);
  expect(query('[data-job-error="notFound.title"]')).toBeTruthy();
});

it('requires confirmation, sends one cancel while pending and closes only after a CANCELLED read', async () => {
  await mount(DETAIL);
  await press('job-cancel');
  expect(posts()).toHaveLength(0);
  let finish!: (value: Response) => void;
  fetcher.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const submit = query('[data-confirm-submit]') as HTMLButtonElement;
  submit.click();
  submit.click();
  await settle();
  expect(submit.disabled).toBe(true);
  expect(byId('confirm-dialog')?.dataset.confirmState).toBe('pending');
  expect(posts()).toHaveLength(1);
  expect(posts()[0][0]).toBe(CANCEL);
  expect(posts()[0][1].body).toBe('{}');
  expect(new Headers(posts()[0][1].headers).get('idempotency-key')).toBeTruthy();
  fetcher.mockResolvedValueOnce(json({ ...complete, status: 'CANCELLED' })).mockResolvedValueOnce(json(diag))
    .mockResolvedValueOnce(json({ ...result, status: 'CANCELLED' }));
  finish(json({}, 202));
  await settle();
  expect(calls().slice(-4)).toEqual([CANCEL, API, DIAG, RESULT]);
  expect(byId('confirm-dialog')).toBeNull();
  expect(query('[data-status="CANCELLED"]')).toBeTruthy();
});

it('never accepts an echoed success as cancellation and requires an explicit retry after response loss', async () => {
  await mount(DETAIL);
  await press('job-cancel');
  fetcher.mockResolvedValueOnce(json({ status: 'CANCELLED' }));
  query('[data-confirm-submit]')!.click();
  await settle();
  expect(query('[data-confirm-error="verify.unchanged"]')).toBeTruthy();
  expect(posts()).toHaveLength(1);
  fetcher.mockRejectedValueOnce(new TypeError('offline')).mockRejectedValueOnce(new TypeError('offline'));
  query('[data-confirm-submit]')!.click();
  await settle();
  expect(posts()).toHaveLength(2);
  expect(query('[data-confirm-error="verify.readbackFailed"]')).toBeTruthy();
  expect(query('[data-notice="stale"]')).toBeTruthy();
});

it('keeps a concurrent completion instead of replaying a rejected cancellation', async () => {
  await mount(DETAIL);
  await press('job-cancel');
  fetcher.mockResolvedValueOnce(json({ message: 'private' }, 409)).mockResolvedValueOnce(json(complete));
  query('[data-confirm-submit]')!.click();
  await settle();
  expect(posts()).toHaveLength(1);
  expect(query('[data-confirm-error="state.conflict"]')).toBeTruthy();
  expect((query('[data-confirm-submit]') as HTMLButtonElement).disabled).toBe(true);
  await press('job-cancel-close');
  expect(byId('job-result')).toBeTruthy();
});

it('aborts an outstanding mutation on a role change, even if a late success arrives', async () => {
  const { session } = await mount(DETAIL);
  await press('job-cancel');
  let finish!: (value: Response) => void;
  fetcher.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  query('[data-confirm-submit]')!.click();
  await settle();
  const signal = posts()[0][1].signal!;
  fetcher.mockResolvedValueOnce(json({ ...identity, user: { ...identity.user, role: 'viewer' } }));
  await session.verify();
  finish(json({ status: 'CANCELLED' }));
  await settle();
  expect(signal.aborted).toBe(true);
  expect(byId('confirm-dialog')).toBeNull();
  expect(query('.timeline')).toBeNull();
  expect(query('[data-status="CANCELLED"]')).toBeNull();
  expect(posts()).toHaveLength(1);
});

it('rejects a mismatched result without falling back to diagnostics and clears data on route change', async () => {
  fetcher.mockImplementation(async path => {
    if (path === API) return json(complete);
    if (path === RESULT) return json({ ...result, jobId: NEXT });
    return answer(path);
  });
  const { router } = await mount(DETAIL);
  expect(query('[data-job-result-error="web.error.invalid"]')).toBeTruthy();
  expect(byId('job-result')).toBeNull();
  await router.navigate(LIST + '/' + NEXT);
  await settle();
  expect(query('.timeline')).toBeNull();
  expect(byId('job-id-full')).toBeNull();
});

it('pauses while hidden, bounds a hung read and recovers after the next read', async () => {
  vi.useFakeTimers();
  await mount(DETAIL);
  visibility('hidden');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(calls()).toEqual([ME, API, DIAG]);
  expect(byId('job-id-full')).toBeNull();
  visibility('visible');
  await settle();
  fetcher.mockImplementationOnce(async (_, init) => new Promise((_, reject) => {
    init.signal!.addEventListener('abort', () => reject(new TypeError('timeout')));
  }));
  await vi.advanceTimersByTimeAsync(8_000);
  expect(query('[data-job-error="web.error.timeout"]')).toBeTruthy();
  expect(query('[data-notice="stale"]')).toBeTruthy();
  expect(byId('job-cancel')).toBeNull();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(byId('job-cancel')).toBeTruthy();
});
