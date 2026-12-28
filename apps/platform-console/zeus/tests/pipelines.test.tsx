import { expect, it, vi } from 'vitest';
import { t, updateLocale } from '../src/messages';
import {
  API, by, calls, detail, DETAIL, enter, fetcher, identity, JOBS, json, LIST, ME,
  mount, PAGE, press, revision, row, selector, settle,
} from './pipelines-fixture';

it('filters within the current page and provides keyboard and copy actions without an extra read', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await mount(LIST);
  expect(selector('.pl-table a')?.getAttribute('href')).toBe(DETAIL);
  await enter('pipelines-search', 'METRICS');
  expect(selector('[data-pipeline-id="host-metrics"]')).toBeTruthy();
  await enter('pipelines-search', 'missing');
  expect(selector('[data-empty-state="filtered"]')).toBeTruthy();
  await press('pipelines-clear');
  const summary = by('row-actions')!;
  summary.click();
  expect(selector('details[open] a[data-action="open"]')?.getAttribute('href')).toBe(DETAIL);
  await press('pipeline-copy-id');
  expect(writeText).toHaveBeenCalledWith(row.pipelineId);
  summary.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  expect(selector('details[open]')).toBeNull();
  expect(document.activeElement).toBe(summary);
  expect(calls()).toEqual([ME, PAGE]);
});

it('round trips an opaque cursor and clears search and history on account change', async () => {
  const second = PAGE + '&cursor=opaque%2B%2F%3D';
  let account = identity;
  const { session } = await mount(LIST, path => {
    if (path === ME) return json(account);
    if (path === PAGE) return json({ items: [row], nextCursor: 'opaque+/=' });
    if (path === second) return json({ items: [] });
  });
  await press('pipelines-next');
  expect(selector('[data-empty-state="none"]')).toBeTruthy();
  await press('pipelines-previous');
  await press('pipelines-next');
  await enter('pipelines-search', 'private');
  account = { ...identity, user: { ...identity.user, id: 'user-2' } };
  await session.verify();
  await settle();
  expect((by('pipelines-search') as HTMLInputElement).value).toBe('');
  expect(calls()).toEqual([ME, PAGE, second, PAGE, second, ME, PAGE]);
});

it('keeps stale list items on transient failure but discards them and rechecks access on denial', async () => {
  let status = 200;
  await mount(LIST, path => path === PAGE && status !== 200 ? json({ message: 'raw' }, status) : undefined);
  status = 503;
  await press('pipelines-refresh');
  expect(selector('[data-notice=stale]')).toBeTruthy();
  expect(selector('.pl-table')).toBeTruthy();
  status = 403;
  await press('pipelines-refresh');
  expect(selector('[data-async-state=forbidden]')).toBeTruthy();
  expect(selector('.pl-table')).toBeNull();
  expect(document.body.textContent).not.toContain('raw');
  status = 200;
  await press('pipelines-retry');
  expect(calls().slice(-2)).toEqual([ME, PAGE]);
  expect(selector('.pl-table')).toBeTruthy();
});

it('times out the initial request and retries only on demand', async () => {
  let stall = true;
  await mount(LIST, (path, init) => {
    if (path === PAGE && stall) return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
  });
  await vi.advanceTimersByTimeAsync(5_001);
  expect(fetcher.mock.calls[1]![1].signal?.aborted).toBe(true);
  expect(calls()).toEqual([ME, PAGE]);
  stall = false;
  await press('pipelines-retry');
  expect(selector('.pl-table')).toBeTruthy();
  expect(calls()).toEqual([ME, PAGE, PAGE]);
});

it('reads graph in edge order with digest, authorized actions and scoped history', async () => {
  await mount(DETAIL);
  expect(calls()).toEqual([ME, API, JOBS]);
  expect(by('pipeline-all')?.getAttribute('href')).toBe(LIST);
  expect(by('pipeline-studio')?.getAttribute('href')).toBe(DETAIL + '/editor');
  expect(by('pipeline-run')?.getAttribute('href')).toBe(DETAIL + '/run');
  expect(by('pipeline-submit')?.getAttribute('href')).toBe(DETAIL + '/run');
  expect(selector('[data-job-id="job-1"] a')?.getAttribute('href')).toBe('/admin/jobs/job-1');
  expect(selector('[data-revision="2"] code')?.getAttribute('title')).toBe(revision.digest);
  expect([...document.querySelectorAll<HTMLElement>('[data-topology=VALID] [data-node-id]')].map(step => step.dataset.nodeId))
    .toEqual(['source', 'sink']);
  updateLocale('zh-CN', false);
  await settle();
  expect(selector('h1')?.textContent).toBe(t('page.pipelineDetail'));
  expect(calls()).toEqual([ME, API, JOBS]);
});

it('presents cycles as diagnostic data instead of a speculative execution sequence', async () => {
  const { latest } = detail;
  const definition = { ...latest.definition, edges: [...latest.definition.edges, { fromNode: 'sink', toNode: 'source' }] };
  await mount(DETAIL, path => path === API ? json({ ...detail, latest: { ...latest, definition } }) : undefined);
  expect(selector('[data-topology=CYCLE]')).toBeTruthy();
  expect(by('analyzer-message')?.textContent).toContain('CYCLE');
  expect(selector('.flow-step')).toBeNull();
});

it('distinguishes a failed history read from no runs, with independent recovery', async () => {
  let fail = true;
  await mount(DETAIL, path => path === JOBS ? (fail ? Promise.reject(new TypeError()) : json({ items: [] })) : undefined);
  expect(by('pipeline-jobs-empty')).toBeNull();
  expect(by('pipeline-last-run')?.textContent).toBe(t('state.unknown'));
  fail = false;
  await press('pipeline-jobs-retry');
  expect(by('pipeline-jobs-empty')).toBeTruthy();
  expect(by('pipeline-last-run')?.textContent).toBe(t('common.noRuns'));
  expect(calls()).toEqual([ME, API, JOBS, JOBS]);
});

it('blocks run links for viewers and when no publication exists', async () => {
  let viewer = true;
  const { session } = await mount(DETAIL, path => {
    if (viewer && path === ME) return json({ ...identity, user: { ...identity.user, role: 'viewer' } });
    if (!viewer && path === API) return json({ ...detail, latest: null, revisions: [{ ...revision, status: 'DRAFT' }] });
  });
  expect(by('pipeline-run')).toBeNull();
  expect(by('pipeline-submit')).toBeNull();
  expect(by('pipeline-stats')).toBeTruthy();
  viewer = false;
  await session.verify();
  await settle();
  expect(by('pipeline-no-definition')).toBeTruthy();
  expect(by('pipeline-run')).toBeNull();
  expect(by('pipeline-submit')).toBeNull();
});

it('does not request jobs after mismatched pipeline data', async () => {
  await mount(DETAIL, path => path === API ? json({ ...detail, pipelineId: 'other' }) : undefined);
  expect(by('pipeline-retry')).toBeTruthy();
  expect(by('pipeline-stats')).toBeNull();
  expect(calls()).toEqual([ME, API]);
});

it('aborts history on route exit and never lets a late reply deny a new page', async () => {
  let late!: (reply: Response) => void;
  const { router, session } = await mount(DETAIL, path => path === JOBS ? new Promise(resolve => { late = resolve; }) : undefined);
  await router.navigate(LIST);
  await settle();
  expect(fetcher.mock.calls[2]![1].signal?.aborted).toBe(true);
  late(json({}, 401));
  await settle();
  expect(session.state().phase).toBe('authenticated');
  expect(by('pipelines-page')).toBeTruthy();
  expect(by('pipeline-stats')).toBeNull();
});
