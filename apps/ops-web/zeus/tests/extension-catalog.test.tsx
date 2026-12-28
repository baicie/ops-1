import { createSignal, render } from '@zeus-js/zeus';
import { afterEach, expect, it, vi } from 'vitest';
import type { AccessInfo } from '@opsweave/platform-client/core/access';
import { api } from '@opsweave/platform-client/core/transport';
import * as core from '@opsweave/ui/extension-core';
import { ExtensionMenu, provideExtensions } from '@opsweave/ui/zeus/extension-host';
import { flush } from './support';

const access: AccessInfo = { allowedSurfaces: ['workspace'], capabilities: ['workspace:access'] };
const initial = { key: '1/1', allowed: true, verifying: false, access };

function catalog() {
  const pluginId = 'test.workspace';
  const part = (name: string, kind: string) => ({
    id: name + '-' + kind, kind, path: '/app/ext/' + pluginId + '/' + name,
    surface: 'workspace', requiredCapabilities: ['workspace:access'],
  });
  return [{
    pluginId, publisher: 'test', version: '1.0.0', activationRevision: 1,
    remoteEntry: 'frontend/remoteEntry.zeus-v1.js', assetBase: '/assets/test/test.workspace/1.0.0',
    contributions: ['first', 'second'].flatMap(name =>
      [part(name, 'route.page.v2'), part(name, 'navigation.item.v2')]),
  }];
}

function menu() {
  const [scope, setScope] = createSignal(initial);
  const [path, setPath] = createSignal('/app/resources');
  function Host() {
    provideExtensions({ surface: 'workspace', scope, path, locale: () => 'en', navigate: vi.fn(),
      unauthorized: vi.fn(), gateway: () => { throw Error('Unexpected remote'); } });
    return <ExtensionMenu />;
  }
  const container = document.createElement('div');
  document.body.append(container);
  const dispose = render(() => <Host />, container);
  const details = container.querySelector('details')!;
  details.open = true;
  details.dispatchEvent(new Event('toggle'));
  return { setPath, setScope,
    paths: () => [...container.querySelectorAll('a')].map(node => node.getAttribute('href')),
    close() { dispose(); container.remove(); } };
}

afterEach(() => { vi.restoreAllMocks(); });

it('normalizes once per response, never caching visibility or using a mutated source', async () => {
  const source = catalog();
  const read = vi.spyOn(api, 'outcome').mockResolvedValue({ kind: 'value', status: 200, ticket: 1, value: source });
  const collect = vi.spyOn(core, 'collectContributions');
  const ui = menu();
  try {
    await flush();
    const first = ui.paths();
    expect(first).toHaveLength(2);
    source[0].contributions.splice(0, 2);
    ui.setPath('/app/observability');
    ui.setScope({ ...initial, verifying: true, access: { ...access, capabilities: [] } });
    await flush();
    expect(ui.paths()).toEqual([]);
    ui.setScope({ ...initial, verifying: true });
    await flush();
    expect(ui.paths()).toEqual(first);
    expect(collect).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    ui.setScope({ ...initial, key: '2/1', verifying: true });
    await flush();
    expect(ui.paths()).toEqual([]);
    ui.setScope({ ...initial, key: '2/1' });
    await flush();
    expect(ui.paths()).toEqual([first[1]]);
    expect(collect).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    ui.close();
  }
});

it('drops a late catalog after revocation before indexing it', async () => {
  const reply = { kind: 'value' as const, status: 200, ticket: 1, value: catalog() };
  let deliver!: (value: typeof reply) => void;
  const pending = new Promise<typeof reply>(resolve => { deliver = resolve; });
  const read = vi.spyOn(api, 'outcome').mockReturnValue(pending);
  const collect = vi.spyOn(core, 'collectContributions');
  const ui = menu();
  try {
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    ui.setScope({ ...initial, allowed: false });
    deliver(reply);
    await flush();
    expect(ui.paths()).toEqual([]);
    expect(collect).not.toHaveBeenCalled();
  } finally {
    ui.close();
  }
});

it('discards an uncopyable same-scope refresh and accepts only the next valid response', async () => {
  const valid = catalog();
  const invalid = [{ ...valid[0], unexpected: () => undefined }];
  const response = (value: unknown) => ({ kind: 'value' as const, status: 200, ticket: 1, value });
  const read = vi.spyOn(api, 'outcome')
    .mockResolvedValueOnce(response(valid))
    .mockResolvedValueOnce(response(invalid))
    .mockResolvedValueOnce(response(valid));
  const collect = vi.spyOn(core, 'collectContributions');
  const ui = menu();
  try {
    await flush();
    const first = ui.paths();
    expect(first).toHaveLength(2);
    const refresh = async () => {
      ui.setScope({ ...initial, verifying: true });
      await flush();
      ui.setScope({ ...initial });
      await flush();
    };
    await refresh();
    expect(ui.paths()).toEqual([]);
    expect(collect).toHaveBeenCalledTimes(1);
    valid[0].contributions.splice(0, 2);
    await refresh();
    expect(ui.paths()).toEqual([first[1]]);
    expect(collect).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    ui.close();
  }
});
