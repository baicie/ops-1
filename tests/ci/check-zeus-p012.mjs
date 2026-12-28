#!/usr/bin/env node
// Independent development receipt. No release inventory is written here.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from './check-zeus-routes.mjs';
import { productDigest, verifyEvidence, verifyReviews, verifySoak } from './check-zeus-development.mjs';
import { verifyPerformance } from './zeus-p012-perf.mjs';

const file = fileURLToPath(import.meta.url);
const root = resolve(dirname(file), '../..');
const base = 'fe5c0f03bebca6801fbeeb728124fcee807570d3';
const digest = data => createHash('sha256').update(data).digest('hex');
const valid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const inputs = ['Cargo.lock', 'apps/kernel/src/nodes.rs', 'apps/node/src/config.rs', 'apps/node/src/lib.rs',
  'apps/node/src/network.rs', 'apps/node/src/runtime.rs', 'crates/contracts/src/lib.rs',
  'contracts/schema/node-observation.v1.schema.json', 'contracts/cluster-observation-v1.md',
  'contracts/ops-observation-recovery-v1.md'];
export const runtimeSourceDigest = () => digest(JSON.stringify(inputs.map(path =>
  [path, digest(readFileSync(join(root, path)))])));

export function verifyCycle({ settled, ui, hits, clean }) {
  assert.deepEqual(settled.map(s => [s.seq, s.target, s.cluster, s.reason, s.code]), [
    [1, 'HEALTHY', 'HEALTHY', 'HTTP_OK', 200], [2, 'UNHEALTHY', 'UNHEALTHY', 'HTTP_STATUS', 503],
    [3, 'UNKNOWN', 'UNKNOWN', 'TIMEOUT', null], [4, 'HEALTHY', 'HEALTHY', 'HTTP_OK', 200],
  ]);
  assert.deepEqual(ui.map(s => [s.seq, s.mode, s.alert]), [
    [1, 'normal', null], [2, 'failure', 'active'], [3, 'timeout', 'unconfirmed'], [4, 'recovery', null],
  ]);
  for (const [index, row] of ui.entries()) {
    assert(row.documents === 1 && row.images === 6 && row.reads > (ui[index - 1]?.reads ?? 0));
    assert(Date.parse(settled[index].observedAt) > (index ? Date.parse(settled[index - 1].observedAt) : 0));
  }
  assert.deepEqual(hits, { normal: 1, failure: 1, timeout: 1, recovery: 1 });
  assert.equal(clean, true);
}

export function verifyAcceptance(input, inventory, initial, product, runtime) {
  assert.equal(input.scope, 'development');
  assert.equal(input.baseline, base);
  assert.equal(input.previous, initial.artifacts.runtime);
  assert.equal(input.productSha256, product, 'changed UI product');
  assert.equal(input.runtimeSourceSha256, runtime, 'changed observation code or contracts');
  const next = input.artifacts;
  assert([product, runtime, next.runtime, next.platform, next.frozenLock, input.kernel].every(valid));
  assert.equal(next.baseSha, base);
  assert.equal(next.exactMatch, true);
  assert.equal(next.frozenLock, initial.artifacts.frozenLock);
  assert.equal(new Set([next.runtime, next.platform, input.previous]).size, 3);
  assert.deepEqual(next.entries, initial.artifacts.entries);
  const required = new Set([...Object.keys(initial.runs), 'single-node', 'single-service', 'pilot-images']);
  assert.deepEqual(new Set(Object.keys(input.runs)), required);
  for (const [id, item] of Object.entries(input.runs)) {
    assert.equal(item.status, 'passed', id);
    assert(valid(item.sha256) && item.observed?.trim() && item.at.endsWith('Z') && Date.parse(item.at) > 0, id);
  }
  assert.equal(input.reviews.length, 65);
  for (const { area, path, checks } of initial.reviews) {
    const row = input.reviews.find(r => area === r.area && path === r.path);
    for (const id of checks) assert(row?.checks.includes(id), path + ' missing ' + id);
    if (path === '/app/observability') assert(row.checks.includes('unit'));
    if (['/app/observability/nodes/:nodeId', '/app/observability/clusters/:clusterId?'].includes(path)) {
      assert(row.checks.includes(path.includes('/clusters/') ? 'single-service' : 'single-node'));
      assert(row.checks.includes('pilot-images'));
    }
  }
  verifyCycle(input.service);
  const { result, base: start, samples } = input.lifetime;
  return { scope: input.scope, reviewed: verifyReviews(inventory, input.reviews, required),
    executions: required.size, heapGrowth: verifySoak(result, start, samples) };
}

