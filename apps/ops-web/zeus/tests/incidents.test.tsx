import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import type { IncidentEvidence, IncidentView } from '../../src/types.ops';
import { WorkspaceRoot } from '../src/app';
import { t } from '../src/i18n';
import { IncidentsPage, IncidentDetailPage } from '../src/pages/incidents';
import { INCIDENTS, incidentPath } from '../src/resources/incidents';
import { createSessionController } from '../src/session/session';
import { createObservabilitySource } from '../src/resources/observability';
import { ADMIN, authorizedBody, fakeHttp, flush, jsonResponse, makeFetch, pressZeusButton, visibleChange } from './support';

const at = '2026-12-01T01:00:00.000Z';
const incident = (id = 'a'): IncidentView => ({
  id, title: 'Case ' + id, severity: 'MAJOR', status: 'OPEN', source: 'MANUAL', nativeId: null,
  relatedEntity: null, startedAt: at, updatedAt: at, owner: ADMIN.id, ownerAssignedAt: at, origin: null,
  claimable: false, revision: 1, closedAt: null, closedBy: null, closureNote: null, evidenceRefs: [], humanVerdict: null,
});
const evidence = (id = 'e'): IncidentEvidence => ({
  id, incidentId: 'a', kind: 'LOG_EXCERPT', source: 'fixture', collectedAt: at, createdAt: at,
  contentStatus: 'STORED', contentRef: 'sha256:fixture', contentBytes: 3, contentType: 'text/plain',
  contentCapturedAt: at, contentRetentionExpiresAt: null, contentSha256: null,
  claimedTrust: 'OPERATOR_ASSERTED', verifiedTrust: 'UNVERIFIED', afterVerdict: false, verificationMethod: 'NONE',
  verifiedAt: null, verifierIdentity: null, submittedBy: ADMIN.id, verificationNote: null,
});
const by = (id: string) => document.querySelector<HTMLElement>('[data-testid="' + id + '"]');
const press = async (id: string) => {
  const node = by(id);
  expect(node, id).toBeTruthy();
  if (node!.localName === 'zw-button') await pressZeusButton(node);
  else node!.click();
  await flush();
};
const fill = async (id: string, value: string) => {
  const field = by(id) as HTMLInputElement;
  field.value = value;
  field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  await flush();
};
const deny = (status = 403, code = 'FORBIDDEN') => jsonResponse({ code, message: 'RAW SERVER ERROR' }, status);
const content = '/api/v1/incidents/a/evidence/e/content';
const marker = '<img src=x onerror="alert(1)">';
const dialog = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');
let dispose: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  visibleChange('visible');
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value(this: HTMLDialogElement) { this.open = true; } });
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  visibleChange('visible');
  vi.useRealTimers();
  vi.unstubAllGlobals();
  if (dialog) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', dialog);
  else Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
});

