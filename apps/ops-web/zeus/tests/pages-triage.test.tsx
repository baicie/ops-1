import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createObservabilitySource } from '../src/resources/observability';
import { createSessionController } from '../src/session/session';
import {
  authorizedBody, fakeHttp, fleetNode, fleetResponse, flush, instance, jsonResponse,
  makeFetch, renderApp, visibleChange,
} from './support';

const dual = { allowedSurfaces: ['workspace', 'admin'], capabilities: ['workspace:access', 'platform:access'] };
const first = '00000000-0000-4000-8000-000000000001';
const second = '00000000-0000-4000-8000-000000000002';
const cleanups: Array<() => void> = [];

async function mount(view: 'node' | 'fleet', access: unknown = dual) {
  const { http, me } = fakeHttp();
  me.mockResolvedValue(authorizedBody({ access }));
  const session = createSessionController({ http });
  const { calls, fetchImpl } = makeFetch((url) => {
    if (url.pathname.endsWith('/fleet')) return jsonResponse(fleetResponse([
      fleetNode({ id: first }), fleetNode({ id: second }), fleetNode({ name: 'distinct' }),
    ]));
    if (url.pathname.endsWith('/instances')) return jsonResponse([
      instance({ id: first }), instance({ id: second }), instance({ id: 'inst-3', nodeName: '' }),
      instance({ id: 'other', nodeId: 'node-2' }), instance({ id: '../invalid' }),
    ]);
    if (url.pathname.endsWith('/nodes/node-1')) return jsonResponse(fleetNode());
    if (url.pathname.endsWith('/history') || url.pathname === '/api/v1/audit') return jsonResponse([]);
    return jsonResponse({ code: 'NOT_FOUND' }, 404);
  });
  const path = view === 'fleet' ? '/app/observability' : '/app/observability/nodes/node-1';
  const app = await renderApp({ path, session, source: createObservabilitySource({ fetchImpl }) });
  cleanups.push(app.dispose);
  await flush();
  const find = (id: string) => app.container.querySelector<HTMLElement>('[data-testid="' + id + '"]');
  return { ...app, me, calls, find };
}

describe('triage identities, copy and platform entry', () => {
  const writeText = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T10:00:00.000Z'));
    visibleChange('visible');
    window.localStorage.clear();
    writeText.mockReset().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
  });
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    window.localStorage.clear();
  });

  it('renders unique visible labels even for matching prefixes, and copies only on an explicit action', async () => {
    const { find } = await mount('fleet');
    expect(find('node-link-' + first)?.textContent).toContain(first);
    expect(find('node-link-' + second)?.textContent).toContain(second);
    expect(find('node-link-node-1')?.textContent).toBe('distinct');
    expect(find('fleet-admin-nodes')?.getAttribute('href')).toBe('/admin/nodes');
    expect(writeText).not.toHaveBeenCalled();
    const copy = find('fleet-copy-' + second)!;
    writeText.mockRejectedValueOnce(new Error('blocked'));
    copy.click();
    await flush();
    expect(copy.dataset.copyState).toBe('failed');
    copy.click();
    await flush();
    expect(writeText).toHaveBeenLastCalledWith(second);
    expect(copy.dataset.copyState).toBe('copied');
    await vi.advanceTimersByTimeAsync(2400);
    expect(copy.dataset.copyState).toBe('idle');
  });

  it('disambiguates same-slot instances, offers copy and only links matching log targets', async () => {
    const { find, calls, container } = await mount('node');
    expect(find('node-instance-id-' + first)?.textContent).toContain(first);
    expect(find('node-instance-id-' + second)?.textContent).toContain(second);
    expect(find('instance-inst-3')?.querySelector('.ow-key')).toBeNull();
    expect(find('node-logs-' + first)?.getAttribute('href')).toBe('/admin/instances/' + first + '/logs');
    expect(find('node-logs-other')).toBeNull();
    expect(container.querySelectorAll('a[href^="/admin/instances/"]')).toHaveLength(3);
    expect(calls.some((url) => url.includes('/logs'))).toBe(false);
    find('node-copy-id')!.click();
    await flush();
    find('node-instance-copy-' + second)!.click();
    await flush();
    expect(writeText.mock.calls).toEqual([['node-1'], [second]]);
  });

  it.each([
    { allowedSurfaces: ['workspace'], capabilities: dual.capabilities },
    { allowedSurfaces: dual.allowedSurfaces, capabilities: ['workspace:access'] },
  ])('requires both platform declarations even for an admin role (%j)', async (access) => {
    const { find } = await mount('fleet', access);
    expect(find('fleet-copy-node-1')).not.toBeNull();
    expect(find('fleet-admin-nodes')).toBeNull();
  });

  it('withholds links during recheck, after failure and after platform-only revocation', async () => {
    const { me, session, find } = await mount('node');
    const logs = () => find('node-logs-' + first);
    expect(logs()).not.toBeNull();
    let reject!: (reason: Error) => void;
    me.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    const pending = session.reverify(true);
    await flush();
    expect(logs()).toBeNull();
    reject(new Error('offline'));
    await pending;
    await flush();
    expect(logs()).toBeNull();
    await session.reverify(true);
    await flush();
    expect(logs()).not.toBeNull();
    me.mockResolvedValue(authorizedBody());
    await session.reverify(true);
    await flush();
    expect(logs()).toBeNull();
    expect(find('node-copy-id')).not.toBeNull();
  });

  it('ignores a late clipboard completion after disposal', async () => {
    const { find } = await mount('node');
    let resolve!: () => void;
    writeText.mockImplementationOnce(() => new Promise<void>((done) => { resolve = done; }));
    const copy = find('node-copy-id')!;
    copy.click();
    copy.click();
    await flush();
    expect(writeText).toHaveBeenCalledTimes(1);
    cleanups.pop()!();
    const timers = vi.getTimerCount();
    resolve();
    await flush();
    expect(vi.getTimerCount()).toBeLessThanOrEqual(timers);
    expect(copy.dataset.copyState).toBe('pending');
  });
});
