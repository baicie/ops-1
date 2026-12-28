import { expect, it, vi } from 'vitest';
import { JobSubmitPage } from '../src/job-submit';
import { t, updateLocale } from '../src/messages';
import {
  API, by, calls, detail, DETAIL, enter, fetcher, type Handler, identity, job, JOBS,
  json, LIST, ME, mount, press, revision, row, selector, settle,
} from './pipelines-fixture';

const RUN = DETAIL + '/run';
const SPACES = '/api/v1/business-workspaces';
const POST = '/api/v1/jobs';
const space = { workspaceId: '12345678-0000-4123-8910-000000000001', name: 'Green', member: true };
const other = { ...space, workspaceId: '12345678-0000-4123-8910-000000000002', name: 'Orange' };
const receipt = { ...job, jobId: '377cc4af-d4bc-48fa-9197-a9588062622f', status: 'QUEUED' };
const posts = () => fetcher.mock.calls.filter(([path]) => path === POST).map(([, init]) => init);
const field = (id: string) => by(id) as HTMLSelectElement;
const error = () => by('job-error')?.dataset.error;

function run(handler?: Handler) {
  return mount(RUN, (path, init) => {
    const override = handler?.(path, init);
    if (override) return override;
    if (path === SPACES) return json([space, { ...other, member: false }]);
    if (path === POST) return json(receipt, 201);
  }, JobSubmitPage);
}

it('submits precisely one operation under the sole member workspace, with an explicit published revision', async () => {
  let finish!: (response: Response) => void;
  const { router } = await run(path => {
    if (path === ME) return json({ ...identity, user: { ...identity.user, role: 'operator' } });
    if (path === POST) return new Promise(resolve => { finish = resolve; });
    if (path === API) return json({ ...detail, revisions: [{ ...revision, revision: 1 }, revision] });
  });
  expect(field('job-workspace').value).toBe(space.workspaceId);
  expect(field('job-workspace').options.length).toBe(1);
  expect(document.body.textContent).not.toContain(other.name);
  expect(field('job-revision').value).toBe('2');
  await enter('job-revision', '1');
  await enter('job-input', '{"size": 4}');
  expect(by('job-input')!.getAttribute('value')).toBeNull();
  await press('job-submit');
  await press('job-submit');
  expect(posts()).toHaveLength(1);
  expect(posts()[0].method).toBe('POST');
  expect(new Headers(posts()[0].headers).get('idempotency-key')).toMatch(/^.{8,128}$/);
  expect(JSON.parse(String(posts()[0].body))).toEqual({
    pipelineId: row.pipelineId, pipelineRevision: 1, workspaceId: space.workspaceId, input: { size: 4 },
  });
  expect(field('job-workspace').disabled).toBe(true);
  finish(json({ ...receipt, pipelineRevision: 1 }, 201));
  await settle();
  expect(router.pathname()).toBe('/admin/jobs/' + receipt.jobId);
  expect(by('job-detail')).toBeTruthy();
  expect(JSON.stringify(localStorage)).not.toContain('size');
  expect(JSON.stringify(sessionStorage)).not.toContain('size');
});

it('requires an explicit choice among memberships and does not carry input across workspaces', async () => {
  await run(path => path === SPACES ? json([space, other]) : undefined);
  expect(field('job-workspace').value).toBe('');
  await press('job-submit');
  expect(posts()).toHaveLength(0);
  await enter('job-workspace', space.workspaceId);
  await enter('job-input', '{"private": 1}');
  await enter('job-workspace', other.workspaceId);
  expect(field('job-input').value).toBe('{}');
  await press('job-submit');
  expect(JSON.parse(String(posts()[0].body))).toMatchObject({ workspaceId: other.workspaceId, input: {} });
});