type Override = (url: URL, init: RequestInit) => Response | undefined | Promise<Response | undefined>;
function fixture() {
  const state = {
    rows: [incident(), incident('b')], evidence: [evidence()], role: 'admin' as typeof ADMIN.role,
    spaces: [{ workspaceId: 'space-a', key: 'a', name: 'A', member: true }],
    queue: [] as IncidentView[], nextCursor: null as string | null,
    answer: (() => undefined) as Override,
  };
  const writes: { path: string; body: Record<string, unknown>; headers: Headers }[] = [];
  const calls = makeFetch(async (url, init = {}) => {
    const path = url.pathname;
    if (init.method === 'POST') writes.push({ path, body: JSON.parse(String(init.body)), headers: new Headers(init.headers) });
    const override = await state.answer(url, init);
    if (override) return override;
    if (init.method === 'POST') return deny();
    if (path === '/api/v1/users') return deny();
    if (path === '/api/v1/business-workspaces') return jsonResponse(state.spaces);
    if (path === INCIDENTS) return jsonResponse({ items: state.rows, scope: { narrowedTo: null, workspaceCount: state.spaces.length }, nextCursor: state.nextCursor });
    if (path === INCIDENTS + '/claimable') return jsonResponse({ items: state.queue });
    if (path === content) return jsonResponse(marker);
    if (path === '/api/v1/investigation-providers') return jsonResponse({ items: [] });
    for (const row of state.rows) {
      const base = incidentPath(row.id);
      if (path === base) return jsonResponse(row);
      if (path === base + '/investigations') return jsonResponse([]);
      if (path === base + '/evidence') return jsonResponse({ items: state.evidence.filter(item => item.incidentId === row.id) });
      if (path === base + '/timeline') return jsonResponse({ items: [], truncated: false });
    }
    return deny(404, 'INCIDENT_NOT_FOUND');
  });
  vi.stubGlobal('fetch', calls.fetchImpl);
  const me = async () => authorizedBody({ user: { ...ADMIN, role: state.role } });
  const session = createSessionController({ http: fakeHttp({ me }).http });
  const mount = async (path = '/app/incidents/a') => {
    await session.bootstrap();
    const router = createRouter({
      basename: '/app', history: createMemoryHistory({ initialEntries: [path] }),
      routes: [{ path: 'incidents', element: IncidentsPage }, { path: 'incidents/:incidentId', element: IncidentDetailPage }],
    });
    const root = document.createElement('div');
    document.body.append(root);
    const source = createObservabilitySource({ fetchImpl: calls.fetchImpl });
    const stop = render(() => <WorkspaceRoot router={router} session={session} source={source} />, root);
    dispose = () => { stop(); router.dispose(); session.dispose(); root.remove(); };
    await flush();
    return router;
  };
  return { state, mount, writes, session, calls: calls.calls };
}

it('waits for initial list scope even if workspace membership arrived first', async () => {
  const { state, mount, calls } = fixture();
  let resume!: () => void;
  const pending = new Promise<void>(resolve => { resume = resolve; });
  state.answer = async url => {
    if (url.pathname === INCIDENTS) await pending;
    return undefined;
  };
  await mount('/app/incidents');
  expect(calls).toContain('/api/v1/business-workspaces');
  expect(by('incident-create-open')).toBeNull();
  expect(by('incident-create-blocked')?.dataset.createBlocked).toBe('unknown');
  resume();
  await flush();
  expect(by('incident-create-open')).toBeTruthy();
  await press('incident-create-open');
  await fill('incident-create-title', 'Draft title');
  expect(by('incident-create-title')).toHaveProperty('value', 'Draft title');
});

it('scopes list filters, renders a refused directory independently and creates only in a chosen membership', async () => {
  const { state, mount, writes, calls } = fixture();
  state.spaces.push({ workspaceId: 'space-b', key: 'b', name: 'B', member: true });
  state.answer = (url, init) => init.method === 'POST' && url.pathname === INCIDENTS ? jsonResponse(incident(), 201) : undefined;
  const router = await mount('/app/incidents');
  expect(by('incidents-table')).toBeTruthy();
  expect(by('incident-owner-directory-unavailable')).toBeTruthy();
  await press('incident-filter-status');
  await press('incident-filter-status-option-OPEN');
  expect(calls).toContain(INCIDENTS + '?limit=20&status=OPEN');
  await press('incident-create-open');
  await fill('incident-create-title', 'Local incident');
  await press('incident-create-submit');
  expect(writes).toHaveLength(0);
  await press('incident-create-workspace');
  await press('incident-create-workspace-option-b');
  await press('incident-create-submit');
  expect(writes).toHaveLength(1);
  expect(writes[0].body).toMatchObject({ source: 'MANUAL', title: 'Local incident', workspaceId: 'space-b' });
  expect(writes[0].headers.get('idempotency-key')).toBeTruthy();
  expect(writes[0].headers.get('x-csrf-token')).toBeTruthy();
  expect(router.pathname()).toContain('/incidents/a');
  expect(by('incident-detail')).toBeTruthy();
});

