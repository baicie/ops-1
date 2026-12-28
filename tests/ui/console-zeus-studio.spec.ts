import { adminMenu } from './support/admin-menu.mjs';
import { expect, test, type Page } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { join } from 'node:path';
import { mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import original from '../../contracts/examples/pipeline-definition.json' with { type: 'json' };
import { externalDirectory } from './support/zeus-targets.mjs';

const id = original.pipelineId;
const pipelines = '/api/v1/pipelines';
const path = pipelines + '/' + id;
const drafts = path + '/drafts';
const uuid = '535e0c9d-2fd6-4ae5-ae49-000000000001';
const item = drafts + '/' + uuid;
const list = '/admin/pipelines';
const detail = list + '/' + id;
const editor = detail + '/editor';
const address = editor + '?draft=' + uuid + '&node=source';
const run = detail + '/run';
const now = '2026-12-26T04:00:00Z';
const digest = 'sha256:' + '0'.repeat(64);
const start = structuredClone(original);
start.nodes[0].config.endpoint = 'https://example.invalid/metrics';
const summary = { pipelineId: id, name: start.name, latestRevision: 1, createdAt: now, updatedAt: now };
const latest = { pipelineId: id, revision: 1, publishedAt: now, status: 'PUBLISHED',
  definition: start, digest: start.digest, plan: {} };
const initial = { draftId: uuid, pipelineId: id, baseRevision: 1, version: 1, status: 'DRAFT',
  definition: { ...start, status: 'DRAFT', digest }, definitionDigest: digest, createdBy: uuid,
  updatedBy: uuid, createdAt: now, updatedAt: now };
const control = (page: Page, id: string) => page.getByTestId(id).locator('button');
const endpoint = (page: Page) => page.locator('[data-config-key="endpoint"]');
let out: string;
test.beforeAll(() => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  out = mkdtempSync(join(externalDirectory(root, process.env.OPS_ZEUS_VISUAL_OUT ?? ''), 'studio-'));
});

