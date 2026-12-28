import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from '@zeus-js/zeus';
import { createMemoryHistory, createRouter } from '@zeus-js/router';
import { createSession } from '../src/session';
import { ConsoleRoot } from '../src/router';
import { InstallWizardPage } from '../src/install';
import { UPLOAD, compatible, packageReview, ready, uploadable } from '../src/install/model';
import { wizardClient } from '../src/install/client';

const ME = '/api/v1/auth/me';
const LIST = '/admin/plugins/install';
const ID = 'org.example.plugin';
const DETAIL = '/admin/plugins/' + ID;
const PLUGINS = '/api/v1/plugins';
const API = PLUGINS + '/' + ID;
const VERSIONS = API + '/packages';
const DEPLOY = API + '/deployments';
const ACTIVATE = API + '/activations';
const NOW = '2026-12-26T01:00:00Z';
const identity = {
  user: { id: 'user-1', displayName: 'Local Test', role: 'admin' }, csrfToken: 'local-fixture',
  access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
  applications: { applications: [], denied: [] },
};
const file = new File(['fixture'], 'fixture.plugin.zip', { type: 'application/zip' });
const imageRef = 'example.invalid/test@sha256:' + 'd'.repeat(64);
const artifactDigest = 'sha256:' + 'e'.repeat(64);
const manifest = {
  schemaVersion: '1.1', id: ID, version: '2.0.0', publisher: 'example', artifactDigest,
  compatibility: { kernelApiMajor: 1, webSdkMajor: 1 },
  backend: { runtime: 'oci', protocol: { name: 'http-json', version: '1' }, apiPrefix: '/api/example', imageRef },
  frontend: { contributions: [{ id: 'a', kind: 'route.page.v1', path: '/ui/test' }] },
  permissions: ['sample:read'], resources: { cpuMillis: 250, memoryMiB: 128 },
};
const pkg = {
  pluginId: ID, version: manifest.version, publisher: manifest.publisher, signatureState: 'VERIFIED',
  status: 'STAGED', imageRef, artifactDigest, bundleDigest: 'sha256:' + 'b'.repeat(64), createdAt: NOW, manifest,
};
const place = { desiredReplicas: 2, nodeSelector: { role: 'node' } };
const deploy = {
  id: 'deployment-1', pluginId: ID, version: pkg.version, generation: 1, status: 'READY', updatedAt: NOW,
  createdAt: NOW, desiredReplicas: 2, totalInstances: 2, readyInstances: 2, resources: manifest.resources,
  placement: { nodeSelector: place.nodeSelector, maxInstancesPerNode: 1 },
  instances: [0, 1].map(slot => ({
    id: 'instance-' + slot, nodeId: 'node-' + slot, deploymentId: 'deployment-1', slot, generation: 1,
    desiredAction: 'START', state: 'READY', restartCount: 0, observedAt: NOW,
  })),
};
const plugin = {
  id: ID, name: 'Plugin', isSystem: false, state: 'STAGED', packageVersions: [pkg], deployments: [],
  permissions: manifest.permissions, provides: [], requires: [],
};
const prepared = { ...plugin, deployments: [deploy] };
const active = { ...prepared, state: 'INSTALLED', activeVersion: pkg.version,
  activeRevision: { id: 'rev-1', generation: 1, version: pkg.version, status: 'ACTIVE' } };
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
      { path: LIST, element: InstallWizardPage }, { path: DETAIL, element: () => <div data-testid="after-install" /> },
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

const posts = () => fetcher.mock.calls.filter(([, init]) => init.method === 'POST');

function deferReply() {
  let finish!: (value: Response | PromiseLike<Response>) => void;
  const reply = new Promise<Response>(resolve => { finish = resolve; });
  fetcher.mockImplementationOnce(() => reply);
  return finish;
}