export function verifyIsolation(containers, plugins) {
  assert.deepEqual(new Set(containers.map(p => p.name)), new Set(plugins));
  for (const p of containers) {
    for (const key of ['readOnly', 'nonRoot', 'noNewPrivileges', 'internal']) assert.equal(p[key], true, key);
    for (const key of ['published', 'hostMounts']) assert.equal(p[key], 0, key);
    for (const key of ['base', 'source']) assert.match(p[key], /^sha256:[0-9a-f]{64}$/);
    assert(p.cpuMillis === 400 && p.pids === 80 && p.memoryMiB === 128);
  }
}

function verifyPilot(input, name, data) {
  const { events } = data;
  const all = id => events.filter(e => e.event === id);
  const get = id => {
    const matches = all(id);
    assert.equal(matches.length, 1, name + ' ' + id);
    return matches[0];
  };
  const last = events.at(-1);
  if (name === 'single-service') {
    assert.equal(get('start').kernel, input.kernel);
    assert.equal(get('start').relay, 'loopback-only');
    assert.deepEqual(events.filter(e => 'hostOrdinal' in e).map(e => [e.hostOrdinal, e.loopback]), [[3, true]]);
    assert.equal(get('start').nodeFixture, true);
    assert.equal(get('start').activationFixture, true);
    assert.equal(get('complete').release, false);
    assert.equal(get('complete').privateResourcesRemoved, true);
    assert.equal(get('reconciled').distinctSlots, 4);
    assert.equal(get('reconciled').targets, 1);
    assert.equal(get('reconciled').probeCalls, 4);
    assert.equal(last.event, 'closed');
    assert.deepEqual({ settled: all('settled'), ui: all('ui'), hits: last.hits, clean: last.clean }, input.service);
    return;
  }
  assert.equal(last.event, 'passed');
  assert.equal(last.privateSiteRemoved, true);
  if (name === 'single-node') {
    assert.equal(get('binary').kernel, input.kernel);
    assert.equal(get('binary').scope, 'host');
    assert.deepEqual(all('node').map(n => [n.state, n.generation, n.stale]),
      [['READY', 1, false], ['UNREACHABLE', 1, true], ['READY', 2, false]]);
    const samples = all('resource-sample');
    assert.deepEqual(samples.map(s => s.generation), [1, 1, 2, 2]);
    for (const s of samples) {
      assert(Number.isFinite(s.cpuUtilization) && s.cpuUtilization >= 0 && s.cpuUtilization <= 1);
      for (const key of ['memoryUsedBytes', 'filesystemUsedBytes', 'networkRxBytesPerSecond', 'networkTxBytesPerSecond']) {
        assert(Number.isSafeInteger(s[key]) && s[key] >= 0, key);
      }
    }
    const page = get('metrics-browser');
    assert(page.ok === true && page.documents === 1 && page.changed === true && new Set(page.sampleTimes).size >= 2);
    assert.equal(get('binary').existingDeployments, 0);
    assert.equal(get('retired').checks, 49);
    assert([get('retired').revoked, get('clean').stopped, get('clean').clean, last.clean].every(v => v === true));
    return;
  }
  assert.equal(name, 'plugin-lifecycle');
  assert.equal(get('single-oci').kernel, input.kernel);
  assert.equal(last.oci, true);
  assert.equal(last.release, false);
  assert.equal(get('single-oci').nodeProtocolFixture, true);
  assert.equal(get('single-oci').codeInTmpfs, true);
  assert.equal(get('containers-and-network-removed').verified, true);
  assert.deepEqual(data.cleanup.slice(0, 2), ['pilot_container_count=0', 'pilot_network_count=0']);
  verifyIsolation(all('oci'), Object.keys(input.artifacts.entries));
  assert.deepEqual(all('active').filter(p => p.name === 'data-integration').map(p => p.generation), [1, 2, 3]);
  assert.equal(get('unavailable').hello, 503);
  assert.equal(get('unavailable').integration, 200);
  assert.equal(get('upgrade-rejected').code, 'SIGNATURE_OR_BUNDLE_INVALID');
  const gateway = get('gateway');
  assert(gateway.writeReadback === true && gateway.reads === 3 && gateway.anonymous === 401 && gateway.viewerDisable === 403);
  assert.equal(get('workspace').revokedRead, 403);
  assert.equal(get('upgrade-rejected').packagesUnchanged, true);
  assert.equal(get('recovered').processRestarted, true);
  const result = get('reinstalled');
  assert(result.preserved === 1 && result.disabledRoute === 503 && result.forwardedWhileDisabled === 0);
}