async function fixture(page: Page, origin: string, role = 'operator', shared?: typeof initial) {
  expect(origin).toBe('http://127.0.0.1:48162');
  const state = { role, conflict: false, rejectValidation: false, lose: '', rejected: [] as string[], reads: [] as string[],
    writes: [] as string[], keys: [] as string[], draft: shared ?? structuredClone(initial), deny: false, offline: false };
  page.on('pageerror', err => state.rejected.push(err.message.slice(0, 140)));
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const p = url.pathname;
    function reject() {
      state.rejected.push(method + ' ' + p);
      return route.abort();
    }
    if (origin !== url.origin) return reject();
    const json = (data: unknown, status = 200) => route.fulfill({ json: data, status });
    if (method === 'GET') {
      if (p.startsWith('/admin/')) return route.continue();
      if (request.isNavigationRequest() && p.startsWith('/pipelines')) {
        return route.fetch({ url: origin + '/admin/index.html', maxRedirects: 0 }).then(response => route.fulfill({ response }));
      }
      state.reads.push(p);
      if (p === '/api/v1/auth/me') return json({
        user: { id: uuid, displayName: 'Operator', role: state.role },
        access: { allowedSurfaces: ['admin'], capabilities: ['platform:access'] },
        csrfToken: 'local-fixture', applications: { applications: [], denied: [] },
      });
      if (p === '/api/v1/version') return json({ environment: 'PRODUCTION' });
      if (p === '/api/v1/overview') return json({ health: 'READY', attention: [],
        nodesReady: 1, nodesTotal: 1, pluginsInstalled: 1, activeDeployments: 1, instancesReady: 1, instancesTotal: 1 });
      if (p === pipelines) return json({ items: [summary] });
      if (p === path) return state.offline ? route.abort() : json({ ...summary, latest, revisions: [latest] });
      if (p === '/api/v1/jobs') return json({ items: [] });
      if (p === '/api/v1/business-workspaces') return json([{ name: 'Sample', workspaceId: uuid, member: true }]);
      if (p === drafts || p === item) {
        if (state.role === 'viewer') return reject();
        return state.deny ? json({ code: 'FORBIDDEN', message: 'HIDDEN_SCOPE' }, 403) : json(p === drafts ? [state.draft] : state.draft);
      }
      return reject();
    }
    if (!['POST', 'PUT'].includes(method) || state.role === 'viewer'
      || request.headers()['x-csrf-token'] !== 'local-fixture') return reject();
    if (method === 'POST') {
      const key = request.headers()['idempotency-key'];
      if (!key || state.keys.includes(key)) return reject();
      state.keys.push(key);
    }
    state.writes.push(p);
    const body = request.postDataJSON();
    if (p === drafts && body.baseRevision === 1) return json(state.draft, 201);
    if (p === pipelines + '/validate' && body.pipelineId === id && body.digest === '') {
      if (state.rejectValidation) return json({ valid: false, canonicalOrder: [], warnings: [], errors: [
        { nodeId: 'sink', code: 'SCHEMA_MISMATCH', message: 'HIDDEN_SCOPE' },
        { nodeId: 'gone', code: 'UNKNOWN_NODE', message: 'HIDDEN_SCOPE' },
      ] });
      return json({ valid: true, errors: [], warnings: [], planDigest: digest, digest,
        canonicalOrder: body.nodes.map((node: { nodeId: string }) => node.nodeId) });
    }
    if (p === pipelines + '/preview' && body.maxRecords === 50 && Array.isArray(body.sampleInput)) {
      return json({ status: 'COMPLETED', previewId: uuid, errors: [], processedRecords: 1, elapsedMs: 2, truncated: false,
        nodeOutputs: [{ nodeId: 'source', nodeType: start.nodes[0].type, inputCount: 1, outputCount: 1, durationMs: 1,
          sampleRows: [{ result: 'LOCAL_SAMPLE' }], errors: [] }] });
    }
    if (p === '/api/v1/jobs' && body.workspaceId === uuid && body.pipelineId === id && body.pipelineRevision === 1) {
      if (state.lose === 'job') return route.abort();
      return json({ code: 'FORBIDDEN', message: 'HIDDEN_SCOPE' }, 403);
    }
    // Only the first editor's stale save in the shared two-tab case can conflict here.
    if (shared && p === item && method === 'PUT' && body.definition.pipelineId === id && body.definition.digest === ''
      && request.headers()['if-match'] === '1' && shared.version === 2) {
      return json({ code: 'DRAFT_VERSION_CONFLICT', message: 'HIDDEN_SCOPE' }, 409);
    }
    if (request.headers()['if-match'] !== String(state.draft.version)) return reject();
    if (p === item && method === 'PUT' && body.definition.pipelineId === id && body.definition.digest === '') {
      state.draft.version++;
      if (state.conflict) {
        state.conflict = false;
        state.draft.definition.nodes[0].config.endpoint = 'https://example.invalid/newer';
        return json({ code: 'DRAFT_VERSION_CONFLICT', message: 'HIDDEN_SCOPE' }, 409);
      }
      state.draft.definition = { ...body.definition, digest };
      return state.lose === 'save' ? route.abort() : json(state.draft);
    }
    if (p === item + '/publish' && method === 'POST' && !Object.keys(body).length) {
      state.draft.status = 'PUBLISHED';
      state.draft.version++;
      if (state.lose === 'publish') return route.abort();
      return json({ pipelineId: id, revision: 2, status: 'PUBLISHED', plan: {}, digest,
        definition: { ...state.draft.definition, revision: 2, status: 'PUBLISHED' } });
    }
    return reject();
  });
  return state;
}

