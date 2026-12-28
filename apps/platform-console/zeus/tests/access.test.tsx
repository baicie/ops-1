import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import { ConsoleRoot } from '../src/router';
import { createSession } from '../src/session';
import { setLocale, t } from '../src/messages';
import { AccessPage } from '../src/access';
import { accounts, publishers, USERS, PUBLISHERS } from '../src/access-read';

const ME = '/api/v1/auth/me';
const PATH = '/admin/access';
const stamp = '2026-01-01T00:00:00Z';
const self = {
  id: 'aaaa0000-0000-0000-0000-000000000000', email: 'admin@example.invalid', displayName: 'Local Admin',
  role: 'admin', disabled: false, createdAt: stamp,
};
const other = { ...self, id: 'bbbb0000-0000-0000-0000-000000000001', email: 'viewer@example.invalid', displayName: 'Local Viewer', role: 'viewer' };
const created = { ...other, id: 'cccc0000-0000-0000-0000-000000000002', email: 'new@example.invalid', displayName: 'New User', role: 'operator' };
const identity = {
  user: { id: self.id, displayName: self.displayName, role: 'admin' }, csrfToken: 'local-test',
  access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
  applications: { applications: [], denied: [] },
};
const publisher = {
  publisherId: 'dev.test', fingerprint: 'sha256:' + 'a'.repeat(64), trustState: 'TRUSTED', note: null, createdAt: stamp,
};
const rotated = { ...publisher, fingerprint: 'sha256:' + 'b'.repeat(64) };
const revoked = { ...publisher, trustState: 'REVOKED', revokedAt: stamp };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetcher = vi.fn<(path: string, init: RequestInit) => Promise<Response>>();
const clipboard = vi.fn<(text: string) => Promise<void>>();
const query = (selector: string) => document.querySelector<HTMLElement>(selector);
const byId = (id: string) => query('[data-testid="' + id + '"]');
const calls = () => fetcher.mock.calls.map(([path]) => path);
const writes = () => fetcher.mock.calls.filter(([, init]) => (init.method ?? 'GET') !== 'GET');
const body = () => document.body.textContent ?? '';
let dispose: (() => void) | undefined;

async function settle() {
  for (let i = 0; i < 4; ++i) {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise(resolve => setTimeout(resolve, 0));
  }
}

async function press(id: string) {
  const element = byId('access-' + id) as HTMLElementTagNameMap['zw-button'];
  expect(element, id).toBeTruthy();
  const ready = element.componentOnReady();
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(60);
  await ready;
  const button = element.querySelector('button')!;
  button.focus();
  button.click();
  await settle();
}

function input(name: string, value: string) {
  const control = query('[name="' + name + '"]') as HTMLInputElement;
  control.value = value;
  control.dispatchEvent(new Event('input', { bubbles: true }));
}

function visibility(value: 'hidden' | 'visible') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value });
  document.dispatchEvent(new Event('visibilitychange'));
}

async function mount(role = 'admin', access = identity.access) {
  const session = createSession();
  const root = document.body.appendChild(document.createElement('div'));
  const router = createRouter({
    history: createMemoryHistory({ initialEntries: [PATH] }),
    routes: [{ path: PATH, element: AccessPage }, { path: '/admin/other', element: () => <div /> }],
  });
  fetcher.mockResolvedValueOnce(json({ ...identity, access, user: { ...identity.user, role } }));
  await session.verify();
  const stop = render(() => <ConsoleRoot router={router} session={session} />, root);
  dispose = () => { stop(); router.dispose(); root.remove(); dispose = undefined; };
  await settle();
  return { session, router };
}

beforeEach(() => {
  setLocale('en');
  visibility('visible');
  localStorage.clear();
  clipboard.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: clipboard } });
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true, value(this: HTMLDialogElement) { this.open = true; },
  });
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true, value(this: HTMLDialogElement) { this.open = false; },
  });
  fetcher.mockReset().mockImplementation(async (path, init) => {
    if ((init.method ?? 'GET') !== 'GET') throw new Error('unexpected write');
    if (path === ME) return json(identity);
    if (path === PUBLISHERS) return json([publisher]);
    if (path === USERS) return json([self, other]);
    throw new Error('unexpected read');
  });
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  dispose?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'clipboard');
});

