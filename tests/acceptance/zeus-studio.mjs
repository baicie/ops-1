// Only the private zeus-local.py installation supplies this ephemeral account.
// Interception allows only the expected traffic, never an API substitute.
import { adminMenu } from '../ui/support/admin-menu.mjs';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { externalDirectory } from '../ui/support/zeus-targets.mjs';

const id = 'host-metrics-pipeline';
const pipelines = '/api/v1/pipelines';
const path = pipelines + '/' + id;
const drafts = path + '/drafts';
const detail = '/admin/pipelines/' + id;
const editor = detail + '/editor';
const jobs = '/api/v1/jobs';
const sample = [{ id: '1', name: 'alpha' }, { id: '2', name: 'beta' }];
const nodes = ['source', 'parse', 'map', 'filter', 'validate', 'sink'];
const digest = /^sha256:[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sizes = [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, { width: 390, height: 844 }];
let stage = 'input';
let status = 0;

function checkDefinition(value, blockedSource, seconds = 17) {
  assert.equal(value.pipelineId, id);
  assert.deepEqual(value.nodes.map(row => row.nodeId), nodes);
  assert.equal(value.nodes[0].config.endpoint, blockedSource);
  assert.equal(value.nodes[0].config.timeoutSeconds, seconds);
}

async function queuedJob({ page, origin, jobWorkspace, drop, reads, jobReads, control, write, capture }) {
  const matrix = async label => {
    // The ordinary run captures every viewport. Fault runs focus on the interrupted step.
    if (drop) return;
    for (const lang of ['en', 'zh-CN']) for (const theme of ['light', 'dark']) {
      for (const size of sizes) await capture(label, size, theme, lang);
    }
    await page.setViewportSize(sizes[0]);
  };
  const get = async path => {
    const request = await page.waitForRequest(r => r.method() === 'GET' && r.url() === origin + path);
    const res = await request.response();
    assert.ok(res);
    assert.equal(res.status(), 200);
    return res.json();
  };
  stage = 'job-form';
  await page.getByTestId('pipeline-run').click();
  await expect(page).toHaveURL(origin + detail + '/run');
  await expect(page.getByTestId('job-revision')).toHaveValue('2');
  await expect(page.getByTestId('job-workspace')).toHaveValue(jobWorkspace);
  await expect(page.getByTestId('job-input')).toHaveValue('{}');
  await expect(control('job-submit')).toBeEnabled();
  await matrix('form');
  const submitted = await write('job-submit', jobs, body => {
    assert.deepEqual(body, { pipelineId: id, pipelineRevision: 2, workspaceId: jobWorkspace, input: {} });
  }, { expected: 201, loseReply: drop === 'submit' });
  const key = submitted.jobId;
  assert.match(key, uuid);
  assert.equal(submitted.pipelineId, id);
  assert.equal(submitted.pipelineRevision, 2);
  assert.equal(submitted.status, 'QUEUED');
  assert.equal(submitted.attempts, 0);
  const url = jobs + '/' + key;
  const jobPage = '/admin/jobs/' + key;
  if (drop === 'submit') {
    stage = 'unconfirmed';
    await expect(page).toHaveURL(origin + detail + '/run');
    await expect(page.getByTestId('job-error')).toHaveAttribute('data-error', 'jobs.submit.unconfirmed');
    await expect(control('job-submit')).toBeDisabled();
    const recent = page.getByTestId('pipeline-jobs').locator('tr[data-job-id="' + key + '"]');
    await expect(recent.locator('[data-status="QUEUED"]')).toBeVisible();
    assert.equal(jobReads.length, 0);
    await capture('unconfirmed', sizes[2], 'dark', 'zh-CN');
    await recent.locator('a').click();
  }
  stage = 'queued-detail';
  await expect(page).toHaveURL(origin + jobPage);
  await expect(page.getByTestId('job-short-id')).toHaveAttribute('title', key);
  await expect(page.locator('.job-stats [data-status="QUEUED"]')).toBeVisible();
  await expect(page.locator('.timeline li')).toHaveCount(1);
  await expect(control('job-cancel')).toBeEnabled();
  await expect(page.getByTestId('job-result')).toHaveCount(0);
  await matrix('queued');
  stage = 'cancel-dialog';
  const dialog = page.getByTestId('confirm-dialog');
  await control('job-cancel').click();
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('code')).toHaveText(key);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(control('job-cancel')).toBeFocused();
  await control('job-cancel').press('Enter');
  const confirm = dialog.locator('button[data-confirm-submit]');
  await expect(confirm).toBeEnabled();
  assert.ok(jobReads.includes(url) && jobReads.includes(url + '/diagnostics'));
  assert.ok(!jobReads.includes(url + '/result'));
  // Ignore any in-flight QUEUED poll until the browser sends its cancellation.
  const readsAfterCancel = page.waitForRequest(r => r.method() === 'POST' && r.url() === origin + url + '/cancel')
    .then(() => Promise.all([get(url), get(url + '/result')]));
  const [[readback, result], cancelled] = await Promise.all([
    readsAfterCancel,
    write('job-cancel', url + '/cancel', body => assert.deepEqual(body, {}),
      { button: confirm, loseReply: drop === 'cancel' }),
  ]);
  stage = 'terminal';
  assert.equal(cancelled.jobId, key);
  assert.equal(cancelled.status, 'CANCELLED');
  assert.deepEqual(cancelled, readback);
  assert.equal(cancelled.startedAt, null);
  assert.ok(Number.isFinite(Date.parse(cancelled.finishedAt)));
  assert.equal(result.jobId, key);
  assert.equal(result.status, 'CANCELLED');
  assert.deepEqual(result.output, {});
  assert.equal(result.resultDigest, null);
  const terminal = async () => {
    await expect(page.locator('.job-stats [data-status="CANCELLED"]')).toBeVisible();
    await expect(page.locator('.timeline li')).toHaveCount(2);
    await expect(page.getByTestId('job-result').locator('[data-status="CANCELLED"]')).toBeVisible();
    await expect(page.getByTestId('job-result').locator('pre')).toHaveText('{}');
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId('job-cancel')).toHaveCount(0);
  };
  await terminal();
  await matrix('cancelled');
  if (drop === 'cancel') await capture('reconciled', sizes[2], 'dark', 'zh-CN');
  stage = 'job-list';
  const listing = jobs + '?limit=20';
  reads.add(listing);
  reads.add(listing + '&status=QUEUED');
  reads.add(listing + '&status=CANCELLED');
  await page.locator('.job-detail a[href="/admin/jobs"]').click();
  await expect(page).toHaveURL(origin + '/admin/jobs');
  const row = page.locator('tr[data-job-row="' + key + '"]');
  await expect(row).toBeVisible();
  await page.locator('[data-job-filter="ALL"]').press('ArrowRight');
  await expect(page.locator('[data-job-filter="QUEUED"]')).toBeFocused();
  await expect(page.locator('[data-empty-state="filtered"]')).toBeVisible();
  await page.locator('[data-job-filter="QUEUED"]').press('End');
  await expect(page.locator('[data-job-filter="CANCELLED"]')).toHaveAttribute('aria-selected', 'true');
  await expect(row.locator('[data-status="CANCELLED"]')).toBeVisible();
  await page.getByTestId('jobs-pipeline').selectOption(id);
  await page.getByTestId('jobs-search').fill('no-match');
  await expect(row).toHaveCount(0);
  await page.getByTestId('jobs-search').fill(id);
  await expect(row).toBeVisible();
  await matrix('jobs');
  stage = 'job-reopen';
  await row.locator('a[title="' + key + '"]').click();
  await expect(page).toHaveURL(origin + jobPage);
  await terminal();
  assert.ok(jobReads.every(read => [url, url + '/result', url + '/diagnostics'].includes(read)));
}

