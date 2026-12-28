import test from 'node:test';
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { liveTargets, externalDirectory } from '../ui/support/zeus-targets.mjs';

const env = {
  OPSWEAVE_URL: 'http://127.0.0.1:18181/',
  OPSWEAVE_BENCH_B_URL: 'http://[::1]:18182',
};

test('session only, fallback A and explicit A/B origins are normalized', () => {
  assert.deepEqual(liveTargets({ OPSWEAVE_URL: env.OPSWEAVE_URL }), { main: 'http://127.0.0.1:18181' });
  assert.deepEqual(liveTargets(env), {
    main: 'http://127.0.0.1:18181', a: 'http://127.0.0.1:18181', b: env.OPSWEAVE_BENCH_B_URL,
  });
  const a = 'https://left.invalid', b = 'https://right.invalid';
  const pair = { ...env, OPSWEAVE_BENCH_A_URL: a, OPSWEAVE_BENCH_B_URL: b };
  assert.throws(() => liveTargets({ ...pair, OPSWEAVE_AUTHORIZED_ORIGINS: a }), /B_URL/);
  assert.throws(() => liveTargets({ ...pair, OPSWEAVE_AUTHORIZED_ORIGINS: b }), /A_URL/);
  assert.deepEqual(liveTargets({ ...pair, OPSWEAVE_AUTHORIZED_ORIGINS: a + ', ' + b + '/' }),
    { main: 'http://127.0.0.1:18181', a, b });
});

test('all three destinations reject unlisted and malformed origins without disclosing input', () => {
  for (const name of ['OPSWEAVE_URL', 'OPSWEAVE_BENCH_A_URL', 'OPSWEAVE_BENCH_B_URL']) {
    for (const value of ['', 'http://deny.invalid', 'https://deny.invalid', 'https://secret@deny.invalid',
      'https://deny.invalid/secret', 'https://deny.invalid?secret', 'https://deny.invalid#secret']) {
      assert.throws(() => liveTargets({ ...env, [name]: value }), err =>
        err.message.includes(name) && !/secret|deny\.invalid/.test(err.message));
    }
  }
});

test('a malformed allowlist cannot grant access, and A cannot equal B', () => {
  assert.throws(() => liveTargets({ ...env, OPSWEAVE_BENCH_B_URL: 'https://test.invalid',
    OPSWEAVE_AUTHORIZED_ORIGINS: 'https://test.invalid/private' }), /AUTHORIZED_ORIGINS/);
  assert.throws(() => liveTargets({ ...env, OPSWEAVE_BENCH_B_URL: 'http://127.0.0.1:18181' }), /distinct/);
  assert.throws(() => liveTargets({ OPSWEAVE_URL: env.OPSWEAVE_URL, OPSWEAVE_BENCH_A_URL: env.OPSWEAVE_URL }), /B_URL/);
});

test('Playwright output must be an existing external directory, never an ancestor', () => {
  const root = resolve('.');
  for (const path of ['.', root, resolve('tests'), resolve('..'), resolve('/'), resolve('package.json')]) {
    assert.throws(() => externalDirectory(root, path), /outside/);
  }
  assert.equal(externalDirectory(resolve('tests/ui'), resolve('tests/ci')), realpathSync('tests/ci'));
});
