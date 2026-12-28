import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { isLoopback } from './preview.mjs';
import type { ClusterDetail } from '../../../apps/ops-web/src/clusters/model';
import { root } from './cluster-screen';

const { valid } = JSON.parse(readFileSync(new URL('../../../contracts/examples/cluster-observation-v1.json', import.meta.url), 'utf8'));
export const workspace: string = valid.ClusterList.workspaceId;
export const other = '00000000-0000-4000-8000-000000000101';
export const cluster: string = valid.ClusterDetail.cluster.clusterId;
export const detailPath = root + '/' + cluster + '?workspaceId=' + workspace;
const base = '/api/v1/apps/opsweave.ops/workspaces/';
const session = {
  user: { id: '00000000-0000-4000-8000-000000000120', displayName: 'Operator', role: 'operator' },
  access: { allowedSurfaces: ['workspace'], capabilities: ['workspace:access'] },
};

export async function fixture(page: Page, origin: string, locale = 'zh-CN') {
  if (!isLoopback(new URL(origin))) throw new Error('Cluster fixtures require loopback');
  const detail: ClusterDetail = structuredClone(valid.ClusterDetail);
  if (locale === 'en') {
    detail.cluster.name = 'Customer services';
    detail.targets.forEach((target, index) => {
      target.name = ['Orders', 'Search', 'Sign-in'][index];
      for (const row of [target, target.lastAttempt, target.lastHttp]) if (row) row.collectorName = 'Edge collector';
    });
  }
  const state = {
    detail, names: locale === 'zh-CN' ? ['示例空间', '第二空间'] : ['Sandbox', 'Secondary'],
    member: [workspace], granted: true, status: 200, empty: false,
    onRead: async (_path: string) => {}, reads: [] as string[], unexpected: [] as string[],
  };
  page.on('pageerror', () => state.unexpected.push('pageerror'));
  await page.route('**/*', async route => {
    const request = route.request();
    const { pathname: path, origin: to } = new URL(request.url());
    if (to !== origin || request.method() !== 'GET') {
      state.unexpected.push(request.method());
      return route.abort();
    }
    if (path.startsWith('/app/')) return route.continue();
    const send = (json: unknown, status = 200) => route.fulfill({ json, status, headers: { 'cache-control': 'private, no-store' } });
    const applications = { applications: [{
      applicationId: 'opsweave.ops', displayName: 'OpsWeave Operations', surfacePrefix: '/app',
      permissions: state.granted ? ['observability.read', 'clusters.read'] : ['observability.read'],
    }], denied: [] };
    if (path === '/api/v1/auth/me') return send({ ...session, applications });
    if (path === '/api/v1/version') return send({ environment: 'FIXTURE' });
    if (path === '/api/v1/extensions') return send([]);
    if (path === '/api/v1/applications') return send(applications);
    if (path === '/api/v1/business-workspaces') {
      return send([workspace, other].map((workspaceId, i) => ({ workspaceId, name: state.names[i], member: state.member.includes(workspaceId) })));
    }
    if (path === '/api/v1/apps/opsweave.ops/observability/fleet') return send({ nodes: [] });
    const list = base + workspace + '/clusters';
    const alternate = base + other + '/clusters';
    if ([list, alternate, list + '/' + cluster].includes(path)) {
      state.reads.push(path);
      await state.onRead(path);
      if (state.status === 502) return route.fulfill({ status: 502, body: '<h1>RAW ERROR</h1>', contentType: 'text/html' });
      if (state.status !== 200) return send({
        code: state.status === 404 ? 'OBSERVATION_DISABLED' : 'OBSERVATION_UNAVAILABLE',
        message: 'RAW ERROR', requestId: 'fixture-request',
      }, state.status);
      if (path === alternate) return send({ workspaceId: other, asOf: detail.asOf, items: [] });
      if (path === list) return send({ workspaceId: workspace, asOf: detail.asOf, items: state.empty ? [] : [detail.cluster] });
      return send(detail);
    }
    state.unexpected.push(path);
    return route.fulfill({ status: 404 });
  });
  return state;
}

export function timeoutTarget(detail: ClusterDetail) {
  detail.targets[1] = structuredClone(valid.TargetView);
  detail.cluster.counts.unknown = 1;
  detail.cluster.counts.healthy = 1;
  detail.cluster.state = 'PARTIAL';
}
