import { createEffect, createMemo, createSignal, onCleanup } from '@zeus-js/zeus';
import { createTransport } from '@opsweave/platform-client/core/transport';
import type { Capability, Extension, PluginSummary, Publisher } from '@opsweave/platform-client/contracts';
import { buildSourcesModel, type GrantView, type SourcesModel } from '../../../src/sources-model';
import { useSession } from '../context';
import { visible } from '../shell/visibility';
import { toReadOutcome } from './observability';
import { createReadPort, type ReadPortHandle, type ReadState, type ReadOutcome } from './read-port';

export interface SourcesSnapshot extends SourcesModel {
  registrySilent: boolean;
  grantsWithheld: boolean;
  publishersWithheld: boolean;
  extensionsWithheld: boolean;
}

type Withheld = 'registrySilent' | 'grantsWithheld' | 'publishersWithheld' | 'extensionsWithheld';

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
const optional = (value: unknown) => value == null || typeof value === 'string';
const id = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(value);
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// Validate only fields read by the pure model. An absent replica count is a
// real no-data case. Reject duplicate identity rows instead of choosing a winner.
function plugins(body: unknown): body is PluginSummary[] {
  return Array.isArray(body) && body.every(item => record(item) && id(item.id) && optional(item.name)
    && optional(item.state) && optional(item.publisher) && optional(item.activeVersion)
    && optional(item.latestVersion) && optional(item.signatureState)
    && (item.readyInstances == null || count(item.readyInstances))
    && (item.totalInstances == null || count(item.totalInstances))
    && (item.readyInstances == null || item.totalInstances == null || Number(item.readyInstances) <= Number(item.totalInstances)))
    && new Set(body.map(item => item.id)).size === body.length;
}

function capabilities(body: unknown): body is Capability[] {
  return Array.isArray(body) && body.every(item => record(item) && id(item.pluginId) && text(item.name)
    && count(item.major) && (item.direction === 'PROVIDES' || item.direction === 'REQUIRES'));
}

function grants(body: unknown): body is GrantView[] {
  return Array.isArray(body) && body.every(item => record(item) && text(item.name) && count(item.major)
    && text(item.state) && (item.expiresAt == null
      || (typeof item.expiresAt === 'string' && Number.isFinite(Date.parse(item.expiresAt)))));
}

function publishers(body: unknown): body is Publisher[] {
  return Array.isArray(body) && body.every(item => record(item) && text(item.publisherId)
    && text(item.trustState) && optional(item.revokedAt))
    && new Set(body.map(item => item.publisherId)).size === body.length;
}

function extensions(body: unknown): body is Extension[] {
  return Array.isArray(body) && body.every(item => record(item) && id(item.pluginId)
    && Array.isArray(item.contributions) && item.contributions.every((entry: unknown) =>
      record(entry) && text(entry.kind) && text(entry.path)));
}

/** The primary read gates the four independent GETs. No management fallback. */
async function readSources(signal: AbortSignal, restrict: (field: Withheld) => void): Promise<ReadOutcome<SourcesSnapshot>> {
  const transport = createTransport();
  const primary = toReadOutcome(await transport.outcome<PluginSummary[]>('/api/v1/plugins', { signal, validate: plugins }));
  if (primary.kind !== 'value') return primary;
  signal.throwIfAborted();
  const siblings = new AbortController();
  const cancel = () => siblings.abort();
  signal.addEventListener('abort', cancel, { once: true });
  let denied: ReadOutcome<SourcesSnapshot> | undefined;
  async function optionalList<T>(path: string, field: Withheld, validate: (value: unknown) => value is T): Promise<T | null> {
    const result = toReadOutcome(await transport.outcome<T>('/api/v1/' + path, { signal: siblings.signal, validate }));
    signal.throwIfAborted();
    // Do not let a slow sibling keep a now-forbidden previous read on screen.
    if (result.kind === 'http' && (result.status === 403 || result.status === 404)) restrict(field);
    if (result.kind === 'http' && result.status === 401) {
      denied = result;
      cancel();
      throw result;
    }
    return result.kind === 'value' ? result.value : null;
  }
  try {
    const [registry, permissions, owners, contributions] = await Promise.all([
      optionalList('capabilities', 'registrySilent', capabilities),
      optionalList('capability-grants', 'grantsWithheld', grants),
      optionalList('publishers', 'publishersWithheld', publishers),
      optionalList('extensions', 'extensionsWithheld', extensions),
    ]);
    signal.throwIfAborted();
    const model = buildSourcesModel({
      plugins: primary.value, capabilities: registry, grants: permissions, publishers: owners, extensions: contributions,
    });
    return {
      kind: 'value',
      value: {
        ...model, registrySilent: registry === null, grantsWithheld: permissions === null,
        publishersWithheld: owners === null, extensionsWithheld: contributions === null,
      },
    };
  } catch (error) {
    if (denied) return denied;
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

export function createSourcesRead(reset: () => void) {
  const session = useSession();
  const epoch = createMemo(() => session.state().sessionEpoch);
  const grants = createMemo(() => session.state().grantEpoch);
  const allowed = createMemo(() => session.state().phase === 'authenticated' && session.canOpenOps());
  const [state, setState] = createSignal<ReadState<SourcesSnapshot>>({ phase: 'idle' });
  let port: ReadPortHandle<SourcesSnapshot> | undefined;
  let awake = visible();
  let generation = 0;

  createEffect(() => {
    if (visible() === awake) return;
    awake = visible();
    const ticket = ++generation;
    if (!awake) {
      port?.pause();
      return;
    }
    queueMicrotask(async () => {
      if (ticket !== generation || !allowed()) return;
      await session.reverify(true);
      if (ticket === generation && allowed()) port?.resume();
    });
  });
  onCleanup(() => { generation++; });

  createEffect(() => {
    const scope = { sessionEpoch: epoch(), grantEpoch: grants(), resource: 'sources' };
    reset();
    setState({ phase: 'idle' });
    if (!allowed()) return;
    let restricted = false;
    const isCurrent = () => allowed() && scope.sessionEpoch === session.state().sessionEpoch
      && scope.grantEpoch === session.state().grantEpoch;
    const current = createReadPort<SourcesSnapshot>({
      scope, intervalMs: 30_000, isCurrent,
      read: signal => readSources(signal, field => {
        if (!isCurrent() || signal.aborted) return;
        const previous = state();
        if (!('value' in previous) || previous.value[field]) return;
        restricted = true;
        reset();
        setState({ phase: 'loading' });
      }),
      onUnauthorized: () => session.onUnauthorized(scope),
      onDenied: () => { void session.reverify(true); },
    });
    port = current;
    current.subscribe(next => {
      if (next.phase === 'denied' || next.phase === 'missing') reset();
      if (restricted && next.phase === 'stale') {
        setState({ phase: 'error', error: next.error });
        return;
      }
      if (restricted && next.phase === 'ready' && next.refreshing) return;
      if (next.phase === 'ready') restricted = false;
      setState(next);
    });
    onCleanup(() => {
      current.dispose();
      port = undefined;
    });
    if (awake) void current.refresh();
    else current.pause();
  });
  return { state, reload: () => port?.refresh() };
}