it('renders text as text and unmounts old evidence on route changes', async () => {
  const { mount, state } = fixture();
  const expires = '2027-01-01T01:00:00.000Z';
  state.evidence[0].contentRetentionExpiresAt = expires;
  const router = await mount();
  expect(by('incident-detail')?.getAttribute('data-incident-id')).toBe('a');
  expect(by('incident-evidence-assurance')?.dataset.weakest).toBe('UNVERIFIED');
  expect(by('incident-evidence-trust-gap')).toBeTruthy();
  await press('evidence-open');
  await vi.waitFor(() => expect(by('evidence-content-text')?.textContent).toBe(marker));
  expect(by('evidence-content-type')?.textContent).toContain('text/plain');
  expect(by('evidence-content-retention')?.querySelector('time')?.dateTime).toBe(expires);
  expect(document.querySelector('img')).toBeNull();
  await router.navigate('/incidents/b');
  await flush();
  expect(by('incident-detail')?.dataset.incidentId).toBe('b');
  expect(by('evidence-content-panel')).toBeNull();
  expect(by('incident-evidence-empty')).toBeTruthy();
});

it('distinguishes viewer, evidence and timeline refusal and clears sensitive state on detail revocation', async () => {
  const { state, mount, calls, writes } = fixture();
  state.role = 'viewer';
  state.answer = url => /\/(evidence|timeline)$/.test(url.pathname) ? deny() : undefined;
  await mount();
  expect(by('incident-readonly-reason')).toBeTruthy();
  expect(by('incident-evidence-forbidden')).toBeTruthy();
  expect(by('incident-audit-unavailable')).toBeTruthy();
  expect(by('incident-claim-detail')).toBeNull();
  expect(by('incident-evidence-submit')).toBeNull();
  expect(by('incident-verdict-submit')).toBeNull();
  expect(document.getElementById('incident-verdict-warning')).toBeNull();
  expect(document.getElementById('incident-close-warning')).toBeNull();
  expect(document.querySelector('[data-metric=incidentEvidence] [data-value=UNKNOWN]')).toBeTruthy();
  expect(calls).not.toContain(INCIDENTS + '/claimable');
  state.answer = url => url.pathname === incidentPath('a') ? deny() : undefined;
  await press('incident-refresh');
  expect(by('incident-denied')).toBeTruthy();
  expect(by('incident-detail-owner')).toBeNull();
  expect(document.body.textContent).not.toContain('Case a');
  expect(document.body.textContent).not.toContain('RAW SERVER ERROR');
  expect(writes).toHaveLength(0);
});

it('refreshes a lost claim, then confirms one claim against the supplied revision and releases it', async () => {
  const { state, mount, calls, writes } = fixture();
  state.queue = [{ ...incident(), revision: 4, origin: 'AUTOMATION' }];
  state.answer = (url, init) => {
    if (init.method !== 'POST') return;
    if (url.pathname.endsWith('/claim')) {
      if (writes.length === 1) { state.queue[0].revision++; return deny(409, 'INCIDENT_CLAIM_CONFLICT'); }
      state.rows[0] = { ...state.queue[0], revision: 6 };
      state.queue = [];
      return jsonResponse(state.rows[0]);
    }
    if (url.pathname.endsWith('/release')) return jsonResponse({ incidentId: 'a', revision: 7, releasedAt: at });
  };
  const router = await mount('/app/incidents');
  await press('incident-claim-button');
  expect(writes[0].body).toEqual({ expectedRevision: 4 });
  expect(by('incident-claim-error')).toBeTruthy();
  expect(calls.filter(path => path.endsWith('/claimable'))).toHaveLength(2);
  await press('incident-claim-button');
  expect(writes[1].body).toEqual({ expectedRevision: 5 });
  expect(by('incident-release-detail')).toBeTruthy();
  await press('incident-release-detail');
  expect(writes[2].body).toEqual({ expectedRevision: 6 });
  expect(router.pathname()).toMatch(/\/incidents$/);
  expect(by('incident-detail')).toBeNull();
});