test('a command cannot discard a modified draft without confirmation', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  await page.goto(address);
  await endpoint(page).fill('https://example.invalid/uncommitted');
  const prompts: string[] = [];
  page.on('dialog', async dialog => {
    prompts.push(dialog.type());
    if (prompts.length === 1) await dialog.dismiss();
    else await dialog.accept();
  });
  const overview = async () => {
    await page.keyboard.press('Control+k');
    const input = page.getByTestId('command-input');
    await expect(input).toHaveAttribute('aria-activedescendant', 'command-option-overview');
    await input.press('Enter');
    await expect(input).toHaveCount(0);
  };
  await overview();
  expect(prompts).toEqual(['confirm']);
  await expect(page).toHaveURL(address);
  await expect(endpoint(page)).toHaveValue('https://example.invalid/uncommitted');
  await control(page, 'studio-undo').click();
  await expect(endpoint(page)).toHaveValue('https://example.invalid/metrics');
  await control(page, 'studio-redo').click();
  await overview();
  await expect(page).toHaveURL('/admin/overview');
  expect(prompts).toEqual(['confirm', 'confirm']);
  expect(state.writes).toEqual([]);
  expect(state.rejected).toEqual([]);
});

test('a server validation rejection selects only known nodes and blocks publication', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  state.rejectValidation = true;
  await page.goto(address);
  await control(page, 'studio-validate').click();
  await expect(page.getByTestId('studio-notice')).toBeVisible();
  const inspector = page.getByTestId('studio-inspector');
  await expect(inspector).not.toContainText('HIDDEN_SCOPE');
  await expect(inspector.getByTestId('studio-valid')).toHaveCount(0);
  const jump = inspector.locator('[data-issue-node]');
  await expect(jump).toHaveCount(1);
  await expect(jump).toHaveAttribute('data-issue-node', 'sink');
  await jump.press('Enter');
  await expect(page.getByTestId('studio-selection')).toHaveText('sink');
  await expect(control(page, 'studio-publish')).toBeDisabled();
  state.rejectValidation = false;
  await control(page, 'studio-validate').click();
  await expect(inspector.getByTestId('studio-valid')).toBeVisible();
  await expect(jump).toHaveCount(0);
  await expect(control(page, 'studio-publish')).toBeEnabled();
  expect(state.writes).toEqual([pipelines + '/validate', pipelines + '/validate']);
  expect(state.rejected).toEqual([]);
});

test('a broken chain loses its execution numbers until undo', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(address);
  const first = start.edges[0];
  const edge = page.getByTestId('graph-canvas').locator('.zeus-flow__edge[data-id^="' + first.fromNode + ':"]');
  await edge.press('Enter');
  await edge.press('Delete');
  await control(page, 'studio-list').click();
  const entries = page.locator('[data-mobile-node]');
  await expect(entries).toHaveCount(start.nodes.length);
  await expect(entries.locator('[data-value="UNKNOWN"]')).toHaveCount(start.nodes.length);
  await control(page, 'studio-undo').click();
  await expect(entries.locator('[data-value="UNKNOWN"]')).toHaveCount(0);
  await expect(entries.getByTestId('studio-order')).toHaveText(start.nodes.map((_, i) => String(i + 1)));
  expect(state.writes).toEqual([]);
  expect(state.rejected).toEqual([]);
});

test('editor saves, validates against a version and publishes once', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  await page.goto(editor);
  await control(page, 'studio-create').click();
  await expect(page).toHaveURL(editor + '?draft=' + uuid);
  await page.locator('.z-palette [data-node=source]').click();
  await expect(endpoint(page)).toHaveValue('https://example.invalid/metrics');
  await endpoint(page).fill('https://example.invalid/review');
  await expect(page.getByTestId('studio-save-state')).toHaveAttribute('data-dirty', 'true');
  await control(page, 'studio-undo').click();
  await expect(endpoint(page)).toHaveValue('https://example.invalid/metrics');
  await control(page, 'studio-redo').click();
  await expect(endpoint(page)).toHaveValue('https://example.invalid/review');
  await control(page, 'studio-save').click();
  await expect(page.getByTestId('studio-save-state')).toHaveAttribute('data-dirty', 'false');
  await expect(control(page, 'studio-publish')).toBeDisabled();
  await control(page, 'studio-validate').click();
  await expect(control(page, 'studio-publish')).toBeEnabled();
  await control(page, 'studio-rotate').click();
  await expect(control(page, 'studio-publish')).toBeEnabled();
  await control(page, 'studio-publish').click();
  await expect(page).toHaveURL(detail);
  expect(state.writes).toEqual([drafts, item, pipelines + '/validate', item + '/publish']);
  expect(state.rejected).toEqual([]);
});

