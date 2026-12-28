import { afterEach, beforeEach, expect, vi } from 'vitest';
import { render, type JSXValue } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import { createSession } from '../src/session';
import { ConsoleRoot } from '../src/router';
import { PipelineDetailPage, PipelinesPage } from '../src/pipelines';
import { updateLocale } from '../src/messages';

export const ME = '/api/v1/auth/me';
export const PAGE = '/api/v1/pipelines?limit=20';
export const API = '/api/v1/pipelines/host-metrics';
export const JOBS = '/api/v1/jobs?pipelineId=host-metrics&limit=5';
export const LIST = '/admin/pipelines';
export const DETAIL = LIST + '/host-metrics';
const NOW = '2026-12-26T01:00:00Z';
export const identity = {
  user: { id: 'user-1', displayName: 'Fixture', role: 'admin' }, csrfToken: 'local-fixture',
  access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
  applications: { applications: [], denied: [] },
};
export const row = { pipelineId: 'host-metrics', name: 'Host Metrics', latestRevision: 2, createdAt: NOW, updatedAt: NOW };
export const revision = { revision: 2, status: 'PUBLISHED', digest: 'sha256:' + '1'.repeat(64), publishedAt: NOW };
const definition = {
  schemaVersion: 'pipeline.opsweave.io/v1', pipelineId: row.pipelineId, name: row.name, ...revision,
  nodes: [{ nodeId: 'sink', type: 'builtin.sink.dataset', typeVersion: 1 }, { nodeId: 'source', type: 'builtin.source.http_json', typeVersion: 1 }],
  edges: [{ fromNode: 'source', toNode: 'sink' }],
};
export const detail = { ...row, revisions: [revision], latest: { ...revision, pipelineId: row.pipelineId, definition } };
export const job = { jobId: 'job-1', pipelineId: row.pipelineId, pipelineRevision: 2, status: 'SUCCEEDED', createdAt: NOW };
export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
export const fetcher = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
export const calls = () => fetcher.mock.calls.map(([path]) => path);
export const selector = (q: string) => document.querySelector<HTMLElement>(q);
export const by = (id: string) => selector('[data-testid="' + id + '"]');
export type Handler = (path: string, init: RequestInit) => Response | Promise<Response> | undefined;
let dispose: (() => void) | undefined;
export const settle = async () => { await vi.advanceTimersByTimeAsync(0); };

export async function mount(route: string, handler?: Handler, run?: () => JSXValue) {
  fetcher.mockImplementation(async (path, init) => {
    const override = handler?.(path, init);
    if (override) return override;
    if (path === ME) return json(identity);
    if (path === PAGE) return json({ items: [row] });
    if (path === API) return json(detail);
    if (path === JOBS) return json({ items: [job] });
    return json({}, 404);
  });
  const root = document.createElement('div');
  document.body.appendChild(root);
  const session = createSession();
  await session.verify();
  const router = createRouter({
    routes: [
      { path: LIST, element: PipelinesPage },
      { path: LIST + '/:pipelineId', element: PipelineDetailPage },
      { path: LIST + '/:pipelineId/run', element: run ?? (() => <div />) },
      { path: '/admin/jobs/:jobId', element: () => <div data-testid="job-detail" /> },
    ],
    history: createMemoryHistory({ initialEntries: [route] }),
  });
  const stop = render(() => <ConsoleRoot router={router} session={session} />, root);
  dispose = () => { stop(); router.dispose(); root.remove(); dispose = undefined; };
  await settle();
  return { session, router };
}
export async function press(id: string) {
  const host = by(id) as HTMLElementTagNameMap['zw-button'];
  expect(host, id).toBeTruthy();
  const ready = host.componentOnReady();
  await vi.advanceTimersByTimeAsync(30);
  await ready;
  host.querySelector('button')!.click();
  await settle();
}
export async function enter(id: string, text: string) {
  const input = by(id) as HTMLInputElement;
  input.value = text;
  input.dispatchEvent(new Event(input.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(NOW) + 24 * 60_000 });
  localStorage.clear();
  fetcher.mockReset();
  vi.stubGlobal('fetch', fetcher);
  updateLocale('en', false);
});
afterEach(() => {
  dispose?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