async function create() {
  await press('add-user');
  expect((byId('access-role') as HTMLSelectElement).value).toBe('viewer');
  input('displayName', created.displayName);
  input('email', created.email);
  input('role', created.role);
  input('password', 'temporary-test-only');
  await settle();
}

async function trust() {
  await press('add-publisher');
  input('publisherId', publisher.publisherId);
  input('publicKeyHex', '01'.repeat(32));
  input('note', 'rotation');
  await settle();
}

async function confirm() {
  const button = query('[data-confirm-submit]')!;
  expect(button).toBeTruthy();
  button.click();
  await settle();
}

it('uses separate read scopes, hides self state edits, copies fingerprints and keeps locale changes local', async () => {
  await mount();
  expect(calls()).toEqual([ME, PUBLISHERS, USERS]);
  expect(query('[data-user="' + self.id + '"] button')).toBeNull();
  expect(query('[data-user="' + other.id + '"] [data-status="READY"]')).toBeTruthy();
  expect(query('[data-publisher]')?.textContent).toContain(t('common.none'));
  await press('copy');
  expect(clipboard).toHaveBeenCalledWith(publisher.fingerprint);
  setLocale('zh-CN');
  await settle();
  expect(query('h1')?.textContent).toBe(t('access.title'));
  expect(body()).toContain(t('access.roles.viewer.description'));
  expect(calls()).toHaveLength(3);
});

it.each(['operator', 'viewer', ''])('allows only the publisher list for role %s', async role => {
  await mount(role);
  expect(calls()).toEqual([ME, PUBLISHERS]);
  expect(byId('access-add-publisher')).toBeNull();
  expect(byId('access-users')).toBeNull();
  expect(byId('access-revoke')).toBeNull();
  await press('copy-identifier');
  expect(clipboard).toHaveBeenCalledWith(publisher.fingerprint);
});

it('requires platform access independently of the server role', async () => {
  await mount('admin', { allowedSurfaces: ['admin'], capabilities: [] });
  expect(calls()).toEqual([ME]);
  expect(byId('access-users')).toBeNull();
  expect(byId('access-publishers')).toBeNull();
});

it('isolates a denied users panel, rechecks before retry, and distinguishes empty lists', async () => {
  let deny = true;
  fetcher.mockImplementation(async path => path === PUBLISHERS ? json([publisher]) :
    path === ME ? json(identity) : deny ? json({ message: 'internal-reason' }, 403) : json([]));
  const { session } = await mount();
  expect(session.state().admin).toBe(true);
  expect(query('[data-async-state="forbidden"]')).toBeTruthy();
  expect(body()).toContain(publisher.publisherId);
  expect(body()).not.toContain('internal-reason');
  deny = false;
  await press('users-retry');
  expect(calls().slice(3)).toEqual([ME, PUBLISHERS, USERS]);
  expect(body()).toContain(t('access.users.empty'));
});

it('checks exact role and active state on the users GET, never echoes the temporary password', async () => {
  await mount();
  await create();
  fetcher.mockResolvedValueOnce(json(created, 201)).mockResolvedValueOnce(json([self, other, created]));
  await press('submit');
  expect(writes()).toHaveLength(1);
  const [path, init] = writes()[0];
  expect(path).toBe(USERS);
  expect(init.method).toBe('POST');
  const headers = new Headers(init.headers);
  expect(headers.get('x-csrf-token')).toBe(identity.csrfToken);
  expect(headers.get('idempotency-key')).toBeTruthy();
  expect(JSON.parse(String(init.body))).toMatchObject({ displayName: created.displayName, email: created.email, role: 'operator' });
  expect(calls().slice(3)).toEqual([USERS, USERS]);
  expect(byId('access-result')?.textContent).toContain(t('access.toast.userCreated'));
  expect(query('[data-user="' + created.id + '"]')).toBeTruthy();
  expect(query('dialog')).toBeNull();
  expect(document.body.innerHTML + JSON.stringify(localStorage)).not.toContain('temporary-test-only');
});