it('refuses malformed, non-object and oversized input locally, then accepts exactly 32 keys', async () => {
  await run();
  await enter('job-input', '{');
  await press('job-submit');
  expect(error()).toBe('jobs.submit.invalidJson');
  const keys = (count: number) => JSON.stringify(Object.fromEntries(Array.from({ length: count }, (_, index) => ['k' + index, 0])));
  for (const text of ['null', '[]', 'true', keys(33)]) {
    await enter('job-input', text);
    await press('job-submit');
    expect(error()).toBe('jobs.submit.inputShape');
  }
  expect(posts()).toHaveLength(0);
  updateLocale('zh-CN', false);
  await settle();
  expect(by('job-error')?.textContent).toBe(t('jobs.submit.inputShape'));
  await enter('job-input', keys(32));
  await press('job-submit');
  expect(posts()).toHaveLength(1);
  expect(by('job-detail')).toBeTruthy();
});

it('shows no submission controls or workspace metadata to viewers', async () => {
  await run(path => path === ME ? json({ ...identity, user: { ...identity.user, role: 'viewer' } }) : undefined);
  expect(by('job-denied')).toBeTruthy();
  expect(by('job-submit')).toBeNull();
  expect(calls()).toEqual([ME]);
});

it('distinguishes no membership from an invalid response, then recovers through a read', async () => {
  let rows = [{ ...space, member: false }];
  const { session } = await run(path => path === SPACES ? json(rows) : undefined);
  expect(by('job-no-workspace')).toBeTruthy();
  expect(by('job-submit')).toBeNull();
  rows = [space, { ...space, name: 'Duplicate' }];
  await session.verify();
  await settle();
  expect(by('job-no-workspace')).toBeNull();
  expect(by('job-submit')).toBeNull();
  rows = [space];
  await press('job-workspaces-retry');
  expect(by('job-submit')).toBeTruthy();
  expect(posts()).toHaveLength(0);
});

it('keeps legacy draft definitions readable but excludes them from published revisions', async () => {
  const latest = { ...detail.latest, definition: { ...detail.latest.definition, status: 'DRAFT' } };
  const { router } = await run(path => path === API ? json({ ...detail, latest }) : undefined);
  expect(by('job-no-revision')).toBeTruthy();
  expect(by('job-submit')).toBeNull();
  await router.navigate(DETAIL);
  await settle();
  expect(by('pipeline-stats')).toBeTruthy();
  expect(selector('[data-revision="2"] [data-status=DRAFT]')).toBeTruthy();
  expect(by('pipeline-run')).toBeNull();
});

it.each([403, 404, 409])('rechecks permissions after %i and never replays a rejected submission', async status => {
  let refuse = true;
  await run(path => path === POST && refuse ? json({ message: 'backend-private' }, status) : undefined);
  await press('job-submit');
  expect(error()).toBe(status === 403 ? 'state.forbidden' : status === 404 ? 'ui.error.missing' : 'ui.error.conflict');
  expect(document.body.textContent).not.toContain('backend-private');
  expect(by('pipeline-jobs')).toBeNull();
  await press('job-submit');
  expect(posts()).toHaveLength(1);
  refuse = false;
  await press('job-reverify');
  expect(calls().filter(path => path === ME).length).toBeGreaterThan(1);
  expect(posts()).toHaveLength(1);
  await press('job-submit');
  expect(posts()).toHaveLength(2);
  expect(by('job-detail')).toBeTruthy();
});

it('waits out a 429 without replaying the request', async () => {
  await run(path => path === POST ? new Response('{}', { status: 429, headers: { 'Retry-After': '3' } }) : undefined);
  await press('job-submit');
  expect(error()).toBe('ui.error.rateLimited');
  await press('job-submit');
  await vi.advanceTimersByTimeAsync(3_100);
  expect(posts()).toHaveLength(1);
  await press('job-submit');
  expect(posts()).toHaveLength(2);
});