it('writes only a trust claim and body, checks a verdict and binds the closure request key to its revision', async () => {
  const { state, mount, writes } = fixture();
  const row = state.rows[0];
  state.answer = (url, init) => {
    if (init.method !== 'POST') return;
    row.revision++;
    if (url.pathname.endsWith('/evidence')) {
      state.evidence.push(evidence('f'));
      return jsonResponse(evidence('f'), 201);
    }
    if (url.pathname.endsWith('/verdict')) {
      row.status = 'CONCLUDED';
      row.humanVerdict = { incidentId: 'a', verdict: 'CONFIRMED', rationale: 'Confirmed from samples', decidedBy: ADMIN.id, decidedAt: at,
        consideredEvidenceCount: 2, consideredEvidenceDigest: 'fixture', snapshotKind: 'RECORDED' };
      return jsonResponse(row.humanVerdict, 201);
    }
    if (url.pathname.endsWith('/close')) {
      row.status = 'CLOSED';
      row.closedAt = at;
      row.closureNote = 'Case complete';
      return jsonResponse(row);
    }
  };
  await mount();
  await fill('incident-evidence-content-ref', 'unused');
  await fill('incident-evidence-content', 'raw bytes');
  await press('incident-evidence-submit');
  expect(writes[0].body).toMatchObject({ claimedTrust: 'OPERATOR_ASSERTED', content: { contentType: 'text/plain', body: 'raw bytes' } });
  expect(writes[0].body).not.toHaveProperty('verifiedTrust');
  expect(writes[0].body).not.toHaveProperty('contentRef');
  expect(document.getElementById('incident-verdict-warning')?.textContent).toBe(t('incidents.verdict.description'));
  expect(document.getElementById('incident-close-warning')).toBeNull();
  await press('incident-verdict-value');
  await press('incident-verdict-option-CONFIRMED');
  await press('incident-verdict-submit');
  expect(by('incident-verdict-field-error')).toBeTruthy();
  await fill('incident-verdict-rationale', 'Confirmed from samples');
  await press('incident-verdict-submit');
  expect(writes[1].body.verdict).toBe('CONFIRMED');
  expect(by('incident-verdict-considered')?.dataset.consideredCount).toBe('2');
  expect(document.getElementById('incident-verdict-warning')).toBeNull();
  expect(by('incident-verdict-final')?.textContent).toBe(t('incidents.verdict.writeOnce'));
  expect(document.getElementById('incident-close-warning')?.textContent).toBe(t('incidents.close.description'));
  await fill('incident-close-note', 'Case complete');
  await press('incident-close-submit');
  expect(writes[2].body).toMatchObject({ expectedRevision: 3, note: 'Case complete', idempotencyKey: writes[2].headers.get('idempotency-key') });
  expect(by('incident-closure-note')?.textContent).toBe('Case complete');
  expect(document.getElementById('incident-close-warning')).toBeNull();
  expect(by('incident-closure-final')?.textContent).toBe(t('incidents.close.record.writeOnce'));
  expect(by('incident-close-form')).toBeNull();
  expect(writes).toHaveLength(3);
  expect(by('incident-verdict-form')).toBeNull();
  expect(by('incident-evidence-form')).toBeNull();
});


it('does not revive a previous account on delayed 401 and resets evidence access on a role change', async () => {
  const { state, mount, session } = fixture();
  let respond!: (response: Response) => void;
  let signal: AbortSignal | null | undefined;
  state.answer = (url, init) => {
    if (url.pathname !== content) return;
    signal = init.signal;
    return new Promise(resolve => { respond = resolve; });
  };
  await mount();
  await press('evidence-open');
  expect(by('evidence-content-loading')).toBeTruthy();
  state.role = 'viewer';
  await session.reverify(true);
  await flush();
  expect(signal?.aborted).toBe(true);
  respond(deny(401));
  await flush();
  expect(session.state().phase).toBe('authenticated');
  expect(by('evidence-content-panel')).toBeNull();
  expect(by('incident-evidence-form')).toBeNull();
});

it('handles a timed out refresh, a hidden tab, recovery and an off-scope record without substituting an empty response', async () => {
  const { mount, state, calls } = fixture();
  await mount();
  state.answer = (url, init) => url.pathname === incidentPath('a') ? new Promise(resolve => {
    init.signal?.addEventListener('abort', () => resolve(deny(401)));
  }) : undefined;
  await press('incident-refresh');
  await vi.advanceTimersByTimeAsync(5_000);
  expect(by('incident-freshness')?.dataset.stale).toBe('true');
  visibleChange('hidden');
  await flush();
  expect(by('incident-detail')).toBeNull();
  const before = calls.length;
  await vi.advanceTimersByTimeAsync(20_000);
  expect(calls).toHaveLength(before);
  state.answer = () => undefined;
  visibleChange('visible');
  await flush();
  expect(by('incident-freshness')?.dataset.stale).toBe('false');
  state.answer = url => url.pathname === incidentPath('a') ? jsonResponse(incident('b')) : undefined;
  await press('incident-refresh');
  expect(by('incident-freshness')?.dataset.stale).toBe('true');
  expect(by('incident-detail')?.dataset.incidentId).toBe('a');
  state.answer = url => url.pathname === incidentPath('a') ? deny(404, 'INCIDENT_NOT_FOUND') : undefined;
  await press('incident-refresh');
  expect(by('incident-not-found')).toBeTruthy();
  expect(by('incident-evidence-form')).toBeNull();
});