it('refuses invalid and duplicate account submissions and clears passwords on dismissal', async () => {
  await mount();
  await create();
  input('password', 'short');
  await press('submit');
  expect(writes()).toHaveLength(0);
  input('password', 'temporary-test-only');
  input('email', other.email.toUpperCase());
  await press('submit');
  expect(writes()).toHaveLength(0);
  expect(query('[data-confirm-error]')?.textContent).toContain(t('state.conflict'));
  expect((byId('access-password') as HTMLInputElement).value).toBe('');
  await press('cancel');
  expect(query('dialog')).toBeNull();
  expect(document.activeElement).toBe(byId('access-add-user')?.querySelector('button'));
});

it('does not show success when a created account has a different role', async () => {
  await mount();
  await create();
  fetcher.mockResolvedValueOnce(json(created)).mockResolvedValueOnce(json([{ ...created, role: 'admin' }]));
  await press('submit');
  expect(byId('access-result')).toBeNull();
  expect(query('[data-confirm-error]')?.dataset.outcome).toBe('unchanged');
  expect(writes()).toHaveLength(1);
});

it('locks confirmation, supports Escape when idle, and re-reads before reporting changes', async () => {
  await mount();
  await press('user-toggle');
  const dialog = byId('confirm-dialog')!;
  expect(dialog.dataset.confirmState).toBe('idle');
  expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)?.textContent).toContain(other.displayName);
  expect(document.getElementById(dialog.getAttribute('aria-describedby')!)?.textContent).toBe(t('access.confirmDisable.description'));
  let resolve!: (response: Response) => void;
  fetcher.mockImplementationOnce(async () => new Promise(done => { resolve = done; }));
  await confirm();
  expect(dialog.dataset.confirmState).toBe('pending');
  expect(dialog.dataset.dismissible).toBe('false');
  expect(query('.ow-dialog-head button')?.getAttribute('aria-label')).toBe(t('aria.closeBlocked'));
  dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
  dialog.click();
  await confirm();
  expect(writes()).toHaveLength(1);
  expect(query('dialog')).toBe(dialog);
  resolve(json({ code: 'REFUSED', message: 'internal-reason' }, 400));
  await settle();
  expect(dialog.dataset.confirmState).toBe('error');
  expect(dialog.textContent).toContain('REFUSED');
  expect(dialog.textContent).not.toContain('internal-reason');
  expect(query('[data-confirm-submit]')?.textContent).toBe(t('action.retry'));
  dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
  await settle();
  expect(query('dialog')).toBeNull();
});

it('confirms both disable and enable from the same account, including a lost PATCH reply', async () => {
  await mount();
  await press('user-toggle');
  fetcher.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(json([self, { ...other, disabled: true }]));
  await confirm();
  expect(writes()[0][0]).toBe(USERS + '/' + other.id);
  expect(writes()[0][1]).toMatchObject({ method: 'PATCH', body: '{"disabled":true}' });
  expect(new Headers(writes()[0][1].headers).has('idempotency-key')).toBe(false);
  expect(byId('access-result')?.textContent).toContain(t('access.toast.userDisabled'));
  expect(query('[data-user="' + other.id + '"] [data-status="DISABLED"]')).toBeTruthy();
  await press('user-toggle');
  fetcher.mockResolvedValueOnce(json(other)).mockResolvedValueOnce(json([self, other]));
  await confirm();
  expect(writes()[1][1].body).toBe('{"disabled":false}');
  expect(byId('access-result')?.textContent).toContain(t('access.toast.userEnabled'));
  expect(calls()).toHaveLength(7);
});

it('never treats a denied list read-back as proof of revocation', async () => {
  await mount();
  await press('revoke');
  fetcher.mockResolvedValueOnce(json({ ok: true })).mockResolvedValueOnce(json({}, 404));
  await confirm();
  const [path, init] = writes()[0];
  expect(path).toBe(PUBLISHERS + '/dev.test');
  expect(init.method).toBe('DELETE');
  expect(init.body).toBeUndefined();
  expect(byId('access-result')).toBeNull();
  expect(query('[data-publisher]')).toBeNull();
  expect(query('[data-confirm-error]')?.dataset.outcome).toBe('unconfirmed');
  expect(query('[data-confirm-submit]')).toBeNull();
});

