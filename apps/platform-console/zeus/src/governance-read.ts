import { collectContributions, resolveExtensionRoute } from '@opsweave/ui/extension-core';
import { validCatalog } from '@opsweave/ui/zeus/extension-host';
import type { AccessInfo } from '@opsweave/platform-client/core/access';
import { createEffect, createMemo, createSignal, onCleanup } from '@zeus-js/zeus';
import type { MessageKey } from '@opsweave/platform-client/core/messages';
import { read, readError, type ConsoleSession } from './session';
import { NODES, nodeList, validId } from './nodes/model';
import { useNodeRead } from './nodes/read';

const BASE = '/api/v1/gateway/opsweave.data-catalog/api/data-catalog';
export const CATALOG_PATH = '/ext/trusted-team/data-catalog';

interface Workspace { workspaceId: string; name: string; member: boolean }
interface Dataset { datasetId: string; name: string; schemaRevision: number }
interface Run { runId: string; status: string; createdAt: string; recordsExamined: number; recordsFailed: number }
interface Failure { runId: string; datasetName: string; status: string; createdAt: string; completedAt: string | null }
interface Summary {
  datasetCount: number;
  datasetsWithQualityRuns: number;
  latestQuality: { passed: number; failed: number; error: number; pending: number; unknown: number };
  lineageWindowCount: number;
  lineageWindow: string;
  recentFailures: Failure[];
}
export type Quality = Dataset & { latest?: Run; error?: MessageKey };
type Result<T> = { value: T; error?: never } | { value?: never; error: MessageKey };
const record = (obj: unknown): obj is Record<string, unknown> => !!obj && typeof obj === 'object' && !Array.isArray(obj);
const instant = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

function memberships(body: unknown): Workspace[] | null {
  if (!Array.isArray(body) || !body.every(item => record(item) && validId(item.workspaceId)
    && typeof item.name === 'string' && typeof item.member === 'boolean')
    || new Set(body.map(item => item.workspaceId)).size !== body.length) return null;
  return body.filter(item => item.member);
}

function datasets(data: unknown, scope: string): Dataset[] | null {
  if (!record(data) || !Array.isArray(data.items) || data.items.length > 100
    || !data.items.every(item => record(item) && validId(item.datasetId) && item.workspaceId === scope
      && typeof item.name === 'string' && count(item.schemaRevision))
    || new Set(data.items.map(item => item.datasetId)).size !== data.items.length) return null;
  return data.items.slice(0, 50);
}

function lastRun(data: unknown, dataset: string): Pick<Quality, 'latest'> | null {
  if (!record(data) || !Array.isArray(data.items) || data.items.length > 20
    || !data.items.every(item => record(item) && item.datasetId === dataset && validId(item.runId)
      && typeof item.status === 'string' && instant(item.createdAt) && count(item.recordsExamined) && count(item.recordsFailed))) return null;
  return { latest: data.items[0] };
}

function summary(body: unknown): Summary | null {
  if (!record(body) || !count(body.datasetCount) || !count(body.datasetsWithQualityRuns)
    || !record(body.latestQuality) || !count(body.lineageWindowCount) || typeof body.lineageWindow !== 'string'
    || !Array.isArray(body.recentFailures) || !body.recentFailures.every(row => record(row) && validId(row.runId)
      && typeof row.datasetName === 'string' && (row.status === 'FAILED' || row.status === 'ERROR')
      && instant(row.createdAt) && (row.completedAt == null || instant(row.completedAt)))) return null;
  const { passed, failed, error, pending, unknown } = body.latestQuality;
  return [passed, failed, error, pending, unknown].every(count) ? body as unknown as Summary : null;
}

// Use the same trusted activation, refusals and unique winner as the outlet.
// A matching publisher name or a matching path by itself cannot grant access.
export function catalogAvailable(body: unknown, access: AccessInfo): boolean | null {
  if (!validCatalog(body)) return null;
  const result = resolveExtensionRoute(collectContributions(body), access, 'admin', '/admin' + CATALOG_PATH);
  if (result.kind !== 'match') return false;
  const page = result.contribution;
  return page.pluginId === 'opsweave.data-catalog' && page.id === 'catalog-page'
    && page.version === 1 && page.path === CATALOG_PATH
    && body.some(item => item.pluginId === page.pluginId && item.publisher === 'trusted-team');
}