it('drops the old incident, viewer and write controls immediately after an operator transfers ownership', async () => {
  const { mount, state, writes, calls } = fixture();
  state.role = 'operator';
  const submittedAt = new Date().toISOString();
  state.answer = (_, init) => init.method === 'POST' ? jsonResponse({
    incidentId: 'a', owner: 'next-user', revision: 2, transferredAt: at, reason: 'Untrusted echo',
  }) : undefined;
  await mount();
  await press('evidence-open');
  await fill('incident-transfer-target', 'next-user');
  await fill('incident-transfer-reason', 'Next shift takes over');
  await press('incident-transfer-submit');
  expect(writes[0].body).toEqual({ expectedRevision: 1, toOwner: 'next-user', reason: 'Next shift takes over' });
  expect(by('incident-handover-scope-lost')).toBeTruthy();
  expect(by('incident-handover-at')?.querySelector('time')?.dateTime).toBe(submittedAt);
  expect(by('incident-handover-reason')?.textContent).toContain('Next shift takes over');
  expect(document.body.textContent).not.toContain('Untrusted echo');
  expect(document.body.textContent).not.toContain('next-user');
  expect(by('incident-evidence-form')).toBeNull();
  expect(by('evidence-content-panel')).toBeNull();
  expect(document.body.textContent).not.toContain('Case a');
  expect(calls.filter(path => path === incidentPath('a'))).toHaveLength(1);
});

it('prevents double submission and reads back a timed out write without replay', async () => {
  const { state, mount, writes, calls } = fixture();
  state.answer = (_, init) => init.method === 'POST' ? new Promise(resolve => {
    init.signal?.addEventListener('abort', () => resolve(deny(401)));
  }) : undefined;
  await mount();
  await fill('incident-verdict-rationale', 'Still checking telemetry');
  await press('incident-verdict-submit');
  await press('incident-verdict-submit');
  expect(writes).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(15_000);
  await flush();
  expect(by('incident-verdict-error')).toBeTruthy();
  expect(calls.filter(path => path === incidentPath('a'))).toHaveLength(2);
  expect(writes).toHaveLength(1);
});

it('keeps a legacy evidence reference out of the content reader', async () => {
  const { state, mount, calls } = fixture();
  state.evidence[0].contentStatus = 'LEGACY_REFERENCE';
  await mount();
  await press('evidence-open');
  expect(by('evidence-content-panel')?.dataset.contentMode).toBe('legacy');
  expect(by('evidence-content-panel')?.dataset.contentState).toBe('unavailable');
  expect(by('evidence-content-export')).toBeNull();
  expect(calls).not.toContain(content);
});


async function collector(outcome = 'OK', contentReady = true) {
  const context = fixture();
  const { state, mount } = context;
  const sourceId = 'main';
  const item = { itemId: 'disk', key: 'disk', valueType: 'FLOAT' };
  state.answer = (url, init) => {
    const path = url.pathname;
    if (path.endsWith('/sources')) return jsonResponse({ items: [{ sourceId, name: 'Collector', status: 'READY' }] });
    if (path.endsWith('/hosts')) return jsonResponse({ items: [{ hostId: 'h1', name: 'One' }, { hostId: 'h2', name: 'Two' }] });
    if (path.endsWith('/items')) return jsonResponse({ items: [item, { itemId: 'text', valueType: 'TEXT', key: 'title' }] });
    if (path.endsWith('/collect')) return jsonResponse({
      collectionId: 'result', sourceId, outcome, observedAt: at, contentRef: 'sha256:fixture',
      requestedItems: 1, answeredItems: 1, clamped: [], series: [{ itemId: 'disk', samples: [] }],
    });
    if (path.endsWith('/attestation')) return jsonResponse({ evidence: {
      kind: 'METRIC_SNAPSHOT', source: 'zabbix:main', collectedAt: at, contentRef: 'sha256:fixture',
      content: { contentType: 'application/json', body: contentReady ? '{}' : '' }, attestation: { signature: 'fixture' },
      verifiedTrust: 'SOURCE_ATTESTED',
    } });
    if (path.endsWith('/evidence') && init.method === 'POST') {
      state.evidence.push(evidence('filed'));
      return jsonResponse(evidence('filed'), 201);
    }
    return undefined;
  };
  await mount();
  await press('incident-collect-open');
  await fill('incident-collect-source', 'main');
  await fill('incident-collect-host', 'h1');
  expect((by('incident-collect-item-text') as HTMLInputElement).disabled).toBe(true);
  await press('incident-collect-item-disk');
  await press('incident-collect-run');
  return context;
}