const read = (path, pin) => {
  assert(lstatSync(path).isFile(), 'expected regular file');
  const buffer = readFileSync(path);
  assert.equal(digest(buffer), pin, 'digest mismatch ' + path);
  return buffer;
};

export function audit(input, directory) {
  const regular = {};
  const special = {};
  assert(lstatSync(directory).isDirectory());
  for (const [id, run] of Object.entries(input.runs)) {
    assert(/^[a-z][a-z0-9-]*$/.test(id));
    if (!['unit', 'plugin-lifecycle', 'single-node', 'single-service', 'pilot-images'].includes(id)
        && !id.endsWith('-perf')) {
      regular[id] = run;
      continue;
    }
    const data = JSON.parse(read(join(directory, id + '.json'), run.sha256));
    special[id] = data;
    if (id === 'unit') {
      assert.equal(Object.keys(data).length, 7);
      assert.equal(Object.values(data).reduce((n, x) => n + x.passed, 0), 1145);
    } else if (id.endsWith('-perf')) {
      const { rawSha256, pins, ...report } = data;
      assert.deepEqual(pins, { a: input.previous, b: input.artifacts.runtime });
      assert.deepEqual(JSON.parse(read(join(directory, id + '.raw.json'), rawSha256)), report);
      verifyPerformance(input, id, data);
    } else if (id !== 'pilot-images') {
      verifyPilot(input, id, data);
    }
  }
  verifyEvidence({ ...input, runs: regular }, directory);
  const images = special['pilot-images'].images;
  const node = special['single-node'].events.find(e => e.event === 'metrics-browser');
  assert.equal(Object.keys(images).length, 30);
  const service = Object.fromEntries(Object.entries(images).filter(([name]) => !name.startsWith('node-')));
  const manifest = special['single-service'].events.find(e => e.event === 'reconciled').imageManifest;
  assert.equal(digest(JSON.stringify(service, null, 2) + '\n'), manifest, 'service image manifest');
  for (const state of ['normal', 'failure', 'timeout', 'recovery', 'node']) {
    for (const w of [390, 1024, 1440]) for (const theme of ['light', 'dark']) {
      const name = [state, w, theme].join('-') + '.png';
      if (state === 'node') assert.equal(images[name], node.sha256[name]);
      read(join(dirname(directory), 'shots', name), images[name]);
    }
  }
  return Object.keys(input.runs).length;
}

if (process.argv[1] && resolve(process.argv[1]) === file) {
  try {
    const [, , flag, dir] = process.argv;
    assert(process.argv.length === 2 || (process.argv.length === 4 && flag === '--evidence-dir' && dir),
      'usage: check-zeus-p012.mjs [--evidence-dir /path/to/runs]');
    const load = name => JSON.parse(readFileSync(join(root, 'docs/design/ops-web-zeus', name + '.json')));
    const input = load('p012-acceptance');
    assert.equal(input.artifacts.frozenLock, digest(readFileSync(join(root, 'pnpm-lock.yaml'))));
    const report = verifyAcceptance(input, inspect(), load('initial-acceptance'), productDigest(), runtimeSourceDigest());
    if (dir) report.verifiedReceipts = audit(input, resolve(dir));
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error('P0–P2 review incomplete: ' + error.message);
    process.exitCode = 1;
  }
}