function choose() {
  const input = byId('install-file') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

async function toPlacement() {
  await mount();
  choose();
  await settle();
  await press('install-continue');
}

beforeEach(() => {
  visibility('visible');
  localStorage.clear();
  fetcher.mockReset();
  let deployed = false;
  let activated = false;
  fetcher.mockImplementation(async (path, init) => {
    if (path === ME) return json(identity);
    if (path === UPLOAD) return json(pkg);
    if (path === VERSIONS) return json([pkg]);
    if (path === PLUGINS) return json([]);
    if (path === API) return json(activated ? active : deployed ? prepared : plugin);
    if (path === DEPLOY && init.method === 'POST') {
      deployed = true;
      return json({ id: deploy.id, status: 'FAILED' }, 202);
    }
    if (path === DEPLOY) return json([deploy]);
    if (path === ACTIVATE) { activated = true; return json({}); }
    return json({}, 404);
  });
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  dispose?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('binds upload to the selected File, verifies a fresh package and activates only after READY and readback', async () => {
  await mount();
  choose();
  choose();
  await settle();
  expect(calls()).toEqual([ME, UPLOAD, VERSIONS]);
  const sent = posts()[0][1];
  expect(sent.body).toBe(file);
  expect(new Headers(sent.headers).get('content-type')).toBe('application/octet-stream');
  expect(byId('install-review')?.textContent).toContain('sample:read');
  expect(query('a[href="/ui/test"]')).toBeNull();
  expect(query('[aria-current="step"]')?.dataset.step).toBe('2');
  expect(document.body.textContent).not.toContain(file.name);
  await press('install-continue');
  await press('install-deploy');
  expect(query('[data-status="READY"]')).toBeTruthy();
  expect(query('[data-status="FAILED"]')).toBeNull();
  expect(JSON.parse(String(posts()[1][1].body))).toEqual({ ...place, version: pkg.version, maxInstancesPerNode: 1 });
  await press('install-activate');
  expect(JSON.parse(String(posts()[2][1].body))).toEqual({ version: pkg.version, expectedRevision: 0 });
  expect(calls()).toEqual([ME, UPLOAD, VERSIONS, API, DEPLOY, DEPLOY, API, ACTIVATE, API]);
  expect(byId('after-install')).toBeTruthy();
});

it('does not expose the picker to a viewer or allow a direct attempt', async () => {
  const { session } = await mount(LIST, 'viewer');
  expect(byId('install-file')).toBeNull();
  await expect(wizardClient(session, new AbortController().signal).upload(file)).rejects.toMatchObject({ key: 'web.error.forbidden' });
  expect(calls()).toEqual([ME]);
});

it('rejects an invalid or oversized ZIP, unsafe identity and incomplete or incompatible metadata', () => {
  const large = new File(['abc'], 'test.zip');
  Object.defineProperty(large, 'size', { value: 64 * 1024 ** 2 + 1 });
  expect(uploadable(large)).toBe(false);
  expect(uploadable(new File([], 'empty.zip'))).toBe(false);
  expect(uploadable(new File(['abc'], 'test.txt'))).toBe(false);
  expect(packageReview({ ...pkg, signatureState: 'UNKNOWN' })).toBeNull();
  expect(packageReview({ ...pkg, pluginId: '../invalid' })).toBeNull();
  expect(packageReview({ ...pkg, manifest: { ...manifest, artifactDigest: 'mismatch' } })).toBeNull();
  expect(compatible({ ...pkg, manifest: { ...manifest, backend: null } })).toBe(false);
  expect(compatible({ ...pkg, manifest: { ...manifest, compatibility: { kernelApiMajor: 2, webSdkMajor: 1 } } })).toBe(false);
  expect(ready({ ...deploy, instances: [deploy.instances[0], deploy.instances[0]] })).toBe(false);
  expect(ready({ ...deploy, generation: 2 })).toBe(false);
});

it('takes a single dropped ZIP and refuses a different bundle with the same name and version', async () => {
  await mount();
  fetcher.mockResolvedValueOnce(json(pkg)).mockResolvedValueOnce(json([{ ...pkg, bundleDigest: 'other' }]));
  const event = new Event('drop', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: { files: [file] } });
  byId('install-dropzone')!.dispatchEvent(event);
  await settle();
  expect(calls()).toEqual([ME, UPLOAD, VERSIONS]);
  expect(byId('install-review')).toBeNull();
  expect(query('[data-install-error="verify.readbackFailed"]')).toBeTruthy();
});

it('checks the list once after response loss and never attributes a plugin or repeats an upload', async () => {
  await mount();
  fetcher.mockRejectedValueOnce(new TypeError('private text'));
  choose();
  await settle();
  expect(calls()).toEqual([ME, UPLOAD, PLUGINS]);
  expect(byId('install-review')).toBeNull();
  expect(document.body.textContent).not.toContain('private text');
});

it('blocks deployment after a selector typo and preserves edits on back navigation', async () => {
  await toPlacement();
  const input = query('[name=selector]') as HTMLInputElement;
  input.value = 'broken';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await press('install-deploy');
  expect(query('[data-install-error="pluginDetail.deployModal.selectorHint"]')).toBeTruthy();
  await press('install-back');
  await press('install-continue');
  expect((query('[name=selector]') as HTMLInputElement).value).toBe('broken');
  expect(posts()).toHaveLength(1);
});

it('shows a failed upgrade as failed, requires manual readback and ignores server sentences', async () => {
  await toPlacement();
  fetcher.mockResolvedValueOnce(json(plugin)).mockResolvedValueOnce(json(deploy, 202))
    .mockResolvedValueOnce(json([{ ...deploy, status: 'FAILED', statusReason: 'private detail' }]));
  await press('install-deploy');
  expect(query('[data-status="FAILED"]')).toBeTruthy();
  expect(document.body.textContent).not.toContain('private detail');
  await press('install-activate');
  expect(posts()).toHaveLength(2);
  await press('install-refresh');
  expect(query('[data-status="READY"]')).toBeTruthy();
});

it('blocks an activation if a new edition or deployment generation wins concurrently', async () => {
  await toPlacement();
  await press('install-deploy');
  fetcher.mockResolvedValueOnce(json({ ...prepared, deployments: [{ ...deploy, generation: 2 }] }));
  await press('install-activate');
  expect(posts()).toHaveLength(2);
  expect(query('[data-install-error="state.conflict"]')).toBeTruthy();
  expect(byId('after-install')).toBeNull();
});

it('never treats an unchanged activation readback as installed', async () => {
  await toPlacement();
  await press('install-deploy');
  fetcher.mockResolvedValueOnce(json(prepared)).mockResolvedValueOnce(json({})).mockResolvedValueOnce(json(prepared));
  await press('install-activate');
  expect(query('[data-install-error="install.toast.activationFailed"]')).toBeTruthy();
  expect(byId('after-install')).toBeNull();
  expect(posts()).toHaveLength(3);
});

it('does not advance on a lost create reply, even if a deployment for that version exists', async () => {
  await toPlacement();
  fetcher.mockResolvedValueOnce(json(plugin)).mockRejectedValueOnce(new TypeError('offline'));
  await press('install-deploy');
  expect(calls().slice(-3)).toEqual([API, DEPLOY, DEPLOY]);
  expect(query('[data-install-error="install.toast.deployUnconfirmed"]')).toBeTruthy();
  expect(byId('install-readiness')).toBeNull();
  expect(posts()).toHaveLength(2);
});

it('aborts an in-flight upload on permission loss and discards a late success', async () => {
  const { session } = await mount();
  let finish!: (r: Response) => void;
  fetcher.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  choose();
  await settle();
  const signal = posts()[0][1].signal!;
  fetcher.mockResolvedValueOnce(json({ ...identity, user: { ...identity.user, role: 'viewer' } }));
  await session.verify();
  finish(json(pkg));
  await settle();
  expect(signal.aborted).toBe(true);
  expect(byId('install-file')).toBeNull();
  expect(byId('install-review')).toBeNull();
  expect(calls()).toEqual([ME, UPLOAD, ME]);
});

it('clears a timed out upload and reads back without replay', async () => {
  vi.useFakeTimers();
  await mount();
  fetcher.mockImplementationOnce(async (_, init) => new Promise((_, reject) => {
    init.signal!.addEventListener('abort', () => reject(new TypeError('aborted')));
  }));
  choose();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(posts()).toHaveLength(1);
  expect(byId('install-review')).toBeNull();
  expect(posts()[0][1].signal?.aborted).toBe(true);
});

it('retains a file selection only while a focus recheck verifies the same user', async () => {
  await mount();
  let respond!: (r: Response) => void;
  fetcher.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
  window.dispatchEvent(new Event('focus'));
  await settle();
  choose();
  expect(posts()).toHaveLength(0);
  respond(json(identity));
  await settle();
  expect(posts()).toHaveLength(1);
  expect(byId('install-review')).toBeTruthy();
});

it.each(['upload', 'readback', 'lost receipt'])('keeps the original %s across a same-user recheck without replaying the ZIP', async stage => {
  await mount();
  if (stage === 'readback') fetcher.mockResolvedValueOnce(json(pkg));
  const finish = deferReply();
  choose();
  await settle();
  const reviewed = deferReply();
  window.dispatchEvent(new Event('focus'));
  finish(stage === 'lost receipt' ? Promise.reject(new TypeError('offline')) : json(stage === 'upload' ? pkg : [pkg]));
  await settle();
  expect(calls()).toEqual(stage === 'readback' ? [ME, UPLOAD, VERSIONS, ME] : [ME, UPLOAD, ME]);
  expect(byId('install-review')).toBeNull();
  reviewed(json(identity));
  await settle();
  expect(posts()).toHaveLength(1);
  if (stage === 'lost receipt') {
    expect(calls()).toEqual([ME, UPLOAD, ME, PLUGINS]);
    expect(query('[data-install-error="verify.readbackFailed"]')).toBeTruthy();
    expect(byId('install-review')).toBeNull();
  } else {
    expect(calls().filter(path => path === VERSIONS)).toHaveLength(1);
    expect(byId('install-review')).toBeTruthy();
  }
});

it.each(['deploy', 'activate'])('reads back %s once after an overlapping identity check', async action => {
  await toPlacement();
  if (action === 'activate') await press('install-deploy');
  fetcher.mockResolvedValueOnce(json(action === 'deploy' ? plugin : prepared));
  const finish = deferReply();
  await press('install-' + action);
  const writes = posts().length;
  const reviewed = deferReply();
  window.dispatchEvent(new Event('focus'));
  finish(json({ id: deploy.id }, 202));
  await settle();
  expect(calls().at(-1)).toBe(ME);
  if (action === 'activate') fetcher.mockResolvedValueOnce(json(active));
  reviewed(json(identity));
  await settle();
  expect(calls().slice(-3)).toEqual(action === 'deploy' ? [DEPLOY, ME, DEPLOY] : [ACTIVATE, ME, API]);
  expect(posts()).toHaveLength(writes);
  expect(byId(action === 'deploy' ? 'install-readiness' : 'after-install')).toBeTruthy();
});

it.each(['viewer', 'new account', 'unavailable', 'leave', 'hidden'])('discards a held ZIP receipt on %s', async change => {
  const { router } = await mount();
  const finish = deferReply();
  choose();
  await settle();
  const reviewed = deferReply();
  window.dispatchEvent(new Event('focus'));
  finish(json(pkg));
  await settle();
  if (change === 'leave') await router.navigate('/admin/other');
  if (change === 'hidden') visibility('hidden');
  const user = change === 'viewer' ? { ...identity.user, role: 'viewer' }
    : change === 'new account' ? { ...identity.user, id: 'user-2' } : identity.user;
  reviewed(change === 'unavailable' ? json({}, 503) : json({ ...identity, user }));
  await settle();
  expect(calls()).toEqual([ME, UPLOAD, ME]);
  expect(byId('install-review')).toBeNull();
});

it('bounds a held receipt even if the session transport ignores cancellation', async () => {
  vi.useFakeTimers();
  const session = await signIn();
  const finish = deferReply();
  const result = wizardClient(session, new AbortController().signal).upload(file).catch(error => error);
  const reviewed = deferReply();
  const verifying = session.verify();
  finish(json(pkg));
  await settle();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await result).toMatchObject({ key: 'verify.readbackFailed' });
  reviewed(json(identity));
  await verifying;
  expect(calls()).toEqual([ME, UPLOAD, ME]);
  expect(vi.getTimerCount()).toBe(0);
  session.dispose();
});

it('shares the wait budget between the upload and the version readback', async () => {
  vi.useFakeTimers();
  const session = await signIn();
  const finishUpload = deferReply();
  const result = wizardClient(session, new AbortController().signal).upload(file).catch(error => error);
  const first = deferReply();
  const reviewing = session.verify();
  finishUpload(json(pkg));
  await settle();
  await vi.advanceTimersByTimeAsync(3_000);
  const finishVersions = deferReply();
  first(json(identity));
  await reviewing;
  await settle();
  expect(calls().at(-1)).toBe(VERSIONS);
  const second = deferReply();
  const confirming = session.verify();
  finishVersions(json([pkg]));
  await settle();
  await vi.advanceTimersByTimeAsync(2_000);
  second(json(identity));
  await confirming;
  expect(await result).toMatchObject({ key: 'verify.readbackFailed' });
  expect(calls()).toEqual([ME, UPLOAD, ME, VERSIONS, ME]);
  expect(vi.getTimerCount()).toBe(0);
  session.dispose();
});

it('suspends observation while hidden and refreshes from the original deployment on return', async () => {
  await toPlacement();
  await press('install-deploy');
  const count = calls().length;
  visibility('hidden');
  await settle();
  expect(byId('install-readiness')).toBeNull();
  expect(calls()).toHaveLength(count);
  visibility('visible');
  await settle();
  expect(calls().slice(count)).toEqual([ME, DEPLOY]);
  expect(byId('install-readiness')).toBeTruthy();
});