test('concurrent editor keeps both versions until explicit confirmation', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  state.conflict = true;
  await page.goto(address);
  await endpoint(page).fill('https://example.invalid/local');
  await control(page, 'studio-save').click();
  await expect(page.locator('.conflict-diff')).toContainText('[REDACTED]');
  await expect(page.getByTestId('studio-conflict')).not.toContainText('https://example.invalid');
  expect(state.draft.version).toBe(2);
  await expect(page.locator('body')).not.toContainText('HIDDEN_SCOPE');
  await expect(endpoint(page)).toHaveValue('https://example.invalid/local');
  await expect(control(page, 'studio-publish')).toBeDisabled();
  page.once('dialog', dialog => dialog.dismiss());
  await control(page, 'studio-overwrite').click();
  expect(state.writes).toEqual([item]);
  page.once('dialog', dialog => dialog.accept());
  await control(page, 'studio-overwrite').click();
  await expect(page.getByTestId('studio-conflict')).toHaveCount(0);
  expect(state.draft.version).toBe(3);
  expect(state.draft.definition.nodes[0].config.endpoint).toBe('https://example.invalid/local');
  expect(state.writes).toEqual([item, item]);
  expect(state.rejected).toEqual([]);
});

test('two tabs resolve a 409 through local edits, explicit overwrite and fresh validation', async ({ page, baseURL }) => {
  const shared = structuredClone(initial);
  const mine = await fixture(page, baseURL!, 'operator', shared);
  await page.goto(address);
  await endpoint(page).fill('https://example.invalid/local');
  const timeout = '[data-config-key="timeoutSeconds"]';
  const rival = await page.context().newPage();
  try {
    const theirs = await fixture(rival, baseURL!, 'operator', shared);
    await rival.goto(address);
    await rival.locator(timeout).fill('24');
    await control(rival, 'studio-save').click();
    await expect(rival.getByTestId('studio-save-state')).toHaveAttribute('data-dirty', 'false');
    expect(theirs.writes).toEqual([item]);
    expect(theirs.rejected).toEqual([]);
    expect(shared.version).toBe(2);
  } finally { await rival.close(); }
  await page.bringToFront();
  await control(page, 'studio-save').click();
  const keep = control(page, 'studio-keep-editing');
  const diff = page.locator('.conflict-diff');
  await expect(keep).toBeVisible();
  await expect(endpoint(page)).toBeDisabled();
  await expect(diff).toContainText('timeoutSeconds');
  await expect(diff).toContainText('[REDACTED]');
  await keep.press('Enter');
  await expect(endpoint(page)).toBeEnabled();
  await expect(endpoint(page)).toHaveValue('https://example.invalid/local');
  await page.locator(timeout).fill('');
  await expect(control(page, 'studio-overwrite')).toBeDisabled();
  await page.locator(timeout).fill('24');
  await expect(diff).not.toContainText('timeoutSeconds');
  await expect(diff).toContainText('[REDACTED]');
  await expect(diff).not.toContainText('https://example.invalid');
  for (const id of ['studio-save', 'studio-validate', 'studio-publish']) await expect(control(page, id)).toBeDisabled();
  expect(mine.writes).toEqual([item]);
  page.once('dialog', dialog => dialog.dismiss());
  await control(page, 'studio-overwrite').click();
  expect(mine.writes).toEqual([item]);
  await expect(page.locator(timeout)).toHaveValue('24');
  page.once('dialog', dialog => dialog.accept());
  await control(page, 'studio-overwrite').click();
  await expect(page.getByTestId('studio-conflict')).toHaveCount(0);
  await expect(control(page, 'studio-publish')).toBeDisabled();
  expect(shared.version).toBe(3);
  expect(shared.definition.nodes[0].config).toMatchObject({ timeoutSeconds: 24, endpoint: 'https://example.invalid/local' });
  await control(page, 'studio-validate').click();
  await expect(control(page, 'studio-publish')).toBeEnabled();
  expect(mine.writes).toEqual([item, item, pipelines + '/validate']);
  expect(mine.rejected).toEqual([]);
});