it.each(['lost', 'timeout', 'empty', 'foreign', 'revision', 'workspace', 'invalid', 'server'])(
  'requires manual verification after %s, with an optional GET but no duplicate POST', async kind => {
    const { router } = await run((path, init) => {
      if (path === JOBS) return json({ items: [receipt] });
      if (path !== POST) return;
      if (kind === 'lost') return Promise.reject(new Error('offline'));
      if (kind === 'timeout') return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
      if (kind === 'empty') return new Response(null, { status: 204 });
      if (kind === 'foreign') return json({ ...receipt, pipelineId: 'another-pipeline' });
      if (kind === 'revision') return json({ ...receipt, pipelineRevision: 8 });
      if (kind === 'workspace') return json({ ...receipt, workspaceId: other.workspaceId });
      if (kind === 'invalid') return json({ ...receipt, jobId: 'not-a-uuid' });
      return json({}, 503);
    });
    await press('job-submit');
    if (kind === 'timeout') await vi.advanceTimersByTimeAsync(5_001);
    expect(error()).toBe('jobs.submit.unconfirmed');
    expect(calls().filter(path => path === JOBS)).toHaveLength(1);
    expect(selector('[data-job-id="' + receipt.jobId + '"]')).toBeTruthy();
    expect(by('pipeline-submit')).toBeNull();
    await press('job-submit');
    await press('job-history-refresh');
    expect(calls().filter(path => path === JOBS)).toHaveLength(2);
    expect(posts()).toHaveLength(1);
    expect(router.pathname()).toBe(RUN);
  },
);

it('clears membership and input when a write loses its session', async () => {
  const { session } = await run(path => path === POST ? json({}, 401) : undefined);
  await enter('job-input', '{"local":"transient"}');
  await press('job-submit');
  expect(session.state().phase).toBe('anonymous');
  expect(by('job-input')).toBeNull();
  expect(calls()).not.toContain(JOBS);
});

it.each(['account', 'exit', 'viewer'])('aborts on %s while a POST is pending and discards late success', async change => {
  let account = identity;
  let finish!: (response: Response) => void;
  const { session, router } = await run(path => {
    if (path === ME) return json(account);
    if (path === POST) return new Promise(resolve => { finish = resolve; });
  });
  await enter('job-input', '{"local":"temporary"}');
  await press('job-submit');
  if (change === 'exit') await router.navigate(LIST);
  else {
    account = { ...identity, user: { ...identity.user, id: 'user-2', role: change === 'viewer' ? 'viewer' : 'operator' } };
    await session.verify();
  }
  await settle();
  expect(posts()[0].signal!.aborted).toBe(true);
  finish(json(receipt, 201));
  await settle();
  expect(field('job-input')?.value).toBe(change === 'account' ? '{}' : undefined);
  expect(by('job-detail')).toBeNull();
  expect(posts()).toHaveLength(1);
  expect(calls()).not.toContain(JOBS);
});

it('does not bind late success to a different membership on the same account', async () => {
  let active = space;
  let finish!: (response: Response) => void;
  const { session, router } = await run(path => {
    if (path === SPACES) return json([active]);
    if (path === POST) return new Promise(resolve => { finish = resolve; });
  });
  await enter('job-input', '{"local":"private"}');
  await press('job-submit');
  active = other;
  await session.verify();
  await settle();
  finish(json(receipt, 201));
  await settle();
  expect(field('job-input').value).toBe('{}');
  expect(field('job-workspace').value).toBe(other.workspaceId);
  expect(router.pathname()).toBe(RUN);
  expect(error()).toBe('jobs.submit.unconfirmed');
  expect(posts()).toHaveLength(1);
});

it('retains an unconfirmed state across a successful recheck of the same session', async () => {
  const { session } = await run(path => path === POST ? json({}, 503) : undefined);
  await press('job-submit');
  expect(error()).toBe('jobs.submit.unconfirmed');
  await session.verify();
  await settle();
  expect(error()).toBe('jobs.submit.unconfirmed');
  await press('job-submit');
  expect(posts()).toHaveLength(1);
});