export function useGovernance(session: ConsoleSession) {
  const nodes = useNodeRead(session, () => NODES, nodeList, 10_000);
  const spaces = useNodeRead(session, () => '/api/v1/business-workspaces', memberships, 0);
  const catalog = useNodeRead(session, () => '/api/v1/extensions',
    body => catalogAvailable(body, session.state().access), 0);
  const [choice, choose] = createSignal('');
  const workspace = createMemo(() => {
    const list = spaces.data();
    if (!list || spaces.error() || spaces.busy()) return '';
    if (list.length === 1) return list[0].workspaceId;
    return list.some(item => item.workspaceId === choice()) ? choice() : '';
  });
  const [totals, setTotals] = createSignal<Result<Summary> | null>(null);
  const [quality, setQuality] = createSignal<Result<Quality[]> | null>(null);
  const [busy, setBusy] = createSignal(false);
  let ownerEpoch = -1;
  createEffect(() => {
    const { epoch, admin, phase, pending } = session.state();
    if (ownerEpoch !== epoch || !admin) {
      ownerEpoch = epoch;
      choose('');
    }
    if (phase !== 'authenticated' || pending || !admin) return;
    // A lost membership must not implicitly come back on a later refresh.
    const list = spaces.data();
    if (list) choose(value => list.some(space => space.workspaceId === value) ? value : '');
  });

  createEffect(() => {
    const id = workspace();
    const { epoch, admin, phase, pending } = session.state();
    setTotals(null);
    setQuality(null);
    setBusy(false);
    if (!id || !admin || phase !== 'authenticated' || pending) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const current = () => !signal.aborted && session.state().epoch === epoch && workspace() === id;
    onCleanup(() => controller.abort());
    setBusy(true);

    async function query<T>(path: string, decode: (body: unknown) => T | null): Promise<Result<T>> {
      const reply = await read<unknown>(BASE + path, signal);
      if (!current()) return { error: 'web.error.forbidden' };
      if (reply.kind === 'value') {
        const value = decode(reply.value);
        return value === null ? { error: 'web.error.invalid' } : { value };
      }
      if (reply.kind === 'http') {
        if (reply.status === 401) session.deny(401);
        if (reply.status === 403) {
          controller.abort();
          setTotals({ error: 'web.error.forbidden' });
          setQuality({ error: 'web.error.forbidden' });
          setBusy(false);
          return { error: 'web.error.forbidden' };
        }
        if (reply.status === 404) return { error: 'ui.error.missing' };
        if (reply.status === 429) return { error: 'web.error.tryLater' };
      }
      return { error: readError(reply) };
    }

    const suffix = '?workspaceId=' + encodeURIComponent(id);
    async function enumerate() {
      const list = await query('/datasets' + suffix, body => datasets(body, id));
      if (!current()) return;
      if (list.error) { setQuality({ error: list.error }); return; }
      const rows = list.value!;
      const items: Quality[] = [];
      let index = 0;
      async function worker() {
        while (index < rows.length && current()) {
          const next = index++;
          const row = rows[next];
          const result = await query('/datasets/' + encodeURIComponent(row.datasetId) + '/quality-runs?limit=20',
            body => lastRun(body, row.datasetId));
          items[next] = { ...row, ...result.value, error: result.error };
          if (result.error === 'web.error.tryLater') {
            while (index < rows.length) {
              items[index] = { ...rows[index], error: result.error };
              ++index;
            }
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, rows.length) }, worker));
      if (current()) setQuality({ value: items });
    }
    void Promise.all([
      query('/governance-summary' + suffix, summary).then(result => { if (current()) setTotals(result); }),
      enumerate(),
    ]).then(() => { if (current()) setBusy(false); });
  });

  function refresh() {
    if (quality()?.error === 'web.error.forbidden' || totals()?.error === 'web.error.forbidden') {
      void session.verify();
      return;
    }
    nodes.refresh();
    spaces.refresh();
    catalog.refresh();
  }
  return { nodes, spaces, workspace, choose, quality, totals, catalog, refresh, busy };
}
