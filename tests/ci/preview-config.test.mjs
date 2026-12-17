import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const helper = 'tests/ui/support/preview.mjs';
const env = {
  OPSWEAVE_URL: 'https://preview.example.invalid',
  OPSWEAVE_ADMIN_EMAIL: 'review@example.invalid',
  OPSWEAVE_ADMIN_PASSWORD: 'test-only-sentinel',
};
function preflight(values) {
  return spawnSync(process.execPath, [helper], { env: values, encoding: 'utf8' });
}

test('deploy, verification and seeded jobs preflight secrets before any login', () => {
  const yaml = readFileSync('.github/workflows/staging-preview.yml', 'utf8');
  for (const job of ['deploy', 'smoke', 'seeded_studio', 'seeded_visual_layout', 'seeded_visual']) {
    const block = yaml.split('\n  ' + job + ':\n')[1].split(/\n  \w+:\n/)[0];
    assert.ok(block.includes('run: node ' + helper), job);
    for (const key of ['STAGING_BASE_URL', 'STAGING_ADMIN_EMAIL', 'STAGING_ADMIN_PASSWORD']) {
      assert.ok(block.includes('secrets.' + key), job + ' must bind ' + key);
    }
  }
  assert.equal((yaml.match(/url: \$\{\{ vars\.OPSWEAVE_PREVIEW_URL \}\}/g) || []).length, 7);
  assert.ok(yaml.includes('PREVIEW_URL: ${{ vars.OPSWEAVE_PREVIEW_URL }}'));
  assert.ok(!/OPSWEAVE_ADMIN_(EMAIL|PASSWORD):-|PREVIEW_URL: .*secrets\./.test(yaml));
});

test('missing, empty and partial credentials fail without disclosing other values', () => {
  for (const key of Object.keys(env)) {
    const result = preflight({ ...env, [key]: '  ' });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(key));
    for (const value of Object.values(env)) assert.ok(!(result.stderr + result.stdout).includes(value));
  }
  assert.equal(preflight({}).status, 1);
  assert.equal(preflight(env).status, 0);
});

test('only HTTPS origins and HTTP loopback are accepted, rejected input is never echoed', async () => {
  const { previewOrigin } = await import('../ui/support/preview.mjs');
  for (const value of ['http://localhost:5174', 'http://127.0.0.1', 'http://[::1]:8080', env.OPSWEAVE_URL]) {
    assert.equal(previewOrigin('B1_STAGING', value + '/'), value);
  }
  for (const value of ['invalid', 'http://localhost.example.invalid', 'http://preview.invalid',
    'https://name:sentinel@preview.invalid', 'https://preview.invalid/login', 'https://preview.invalid?secret',
    'https://preview.invalid#fragment', 'ftp://localhost', 'https://preview.invalid/../']) {
    assert.throws(() => previewOrigin('OPSWEAVE_PROXY_TARGET', value),
      error => error.message.includes('OPSWEAVE_PROXY_TARGET') && !error.message.includes(value));
  }
});

test('visual reviews keep credentials out of redirected pages and propagate navigation failure', async () => {
  const { reviewLogin } = await import('../ui/support/preview.mjs');
  const page = { goto: async () => {}, url: () => 'https://other.invalid/login' };
  await assert.rejects(reviewLogin(page, env.OPSWEAVE_URL, env), /origin/);
  for (const code of ['TIMEOUT', 'OFFLINE']) {
    page.goto = async () => { throw new Error(code); };
    await assert.rejects(reviewLogin(page, env.OPSWEAVE_URL, env), { message: code });
  }
  await assert.rejects(reviewLogin(page, env.OPSWEAVE_URL, env, 'B1_LOCAL'), /B1_LOCAL_EMAIL/);
});

test('preview reports omit connection details and the seed keeps secrets out of arguments', () => {
  const yaml = readFileSync('.github/workflows/staging-preview.yml', 'utf8');
  assert.ok(!yaml.includes('"%{remote_ip}"'));
  assert.ok(!/"base_url": (?:base|os\.)|"url": (?:url|base)|asset\["url"\] = base/.test(yaml));
  assert.ok(!yaml.includes('--password "$OPSWEAVE_ADMIN_PASSWORD"'));
  assert.ok(yaml.includes('OPSWEAVE_LOGIN_PASSWORD="$OPSWEAVE_ADMIN_PASSWORD"'));
});

test('always-run diagnostics cannot use a rejected preview origin', () => {
  const yaml = readFileSync('.github/workflows/staging-preview.yml', 'utf8');
  for (const name of ['Collect host status', 'Collect deployment capacity', 'Measure the runner-side network path']) {
    const step = yaml.split('- name: ' + name + '\n')[1].split('\n      - name:')[0];
    assert.ok(step.includes("if: always() && steps.preview_config.outcome == 'success'"), name);
  }
  assert.equal((yaml.match(/preview_config: \$\{\{ steps\.preview_config\.outcome \}\}/g) || []).length, 2);
  const record = yaml.split('DEPLOY_BASE_URL: ')[1].split('\n')[0];
  assert.ok(record.includes("needs.deploy.outputs.preview_config == 'success'"));
  assert.ok(record.includes("needs.smoke.outputs.preview_config == 'success'"));
});
