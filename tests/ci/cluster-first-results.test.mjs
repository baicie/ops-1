import assert from 'node:assert/strict';
import test from 'node:test';
import { matchFrame, registration } from '../ui/support/cluster-first-results.mjs';

const now = Date.parse('2026-12-26T12:00:00.000Z');
const ago = ms => new Date(now - ms).toISOString();
const id = n => '00000000-0000-4000-8000-00000000000' + n;
const draft = { clusterId: id(1), targetIds: [id(2), id(3), id(4)], startedAt: ago(900000) };
const receipt = { clusterId: id(1), workspaceId: id(0), result: 'CREATED', revision: 1 };
const register = (a = draft, b = receipt) => registration(a, b, id(0), id(1), now);
const run = register();

function sample() {
  const targets = draft.targetIds.map((targetId, i) => {
    const httpStatus = [503, 204, 200][i];
    const reason = i === 0 ? 'HTTP_STATUS' : 'HTTP_OK';
    const lastAttempt = { httpStatus, reason, bindingGeneration: 1, collectorName: 'private-alias',
      occurredAt: ago(5100), observedAt: ago(5000) };
    return { targetId, reason, state: i === 0 ? 'UNHEALTHY' : 'HEALTHY', lastAttempt,
      lastHttp: { ...lastAttempt }, collectorName: lastAttempt.collectorName, bindingGeneration: 1 };
  });
  const rows = targets.map(t => ({ id: t.targetId, time: t.lastAttempt.occurredAt,
    http: String(t.lastAttempt.httpStatus), collector: t.collectorName,
    indicator: t.state === 'HEALTHY' ? 'ready' : 'error' }));
  const detail = { cluster: { clusterId: id(1), state: 'UNHEALTHY', revision: 1 },
    workspaceId: id(0), asOf: ago(100), targets };
  return { rows, detail };
}

test('requires an original three-ID template and creation in this workspace', () => {
  assert.ok(run);
  for (const patch of [{ startedAt: ago(-1) }, { startedAt: ago(900001) }, { startedAt: null },
    { targetIds: [id(2), id(3), id(3)] }, { targetIds: [] }, { clusterId: id(6) }]) {
    assert.equal(register({ ...draft, ...patch }), null);
  }
  for (const patch of [{ result: 'UNCHANGED' }, { result: undefined }, { workspaceId: id(9) },
    { revision: 2 }, { clusterId: id(5) }]) assert.equal(register(draft, { ...receipt, ...patch }), null);
});

test('matches one frame by ID, accepts 503 and the exact deadline, exports no identity', () => {
  const { detail, rows } = sample();
  const evidence = matchFrame(run, detail, rows.reverse(), now);
  assert.equal(evidence.elapsedMs, 900000);
  assert.deepEqual(evidence.samples.map(s => s.httpStatus), [503, 204, 200]);
  for (const value of ['private-alias', ...draft.targetIds, id(0), id(1)]) {
    assert.ok(!JSON.stringify(evidence).includes(value));
  }
  assert.equal(matchFrame(run, detail, rows, now + 1), null);
});

test('missing, hidden, duplicate, cross-workspace and mismatched rows cannot stop the clock', () => {
  const { rows, detail } = sample();
  for (const changed of [[], rows.slice(1), [null, ...rows.slice(1)], [rows[1], ...rows.slice(1)]]) {
    assert.equal(matchFrame(run, detail, changed, now), null);
  }
  for (const patch of [{ id: id(9) }, { time: ago(500) }, { http: '' }, { http: '200' },
    { collector: 'different' }, { indicator: 'ready' }]) {
    assert.equal(matchFrame(run, detail, [{ ...rows[0], ...patch }, ...rows.slice(1)], now), null);
  }
  assert.equal(matchFrame(run, { ...detail, workspaceId: id(7) }, rows, now), null);
  detail.cluster.revision = 2;
  assert.equal(matchFrame(run, detail, rows, now), null);
});

test('old HTTP history is never current after timeout, rebinding or collector loss', () => {
  for (const patch of [{ lastAttempt: null }, { state: 'UNKNOWN' }, { reason: 'TIMEOUT' },
    { bindingGeneration: 2 }, { state: 'NO_DATA' }, { reason: 'COLLECTOR_UNAVAILABLE' }]) {
    const { rows, detail } = sample();
    Object.assign(detail.targets[0], patch);
    assert.equal(matchFrame(run, detail, rows, now), null);
  }
});

test('rejects stale, pre-registration and future samples even when the display agrees', () => {
  for (const [observed, occurred] of [[90000, 90100], [5000, 900001], [0, 500], [5000, 2500]]) {
    const { rows, detail } = sample();
    detail.targets[0].lastAttempt.observedAt = ago(observed);
    detail.targets[0].lastAttempt.occurredAt = rows[0].time = ago(occurred);
    assert.equal(matchFrame(run, detail, rows, now), null);
  }
});