it('submits one bounded collection and one signed payload to the selected incident without trusting plugin claims', async () => {
  const { writes } = await collector();
  expect(by('incident-collect-result')?.dataset.outcome).toBe('OK');
  await press('incident-collect-save');
  expect(writes.map(write => write.path)).toEqual([
    '/api/v1/gateway/opsweave.zabbix-source/api/zabbix-source/sources/main/collect',
    '/api/v1/gateway/opsweave.zabbix-source/api/zabbix-source/collections/result/attestation',
    '/api/v1/incidents/a/evidence',
  ]);
  expect(writes[0].headers.get('idempotency-key')).toBeNull();
  expect(writes[1].headers.get('idempotency-key')).toBeNull();
  expect(writes[2].headers.get('idempotency-key')).toBeTruthy();
  expect(writes[1].body).toEqual({ incidentId: 'a', kind: 'METRIC_SNAPSHOT' });
  expect(writes[2].body).not.toHaveProperty('verifiedTrust');
  expect(by('incident-collect-saved')).toBeTruthy();
  expect(document.querySelector('[data-evidence-row=filed]')).toBeTruthy();
});

it('prevents saving an unanswered window and clears the collection on host changes', async () => {
  const { writes } = await collector('TIMEOUT');
  expect(by('incident-collect')?.dataset.collectState).toBe('timeout');
  expect((by('incident-collect-save') as HTMLButtonElement).disabled).toBe(true);
  await fill('incident-collect-host', 'h2');
  expect(by('incident-collect-result')).toBeNull();
  expect(writes).toHaveLength(1);
});

it('does not append or retry when an attestation lacks bound content', async () => {
  const { writes } = await collector('OK', false);
  await press('incident-collect-save');
  expect(by('incident-collect-error')).toBeTruthy();
  expect(writes).toHaveLength(2);
  expect((by('incident-collect-save') as HTMLButtonElement).disabled).toBe(true);
});


it('navigates compact panes with arrows and keeps a selected body scoped to the active detail', async () => {
  const { mount } = fixture();
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  await mount();
  expect(by('investigation-tab-analysis')?.getAttribute('aria-selected')).toBe('true');
  by('investigation-tab-analysis')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  await flush();
  expect(by('investigation-tab-rail')?.getAttribute('aria-selected')).toBe('true');
  await press('investigation-tab-analysis');
  await press('evidence-open');
  expect(by('investigation-tab-detail')?.getAttribute('aria-selected')).toBe('true');
  expect(by('investigation-pane-analysis')?.hidden).toBe(true);
  await press('evidence-content-close');
  expect(by('investigation-tab-analysis')?.getAttribute('aria-selected')).toBe('true');
  expect(by('evidence-content-panel')).toBeNull();
});

it('retains a closure key across unconfirmed readback only for the same revision and note', async () => {
  const { state, mount, writes } = fixture();
  state.rows[0].status = 'CONCLUDED';
  state.rows[0].humanVerdict = {
    incidentId: 'a', verdict: 'INCONCLUSIVE', rationale: 'No further evidence', decidedBy: ADMIN.id,
    decidedAt: at, consideredEvidenceCount: 1, consideredEvidenceDigest: null, snapshotKind: 'RECORDED',
  };
  state.answer = (_, init) => init.method === 'POST' ? deny(503, 'AUDIT_WRITE_FAILED') : undefined;
  await mount();
  for (const note of ['Case complete', 'Case complete', 'Reconfirmed']) {
    await fill('incident-close-note', note);
    await press('incident-close-submit');
  }
  expect(writes).toHaveLength(3);
  expect(writes[0].body.idempotencyKey).toBe(writes[1].body.idempotencyKey);
  expect(writes[1].body.idempotencyKey).not.toBe(writes[2].body.idempotencyKey);
});