it('only offers revoke for active trust and preserves the revoked entry', async () => {
  await mount();
  byId('access-publisher-menu')!.click();
  await press('revoke');
  fetcher.mockResolvedValueOnce(json({ ok: true })).mockResolvedValueOnce(json([revoked]));
  await confirm();
  expect(byId('access-result')?.textContent).toContain(t('access.toast.publisherRevoked'));
  expect(query('[data-status="REVOKED"]')).toBeTruthy();
  expect(byId('access-revoke')).toBeNull();
  expect(writes()).toHaveLength(1);
});

it.each([false, true])('checks the requested key fingerprint on rotation, match=%s', async match => {
  const digest = vi.fn(async () => new Uint8Array(32).fill(187).buffer);
  vi.stubGlobal('crypto', { subtle: { digest }, randomUUID: () => self.id });
  await mount();
  await trust();
  fetcher.mockResolvedValueOnce(json(rotated)).mockResolvedValueOnce(json([match ? rotated : publisher]));
  await press('submit');
  expect(digest).toHaveBeenCalledWith('SHA-256', new Uint8Array(32).fill(1));
  expect(writes()).toHaveLength(1);
  expect(writes()[0][0]).toBe(PUBLISHERS);
  expect(JSON.parse(String(writes()[0][1].body))).toEqual({ publisherId: publisher.publisherId, publicKeyHex: '01'.repeat(32), note: 'rotation' });
  expect(!!byId('access-result')).toBe(match);
  expect(calls().slice(3)).toEqual([PUBLISHERS, PUBLISHERS]);
});

it('fails closed when both fingerprint sources are missing', async () => {
  vi.stubGlobal('crypto', { randomUUID: () => self.id });
  await mount();
  await trust();
  fetcher.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(json([publisher]));
  await press('submit');
  expect(byId('access-result')).toBeNull();
  expect(query('[data-confirm-error]')?.dataset.outcome).toBe('unconfirmed');
  expect(writes()).toHaveLength(1);
});

it('uses a matching POST and list only when browser digest support is missing and preserves the exact identifier', async () => {
  vi.stubGlobal('crypto', { randomUUID: () => self.id });
  await mount();
  await trust();
  const target = { ...rotated, publisherId: 'dev team' };
  input('publisherId', target.publisherId);
  fetcher.mockResolvedValueOnce(json(target)).mockResolvedValueOnce(json([target]));
  await press('submit');
  expect(JSON.parse(String(writes()[0][1].body)).publisherId).toBe(target.publisherId);
  expect(byId('access-result')?.textContent).toContain(t('access.toast.publisherTrusted'));
  await press('revoke');
  fetcher.mockResolvedValueOnce(json({ ok: true })).mockResolvedValueOnce(json([]));
  await confirm();
  expect(writes()[1][0]).toBe(PUBLISHERS + '/dev%20team');
  expect(byId('access-result')?.textContent).toContain(t('access.toast.publisherRevoked'));
});

it('checks once after a write timeout and never retries a missing result', async () => {
  vi.useFakeTimers();
  await mount();
  await press('user-toggle');
  fetcher.mockImplementationOnce(async (_path, init) =>
    new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(new Error('abort')))));
  fetcher.mockResolvedValueOnce(json({}, 503));
  await confirm();
  await vi.advanceTimersByTimeAsync(5_001);
  expect(query('[data-confirm-error]')?.textContent).toContain(t('verify.readbackFailed'));
  expect(query('[data-user]')).toBeNull();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(writes()).toHaveLength(1);
  expect(calls().slice(3)).toEqual([USERS + '/' + other.id, USERS]);
});

it('revalidates a write refusal and never echoes the previous user in the denial', async () => {
  await mount();
  await press('user-toggle');
  fetcher.mockResolvedValueOnce(json({ code: 'FORBIDDEN', message: 'internal-reason' }, 403));
  await confirm();
  expect(query('dialog')).toBeNull();
  expect(calls().slice(-3)).toEqual([ME, PUBLISHERS, USERS]);
  expect(byId('access-forbidden')?.textContent).toBe(t('state.forbidden'));
  expect(body()).not.toContain('internal-reason');
  expect(writes()).toHaveLength(1);
});

