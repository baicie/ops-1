import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '@opsweave/platform-client';
import { valid } from '../../../../contracts/examples/cluster-observation-v1.json';
import { clusterPath, coverage, orderTargets, readClusters, type Target } from './model';

const { workspaceId, cluster, targets } = valid.ClusterDetail;
const grant = { applications: [{ applicationId: 'opsweave.ops', permissions: ['clusters.read'] }] };
const member = { workspaceId, name: 'Pilot', member: true };
const signal = new AbortController().signal;
const load = () => readClusters(workspaceId, cluster.clusterId, signal);

afterEach(() => vi.restoreAllMocks());
function serve(snapshot: unknown) {
  return vi.spyOn(api, 'get').mockResolvedValueOnce(grant).mockResolvedValueOnce([member]).mockResolvedValueOnce(snapshot);
}

describe('cluster projection', () => {
  it('accepts both published examples, including a valid response with status 503', async () => {
    const get = serve(valid.ClusterDetail);
    expect((await load()).snapshot).toEqual(valid.ClusterDetail);
    expect(get).toHaveBeenLastCalledWith('/api/v1/apps/opsweave.ops/workspaces/' + workspaceId + '/clusters/' + cluster.clusterId, signal, { 'x-opsweave-history-preview': '1' });
    serve(valid.ClusterList);
    expect((await readClusters(workspaceId, undefined, signal)).snapshot).toEqual(valid.ClusterList);
    expect(coverage(cluster.counts)).toEqual({ measured: 3, enabled: 3 });
    expect(coverage({ healthy: 0, unhealthy: 0, unknown: 1, noData: 2, disabled: 3 })).toEqual({ measured: 0, enabled: 3 });
  });

  it('accepts a full-length workspace alias without relaxing the cluster limit', async () => {
    const alias = '界'.repeat(120);
    const get = vi.spyOn(api, 'get').mockResolvedValueOnce(grant)
      .mockResolvedValueOnce([{ ...member, name: alias }]).mockResolvedValueOnce(valid.ClusterDetail);
    expect((await load()).members[0].name).toBe(alias);
    get.mockResolvedValueOnce(grant).mockResolvedValueOnce([member])
      .mockResolvedValueOnce({ ...valid.ClusterDetail, cluster: { ...cluster, name: alias } });
    await expect(load()).rejects.toThrow('INVALID_CLUSTER_SNAPSHOT');
  });

  it.each([
    { applications: [] },
    { applications: [{ applicationId: 'other', permissions: ['clusters.read'] }] },
    { applications: [{ applicationId: 'opsweave.ops', permissions: ['clusters.manage'] }] },
    { applications: [{ applicationId: 'opsweave.ops', permissions: 'clusters.read' }] },
  ])('denies a missing or malformed read permission before looking up workspaces', async grants => {
    const get = vi.spyOn(api, 'get').mockResolvedValueOnce(grants);
    await expect(load()).rejects.toMatchObject({ status: 403 });
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('does not infer an authorized workspace or accept a path traversal in a deep link', async () => {
    const get = vi.spyOn(api, 'get').mockResolvedValueOnce(grant).mockResolvedValueOnce([{ ...member, member: false }]);
    await expect(load()).rejects.toMatchObject({ status: 404 });
    get.mockResolvedValueOnce(grant).mockResolvedValueOnce([member]);
    await expect(readClusters(workspaceId, '../x', signal)).rejects.toMatchObject({ status: 404 });
    expect(get).toHaveBeenCalledTimes(4);
  });

  it.each([
    { workspaceId: 'wrong' }, { cluster: { ...cluster, state: 'HEALTHY' } }, { targets: [] },
    { targets: [targets[0], targets[1], targets[1]] },
    { targets: [{ ...targets[0], bindingGeneration: 2 }, ...targets.slice(1)] },
    { targets: [{ ...targets[0], lastHttp: null }, ...targets.slice(1)] },
    { asOf: 'Invalid' }, { message: 'unparsed response', targets: null },
  ])('rejects a conflicting snapshot %j', async override => {
    serve({ ...valid.ClusterDetail, ...override });
    await expect(load()).rejects.toThrow('INVALID_CLUSTER_SNAPSHOT');
  });

  it('puts unobservable checks ahead of passing checks and leaves old facts in history', async () => {
    const stale = { ...targets[2], bindingGeneration: 2, state: 'UNKNOWN', reason: 'COLLECTOR_UNAVAILABLE' };
    const data = {
      ...valid.ClusterDetail, targets: [targets[1], stale, targets[0]],
      cluster: { ...cluster, state: 'PARTIAL', counts: { ...cluster.counts, healthy: 1, unknown: 1 } },
    };
    serve(data);
    expect((await load()).snapshot).toEqual(data);
    expect(orderTargets(data.targets as Target[], 'en').map(t => t.state)).toEqual(['UNHEALTHY', 'UNKNOWN', 'HEALTHY']);
    expect(clusterPath(workspaceId, cluster.clusterId, stale.targetId)).toEqual(
      '/app/observability/clusters/' + cluster.clusterId + '?workspaceId=' + workspaceId + '&targetId=' + stale.targetId,
    );
  });
});
