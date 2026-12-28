import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { dirname, basename } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { verifyReviews, verifySoak, verifyEvidence, verifyInitial, verifyReceipt } from './check-zeus-development.mjs';
import { complete } from './check-zeus-routes.mjs';

const portal = { total: 1, remaining: [], declared: ['/'], implemented: ['/'], tested: ['/'], accepted: [] };
const results = Object.fromEntries(['ops', 'console', 'legacy', 'plugins'].map(area => [area, structuredClone(portal)]));
const rows = Object.keys(results).map(area => ({
  area, path: '/', checks: ['browser', 'bookmarks', 'plugin-ui'], observed: 'Opened a deep link and verified the returned identity.',
}));
const runs = new Set(['browser', 'bookmarks', 'plugin-ui']);

test('reviewing even all development outcomes grants no release approvals', () => {
  assert.deepEqual(verifyReviews(results, rows, runs), { ops: 1, console: 1, legacy: 1, plugins: 1 });
  assert.equal(complete(results), false);
});

test('a declared route cannot stand in for a tested and reviewed route', () => {
  for (const invalid of [[], rows.slice(1), rows.concat(rows[0])]) {
    assert.throws(() => verifyReviews(results, invalid, runs));
  }
  const missing = structuredClone(results);
  missing.ops.tested = [];
  assert.throws(() => verifyReviews(missing, rows, runs));
  for (const change of [{ checks: [] }, { checks: ['missing'] }, { path: '/wrong' }, { observed: '' }]) {
    assert.throws(() => verifyReviews(results, [{ ...rows[0], ...change }, ...rows.slice(1)], runs));
  }
  for (const area of ['plugins', 'legacy']) {
    const fake = rows.map(r => r.area === area ? { ...r, checks: ['browser'] } : r);
    assert.throws(() => verifyReviews(results, fake, runs));
  }
});

test('short runs, lost samples, active resources and more than ten percent heap growth are refused', () => {
  const result = { switches: 100, extensions: 20, elapsed: 1800000, full: true, growth: 0.098 };
  const sample = { usedSize: 1000, pending: 0, timers: 0, roots: 0, activeViews: 0,
    utc: new Date(0).toISOString(), documents: 2, intervals: 1, jsEventListeners: 37, late: 0, documentsLoaded: 1 };
  const samples = Array.from({ length: 20 }, (_, i) => ({ ...sample,
    utc: new Date((i + 1) * 90000).toISOString(), mounted: i + 4, blocked: i + 4, aborted: i + 4, detached: i + 4,
    usedSize: i < 15 ? 1000 : 1098 }));
  assert.equal(verifySoak(result, sample, samples), 0.098);
  for (const change of [{ full: false }, { growth: 0 }, { elapsed: 1700000 }, { switches: 99 }, { extensions: 19 }]) {
    assert.throws(() => verifySoak({ ...result, ...change }, sample, samples));
  }
  assert.throws(() => verifySoak(result, sample, samples.slice(1)));
  for (const change of [{ pending: 1 }, { timers: 1 }, { roots: 1 }, { late: 1 }, { intervals: 2 },
    { jsEventListeners: 40 }, { detached: 18 }, { documents: 3 }, { utc: sample.utc }, { activeViews: 1 }, { documentsLoaded: 2 }, { usedSize: 1101 }]) {
    const broken = samples.map((row, i) => i >= 15 ? { ...row, ...change } : row);
    assert.throws(() => verifySoak(result, sample, broken));
  }
});

test('receipt checks bind a file to its digest and prevent path traversal', () => {
  const path = fileURLToPath(new URL('../../package.json', import.meta.url));
  const name = basename(path, '.json');
  const sha256 = createHash('sha256').update(readFileSync(path)).digest('hex');
  const check = runs => verifyEvidence({ runs }, dirname(path));
  assert.equal(check({ [name]: { sha256 } }), 1);
  assert.throws(() => check({ [name]: { sha256: '0'.repeat(64) } }), /digest mismatch/);
  assert.throws(() => check({ '../package': { sha256 } }), /unsafe/);
  assert.throws(() => check({ missing: { sha256 } }), /ENOENT/);
});

test('the initial record is complete and fails closed on drift or lost evidence', () => {
  const file = new URL('../../docs/design/ops-web-zeus/initial-acceptance.json', import.meta.url);
  const input = JSON.parse(readFileSync(file));
  const data = Object.fromEntries(Object.keys(results).map(area => {
    const paths = input.reviews.filter(r => r.area === area).map(r => r.path);
    return [area, { ...portal, declared: paths, implemented: paths, tested: paths, total: paths.length }];
  }));
  const check = () => verifyInitial(input, data, input.productSha256);
  assert.deepEqual(check().reviewed, { ops: 17, console: 26, legacy: 19, plugins: 3 });
  assert.throws(() => verifyInitial(input, data, 'changed'), /changed product/);
  input.runs.node.status = 'pending';
  assert.throws(check, /invalid run/);
  delete input.runs.node;
  assert.throws(check, /missing required/);
});

test('a receipt cannot claim the wrong build, failed benchmark or replayed write', () => {
  const input = { artifacts: { runtime: 'full', platform: 'slim' } };
  const sample = { reportSha256: 'full', mode: 'initial', passed: true, failedGates: [],
    config: { warmups: 3, rounds: 20 }, metrics: { a: { coldStartMs: { n: 20 } } } };
  verifyReceipt(input, 'ops-perf', sample);
  for (const change of [{ reportSha256: 'slim' }, { passed: false }, { failedGates: ['polls'] },
    { metrics: { a: {} } }, { metrics: { a: { coldStartMs: { n: 19 } } } }]) {
    assert.throws(() => verifyReceipt(input, 'ops-perf', { ...sample, ...change }));
  }
  const restored = { event: 'baseline-phase', phase: 'restore', sameDatabase: true, replayedWrites: 0 };
  const result = { events: [{ event: 'baseline-rejected', served: false }, restored, { event: 'passed' }] };
  verifyReceipt(input, 'runtime-recovery', result);
  restored.replayedWrites++;
  assert.throws(() => verifyReceipt(input, 'runtime-recovery', result));
});
