// Called only by zeus-baseline-runtime.py. No API replacement or persisted browser credentials.
const assert = require('node:assert/strict');
const { readFileSync, writeSync } = require('node:fs');
const { chromium, expect } = require('@playwright/test');

const { origin, auth, mode, id, expected, pipeline, workspace, channel } = JSON.parse(readFileSync(0, 'utf8'));
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
let stage = 'login';
const writes = [];

async function nodes(page, button) {
  stage = 'node-list';
  await page.goto(origin + '/admin/nodes');
  if (mode === 'join') {
    await expect(page.locator('[data-empty-state=none]').first()).toBeVisible();
    stage = 'issue';
    await button('nodes-join').click();
    await button('node-confirm').click();
    const value = page.getByTestId('node-issued-value');
    await expect(value).toHaveValue('');
    await button('node-token-toggle').click();
    await expect(value).toHaveValue(/^ow_enroll_/);
    // Only the Node launcher receives the one-use value, on a separate pipe.
    assert.ok(Number.isInteger(channel) && channel > 2);
    writeSync(channel, await value.inputValue());
    await page.keyboard.press('Escape');
    await expect(value).toHaveCount(0);
    assert.deepEqual(writes, [['POST', '/api/v1/nodes/enrollment-tokens', 200]]);
    return;
  }
  stage = 'node-summary';
  await expect(page.getByTestId('nodes-summary')).toBeVisible();
  if (mode === 'operator') {
    stage = 'operator-enrollment';
    await expect(button('nodes-join')).toBeDisabled();
  }
  stage = 'node-detail';
  await page.goto(origin + '/admin/nodes/' + id);
  stage = 'node-instances';
  await expect(page.getByTestId('node-instances')).toBeVisible();
  stage = 'node-state';
  await expect(page.locator('[data-status="' + expected + '"]').first()).toBeVisible();
  if (mode === 'operator') {
    stage = 'operator-revocation';
    await expect(page.getByTestId('node-revoke')).toHaveCount(0);
  }
  if (mode === 'revoke') {
    stage = 'revoke';
    await button('node-revoke').click();
    await button('node-confirm').click();
    await expect(page.getByTestId('node-write-result')).toHaveAttribute('data-result', 'nodeDetail.revoked.title');
    assert.deepEqual(writes, [['DELETE', '/api/v1/nodes/' + id, 200]]);
  } else {
    assert.deepEqual(writes, []);
  }
}

async function jobs(page, button) {
  const base = '/api/v1/jobs';
  const status = state => page.locator('.job-stats [data-status="' + state + '"]');
  if (mode === 'submit') {
    stage = 'run-form';
    await page.goto(origin + '/admin/pipelines/' + pipeline + '/run');
    await expect(page.getByTestId('job-revision')).toHaveValue('1');
    await expect(page.getByTestId('job-workspace')).toHaveValue(workspace);
    await expect(page.getByTestId('job-input')).toHaveValue('{}');
    await expect(button('job-submit')).toBeEnabled();
    const created = page.waitForResponse(r => r.url() === origin + base && r.request().method() === 'POST');
    await button('job-submit').click();
    stage = 'queued';
    const body = await (await created).json();
    assert.equal(body.status, 'QUEUED');
    assert.equal(body.pipelineId, pipeline);
    assert.equal(body.pipelineRevision, 1);
    await expect(page).toHaveURL(origin + '/admin/jobs/' + body.jobId);
    await expect(status('QUEUED')).toBeVisible();
    assert.deepEqual(writes, [['POST', base, 201]]);
    return body.jobId;
  }
  stage = 'job-detail';
  await page.goto(origin + '/admin/jobs/' + id);
  await expect(page.getByTestId('job-detail-page')).toBeVisible();
  await expect(page.getByTestId('job-short-id')).toHaveAttribute('title', id);
  await expect(status(expected)).toBeVisible();
  const terminal = mode === 'cancel' ? 'CANCELLED' : expected;
  if (mode === 'cancel') {
    stage = 'cancel-running';
    await button('job-cancel').click();
    const dialog = page.getByTestId('confirm-dialog');
    await expect(dialog.locator('code')).toHaveText(id);
    await dialog.locator('button[data-confirm-submit]').click();
    await expect(status(terminal)).toBeVisible();
    await expect(dialog).toHaveCount(0);
  }
  stage = 'result';
  await expect(page.getByTestId('job-cancel')).toHaveCount(0);
  const result = page.getByTestId('job-result');
  await expect(result.locator('[data-status="' + terminal + '"]')).toBeVisible();
  if (terminal === 'SUCCEEDED') {
    await expect(result.locator('pre')).toContainText('accepted');
    assert.deepEqual(JSON.parse(await result.locator('pre').innerText()), { accepted: 2, batches: 1 });
  } else {
    await expect(result.locator('pre')).toHaveText('{}');
  }
  assert.deepEqual(writes, mode === 'cancel' ? [['POST', base + '/' + id + '/cancel', 200]] : []);
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(16000);
    const failures = [];
    page.on('pageerror', () => failures.push('page-error'));
    await page.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      failures.push('other-origin');
      return route.abort();
    });
    page.on('response', response => {
      const path = new URL(response.url()).pathname;
      const method = response.request().method();
      if (/^\/api\/v1\/(jobs|nodes)(\/|$)/.test(path) && method !== 'GET') {
        writes.push([method, path, response.status()]);
      }
    });
    const button = key => page.getByTestId(key).locator('button');
    await page.goto(origin + '/admin/overview');
    await page.getByTestId('login-email').fill(auth.email);
    await page.getByTestId('login-password').fill(auth.password);
    await button('login-submit').click();
    stage = 'overview';
    await expect(page.getByTestId('overview-observed')).toBeVisible({ timeout: 16000 });
    const job = await (pipeline ? jobs : nodes)(page, button);
    stage = 'browser-errors';
    assert.deepEqual(failures, []);
    return { ok: true, job, browser: browser.version(), writes: writes.map(([method, , code]) => [method, code]) };
  } finally {
    await browser.close();
  }
}

main().then(result => console.log(JSON.stringify(result))).catch(error => {
  // A browser error may contain page content. Emit only a fixed category.
  const reason = error?.name === 'TimeoutError' ? 'timeout'
    : error?.matcherResult ? 'assertion' : 'browser';
  console.log(JSON.stringify({ ok: false, stage, reason }));
  process.exitCode = 1;
});
