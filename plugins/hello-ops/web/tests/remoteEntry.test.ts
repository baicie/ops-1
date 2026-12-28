import '@zeus-web/button/wc/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { register, type HelloHost } from '../src/remoteEntry';
import source from '../src/remoteEntry.tsx?raw';
import { messages } from '../src/messages';

const identity = { pluginId: 'dev.opsweave.hello', version: '1.2.0', activationRevision: 1440 };
const backend = { ...identity, instanceId: 'fixture-1', requestId: 'fixture-r1', runtime: { language: 'TypeScript', node: 'v22' } };
const api = { get: vi.fn<HelloHost['api']['get']>(), post: vi.fn<HelloHost['api']['post']>() };
let root: HTMLElement;
let controller: AbortController;
let host: HelloHost;
const find = (id: string) => root.querySelector<HTMLElement>('[data-testid="hello-' + id + '"]');
const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); };
async function click(id: string) {
  find(id)!.querySelector('button')!.click();
  await settle();
}

beforeEach(() => {
  vi.resetAllMocks();
  root = document.createElement('div');
  document.body.appendChild(root);
  controller = new AbortController();
  host = { ...identity, api, renderer: 'zeus-v1', signal: controller.signal, locale: 'en' };
  api.get.mockResolvedValue(backend);
});
afterEach(() => {
  controller.abort();
  root.remove();
});

it('registers only the declared plugin and does not fetch before mounting', () => {
  const registry = Reflect.get(window, '__OPSWEAVE_REMOTES__');
  expect(registry[identity.pluginId].register).toBe(register);
  expect(register(host).navigation['hello-nav'].order).toBe(20);
  expect(() => register({ ...host, pluginId: 'other' })).toThrow('INVALID_HOST');
  expect(() => register({ ...host, renderer: 'old' as 'zeus-v1' })).toThrow('INVALID_HOST');
  expect(api.get).not.toHaveBeenCalled();
  expect(api.post).not.toHaveBeenCalled();
});

it('exposes only activation information in settings, never changes the host head, and unmounts twice', () => {
  const head = document.head.innerHTML;
  const { components } = register({ ...host, locale: 'zh-CN' });
  const dispose = components['hello-settings'](root);
  expect(root.textContent).toContain(messages['zh-CN']['hello.settings']);
  expect(root.textContent).toContain('1,440');
  expect(root.querySelector('button')).toBeNull();
  expect(() => components['hello-page'](root)).toThrow('INVALID_MOUNT');
  expect(api.get).not.toHaveBeenCalled();
  expect(document.head.innerHTML).toBe(head);
  dispose();
  dispose();
  expect(root.childNodes.length).toBe(0);
});

it('renders a scoped GET, a single matched POST and refreshed GET using real Zeus UI buttons', async () => {
  api.post.mockImplementation(async (_, body) => ({ ...backend, echoed: body, requestId: 'fixture-r2' }));
  register(host).components['hello-page'](root);
  await settle();
  expect(api.get).toHaveBeenCalledWith('/api/hello');
  expect(root.textContent).toContain('TypeScript · v22');
  expect(find('response')?.textContent).toContain('fixture-r1');
  find('echo')!.querySelector('button')!.click();
  find('echo')!.dispatchEvent(new CustomEvent('press'));
  await settle();
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.post).toHaveBeenCalledWith('/api/hello/echo', {
    greeting: 'hello from the browser', sentAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT.+Z$/),
  });
  expect(find('response')?.textContent).toContain('fixture-r2');
  await click('refresh');
  expect(find('response')?.textContent).toContain('fixture-r1');
  expect(api.get).toHaveBeenCalledTimes(2);
});

it.each([
  [{ status: 403 }, 'hello.denied'], [{ code: 'TIMEOUT' }, 'hello.timeout'],
  [{ code: 'OFFLINE' }, 'hello.offline'], [{ code: 'CANCELLED' }, 'hello.cancelled'],
  [{ status: 502 }, 'hello.unavailable'],
] as const)('localizes %o, clears diagnostics and recovers on explicit refresh', async (error, key) => {
  register({ ...host, locale: 'zh-CN' }).components['hello-page'](root);
  await settle();
  api.get.mockRejectedValueOnce({ ...error, message: 'private diagnostic' });
  await click('refresh');
  expect(root.querySelector('[role="alert"]')?.textContent).toContain(messages['zh-CN'][key]);
  expect(root.textContent).not.toContain('private diagnostic');
  expect(root.textContent).not.toContain(backend.instanceId);
  expect(find('response')).toBeNull();
  await click('refresh');
  expect(root.querySelector('[role="alert"]')).toBeNull();
  expect(find('response')?.textContent).toContain(backend.instanceId);
});

it('rejects stale versions and mismatched echoes, without retrying POST', async () => {
  api.get.mockResolvedValueOnce({ ...backend, version: '0.0.1' });
  api.post.mockResolvedValueOnce({ ...backend, echoed: {} });
  register(host).components['hello-page'](root);
  await settle();
  expect(root.textContent).toContain(messages.en['hello.invalid']);
  await click('refresh');
  await click('echo');
  expect(root.textContent).toContain(messages.en['hello.unconfirmed']);
  expect(find('response')).toBeNull();
  await click('refresh');
  expect(api.post).toHaveBeenCalledTimes(1);
});

it('revokes the view before late replies, detaches events and refuses remount', async () => {
  let resolve!: (value: unknown) => void;
  api.get.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const { components } = register(host);
  const dispose = components['hello-page'](root);
  const old = find('refresh')!;
  controller.abort();
  resolve(backend);
  await settle();
  old.dispatchEvent(new CustomEvent('press'));
  expect(api.get).toHaveBeenCalledTimes(1);
  expect(root.childNodes.length).toBe(0);
  dispose();
  expect(() => components['hello-page'](root)).toThrow('INVALID_MOUNT');
});

it('uses every translation with matching catalogs', () => {
  const used = [...new Set(source.match(/hello\.[A-Za-z]+/g))].sort();
  for (const catalog of Object.values(messages)) expect(Object.keys(catalog).sort()).toEqual(used);
});

it('uses a read-only recovery path after an echo timeout', async () => {
  api.post.mockRejectedValueOnce({ code: 'TIMEOUT', message: 'sensitive details' });
  register(host).components['hello-page'](root);
  await settle();
  await click('echo');
  expect(root.textContent).toContain(messages.en['hello.timeout']);
  expect(root.textContent).toContain(messages.en['hello.unconfirmed']);
  expect(root.textContent).not.toContain('sensitive details');
  find('echo')!.dispatchEvent(new CustomEvent('press'));
  await click('refresh');
  expect(api.post).toHaveBeenCalledTimes(1);
  expect(api.get).toHaveBeenCalledTimes(2);
});
