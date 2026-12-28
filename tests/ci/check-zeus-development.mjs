#!/usr/bin/env node
// Read-only verification of the initial development review. Deliberately cannot
// write migration-inventory.json or grant a release approval.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from './check-zeus-routes.mjs';

const here = fileURLToPath(import.meta.url);
const root = resolve(dirname(here), '../..');
const baseline = '75cbd7a1e1c634da41d1e4df429cc0bd610111c5';
const areas = ['ops', 'console', 'legacy', 'plugins'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const isDigest = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const bytes = path => {
  const file = join(root, path);
  assert(lstatSync(file).isFile(), 'unexpected file type ' + path);
  return readFileSync(file);
};

// Include relative paths in the digest. A moved or added source must invalidate
// a review even if the old file is preserved under a different name.
export function productDigest() {
  const inputs = ['apps/ops-web', 'apps/platform-console', 'packages/ui', 'packages/platform-client',
    'plugins/hello-ops', 'plugins/data-catalog', 'plugins/data-integration', 'plugins/zeus-vite.mts',
    'plugins/check-zeus-plugin.mjs', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package.json'];
  const paths = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...inputs],
    { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean).sort();
  for (const input of inputs) assert(paths.some(p => p === input || p.startsWith(input + '/')), 'missing ' + input);
  return sha(JSON.stringify(paths.map(path => [path, sha(bytes(path))])));
}

export function verifyReviews(inventory, rows, runs) {
  const count = Object.fromEntries(areas.map(area => [area, 0]));
  const seen = new Set();
  for (const { area, path, observed, checks } of rows) {
    const key = area + ':' + path;
    assert(areas.includes(area) && !seen.has(key), 'duplicate or unknown ' + key);
    seen.add(key);
    for (const stage of ['declared', 'implemented', 'tested']) {
      assert(inventory[area][stage].includes(path), key + ' missing ' + stage);
    }
    assert(typeof observed === 'string' && observed.trim(), 'review missing for ' + key);
    assert(Array.isArray(checks) && checks.length && checks.every(id => runs.has(id)), 'missing evidence ' + key);
    if (area === 'legacy') assert(checks.includes('bookmarks'), 'deep link not exercised');
    if (area === 'plugins') assert(checks.includes('plugin-ui'), 'plugin not exercised');
    count[area]++;
  }
  for (const area of areas) {
    assert(inventory[area].total > 0 && !inventory[area].remaining.length);
    assert.equal(count[area], inventory[area].total, 'incomplete ' + area);
  }
  return count;
}

export function verifySoak(result, base, samples) {
  assert(result.full === true && result.switches === 100 && result.extensions === 20);
  assert(Number.isFinite(result.elapsed) && result.elapsed >= 1800000 && samples.length === 20);
  for (const [index, sample] of samples.entries()) {
    for (const key of ['mounted', 'blocked', 'aborted', 'detached']) assert.equal(sample[key], index + 4, key);
    assert.equal(sample.documents, base.documents);
    assert(Date.parse(sample.utc) > Date.parse(index ? samples[index - 1].utc : base.utc), 'out-of-order samples');
    assert(Number.isSafeInteger(sample.usedSize) && sample.usedSize > 0);
    for (const key of ['roots', 'activeViews', 'late', 'pending', 'timers']) assert.equal(sample[key], 0, key);
    assert.equal(sample.intervals, base.intervals);
    assert(sample.jsEventListeners <= base.jsEventListeners);
    assert.equal(sample.documentsLoaded, 1);
  }
  assert(Date.parse(samples.at(-1).utc) - Date.parse(base.utc) >= 1800000, 'short sampling window');
  const median = rows => rows.map(s => s.usedSize).sort((a, b) => a - b)[2];
  const first = median(samples.slice(0, 5));
  const last = median(samples.slice(-5));
  assert(last * 10 <= first * 11, 'heap growth over 10%');
  const growth = (last - first) / first;
  assert(Math.abs(result.growth - growth) < 1e-9, 'incorrect heap growth');
  return growth;
}

// Check the recorded outcomes as well as bytes when their private files are available.
export function verifyReceipt(input, name, data) {
  if ('reportSha256' in data) {
    const product = name === 'platform-recovery' ? 'platform' : 'runtime';
    assert.equal(data.reportSha256, input.artifacts[product], 'wrong product for ' + name);
  }
  if ('baseSha' in data) assert.equal(data.baseSha, input.baseline);
  if ('exitCode' in data) assert.equal(data.exitCode, 0, name);
  if (name === 'rebuild') assert.deepEqual(data, input.artifacts);
  if (name === 'lifetime') assert.deepEqual(data, input.lifetime);
  if (name === 'browser') {
    for (const [key, count] of Object.entries({ ops: 110, console: 123 })) {
      const { stats, cases } = data[key];
      assert.equal(cases.length, count);
      assert.equal(stats.expected, count);
      for (const metric of ['skipped', 'unexpected', 'flaky']) assert.equal(stats[metric], 0);
      assert(cases.every(c => c.result === 'passed'));
    }
  }
  if (name === 'unit') {
    const packages = Object.values(data);
    assert.equal(packages.length, 7);
    assert.equal(packages.reduce((n, row) => n + row.passed, 0), 1136);
  }
  if (name.endsWith('-perf')) {
    assert.equal(data.mode, 'initial');
    assert.equal(data.passed, true);
    assert.deepEqual(data.failedGates, []);
    assert.equal(data.config.warmups, 3);
    assert.equal(data.config.rounds, 20);
    assert.deepEqual(Object.keys(data.metrics), ['a']);
    assert(Object.keys(data.metrics.a).length && Object.values(data.metrics.a).every(metric => metric.n === 20));
  }
  if (['node', 'worker', 'plugin-ui', 'plugin-lifecycle'].includes(name) || name.endsWith('-recovery')) {
    const last = data.events.at(-1);
    assert.equal(last.event, name === 'plugin-lifecycle' ? 'DEV_ONLY-passed' : 'passed');
    const event = id => data.events.find(e => e.event === id);
    if (name === 'node') assert.equal(event('node-lifecycle').revokedHeartbeat, 403);
    if (name === 'worker') {
      assert.equal(event('worker-success').duplicateRejected, true);
      assert.equal(event('worker-cancelled').error, 'STALE_FENCE');
      assert.equal(event('worker-timeout').error, 'JOB_DEADLINE_EXCEEDED');
      assert.equal(event('worker-recovered').status, 'SUCCEEDED');
      assert.equal(event('catalog-reinstalled').preservedRecords, 4);
    }
    if (name === 'plugin-ui') assert.equal(event('plugin-ui-images').maxOverflow, 0);
    if (name === 'plugin-lifecycle') assert.equal(event('upgrade-rejected').packagesUnchanged, true);
    if (name.endsWith('-recovery')) {
      assert.equal(event('baseline-rejected').served, false);
      const restored = data.events.find(e => e.event === 'baseline-phase' && e.phase === 'restore');
      assert.equal(restored.replayedWrites, 0);
      assert.equal(restored.sameDatabase, true);
    }
  }
}

// The private receipt files are optional in a checkout. An evidence audit
// verifies their contents too, including every image in the visual matrix.
export function verifyEvidence(input, directory) {
  const read = (file, expected) => {
    assert(lstatSync(file).isFile(), 'expected regular file');
    const data = readFileSync(file);
    assert.equal(sha(data), expected, 'digest mismatch ' + file);
    return data;
  };
  assert(lstatSync(directory).isDirectory());
  for (const [name, run] of Object.entries(input.runs)) {
    assert(/^[a-z][a-z0-9-]*$/.test(name), 'unsafe evidence name');
    const data = JSON.parse(read(join(directory, name + '.json'), run.sha256));
    verifyReceipt(input, name, data);
    if (name === 'visual') {
      const images = join(dirname(directory), 'shots');
      assert(lstatSync(images).isDirectory());
      const names = new Set();
      for (const view of ['access', 'overview', 'fleet', 'editor', 'hello-ops', 'data-integration', 'data-catalog']) {
        for (const width of [390, 1024, 1440]) for (const theme of ['light', 'dark']) for (const lang of ['en', 'zh-CN']) {
          names.add([view, width, theme, lang].join('-') + '.png');
        }
      }
      assert.deepEqual(new Set(Object.keys(data.images)), names);
      for (const filename of names) read(join(images, filename), data.images[filename]);
    }
  }
  return Object.keys(input.runs).length;
}

export function verifyInitial(input, inventory, digest) {
  assert.equal(input.scope, 'development');
  assert.equal(input.baseline, baseline);
  assert.equal(input.productSha256, digest, 'rebuild and review the changed product');
  assert(isDigest(digest));
  assert.equal(input.artifacts.baseSha, baseline);
  assert.equal(input.artifacts.exactMatch, true);
  for (const key of ['runtime', 'platform', 'frozenLock']) assert(isDigest(input.artifacts[key]), 'invalid ' + key);
  assert.notEqual(input.artifacts.runtime, input.artifacts.platform);
  assert.deepEqual(Object.keys(input.artifacts.entries).sort(), ['data-catalog', 'data-integration', 'hello-ops']);
  assert(Object.values(input.artifacts.entries).every(isDigest));
  assert.equal(input.reviews.length, 65);
  const runs = new Set();
  for (const [name, row] of Object.entries(input.runs)) {
    assert(row.status === 'passed' && isDigest(row.sha256) && row.observed?.trim(), 'invalid run ' + name);
    assert(Number.isFinite(Date.parse(row.at)) && row.at.endsWith('Z'), 'missing UTC timestamp ' + name);
    runs.add(name);
  }
  for (const key of ['unit', 'browser', 'session', 'bookmarks', 'actions', 'cluster', 'incidents', 'handover',
    'studio', 'submit', 'cancel', 'plugins', 'plugin-ui', 'plugin-lifecycle', 'node', 'worker',
    'console', 'workspace', 'visual', 'rebuild', 'runtime-recovery', 'platform-recovery',
    'console-perf', 'ops-perf', 'history-perf', 'lifetime']) {
    assert(runs.has(key), 'missing required execution ' + key);
  }
  const { result, base, samples } = input.lifetime;
  const growth = verifySoak(result, base, samples);
  return { baseline, scope: input.scope, reviewed: verifyReviews(inventory, input.reviews, runs),
    executions: runs.size, heapGrowth: growth };
}

if (process.argv[1] && resolve(process.argv[1]) === here) {
  try {
    const [, , option, directory] = process.argv;
    assert(process.argv.length === 2 || (process.argv.length === 4 && option === '--evidence-dir' && directory),
      'usage: check-zeus-development.mjs [--evidence-dir /path/to/runs]');
    const inventory = JSON.parse(bytes('docs/design/ops-web-zeus/migration-inventory.json'));
    assert.equal(inventory.initialDevelopmentBaseline, baseline);
    assert.equal(inventory.developmentReview, 'docs/design/ops-web-zeus/initial-acceptance.json');
    const input = JSON.parse(bytes(inventory.developmentReview));
    assert.equal(input.artifacts.frozenLock, sha(bytes('pnpm-lock.yaml')), 'lockfile changed');
    const report = verifyInitial(input, inspect(), productDigest());
    if (directory) report.verifiedReceipts = verifyEvidence(input, resolve(directory));
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error('Development review incomplete: ' + error.message);
    process.exitCode = 1;
  }
}