async function exercise(context, origin, admin, out, blockedSource, jobWorkspace, drop) {
  const checkedDraft = body => checkDefinition(body, blockedSource);
  const records = [];
  const keys = new Set();
  const reads = new Set(['/api/v1/auth/me', '/api/v1/extensions', '/api/v1/overview', path, drafts,
    '/api/v1/jobs?pipelineId=' + id + '&limit=5']);
  let permit;
  let rejected = false;
  let writes = 0;
  const jobReads = [];
  let submitted = false;
  await context.routeWebSocket('**/*', socket => { rejected = true; return socket.close(); });
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const target = url.pathname + url.search;
    if (url.origin === origin) {
      if (request.method() === 'GET') {
        if (submitted && target.startsWith(jobs + '/')) {
          const parts = target.substring(jobs.length + 1).split('/');
          if (uuid.test(parts[0]) && (parts.length === 1 || (parts.length === 2 && ['diagnostics', 'result'].includes(parts[1])))) {
            jobReads.push(target);
            if (jobReads.length <= 60) return route.continue();
          }
        }
        if (reads.has(target) || (target.startsWith(drafts + '/') && uuid.test(target.slice(drafts.length + 1)))
          || url.pathname.startsWith('/admin/') || url.pathname.startsWith('/assets/')
          || ['/login', '/favicon.ico'].includes(url.pathname)) return route.continue();
      } else if (!rejected && permit && target === permit.path && request.method() === permit.method) {
        // Validate the write before forwarding. Never report headers or payloads.
        try {
          assert.ok(request.frame() === permit.frame);
          const headers = request.headers();
          if (target !== '/api/v1/auth/login') {
            assert.ok(headers['x-csrf-token']);
            if (request.method() === 'POST') {
              const key = headers['idempotency-key'];
              assert.ok(key && key.length >= 8 && key.length <= 128 && !keys.has(key));
              keys.add(key);
            }
            if (permit.version) assert.equal(headers['if-match'], String(permit.version));
            permit.inspect(request.postDataJSON());
          }
          if (target === jobs) submitted = true;
          const interrupt = permit.interrupt;
          permit = null;
          writes++;
          if (interrupt) return interrupt(route);
          return route.continue();
        } catch { /* No failed request may reach the Kernel. */ }
      }
    }
    rejected = true;
    return route.abort();
  });
  const page = await context.newPage();
  page.on('pageerror', () => { rejected = true; });
  const control = key => page.getByTestId(key).locator('button');
  const field = page.locator('[data-config-key="timeoutSeconds"]');
  const saved = page.getByTestId('studio-save-state');

  async function write(key, path, inspect, {
    method = 'POST', version, expected = 200, tab = page, button = tab.getByTestId(key).locator('button'), loseReply = false,
  } = {}) {
    stage = key;
    status = 0;
    assert.ok(!rejected && !permit);
    permit = { path, method, version, inspect, frame: tab.mainFrame() };
    if (loseReply) {
      // Only the driver sees the committed response. No redirects, retries or fake data.
      let saved;
      permit.interrupt = async route => {
        try {
          const reply = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 4500 });
          try {
            status = reply.status();
            assert.equal(status, expected);
            saved = await reply.json();
          } finally { await reply.dispose(); }
        } catch { rejected = true; }
        return route.abort('failed');
      };
      const [failed] = await Promise.all([
        tab.waitForEvent('requestfailed', r => r.method() === method && r.url() === origin + path),
        button.click(),
      ]);
      assert.ok(!rejected && !permit && saved && failed.failure());
      assert.equal(await failed.response(), null);
      return saved;
    }
    const [response] = await Promise.all([
      tab.waitForResponse(r => r.url() === origin + path && r.request().method() === method),
      button.click(),
    ]);
    status = response.status();
    assert.equal(status, expected);
    assert.ok(!rejected && !permit);
    if (key !== 'login-submit') return response.json();
  }

  async function capture(label, viewport, theme, lang) {
    stage = label;
    await page.setViewportSize(viewport);
    await adminMenu(page);
    await page.getByTestId('language-switcher').selectOption(lang);
    if (await page.locator('html').getAttribute('data-theme') !== theme) await control('theme-toggle').click();
    await adminMenu(page, false);
    if (label === 'preview') {
      await expect(page.locator('.preview-summary')).toHaveAttribute('data-status', 'COMPLETED');
      await expect(control('studio-publish')).toBeEnabled();
    }
    await snapshot(page, label, viewport, theme, lang);
  }

  async function snapshot(page, label, viewport, theme, lang) {
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.waitForFunction(() => [...document.querySelectorAll('zw-button.ow-zeus-button')]
      .every(el => !el.getClientRects().length || el.querySelector(':scope > button[part="button"]')));
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    });
    if (label === 'jobs') {
      stage = 'job-filter-visibility';
      const tabs = page.getByTestId('jobs-status-filter');
      const buttons = tabs.getByRole('tab');
      await expect(tabs.locator('[aria-selected="true"]')).toHaveAttribute('data-job-filter', 'CANCELLED');
      assert.deepEqual(await buttons.evaluateAll(list => list.map(el => el.dataset.jobFilter)),
        ['ALL', 'QUEUED', 'CLAIMED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'CANCELLED']);
      assert.ok(await tabs.evaluate(list => [...list.querySelectorAll('button')].every(button => {
        const bounds = button.getBoundingClientRect();
        const box = list.getBoundingClientRect();
        return bounds.width > 0 && bounds.height > 0 && bounds.left >= box.left && bounds.right <= box.right
          && bounds.top >= box.top && bounds.bottom <= box.bottom && button.scrollWidth <= button.clientWidth;
      })));
    }
    const metrics = await page.evaluate(() => ({
      width: innerWidth, overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth),
      lang: document.documentElement.lang, theme: document.documentElement.dataset.theme,
    }));
    assert.equal(metrics.width, viewport.width);
    assert.equal(metrics.overflow, 0);
    assert.equal(new URL(page.url()).origin, origin);
    assert.ok(!rejected);
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    const name = 'studio-' + label + '-' + viewport.width + '-' + theme + '-' + lang;
    assert.ok(records.length < 64);
    const png = await page.screenshot({ fullPage: true, animations: 'disabled', mask: [page.getByTestId('signed-in-as')] });
    assert.ok(png.length > 0 && png.length <= 4 * 1024 * 1024);
    writeFileSync(join(out, name + '.png'), png, { flag: 'wx', mode: 0o600 });
    records.push({ name, ...metrics });
  }

  stage = 'login';
  await page.goto(origin + editor, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('login-email')).toBeVisible({ timeout: 20000 });
  assert.equal(new URL(page.url()).origin, origin);
  await page.getByTestId('login-email').fill(admin.email);
  await page.getByTestId('login-password').fill(admin.password);
  await write('login-submit', '/api/v1/auth/login');
  stage = 'open';
  await expect(page.getByTestId('studio-ready')).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId('graph-canvas')).toBeVisible();
  const created = await write('studio-create', drafts, body => assert.deepEqual(body, { baseRevision: 1 }), { expected: 201 });
  assert.match(created.draftId, uuid);
  assert.equal(created.status, 'DRAFT');
  assert.equal(created.version, 1);
  assert.equal(created.pipelineId, id);
  const item = drafts + '/' + created.draftId;
  const draftPath = origin + editor + '?draft=' + created.draftId;
  stage = 'edit';
  await expect(page).toHaveURL(draftPath);
  await page.locator('.z-palette [data-node="source"]').press('Enter');
  await expect(field).toHaveValue('15');
  await field.fill('17');
  await expect(saved).toHaveAttribute('data-dirty', 'true');
  await control('studio-undo').click();
  await expect(field).toHaveValue('15');
  await control('studio-redo').click();
  await expect(field).toHaveValue('17');
  // Both tabs edit v1. Keep the second one dirty until the first PUT commits.
  const rival = jobWorkspace ? null : await context.newPage();
  const draftRead = response => response.url() === origin + item && response.request().method() === 'GET';
  const readDraft = async (response, expected) => {
    assert.equal(response.status(), 200);
    const draft = await response.json();
    assert.equal(draft.draftId, created.draftId);
    assert.equal(draft.pipelineId, id);
    assert.equal(draft.status, 'DRAFT');
    assert.equal(draft.version, expected.version);
    assert.equal(draft.definitionDigest, expected.definitionDigest);
    assert.deepEqual(draft.definition, expected.definition);
  };
  if (rival) {
    stage = 'stale-open';
    rival.on('pageerror', () => { rejected = true; });
    const [first] = await Promise.all([
      rival.waitForResponse(draftRead),
      rival.goto(draftPath + '&node=source', { waitUntil: 'domcontentloaded' }),
    ]);
    await readDraft(first, created);
    const other = rival.locator('[data-config-key="timeoutSeconds"]');
    await expect(other).toHaveValue('15');
    await other.fill('24');
    await expect(rival.getByTestId('studio-save-state')).toHaveAttribute('data-dirty', 'true');
    await page.bringToFront();
    await expect(field).toHaveValue('17');
  }
  const update = await write('studio-save', item, body => checkedDraft(body.definition), { method: 'PUT', version: 1 });
  assert.equal(update.draftId, created.draftId);
  assert.equal(update.version, 2);
  assert.notEqual(update.definitionDigest, created.definitionDigest);
  checkedDraft(update.definition);
  await expect(saved).toHaveAttribute('data-dirty', 'false');
  if (rival) {
    stage = 'stale-submit';
    await rival.bringToFront();
    const other = rival.locator('[data-config-key="timeoutSeconds"]');
    const button = key => rival.getByTestId(key).locator('button');
    await expect(other).toHaveValue('24');
    const [latest, refusal] = await Promise.all([
      rival.waitForResponse(draftRead),
      write('stale-save', item, body => checkDefinition(body.definition, blockedSource, 24), {
        tab: rival, button: button('studio-save'), method: 'PUT', version: 1, expected: 409,
      }),
    ]);
    stage = 'conflict-readback';
    assert.equal(refusal.code, 'DRAFT_VERSION_CONFLICT');
    await readDraft(latest, update);
    const panel = rival.getByTestId('studio-conflict');
    const diff = panel.locator('.diff-node[data-node-id="source"] .diff-field');
    await expect(diff).toHaveCount(1);
    await expect(diff.locator('code')).toContainText('timeoutSeconds');
    await expect(diff.locator('span').first()).toContainText('24');
    await expect(diff.locator('span').last()).toContainText('17');
    await expect(other).toHaveValue('24');
    await expect(other).toBeDisabled();
    for (const key of ['studio-save', 'studio-validate', 'studio-publish']) await expect(button(key)).toBeDisabled();
    await snapshot(rival, 'conflict', sizes[0], 'light', 'en');
    stage = 'conflict-discard';
    const [kind] = await Promise.all([
      rival.waitForEvent('dialog').then(async dialog => { await dialog.accept(); return dialog.type(); }),
      button('studio-discard').click(),
    ]);
    assert.equal(kind, 'confirm');
    await expect(panel).toHaveCount(0);
    await expect(other).toHaveValue('17');
    await expect(rival.getByTestId('studio-save-state')).toHaveAttribute('data-dirty', 'false');
    await rival.close();
    await page.bringToFront();
    await expect(field).toHaveValue('17');
  }
  stage = 'reload';
  await page.goto(draftPath + '&node=source', { waitUntil: 'domcontentloaded' });
  await expect(field).toHaveValue('17', { timeout: 15000 });
  await expect(control('studio-publish')).toBeDisabled();

  const checked = await write('studio-validate', pipelines + '/validate', checkedDraft);
  assert.equal(checked.valid, true);
  assert.deepEqual(checked.canonicalOrder, nodes);
  assert.match(checked.planDigest, digest);
  await expect(control('studio-publish')).toBeEnabled();
  await control('studio-preview').click();
  await page.getByTestId('preview-input').fill(JSON.stringify(sample));
  const preview = await write('preview-run', pipelines + '/preview', body => {
    checkedDraft(body.definition);
    assert.deepEqual(body.sampleInput, sample);
    assert.equal(body.maxRecords, 50);
  });
  assert.equal(preview.status, 'COMPLETED');
  assert.equal(preview.truncated, false);
  assert.equal(preview.processedRecords, sample.length);
  assert.deepEqual(preview.errors, []);
  assert.deepEqual(preview.nodeOutputs.map(row => row.nodeId), nodes);
  for (const row of preview.nodeOutputs) {
    assert.deepEqual(row.sampleRows, sample);
    assert.equal(row.inputCount, sample.length);
    assert.equal(row.outputCount, sample.length);
    assert.deepEqual(row.errors, []);
  }
  await expect(page.locator('.preview-summary')).toHaveAttribute('data-records', '2');
  await expect(page.locator('.preview-node')).toHaveCount(nodes.length);
  for (const lang of ['en', 'zh-CN']) for (const theme of ['light', 'dark']) {
    for (const size of sizes) await capture('preview', size, theme, lang);
  }
  await page.setViewportSize(sizes[0]);
  const published = await write('studio-publish', item + '/publish', body => assert.deepEqual(body, {}), { version: 2 });
  assert.equal(published.revision, 2);
  assert.equal(published.status, 'PUBLISHED');
  assert.match(published.digest, digest);
  checkedDraft(published.definition);
  stage = 'readback';
  await expect(page).toHaveURL(origin + detail);
  await expect(page.getByTestId('pipeline-stats')).toBeVisible();
  await expect(page.getByTestId('pipeline-jobs-empty')).toBeVisible();
  await capture('published', sizes[0], 'dark', 'zh-CN');
  assert.equal(writes, rival ? 7 : 6); // One additional PUT must be refused in the two-tab case.
  assert.equal(keys.size, 4);
  assert.equal(records.length, rival ? 14 : 13);
  if (jobWorkspace) {
    reads.add('/api/v1/business-workspaces');
    await queuedJob({ page, origin, jobWorkspace, drop, reads, jobReads, control, write, capture });
    assert.equal(writes, 8);
    assert.equal(keys.size, 6);
    assert.equal(records.length, drop ? 14 : 61);
  }
  assert.ok(!rejected && !permit);
  writeFileSync(join(out, 'geometry.json'), JSON.stringify(records, null, 2), { flag: 'wx', mode: 0o600 });
}

try {
  const { origin, admin, output, blockedSource, jobWorkspace, drop } = JSON.parse(readFileSync(0, 'utf8'));
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(new URL(origin).origin, origin);
  assert.equal(admin.email, 'manager@example.invalid');
  assert.match(blockedSource, /^http:\/\/127\.0\.0\.1:\d+\/forbidden-source$/);
  assert.notEqual(new URL(blockedSource).origin, origin);
  assert.ok(jobWorkspace === null || uuid.test(jobWorkspace));
  assert.ok(drop === null || (jobWorkspace && ['submit', 'cancel'].includes(drop)));
  const out = externalDirectory(process.cwd(), output);
  stage = 'browser';
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext({ viewport: sizes[0], serviceWorkers: 'block', storageState: {
      cookies: [], origins: [{ origin, localStorage: [
        { name: 'opsweave-locale', value: 'en' }, { name: 'opsweave-theme', value: 'light' },
      ] }],
    } });
    try { await exercise(context, origin, admin, out, blockedSource, jobWorkspace, drop); } finally { await context.close(); }
  } finally { await browser.close(); }
} catch {
  console.log('studio-failed', stage, status);
  process.exitCode = 1;
}