test('409 conflict controls fit all screen sizes, themes and languages', async ({ page, baseURL }) => {
  test.setTimeout(120_000);
  const state = await fixture(page, baseURL!);
  state.conflict = true;
  await page.goto(address);
  await endpoint(page).fill('https://example.invalid/local');
  await control(page, 'studio-save').click();
  await expect(control(page, 'studio-keep-editing')).toBeVisible();
  for (const width of [390, 1024, 1440]) for (const theme of ['light', 'dark']) for (const lang of ['en', 'zh-CN']) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : width === 1024 ? 768 : 900 });
    await adminMenu(page);
    await page.getByTestId('language-switcher').selectOption(lang);
    if (await page.locator('html').getAttribute('data-theme') !== theme) await control(page, 'theme-toggle').click();
    await adminMenu(page, false);
    await expect(page.locator('html')).toHaveAttribute('lang', lang);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await expect(control(page, 'studio-keep-editing')).toBeEnabled();
    await expect(page.locator('.conflict-diff')).toContainText('[REDACTED]');
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    const name = 'conflict-' + width + '-' + theme + '-' + lang + '.png';
    await page.screenshot({ path: join(out, name), animations: 'disabled', fullPage: true });
  }
  expect(state.writes).toEqual([item]);
  expect(state.rejected).toEqual([]);
});

test('lost save and publication are checked without resubmission', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  state.lose = 'save';
  await page.goto(address);
  await endpoint(page).fill('https://example.invalid/lost');
  await control(page, 'studio-save').click();
  await expect(page.getByTestId('studio-save-state')).toHaveAttribute('data-dirty', 'false');
  await control(page, 'studio-validate').click();
  state.lose = 'publish';
  await control(page, 'studio-publish').click();
  await expect(control(page, 'studio-discard')).toBeVisible();
  await expect(control(page, 'studio-overwrite')).toHaveCount(0);
  await expect(control(page, 'studio-keep-editing')).toHaveCount(0);
  await expect(control(page, 'studio-publish')).toBeDisabled();
  expect(state.writes).toEqual([item, pipelines + '/validate', item + '/publish']);
  expect(state.reads.filter(p => p === item)).toHaveLength(3);
  expect(state.rejected).toEqual([]);
});

test('preview stays local to the editor and old results clear on edits', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  await page.goto(address);
  await control(page, 'studio-preview').click();
  await expect(page.getByTestId('preview-input')).toHaveValue(/alpha/);
  await page.getByTestId('preview-input').fill('[1]');
  await control(page, 'preview-run').click();
  await expect(page.getByTestId('studio-failure')).toBeVisible();
  expect(state.writes).toEqual([]);
  await page.getByTestId('preview-input').fill('[{"id":1}]');
  await control(page, 'preview-run').click();
  await expect(page.locator('.preview-summary')).toHaveAttribute('data-records', '1');
  await endpoint(page).fill('https://example.invalid/edit');
  await expect(page.locator('.preview-summary')).toHaveCount(0);
  expect(state.writes).toEqual([pipelines + '/preview']);
  expect(state.rejected).toEqual([]);
});