it('closes a rejected write scope without retaining a body or silently falling back', async () => {
  const { mount, writes } = fixture();
  await mount();
  await press('evidence-open');
  await fill('incident-verdict-rationale', 'Manual diagnosis failed');
  await press('incident-verdict-submit');
  expect(by('incident-denied')).toBeTruthy();
  expect(by('incident-evidence')).toBeNull();
  expect(by('evidence-content-panel')).toBeNull();
  expect(document.body.textContent).not.toContain('RAW SERVER ERROR');
  expect(writes).toHaveLength(1);
});


it('invalidates a delayed collection on host switch before it can authorize an append', async () => {
  const { state, writes } = await collector();
  let signal: AbortSignal | null | undefined;
  const previous = state.answer;
  state.answer = (url, init) => {
    if (!url.pathname.endsWith('/collect')) return previous(url, init);
    signal = init.signal;
    return new Promise(resolve => init.signal?.addEventListener('abort', () => resolve(deny(401))));
  };
  await press('incident-collect-run');
  await fill('incident-collect-host', 'h2');
  expect(signal?.aborted).toBe(true);
  expect(by('incident-collect-result')).toBeNull();
  expect(by('incident-detail')).toBeTruthy();
  expect(writes.every(entry => entry.path.endsWith('/collect'))).toBe(true);
});

it('keeps a later submission out of the signed timeline even when collection predates the verdict', async () => {
  const { state, mount } = fixture();
  state.rows[0].status = 'CONCLUDED';
  state.rows[0].humanVerdict = {
    incidentId: 'a', verdict: 'INCONCLUSIVE', rationale: 'No further evidence', decidedBy: ADMIN.id,
    decidedAt: at, consideredEvidenceCount: 1, consideredEvidenceDigest: 'signed', snapshotKind: 'RECORDED',
  };
  state.evidence[0].verifiedTrust = 'SOURCE_ATTESTED';
  const earlier = '2026-12-01T00:00:00.000Z';
  state.evidence.push({ ...evidence('later'), afterVerdict: true, collectedAt: earlier, createdAt: '2026-12-01T02:00:00.000Z' });
  await mount();
  expect(by('incident-detail-evidence-count')?.textContent).toBe('2');
  expect(by('incident-verdict-considered')?.dataset.consideredCount).toBe('1');
  expect(by('incident-verdict-after')?.dataset.afterCount).toBe('1');
  expect(by('incident-verdict-digest')?.textContent).toBe('signed');
  expect(by('evidence-after-verdict')?.closest('tr')?.dataset.evidenceRow).toBe('later');
  expect(by('incident-evidence-assurance')?.dataset.weakest).toBe('SOURCE_ATTESTED');
  const fact = by('incident-timeline-list')?.querySelector('[data-fact-kind=evidence]');
  expect(fact?.firstElementChild?.matches('.ow-fact-dot--evidence[aria-hidden=true]')).toBe(true);
  expect(fact?.querySelector(':scope > div > strong')?.textContent).toBeTruthy();
  expect(fact?.querySelector(':scope > div > time[datetime]')?.getAttribute('datetime')).toBeTruthy();
  expect(by('incident-timeline-list')?.querySelectorAll('[data-fact-kind=evidence]')).toHaveLength(1);
  expect(by('incident-timeline-list')?.querySelector('[data-fact-at="' + earlier + '"]')).toBeNull();
  expect(document.querySelector('[data-metric=incidentTimeline] [data-metric-state]')?.textContent).toBe('3');
});

