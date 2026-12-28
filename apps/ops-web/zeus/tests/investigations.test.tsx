import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import { WorkspaceRoot } from '../src/app';
import { RequireOps, RequireSession } from '../src/pages/gate';
import { LoginPage } from '../src/pages/login';
import { InvestigationPanel, InvestigationsPage } from '../src/pages/investigations';
import { createSessionController } from '../src/session/session';
import { createObservabilitySource } from '../src/resources/observability';
import { ADMIN, authorizedBody, deniedBody, fakeHttp, flush, jsonResponse, makeFetch, pressZeusButton, visibleChange } from './support';

import { investigationRun } from './investigation-run';

// Synthetic protocol example shared with the TASK-69 browser cases.
const INCIDENT = '00000000-0000-4000-8000-000000000002';
const EVIDENCE = '00000000-0000-4000-8000-000000000010';

const run = () => investigationRun(INCIDENT, EVIDENCE);

const runPath = '/api/v1/incidents/' + INCIDENT + '/investigations';
const detail = '/app/investigations/' + INCIDENT;
const incident = { id: INCIDENT, severity: 'HIGH', title: 'Fixture task', status: 'OPEN', owner: null,
  source: 'MANUAL', evidenceRefs: [], relatedEntity: null, startedAt: run().startedAt };
const provider = { providerId: 'test-fixture-v1', displayName: 'Demo', kind: 'TEST_FIXTURE', enabled: true, isDefault: true };
const providers = { items: [provider], defaultProviderId: provider.providerId, defaultUsable: true };
const contentPath = '/api/v1/incidents/' + INCIDENT + '/evidence/' + EVIDENCE + '/content';

