import { createEffect, createMemo, createSignal, onCleanup } from '@zeus-js/zeus';
import { createTransport } from '@opsweave/platform-client/core/transport';
import type { AccessInfo } from '@opsweave/platform-client/core/access';
import type { Extension } from '@opsweave/platform-client/contracts';
import { collectContributions, resolveExtensionRoute, visibleContributions } from '@opsweave/ui/extension-core';
import { validCatalog } from '@opsweave/ui/zeus/extension-host';
import { useSession } from '../context';
import { visible } from '../shell/visibility';
import { toReadOutcome } from './observability';
import { createReadPort, type ReadPortHandle, type ReadState } from './read-port';

interface Version {
  version?: string | null;
}

function versionReply(body: unknown): body is Version {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !('version' in body)) return false;
  return body.version === null || (typeof body.version === 'string' && body.version.length <= 128);
}

// Only keep link metadata. The outlet rechecks the activation on navigation.
function workspacePages(items: Extension[], access: AccessInfo) {
  const catalog = collectContributions(items);
  const entries: { key: string; pluginId: string; id: string; href: string }[] = [];
  let refused = catalog.rejected.some(row => row.href.startsWith('/app/ext/'));
  for (const item of items) {
    const denied = new Set(item.rejections?.map(row => row.contributionId));
    if (item.contributions.some(row => denied.has(row.id) && row.path.startsWith('/app/ext/'))) refused = true;
  }
  for (const row of visibleContributions(catalog.accepted, access, 'workspace')) {
    if (row.kind !== 'route.page') continue;
    const match = resolveExtensionRoute(catalog, access, 'workspace', row.href);
    if (match.kind !== 'match' || match.contribution !== row) {
      refused = true;
      continue;
    }
    const { pluginId, id, href } = row;
    entries.push({ key: pluginId + ':' + id, pluginId, id, href });
  }
  return { entries, refused };
}

type Pages = ReturnType<typeof workspacePages>;

/** These two reads are scoped to the home route. Neither grants access to other surfaces. */
export function createWorkspaceReads() {
  const session = useSession();
  const sessionEpoch = createMemo(() => session.state().sessionEpoch);
  const grantEpoch = createMemo(() => session.state().grantEpoch);
  const [platform, setPlatform] = createSignal<ReadState<Version>>({ phase: 'idle' });
  const [plugins, setPlugins] = createSignal<ReadState<Pages>>({ phase: 'idle' });
  const transport = createTransport();
  let versionPort: ReadPortHandle<Version> | undefined;
  let extensionsPort: ReadPortHandle<Pages> | undefined;
  let foreground = visible();
  let generation = 0;

  createEffect(() => {
    if (visible() === foreground) return;
    foreground = visible();
    const current = ++generation;
    if (!foreground) {
      versionPort?.pause();
      extensionsPort?.pause();
    } else {
      queueMicrotask(async () => {
        if (current !== generation) return;
        await session.reverify(true);
        if (current !== generation || !session.canOpenOps()) return;
        versionPort?.resume();
        extensionsPort?.resume();
      });
    }
  });
  onCleanup(() => { generation++; });

  createEffect(() => {
    const ticket = { sessionEpoch: sessionEpoch(), grantEpoch: grantEpoch() };
    const hooks = {
      isCurrent: () => session.state().sessionEpoch === ticket.sessionEpoch
        && session.state().grantEpoch === ticket.grantEpoch && session.canOpenOps(),
      onUnauthorized: () => session.onUnauthorized(ticket),
      onDenied: () => { void session.reverify(true); },
    };
    setPlatform({ phase: 'idle' });
    setPlugins({ phase: 'idle' });
    const version = createReadPort<Version>({
      ...hooks,
      scope: { ...ticket, resource: 'platform-version' },
      intervalMs: 30_000,
      read: async signal => toReadOutcome(await transport.outcome<Version>('/api/v1/version', {
        signal, validate: versionReply,
      })),
    });
    const extensions = createReadPort<Pages>({
      ...hooks,
      scope: { ...ticket, resource: 'workspace-extensions' },
      read: async signal => {
        const result = toReadOutcome(await transport.outcome<Extension[]>('/api/v1/extensions', {
          signal, validate: validCatalog, mode: 'same-origin', redirect: 'error', cache: 'no-store',
        }));
        if (result.kind !== 'value') return result;
        const value = workspacePages(result.value, session.state().access);
        return value.refused && !value.entries.length ? { kind: 'invalid' } : { kind: 'value', value };
      },
      isEmpty: pages => pages.entries.length === 0,
    });
    versionPort = version;
    extensionsPort = extensions;
    version.subscribe(setPlatform);
    extensions.subscribe(setPlugins);
    onCleanup(() => {
      version.dispose();
      extensions.dispose();
      versionPort = undefined;
      extensionsPort = undefined;
    });
    for (const port of [version, extensions]) {
      if (foreground) void port.refresh();
      else port.pause();
    }
  });
  const directory = createMemo((): ReadState<Pages> => {
    const auth = session.state();
    if (!visible() || auth.rechecking) return { phase: 'loading' };
    if (auth.phase !== 'authenticated' || auth.reverifyFailed || auth.accessSource !== 'declared' || !session.canOpenOps()) {
      return { phase: 'disposed' };
    }
    const state = plugins();
    return state.phase === 'ready' && state.refreshing ? { phase: 'loading' } : state;
  });
  return { platform, plugins: directory, retryVersion: () => versionPort?.refresh(), retryPlugins: () => extensionsPort?.refresh() };
}