it('clears the session and both lists after an unauthorized response', async () => {
  const { session } = await mount();
  await press('revoke');
  fetcher.mockResolvedValueOnce(json({}, 401));
  await confirm();
  expect(session.state().phase).toBe('anonymous');
  expect(query('dialog')).toBeNull();
  expect(query('[data-user]')).toBeNull();
  expect(query('[data-publisher]')).toBeNull();
  expect(calls()).toHaveLength(4);
});

it('honors Retry-After across closing and reopening a confirmation without replaying writes', async () => {
  vi.useFakeTimers();
  await mount();
  await press('user-toggle');
  fetcher.mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'Retry-After': '15' } }));
  await confirm();
  expect(query('[data-confirm-error]')?.textContent).toContain(t('ui.error.rateLimited'));
  await press('cancel');
  await press('user-toggle');
  expect(query('dialog')).toBeNull();
  await vi.advanceTimersByTimeAsync(15_000);
  await press('user-toggle');
  expect(byId('confirm-dialog')).toBeTruthy();
  expect(writes()).toHaveLength(1);
});

it('recovers from an incompatible directory and keeps an empty directory actionable', async () => {
  fetcher.mockImplementation(async path => path === PUBLISHERS ? json({ items: [] }) : json([self]));
  await mount();
  expect(body()).toContain(t('web.error.invalid'));
  expect(body()).not.toContain(t('access.publishers.empty'));
  expect(query('[data-user]')).toBeTruthy();
  fetcher.mockResolvedValueOnce(json([]));
  await press('publishers-retry');
  expect(body()).toContain(t('access.publishers.empty'));
  await trust();
  input('publisherId', '../bad');
  await press('submit');
  expect(writes()).toHaveLength(0);
});

it('cancels a pending grant change, ignores a late user reply and closes the modal', async () => {
  const { session } = await mount();
  await press('user-toggle');
  let resolve!: (response: Response) => void;
  fetcher.mockImplementationOnce(async () => new Promise(done => { resolve = done; }));
  await confirm();
  const submitted = writes()[0][1].signal!;
  fetcher.mockResolvedValueOnce(json({ ...identity, user: { ...identity.user, role: 'operator' } }));
  await session.verify();
  await settle();
  expect(submitted.aborted).toBe(true);
  resolve(json(other));
  await settle();
  expect(query('dialog')).toBeNull();
  expect(byId('access-users')).toBeNull();
  expect(byId('access-result')).toBeNull();
  expect(body()).not.toContain(other.email);
  expect(calls().slice(-2)).toEqual([ME, PUBLISHERS]);
});

it('drops modal drafts on backgrounding and cancels list reads after navigation', async () => {
  const { router } = await mount();
  await create();
  visibility('hidden');
  await settle();
  expect(query('dialog')).toBeNull();
  expect(query('[data-user]')).toBeNull();
  fetcher.mockImplementation(async path => path === ME ? json(identity) : new Promise(() => {}));
  visibility('visible');
  await settle();
  const reads = fetcher.mock.calls.slice(-2);
  await router.navigate('/admin/other');
  await settle();
  expect(reads.every(([, init]) => init.signal!.aborted)).toBe(true);
});

it('fails closed on incompatible response shapes, ambiguous identities and malformed fingerprints', () => {
  expect(accounts([self, self])).toBeNull();
  expect(accounts([{ ...other, disabled: 0 }])).toBeNull();
  expect(accounts([{ ...other, role: 'foreign' }])).toBeNull();
  expect(publishers([publisher, publisher])).toBeNull();
  expect(publishers([{ ...publisher, fingerprint: 'brief' }])).toBeNull();
  expect(publishers([{ ...publisher, revokedAt: stamp }])).toBeNull();
  expect(accounts([{ ...self, password: 'fixture' }])?.[0]).not.toHaveProperty('password');
});