type Handler = (path: string, init: RequestInit) => Response | Promise<Response> | undefined;
async function mount(handler?: Handler, route = '/app/embedded', user = authorizedBody()) {
  const writes: { path: string; key: string | null; body: Record<string, unknown> }[] = [];
  const backend = makeFetch((url, init) => {
    const path = url.pathname + url.search;
    if (init?.method === 'POST') {
      writes.push({ path, key: new Headers(init.headers).get('idempotency-key'), body: JSON.parse(String(init.body)) });
      return handler?.(path, init);
    }
    const result = handler?.(path, init!);
    if (result) return result;
    if (path === runPath) return jsonResponse([run()]);
    if (path === '/api/v1/investigation-providers') return jsonResponse(providers);
    if (path === '/api/v1/incidents?limit=20') return jsonResponse({ items: [incident] });
    if (path.startsWith('/api/v1/entities?')) return jsonResponse({ items: [], scope: { incidentId: INCIDENT, workspaceId: 'w' } });
    if (path === contentPath) return jsonResponse('fixture snapshot', 200, { 'content-type': 'text/plain' });
    return undefined;
  });
  vi.stubGlobal('fetch', backend.fetchImpl);
  const { http, me } = fakeHttp({ me: vi.fn(async () => user) });
  const session = createSessionController({ http });
  await session.bootstrap();
  const source = createObservabilitySource();
  function Embedded() { return <InvestigationPanel incidentId={INCIDENT} canOperate={true} className="testing" />; }
  const router = createRouter({
    basename: '/app', history: createMemoryHistory({ initialEntries: [route] }),
    routes: [
      { path: 'login', element: LoginPage },
      { element: RequireSession, children: [{ element: RequireOps, children: [
        { path: 'investigations', element: InvestigationsPage },
        { path: 'investigations/:incidentId', element: InvestigationsPage },
        { path: 'embedded', element: Embedded },
      ] }] },
    ],
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const dispose = render(() => <WorkspaceRoot router={router} session={session} source={source} />, container);
  await flush();
  return { ...backend, writes, container, me, session, router, dispose: () => { dispose(); router.dispose(); container.remove(); } };
}

describe('Native investigation workspace and shared incident panel', () => {
  let app: Awaited<ReturnType<typeof mount>> | undefined;
  const by = (name: string) => app!.container.querySelector<HTMLElement>('[data-testid="investigation-' + name + '"]');
  const press = async (name: string) => { await pressZeusButton(by(name)); await flush(); };
  function type(name: string, value: string) {
    const input = by(name) as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  beforeEach(() => {
    vi.useFakeTimers();
    visibleChange('visible');
    localStorage.clear();
  });
  afterEach(() => {
    app?.dispose();
    app = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('selects from the bounded list and opens a deep link only for a visible incident', async () => {
    app = await mount(undefined, '/app/investigations');
    expect(by('workspace-empty')).toBeTruthy();
    expect(app.calls).toEqual(['/api/v1/incidents?limit=20']);
    by('incident-option')!.click();
    await flush();
    expect(by('workspace-context')).toBeTruthy();
    expect(by('statement')?.textContent).toBe(run().hypotheses[0]!.statement);
    expect(app.calls.filter(path => path === runPath)).toHaveLength(1);
    await app.router.navigate('/investigations/other');
    await flush();
    expect(by('workspace-empty')).toBeTruthy();
    expect(by('statement')).toBeNull();
    expect(app.calls.some(path => path.includes('/other/'))).toBe(false);
  });

  it('renders the deep link as read-only for viewer and keeps the full evidence trail', async () => {
    app = await mount(undefined, detail, authorizedBody({ user: { ...ADMIN, role: 'viewer' } }));
    expect(by('start')).toBeNull();
    expect(by('review-form')).toBeNull();
    expect(app.calls).not.toContain('/api/v1/investigation-providers');
    expect(by('fixture-notice')).toBeTruthy();
    expect(by('gaps-list')).toBeTruthy();
    expect(by('verification')).toBeTruthy();
    expect(by('assessment')).toBeTruthy();
    expect(by('citation')?.getAttribute('aria-expanded')).toBe('false');
    by('citation')!.click();
    await flush();
    expect(by('citation')?.getAttribute('aria-expanded')).toBe('true');
    expect(by('citation-content')?.textContent).toContain('fixture snapshot');
    expect(app.writes).toEqual([]);
  });

  it('bounds budgets and reconciles a lost start response by key without any replay', async () => {
    let rows: unknown[] = [];
    app = await mount((path, init) => {
      if (init.method === 'POST') throw new TypeError('test disconnected');
      if (path === runPath) return jsonResponse(rows);
    });
    expect(by('empty')).toBeTruthy();
    type('max-steps', '201');
    await flush();
    expect(by('limits-invalid')).toBeTruthy();
    await press('start');
    expect(app.writes).toEqual([]);
    type('max-steps', '10');
    await flush();
    await press('start');
    expect(app.writes).toHaveLength(1);
    const { key, path, body } = app.writes[0]!;
    expect(path).toBe(runPath);
    expect(key).toBeTruthy();
    expect(body).toMatchObject({ idempotencyKey: key, maxSteps: 10, deadlineSeconds: 30, providerId: provider.providerId });
    expect(by('feedback')?.dataset.pending).toBe('start');
    expect(by('start')).toBeNull();
    rows = [{ ...run(), idempotencyKey: key }];
    await press('refresh');
    expect(by('feedback')?.dataset.pending).toBeUndefined();
    expect(by('statement')).toBeTruthy();
    expect(by('start')).toBeTruthy();
    expect(app.writes).toHaveLength(1);
  });

  it('reconciles cancellation and a reviewed run with fresh, separate request keys', async () => {
    let current: unknown = { ...run(), status: 'RUNNING' };
    app = await mount((path, init) => {
      if (init.method === 'POST') {
        current = path.endsWith('/cancel')
          ? { ...run(), status: 'CANCELLED', cancelRequestedAt: run().finishedAt, cancelRequestedBy: ADMIN.id }
          : { ...run(), status: 'CANCELLED', review: { ...JSON.parse(String(init.body)), reviewedAt: run().finishedAt,
            reviewedBy: ADMIN.id, isHumanVerdict: false } };
        return jsonResponse(current);
      }
      if (path === runPath) return jsonResponse([current]);
    });
    expect(by('review-form')).toBeNull();
    await press('cancel');
    expect(by('run')?.dataset.runStatus).toBe('CANCELLED');
    expect(by('cancel')).toBeNull();
    type('review-note', 'too short');
    await press('review-reject');
    expect(app.writes).toHaveLength(1);
    type('review-note', '   document the decision   ');
    await press('review-reject');
    expect(app.writes).toHaveLength(2);
    const [cancel, review] = app.writes;
    expect(cancel!.path).toBe(runPath + '/' + run().runId + '/cancel');
    expect(review!.path).toBe(runPath + '/' + run().runId + '/review');
    expect(review!.body).toEqual({ decision: 'REJECTED', note: 'document the decision' });
    expect(cancel!.key).toBeTruthy();
    expect(review!.key).toBeTruthy();
    expect(cancel!.key).not.toBe(review!.key);
    expect(by('review')?.dataset.decision).toBe('REJECTED');
    expect(by('review-form')).toBeNull();
  });

  it('isolates old citation replies, avoids legacy reads and clears drafts on history changes', async () => {
    const second = run();
    second.runId = 'older-run';
    second.hypotheses[0]!.supportingEvidence[0]!.contentStatus = 'LEGACY_REFERENCE';
    let release!: (value: Response) => void;
    let rows = [run(), second];
    app = await mount(path => {
      if (path === runPath) return jsonResponse(rows);
      if (path === contentPath) return new Promise(resolve => { release = resolve; });
    });
    type('review-note', 'draft should not survive');
    by('citation')!.click();
    await flush();
    expect(by('citation-content')?.dataset.contentState).toBe('loading');
    app.container.querySelector<HTMLButtonElement>('[data-run-id="older-run"] button')!.click();
    await flush();
    expect(by('citation-content')).toBeNull();
    expect((by('review-note') as HTMLTextAreaElement).value).toBe('');
    by('citation')!.click();
    await flush();
    release(jsonResponse({ code: 'LATE' }, 401));
    await flush();
    expect(app.session.state().phase).toBe('authenticated');
    expect(by('citation-content')?.dataset.contentState).toBe('unavailable');
    expect(app.calls.filter(path => path === contentPath)).toHaveLength(1);
    rows = [run()];
    await press('refresh');
    expect(by('selection-gone')).toBeTruthy();
    expect(by('citation-content')).toBeNull();
    expect(by('select')?.dataset.selected).toBe('true');
  });

  it('blocks stale writes after timeout, clears denied history and recovers with GET', async () => {
    let mode = 'ready';
    app = await mount((path, init) => {
      if (path !== runPath) return;
      if (mode === 'timeout') return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
      if (mode === 'denied') return jsonResponse({ code: 'FORBIDDEN', message: 'DO_NOT_ECHO' }, 403);
    });
    mode = 'timeout';
    await press('refresh');
    await vi.advanceTimersByTimeAsync(5000);
    expect(by('stale-banner')).toBeTruthy();
    expect(by('run')?.dataset.stale).toBe('true');
    expect(by('review-form')).toBeNull();
    expect(by('start')).toBeNull();
    mode = 'denied';
    await press('refresh');
    expect(by('unavailable')).toBeTruthy();
    expect(by('run')).toBeNull();
    expect(app.container.textContent).not.toContain('DO_NOT_ECHO');
    mode = 'ready';
    await press('refresh');
    expect(by('start')).toBeTruthy();
    expect(by('statement')).toBeTruthy();
    expect(app.writes).toEqual([]);
  });

  it('forgets a pending review when workspace access is withdrawn', async () => {
    let release!: (value: Response) => void;
    let signal!: AbortSignal;
    app = await mount((_path, init) => {
      if (init.method !== 'POST') return;
      signal = init.signal!;
      return new Promise(resolve => { release = resolve; });
    });
    type('review-note', 'private review draft');
    await press('review-accept');
    await press('review-accept');
    expect(app.writes).toHaveLength(1);
    app.me.mockResolvedValue(deniedBody());
    await app.session.reverify(true);
    await flush();
    expect(signal.aborted).toBe(true);
    release(jsonResponse({ code: 'LATE' }, 401));
    await flush();
    expect(by('run')).toBeNull();
    expect(app.container.textContent).not.toContain('private review draft');
    expect(app.session.state().phase).toBe('authenticated');
    expect(app.writes).toHaveLength(1);
  });

  it('keeps a unique, incident-scoped host and its as-of detail reachable with a compact keyboard', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const host = { workspaceId: 'w', entityId: 'host-1', entityType: 'HOST', nativeId: '123',
      displayName: 'synthetic host', sourceRef: 'zabbix:test' };
    app = await mount(path => {
      if (path.startsWith('/api/v1/entities?')) return jsonResponse({ items: [host], scope: { incidentId: INCIDENT, workspaceId: 'w' } });
      if (path.startsWith('/api/v1/entities/host-1?')) return jsonResponse({
        entity: host, asOf: incident.startedAt, source: { state: 'READY' }, relatedEntities: [], relations: [],
        metrics: [{ displayName: 'demo', metricKey: 'a', queryable: false, valueType: 'TEXT', workspaceId: 'w', entityId: 'host-1' }],
      });
    }, detail);
    expect(by('tab-analysis')?.getAttribute('aria-selected')).toBe('true');
    by('tab-analysis')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await flush();
    expect(document.activeElement).toBe(by('tab-detail'));
    expect(by('pane-detail')?.hidden).toBe(false);
    expect(app.container.querySelector('[data-testid=entity-host]')?.textContent).toContain(host.displayName);
    expect(app.container.querySelector('[data-testid=entity-metric]')?.getAttribute('data-queryable')).toBe('false');
    expect(app.calls).toContain('/api/v1/entities/host-1?incidentId=' + INCIDENT + '&asOf=' + encodeURIComponent(incident.startedAt));
    expect(app.calls.some(path => path.includes('workspaceId='))).toBe(false);
  });

  it('refuses foreign runs and host data, then retries providers without resending a conflicting write', async () => {
    let denied = true;
    let hasProviders = false;
    app = await mount((path, init) => {
      if (init.method === 'POST') return jsonResponse({ code: 'CONFLICT', message: 'opaque-sentence' }, 409);
      if (path === runPath && denied) return jsonResponse([{ ...run(), incidentId: 'other' }]);
      if (path.startsWith('/api/v1/entities?')) return jsonResponse({ items: [], scope: { incidentId: 'other', workspaceId: 'w' } });
      if (!hasProviders && path.endsWith('investigation-providers')) return jsonResponse({ ...providers, items: [] });
    }, detail);
    expect(by('run')).toBeNull();
    expect(by('start')).toBeNull();
    expect(app.container.querySelector('[data-testid=entity-context-error]')).toBeTruthy();
    denied = false;
    await press('refresh');
    expect(by('provider-unavailable')).toBeTruthy();
    await press('start');
    expect(app.writes).toEqual([]);
    hasProviders = true;
    await press('refresh');
    expect(by('provider-option-test-fixture-v1')).toBeTruthy();
    const reads = app.calls.filter(path => path === runPath).length;
    await press('start');
    expect(by('feedback')).toBeTruthy();
    expect(app.writes).toHaveLength(1);
    expect(app.calls.filter(path => path === runPath)).toHaveLength(reads + 2);
    expect(app.container.textContent).not.toContain('opaque-sentence');
  });

  it('expires at the explicit deadline plus five seconds and never replays an unconfirmed start', async () => {
    let signal!: AbortSignal;
    app = await mount((_path, init) => {
      if (init.method !== 'POST') return;
      signal = init.signal!;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    });
    type('deadline-seconds', '1');
    await press('start');
    await vi.advanceTimersByTimeAsync(5700);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    expect(signal.aborted).toBe(true);
    expect(by('feedback')?.dataset.pending).toBe('start');
    await press('refresh');
    expect(app.writes).toHaveLength(1);
    expect(by('start')).toBeNull();
  });

  it('discards an old response after token renewal and verifies the request with the current session', async () => {
    let release!: (value: Response) => void;
    let row = run();
    app = await mount((path, init) => {
      if (init.method === 'POST') return new Promise(resolve => { release = resolve; });
      if (path === runPath) return jsonResponse([row]);
    });
    await press('start');
    app.me.mockResolvedValue(authorizedBody({ csrfToken: 'rotated' }));
    await app.session.reverify(true);
    row = { ...run(), idempotencyKey: String(app.writes[0]!.key), runId: 'new-run' };
    release(jsonResponse({ code: 'LATE' }, 401));
    await flush();
    expect(app.session.state().phase).toBe('authenticated');
    expect(by('select')?.dataset.selected).toBe('true');
    expect(by('start')).toBeTruthy();
    expect(by('feedback')?.dataset.pending).toBeUndefined();
    expect(app.writes).toHaveLength(1);
  });

  it('erases a refused review and stays read-only after an operator is downgraded', async () => {
    app = await mount((_path, init) => {
      if (init.method === 'POST') return jsonResponse({ code: 'FORBIDDEN', message: 'must not be displayed' }, 403);
    });
    type('review-note', 'temporary operator memo');
    await press('review-accept');
    expect(by('run')).toBeNull();
    expect(by('unavailable')).toBeTruthy();
    expect(app.container.textContent).not.toContain('must not be displayed');
    await press('refresh');
    expect((by('review-note') as HTMLTextAreaElement).value).toBe('');
    app.me.mockResolvedValue(authorizedBody({ user: { ...ADMIN, role: 'viewer' } }));
    await app.session.reverify(true);
    await flush();
    expect(by('run')).toBeTruthy();
    expect(by('start')).toBeNull();
    expect(by('review-form')).toBeNull();
    expect(app.writes).toHaveLength(1);
  });

  it.each(['runs', 'review', 'citation', 'entity'])('invalidates a removed incident member on %s and restores only current reads', async source => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    let revoked = false;
    let offline = false;
    const host = { workspaceId: 'w', entityId: 'host-1', entityType: 'HOST', nativeId: '123',
      displayName: 'private host', sourceRef: 'zabbix:test' };
    app = await mount((path, init) => {
      if (offline && path === '/api/v1/incidents?limit=20') throw new Error('offline');
      if (revoked && ((source === 'runs' && path === runPath) || (source === 'review' && init.method === 'POST')
        || (source === 'citation' && path === contentPath) || (source === 'entity' && path.startsWith('/api/v1/entities?')))) {
        return jsonResponse({ code: 'INCIDENT_NOT_FOUND', message: 'UNTRUSTED' }, 404);
      }
      if (path.startsWith('/api/v1/entities?')) return jsonResponse({ items: [host], scope: { incidentId: INCIDENT, workspaceId: 'w' } });
      if (path.startsWith('/api/v1/entities/host-1?')) return jsonResponse({
        entity: host, asOf: incident.startedAt, source: { state: 'READY' }, relatedEntities: [], relations: [], metrics: [],
      });
    }, detail);
    expect(app.container.textContent).toContain(host.displayName);
    expect(app.container.textContent).toContain(incident.title);
    type('review-note', 'private draft');
    if (source !== 'citation') {
      by('citation')!.click();
      await flush();
      expect(by('citation-content')).toBeTruthy();
    }
    revoked = true;
    if (source === 'citation') by('citation')!.click();
    else if (source === 'entity') {
      visibleChange('hidden');
      await flush();
      visibleChange('visible');
    } else await press(source === 'review' ? 'review-accept' : 'refresh');
    await flush();
    expect(by('incident-option')).toBeNull();
    expect(by('workspace-context')).toBeNull();
    expect(by('run')).toBeNull();
    expect(by('review-note')).toBeNull();
    expect(by('citation-content')).toBeNull();
    expect(by('tab-rail')?.getAttribute('aria-selected')).toBe('true');
    expect(app.container.textContent).not.toContain(incident.title);
    expect(app.container.textContent).not.toContain(host.displayName);
    expect(app.container.textContent).not.toContain('UNTRUSTED');
    offline = true;
    await press('list-retry');
    expect(by('workspace-context')).toBeNull();
    expect(by('list-stale')).toBeNull();
    offline = revoked = false;
    await press('list-retry');
    expect(by('workspace-context')).toBeTruthy();
    expect((by('review-note') as HTMLInputElement).value).toBe('');
    expect(by('citation-content')).toBeNull();
    expect(app.writes).toHaveLength(source === 'review' ? 1 : 0);
  });
});
