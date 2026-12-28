import type { Overview, PluginSummary } from '@opsweave/platform-client/contracts';
import { localizeAttentionDetail, localizeAttentionTitle } from '@opsweave/platform-client/kernel-messages';
import { t } from './messages';
import { nodeList, nodeState } from './nodes/model';
import { useNodeRead } from './nodes/read';
import { verdict } from './overview-model';
import type { ConsoleSession } from './session';

type Counts = Pick<Overview, 'nodesReady' | 'nodesTotal' | 'instancesReady' | 'instancesTotal' | 'pluginsInstalled'
  | 'activeDeployments' | 'health' | 'attention'>;
type Plugin = Pick<PluginSummary, 'id' | 'name' | 'activeVersion' | 'latestVersion' | 'state' | 'readyInstances'
  | 'totalInstances' | 'isSystem'>;
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const interval = 8_000;

function counts(body: unknown): Counts | null {
  const data = body as Counts | null;
  return data && typeof data.health === 'string' && Array.isArray(data.attention)
    && data.attention.every(row => typeof row?.title === 'string' && typeof row.detail === 'string')
    && [data.nodesReady, data.nodesTotal, data.instancesReady, data.instancesTotal, data.pluginsInstalled, data.activeDeployments].every(count)
    && data.nodesReady <= data.nodesTotal && data.instancesReady <= data.instancesTotal ? data : null;
}

function businessPlugins(body: unknown): Plugin[] | null {
  if (!Array.isArray(body) || !body.every(row => row && typeof row.id === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(row.id) && typeof row.name === 'string'
    && typeof row.state === 'string' && typeof row.isSystem === 'boolean'
    && (row.activeVersion == null || typeof row.activeVersion === 'string')
    && (row.latestVersion == null || typeof row.latestVersion === 'string')
    && count(row.readyInstances) && count(row.totalInstances) && row.readyInstances <= row.totalInstances)
    || new Set(body.map(row => row.id)).size !== body.length) return null;
  return body.filter(row => !row.isSystem);
}

export function useOpsCenter(session: ConsoleSession) {
  const overview = useNodeRead(session, () => '/api/v1/overview', counts, interval);
  const nodes = useNodeRead(session, () => '/api/v1/nodes', nodeList, interval);
  const plugins = useNodeRead(session, () => '/api/v1/plugins', businessPlugins, interval);
  const sources = [overview, nodes, plugins];

  function health(): ReturnType<typeof verdict> | 'STALE' {
    const data = overview.data();
    if (!data) return 'UNKNOWN';
    if (overview.stale()) return 'STALE';
    const result = verdict(data);
    if (result !== 'READY') return result;
    if (!plugins.data() || !nodes.data() || nodes.stale() || plugins.stale()) return 'PARTIAL';
    if (nodes.data()?.some(row => nodeState(row) !== 'ready') || plugins.data()?.some(row =>
      row.readyInstances < row.totalInstances || row.state === 'DEGRADED' || row.state === 'FAILED')) return 'ATTENTION';
    if (nodes.data()?.length !== data.nodesTotal) return 'PARTIAL';
    return 'READY';
  }

  function description() {
    const data = overview.data();
    const item = data?.attention[0];
    if (item) {
      const detail = localizeAttentionDetail(item.detail, t);
      const title = localizeAttentionTitle(item.title, t);
      if (detail.source === 'catalog') return detail.text;
      if (title.source === 'catalog') return title.text;
      return t('overview.attention.count', { count: data.attention.length });
    }
    switch (health()) {
      case 'READY': return t('opsCenter.health.ok.detail');
      case 'ATTENTION': return t('overview.health.attention');
      case 'DEGRADED': return t('overview.health.degraded');
      case 'NOT_CONFIGURED': return t('overview.health.notConfiguredDetail');
      case 'PARTIAL': return t('state.partial');
      case 'NO_DATA': return t('state.noData');
      case 'STALE': return t('state.stale');
      default: return t('overview.health.unknownDetail');
    }
  }

  function refresh() {
    if (sources.some(source => source.error() === 'web.error.forbidden')) void session.verify();
    else sources.forEach(source => source.refresh());
  }
  return { overview, nodes, plugins, health, description, refresh, busy: () => sources.some(source => source.busy()) };
}
