import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inspect } from './check-zeus-routes.mjs';
import { verifyAcceptance, verifyCycle, verifyIsolation } from './check-zeus-p012.mjs';

const read = name => JSON.parse(readFileSync(new URL('../../docs/design/ops-web-zeus/' + name + '.json', import.meta.url)));
const initial = read('initial-acceptance');
const input = read('p012-acceptance');
const inventory = inspect();
const check = row => verifyAcceptance(row, inventory, initial, input.productSha256, input.runtimeSourceSha256);

test('the P0–P2 review belongs to the same 65 development items', () => {
  assert.deepEqual(check(input).reviewed, { ops: 17, console: 26, legacy: 19, plugins: 3 });
});

function dropCheck(id) {
  return copy => {
    const row = copy.reviews.find(item => item.checks.includes(id));
    row.checks.splice(row.checks.indexOf(id), 1);
  };
}

for (const [reason, change] of Object.entries({
  'review replaces its own reference': x => { x.previous = x.artifacts.runtime; },
  'old product': x => { x.productSha256 = initial.productSha256; },
  'different runtime code': x => { x.runtimeSourceSha256 = '0'.repeat(64); },
  'missing lifecycle': x => { delete x.runs['plugin-lifecycle']; },
  'missing node check': dropCheck('single-node'),
  'missing service receipt': dropCheck('single-service'),
  'short soak': x => { x.lifetime.samples.pop(); },
  'failed test': x => { x.runs['single-node'].status = 'failed'; },
  'release claim': x => { x.scope = 'release'; },
})) {
  test('rejects ' + reason, () => {
    const copy = structuredClone(input);
    change(copy);
    assert.throws(() => check(copy));
  });
}

test('an unknown probe cannot confirm recovery, and service cleanup is mandatory', () => {
  const { settled, ui, hits } = input.service;
  verifyCycle(input.service);
  assert.throws(() => verifyCycle({ settled, ui: ui.map(r => ({ ...r, alert: null })), hits, clean: true }));
  assert.throws(() => verifyCycle({ ...input.service, clean: false }));
  assert.throws(() => verifyCycle({ ...input.service, hits: { ...hits, normal: 2 } }));
  assert.throws(() => verifyCycle({ ...input.service, settled: settled.slice(1) }));
});

test('isolation must be explicitly measured for every plugin', () => {
  const pin = 'sha256:' + 'a'.repeat(64);
  const row = { name: 'example', base: pin, source: pin, readOnly: true, nonRoot: true,
    noNewPrivileges: true, internal: true, published: 0, hostMounts: 0, cpuMillis: 400, pids: 80, memoryMiB: 128 };
  verifyIsolation([row], ['example']);
  assert.throws(() => verifyIsolation([row], ['example', 'missing']));
  for (const change of [{ published: undefined }, { hostMounts: null }, { published: 1 },
    { readOnly: 'false' }, { nonRoot: false }, { pids: 0 }, { source: 'tag' }]) {
    assert.throws(() => verifyIsolation([{ ...row, ...change }], ['example']));
  }
});