it.each(['/investigations', '/evidence', '/timeline', '/evidence/e/content'])(
  'erases the detail when %s confirms incident access loss and recovers only through a new read', async suffix => {
    const { state, mount, writes } = fixture();
    await mount();
    await press('evidence-open');
    await vi.waitFor(() => expect(by('evidence-content-text')?.textContent).toBe(marker));
    await fill('incident-verdict-rationale', 'private draft');
    state.answer = url => url.pathname === incidentPath('a') + suffix ? deny(404, 'INCIDENT_NOT_FOUND') : undefined;
    await press(suffix === '/investigations' ? 'investigation-refresh' : suffix.endsWith('/content') ? 'evidence-content-refresh' : 'incident-refresh');
    expect(by('incident-detail-owner')).toBeNull();
    expect(by('evidence-content-panel')).toBeNull();
    expect(by('incident-verdict-form')).toBeNull();
    expect(by('incident-investigations')).toBeNull();
    expect(document.body.textContent).not.toContain('Case a');
    expect(document.body.textContent).not.toContain(marker);
    expect(document.body.textContent).not.toContain('RAW SERVER ERROR');
    state.answer = () => undefined;
    await press('incident-scope-retry');
    expect(by('incident-detail-owner')).toBeTruthy();
    expect(by('evidence-content-panel')).toBeNull();
    expect((by('incident-verdict-rationale') as HTMLInputElement).value).toBe('');
    expect(writes).toHaveLength(0);
  },
);

it('does not treat a missing evidence body as loss of the parent incident', async () => {
  const { state, mount } = fixture();
  state.answer = url => url.pathname === content ? deny(404, 'EVIDENCE_NOT_FOUND') : undefined;
  await mount();
  await press('evidence-open');
  expect(by('evidence-content-notice')).toBeTruthy();
  expect(by('evidence-content-text')).toBeNull();
  expect(by('incident-detail-owner')).toBeTruthy();
  expect(by('incident-investigations')).toBeTruthy();
});

it('cancels a pending verdict when the investigation loses access and ignores a late response after recovery', async () => {
  const { state, mount, writes, session, calls } = fixture();
  let release!: (response: Response) => void;
  let signal!: AbortSignal;
  await mount();
  state.answer = (url, init) => {
    if (url.pathname.endsWith('/investigations')) return deny(404, 'INCIDENT_NOT_FOUND');
    if (init.method === 'POST') {
      signal = init.signal!;
      return new Promise(resolve => { release = resolve; });
    }
  };
  await fill('incident-verdict-rationale', 'private pending verdict');
  await press('incident-verdict-submit');
  expect(writes).toHaveLength(1);
  await press('investigation-refresh');
  expect(signal.aborted).toBe(true);
  expect(by('incident-verdict-form')).toBeNull();
  state.answer = () => undefined;
  await press('incident-scope-retry');
  expect((by('incident-verdict-rationale') as HTMLInputElement).value).toBe('');
  const before = calls.length;
  release(deny(401, 'EXPIRED'));
  await flush();
  expect(session.state().phase).toBe('authenticated');
  expect(calls).toHaveLength(before);
  expect(writes).toHaveLength(1);
});

it('shows only supported content metadata and retains it without the expired body', async () => {
  const { state, mount } = fixture();
  const expires = '2026-12-01T04:00:00.000Z';
  state.evidence[0].contentRetentionExpiresAt = expires;
  state.answer = url => url.pathname === content ? jsonResponse(marker, 200, { 'x-evidence-content-type': 'UNTRUSTED' }) : undefined;
  await mount();
  await press('evidence-open');
  await vi.waitFor(() => expect(by('evidence-content-text')?.textContent).toBe(marker));
  expect(by('evidence-content-panel')?.dataset.contentType).not.toBe('UNTRUSTED');
  expect(by('evidence-content-type')?.textContent).not.toContain('UNTRUSTED');
  state.answer = url => url.pathname === content ? deny(410, 'EVIDENCE_CONTENT_EXPIRED') : undefined;
  await press('evidence-content-refresh');
  expect(by('evidence-content-panel')?.dataset.contentState).toBe('expired');
  expect(by('evidence-content-type')?.textContent).toContain('text/plain');
  expect(by('evidence-content-retention')?.querySelector('time')?.dateTime).toBe(expires);
  expect(by('evidence-content-export')).toBeNull();
  expect(by('evidence-content-text')).toBeNull();
  expect(document.body.textContent).not.toContain(marker);
});