test('viewer cannot fetch drafts or submit jobs and revocation removes sensitive input', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!, 'viewer');
  await page.goto(editor);
  await expect(page.getByTestId('graph-canvas')).toBeVisible();
  await expect(page.getByTestId('studio-create')).toHaveCount(0);
  await page.goto(address);
  await expect(page.getByTestId('studio-error')).toBeVisible();
  await page.goto(run);
  await expect(page.getByTestId('job-denied')).toBeVisible();
  expect(state.reads).not.toContain('/api/v1/business-workspaces');
  expect(state.reads).not.toContain(drafts);
  state.role = 'operator';
  await page.goto(address);
  await endpoint(page).fill('https://example.invalid/unsaved');
  state.role = 'viewer';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByTestId('studio-error')).toBeVisible();
  await expect(page.getByTestId('studio-ready')).toHaveCount(0);
  expect(state.writes).toEqual([]);
  expect(state.rejected).toEqual([]);
});

test('failed read recovers and rejected drafts expose no response body', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  state.offline = true;
  await page.goto(editor);
  await expect(page.getByTestId('studio-error')).toBeVisible();
  state.offline = false;
  await control(page, 'studio-retry').click();
  await expect(page.getByTestId('graph-canvas')).toBeVisible();
  state.deny = true;
  await page.goto(address);
  await expect(page.getByTestId('studio-error')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('HIDDEN_SCOPE');
  expect(state.rejected).toEqual([]);
});

test('a lost job acknowledgment opens recent jobs with no retry', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  state.lose = 'job';
  await page.goto(detail);
  await page.getByTestId('pipeline-run').click();
  await expect(page.getByTestId('job-input')).toHaveValue('{}');
  await control(page, 'job-submit').click();
  await expect(page.getByTestId('job-error')).toHaveAttribute('data-error', 'jobs.submit.unconfirmed');
  await expect(control(page, 'job-submit')).toBeDisabled();
  await control(page, 'job-history-refresh').click();
  expect(state.writes).toEqual(['/api/v1/jobs']);
  expect(state.rejected).toEqual([]);
});

const screens = [
  [list, 'list'], [detail, 'detail'], [address, 'editor'], [run, 'run'],
] as const;

async function display(page: Page, screen: typeof screens[number], legacy = false) {
  const [dest, name] = screen;
  await page.goto(legacy ? dest.slice('/admin'.length) + (dest.includes('?') ? '&' : '?') + 'drop=x' : dest);
  if (name === 'list') await expect(page.locator('table a.text-link')).toBeVisible();
  if (name === 'detail') await expect(page.getByTestId('pipeline-jobs-empty')).toBeVisible();
  if (name === 'editor') {
    await expect(endpoint(page)).toHaveValue('https://example.invalid/metrics');
    await expect(page.locator('.zeus-flow__node')).toHaveCount(start.nodes.length);
    await expect(page.locator('.zeus-flow__edge')).toHaveCount(start.edges.length);
  }
  if (name === 'run') await expect(control(page, 'job-submit')).toBeEnabled();
  await expect(page).toHaveURL(dest);
  await page.evaluate(() => document.fonts.ready);
}

for (const width of [390, 1024, 1440]) for (const theme of ['light', 'dark']) for (const lang of ['en', 'zh-CN']) {
  const suffix = '-' + width + '-' + theme + '-' + lang;
  test('studio screens' + suffix, async ({ page, baseURL }) => {
    test.setTimeout(180_000);
    const state = await fixture(page, baseURL!);
    await page.setViewportSize({ width, height: width === 390 ? 844 : width === 1024 ? 768 : 900 });
    await page.addInitScript(({ lang, theme }) => {
      localStorage.setItem('opsweave-locale', lang);
      localStorage.setItem('opsweave-theme', theme);
    }, { lang, theme });
    for (const screen of screens) {
      await display(page, screen, width === 1024 && lang === 'en');
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.locator('body')).not.toContainText('HIDDEN_SCOPE');
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), screen[0]).toBeLessThanOrEqual(1);
      if (screen[1] === 'editor' && width === 390) {
        const canvas = page.getByTestId('graph-canvas');
        await expect(canvas.locator('.zeus-flow__controls')).toBeVisible();
        expect(await canvas.evaluate(root => {
          const drawing = root.querySelector('.zeus-flow__pane')!.getBoundingClientRect();
          const toolbar = root.querySelector('.zeus-flow__controls')!.getBoundingClientRect();
          return drawing.bottom <= toolbar.top && drawing.height > 0;
        })).toBe(true);
      }
      await page.screenshot({ path: join(out, screen[1] + suffix + '.png'), animations: 'disabled', fullPage: true });
      expect(state.rejected, screen[0]).toEqual([]);
      expect(state.writes).toEqual([]);
      if (screen[1] === 'editor') {
        await control(page, 'studio-list').click();
        const entries = page.locator('[data-mobile-node]');
        await expect(entries.getByTestId('studio-order')).toHaveCount(start.nodes.length);
        expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
        await page.screenshot({ path: join(out, 'order' + suffix + '.png'), animations: 'disabled', fullPage: true });
      }
    }
    await adminMenu(page);
    await page.getByTestId('nav-pipelines').click();
    await expect(page.getByTestId('nav-pipelines')).toHaveAttribute('aria-current', 'page');
  });
}

