import assert from 'node:assert/strict';
import test from 'node:test';
import { checkLegacy, compare, complete, inspect, routes, summarize } from './check-zeus-routes.mjs';

const zeus = (text, base = '/app') => routes('export const routes = [' + text + '];', base);

test('source checkout still covers the locked inventory and both candidate route floors', () => {
  const rows = inspect();
  for (const [area, count] of Object.entries({ ops: 17, console: 26, legacy: 19, plugins: 3 })) {
    assert.ok(rows[area].total >= count, area);
    assert.deepEqual(rows[area].remaining, [], area);
    assert.equal(rows[area].declared.length, rows[area].total, area);
    assert.equal(rows[area].tested.length, rows[area].total, area);
  }
  for (const path of ['/app', '/app/login', '/app/403', '/app/observability',
    '/app/incidents', '/app/incidents/:incidentId', '/app/investigations', '/app/investigations/:incidentId',
    '/app/home', '/app/resources', '/app/reports', '/app/sources',
    '/app/observability/clusters/:clusterId?', '/app/observability/nodes/:nodeId', '/app/*']) assert.ok(rows.ops.declared.includes(path), path);
  for (const path of ['/', '/admin', '/admin/login', '/admin/403', '/admin/overview', '/admin/activity',
    '/admin/nodes', '/admin/nodes/:id', '/admin/*', '*']) assert.ok(rows.console.declared.includes(path), path);
  for (const path of ['/plugins', '/plugins/install', '/plugins/:id', '/governance', '/instances/:id/logs',
    '/pipelines', '/pipelines/:pipelineId', '/pipelines/:pipelineId/run', '/pipelines/:pipelineId/editor',
    '/settings', '/settings/diagnostics', '/ops-center', '/access', '/jobs', '/jobs/:jobId']) {
    assert.ok(rows.console.tested.includes('/admin' + path), path);
    assert.ok(rows.legacy.tested.includes(path), path);
  }
  assert.ok(rows.legacy.tested.includes('/activity'));
  assert.equal(rows.plugins.declared.length, rows.plugins.total);
  assert.ok(rows.ops.tested.includes('/app/*'));
  for (const path of ['/', '/admin', '/admin/overview', '*']) assert.ok(rows.console.tested.includes(path), path);
});

test('pathless guards, index and both fallbacks stay distinct, comments are ignored', () => {
  const rows = zeus("{element:Guard,children:[{path:'/app',element:Shell,children:[" +
    "{index:true,element:Entry},/*{path:'fake'}*/{path:'*',element:Missing}]}]},{path:'*',element:Outer}", '');
  assert.deepEqual(rows.map(r => r.path), ['/app', '/app/*', '*']);
  assert.throws(() => compare('ops', rows.slice(1), rows), /untracked/);
  assert.throws(() => compare('ops', rows, [{ path: '/app', view: 'Missing' }]), /differs/);
  assert.throws(() => compare('ops', [...rows, rows[0]], []), /duplicate/);
  assert.throws(() => compare('ops', rows, [...rows, rows[0]]), /duplicate/);
});

test('console root belongs to /, independently of /admin asset base and index', () => {
  const rows = zeus(
    "{path:'/',element:SurfaceEntry},{path:'/admin/login',element:LoginPage}," +
    "{element:Guard, children:[{path:'/admin/403',element:Denied},{path:'/admin',element:Shell," +
    "children:[{index:true,element:Entry},{path:'overview',element:Overview},{path:'*',element:Missing}]}]}," +
    "{path:'*',element:LegacyOrNotFound}", '');
  assert.deepEqual(rows.map(r => r.path),
    ['/', '/admin/login', '/admin/403', '/admin', '/admin/overview', '/admin/*', '*']);
});

test('a split optional route needs both the list and detail declaration', () => {
  const old = [{ path: '/app/clusters/:id?', view: 'Detail' }];
  const both = zeus("{path:'clusters',element:Detail},{path:'clusters/:id',element:Detail}");
  assert.deepEqual(compare('ops', old, both.slice(0, 1)), []);
  assert.deepEqual(compare('ops', old, both), ['/app/clusters/:id?']);
});

test('empty, duplicate, broken and unscannable routes fail closed', () => {
  assert.throws(() => zeus('{path:path,element:Page}'), /dynamic/);
  assert.throws(() => zeus('/* {path:"login",element:Login} */'), /empty/);
  assert.throws(() => zeus('{path:"p/:id",element:A},{path:"p/:name",element:B}'), /duplicate/);
  assert.throws(() => zeus('{path:"p/:id?",element:A},{path:"p",element:B}'), /duplicate/);
  assert.throws(() => zeus('{path:"p",path:"q",element:A}'), /duplicate/);
  assert.throws(() => zeus('{children: other}'), /dynamic/);
  assert.throws(() => zeus('...generated'), /unsupported/);
  assert.throws(() => zeus('{'), /parse/);
});

test('legacy patterns, target and query key allowlist are checked independently', () => {
  const original = "const LEGACY_ROUTES = [{pattern:/^\\/nodes$/, allow:['filter'], to: () => '/admin/nodes'}]";
  const expected = [{ path: '/nodes', query: ['filter'] }];
  checkLegacy(original, expected);
  for (const source of [original.replace('filter', 'next'), original.replace('/admin/', '/app/'),
    original.replace('nodes', 'node')]) assert.throws(() => checkLegacy(source, expected), /differ/);
});

test('even a full set of declarations has no automatic implementation, test or acceptance credit', () => {
  const areas = ['ops', 'console', 'legacy', 'plugins'];
  const data = Object.fromEntries(areas.map(area => [area, [{ path: '/example' }]]));
  const declared = Object.fromEntries(areas.map(area => [area, ['/example']]));
  const check = evidence => summarize({ ...data, evidence }, declared, path => path === 'record');
  const records = areas.map(area => ({ area, path: '/example', implemented: 'record', tested: 'record', accepted: 'record' }));
  assert.equal(complete(check([])), false);
  assert.equal(complete(check(records.slice(1))), false);
  assert.equal(complete(check(records)), true);
  assert.throws(() => check([{ ...records[0], tested: false }]), /invalid/);
  assert.throws(() => check([{ ...records[0], path: '/typo' }]), /undeclared/);
  assert.throws(() => check([...records, records[0]]), /duplicate/);
});