for (const width of [390, 1440]) test('studio accessibility ' + width, async ({ page, baseURL }) => {
  test.setTimeout(180_000);
  const state = await fixture(page, baseURL!);
  await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
  for (const screen of screens) {
    await display(page, screen);
    const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
    expect.soft(axe.violations.map(v => [v.id, v.nodes.slice(0, 2).map(n => [n.target, n.failureSummary])]), screen[0]).toEqual([]);
  }
  expect(state.rejected).toEqual([]);
});

test('keyboard reconnection, deletion, layout and undo maintain the graph', async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  await page.goto(address);
  const canvas = page.getByTestId('graph-canvas');
  const edges = canvas.locator('.zeus-flow__edge');
  const nodes = canvas.locator('.zeus-flow__node');
  const first = start.edges[0];
  const edge = canvas.locator('.zeus-flow__edge[data-id^="' + first.fromNode + ':"]');
  await edge.press('Enter');
  await edge.press('Delete');
  await expect(edges).toHaveCount(start.edges.length - 1);
  const port = (name: string, key: string) => canvas.locator('[data-nodeid="' + name + '"][data-handleid="' + key + '"]');
  await port(first.fromNode, first.fromPort).press('Enter');
  await port(first.toNode, first.toPort).press('Enter');
  await expect(edges).toHaveCount(start.edges.length);
  await expect(page.getByTestId('studio-save-state')).toHaveAttribute('data-dirty', 'false');
  const firstNode = canvas.locator('.zeus-flow__node[data-id="source"]');
  await firstNode.press('Enter');
  await firstNode.press('ArrowRight');
  await expect(page.getByTestId('studio-save-state')).toHaveAttribute('data-dirty', 'false');
  page.once('dialog', dialog => dialog.accept());
  await firstNode.press('Delete');
  await expect(nodes).toHaveCount(start.nodes.length - 1);
  await control(page, 'studio-undo').click();
  await expect(nodes).toHaveCount(start.nodes.length);
  await expect(edges).toHaveCount(start.edges.length);
  expect(state.writes).toEqual([]);
  expect(state.rejected).toEqual([]);
});

test.describe('touch', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test('selects nodes, switches canvas and leaves without a write', async ({ page, baseURL }) => {
    const state = await fixture(page, baseURL!);
    await page.goto(address);
    await control(page, 'studio-list').tap();
    await page.locator('[data-mobile-node="sink"]').tap();
    await expect(page.getByTestId('studio-selection')).toHaveText('sink');
    await control(page, 'studio-graph').tap();
    await control(page, 'studio-fit').tap();
    await expect(page.getByTestId('graph-canvas')).toBeVisible();
    await page.getByTestId('studio-detail').tap();
    await expect(page.getByTestId('graph-canvas')).toHaveCount(0);
    expect(state.writes).toEqual([]);
    expect(state.rejected).toEqual([]);
  });
});
