import { expect, Page, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

const ADMIN_EMAIL = process.env.OPSWEAVE_ADMIN_EMAIL || 'admin@opsweave.local';
const ADMIN_PASSWORD = process.env.OPSWEAVE_ADMIN_PASSWORD || 'OpsWeave!2026';
const OUT = path.resolve('../../artifacts/ui/studio');
const PIPELINE = 'host-metrics-pipeline';

async function login(page: Page) {
  await page.goto('/login');
  await page.fill('input[type=email]', ADMIN_EMAIL);
  await page.fill('input[type=password]', ADMIN_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((url) => !/\/login$/.test(url.pathname));
}

test('pipeline list and detail render real published data', async ({ page }) => {
  fs.mkdirSync(OUT, { recursive: true });
  await login(page);
  await page.goto('/pipelines');
  await expect(page.getByRole('heading', { name: 'Pipelines', exact: true })).toBeVisible();
  // The list's identity link is the pipeline NAME; the id moved to the row menu/title.
  const row = page.getByRole('link', { name: /Host Metrics Pipeline/i });
  await expect(row).toBeVisible();
  await page.screenshot({ path: path.join(OUT, 'pipeline-list.png'), fullPage: true });
  await row.click();
  // The detail route names the PAGE in its h1; the pipeline is the identity line under it.
  await expect(page.getByRole('heading', { name: 'Pipeline detail', exact: true })).toBeVisible();
  await expect(page.locator('.pipeline-identity')).toContainText('Host Metrics Pipeline');
  await expect(page.getByRole('heading', { name: 'Latest revision' })).toBeVisible();
  await page.screenshot({ path: path.join(OUT, 'pipeline-detail.png'), fullPage: true });
});

test('studio renders published nodes and inspector selection', async ({ page }) => {
  fs.mkdirSync(OUT, { recursive: true });
  await login(page);
  await page.goto(`/pipelines/${PIPELINE}/editor`);
  await expect(page.getByRole('heading', { name: 'Pipeline Studio', exact: true })).toBeVisible();
  await expect(page.locator('.z-stage-summary')).toContainText('Host Metrics Pipeline');
  await expect(page.getByTestId('graph-canvas')).toBeVisible();
  await expect(page.getByTestId('graph-node-source')).toBeVisible();
  await page.getByTestId('graph-node-source').click();
  await expect(page.getByTestId('studio-inspector')).toContainText('http_json');
  await expect(page.getByRole('heading', { name: 'Inspector' })).toBeVisible();
  await page.screenshot({ path: path.join(OUT, 'pipeline-canvas.png') });
});

test('draft edit, save, reload, validate and publish creates a revision', async ({ page }) => {
  fs.mkdirSync(OUT, { recursive: true });
  await login(page);
  await page.goto(`/pipelines/${PIPELINE}/editor`);
  await page.getByRole('button', { name: 'Create draft' }).click();
  await expect(page.getByTestId('studio-draft')).toHaveValue(/^[a-f0-9-]{36}$/);
  await expect(page.getByTestId('studio-save-state')).toHaveAttribute('data-dirty', 'false');
  // Exercise palette selection here. The canvas selection test covers direct card clicks.
  const paletteNode = page.locator('.z-palette [data-node="source"]');
  await expect(paletteNode).toBeVisible();
  await paletteNode.click();
  await expect(page.getByTestId('studio-inspector')).toContainText('http_json');
  const timeout = page.getByTestId('studio-inspector').locator('[data-config-key="timeoutSeconds"]');
  // The edit has to differ from the value that is live right now. A fixed number only differed on
  // the first run: this case publishes what it writes, so the second run found the published
  // revision already at that value, the form was not dirty, Save correctly stayed disabled, and the
  // case failed. Read the live value and write a different one, so every run makes a real edit -
  // without teaching the product to save an unchanged form.
  await expect(timeout).toBeVisible();
  const liveTimeout = Number.parseInt(await timeout.inputValue(), 10);
  const nextTimeout = (Number.isFinite(liveTimeout) && liveTimeout > 0 ? liveTimeout : 15) + 1;
  await timeout.fill(String(nextTimeout));
  await expect(page.getByRole('button', { name: 'Save draft' })).toBeEnabled();
  await page.getByRole('button', { name: 'Save draft' }).click();
  await expect(page.getByTestId('studio-notice')).toContainText('Draft saved');
  await expect(page.getByTestId('studio-save-state')).toHaveAttribute('data-dirty', 'false');
  await page.screenshot({ path: path.join(OUT, 'pipeline-draft-saved.png'), fullPage: true });
  await page.reload();
  // The reload is the reason this one states its precondition too: the palette row exists once the
  // editor has finished loading, and a click that waits for it is reported as a test timeout
  // instead of naming the row that never arrived.
  const reloadedNode = page.locator('.z-palette [data-node="source"]');
  await expect(reloadedNode).toBeVisible();
  await reloadedNode.click();
  await expect(page.getByTestId('studio-inspector')).toContainText('http_json');
  await expect(page.getByTestId('studio-inspector').locator('[data-config-key="timeoutSeconds"]')).toHaveValue(String(nextTimeout));
  const validated = page.waitForResponse(r => r.url().endsWith('/pipelines/validate') && r.request().method() === 'POST');
  await page.getByTestId('studio-validate').getByRole('button').click();
  const report = await validated;
  expect(report.ok()).toBe(true);
  expect((await report.json()).valid).toBe(true);
  await expect(page.getByRole('button', { name: 'Publish' })).toBeEnabled();
  await page.screenshot({ path: path.join(OUT, 'pipeline-validated.png'), fullPage: true });
  await page.getByRole('button', { name: 'Publish' }).click();
  await expect(page.getByRole('heading', { name: 'Pipeline detail', exact: true })).toBeVisible();
  await expect(page.locator('.pipeline-identity')).toContainText('Host Metrics Pipeline');
  const revision = page.getByTestId('pipeline-stats').locator('dd').first();
  await expect(revision).toHaveText(/^r(?:[2-9]|[1-9][0-9]+)$/);
  await page.screenshot({ path: path.join(OUT, 'pipeline-published.png'), fullPage: true });
});

test('submit a published revision and open real job detail', async ({ page }) => {
  fs.mkdirSync(OUT, { recursive: true });
  await login(page);
  await page.goto(`/pipelines/${PIPELINE}/run`);
  await expect(page.getByRole('heading', { name: 'Run pipeline', exact: true })).toBeVisible();
  await expect(page.getByTestId('job-submit-page').locator('header')).toContainText(PIPELINE);
  await expect(page.getByTestId('job-back')).toHaveAttribute('href', '/admin/pipelines/' + PIPELINE);
  await page.getByRole('button', { name: 'Submit job' }).click();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]+/);
  await expect(page.getByRole('heading', { name: 'Lifecycle' })).toBeVisible();
  await expect(page.getByTestId('job-detail-page').locator('.job-stats [data-status]').first())
    .toHaveAttribute('data-status', 'SUCCEEDED', { timeout: 30_000 });
  await expect(page.getByRole('heading', { name: 'Result' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Timeline' })).toBeVisible();
  await page.screenshot({ path: path.join(OUT, 'job-detail.png'), fullPage: true });
  await page.goto('/jobs');
  await expect(page.getByRole('heading', { name: 'Jobs', exact: true })).toBeVisible();
  await page.screenshot({ path: path.join(OUT, 'job-history.png'), fullPage: true });
});

test('server preview runs pure transforms and reports node outputs', async ({ page }) => {
  fs.mkdirSync(OUT, { recursive: true });
  await login(page);
  await page.goto(`/pipelines/${PIPELINE}/editor`);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  await page.getByRole('button', { name: 'Run preview' }).click();

  const panel = page.getByLabel('Preview panel');
  const summary = panel.locator('.preview-summary');

  // The summary paints catalog copy, so its text is "Completed" in en and "已完成" in zh-CN, and
  // it was never the protocol answer anyway. data-status carries the wire code (the same contract
  // Status keeps), so this asserts the real result without pinning the case to one language.
  await expect(summary).toHaveAttribute('data-status', 'COMPLETED');

  // Exact processed count, not "the word records appears": the sample this case actually submits
  // is read back, and the server's processedRecords must equal the number of rows that went in -
  // which is what "pure transforms" means. One row in, one row out.
  const sampleRows = JSON.parse(await panel.locator('textarea').inputValue()) as unknown[];
  const expected = sampleRows.length;
  expect(expected, 'the seeded sample is a non-empty array').toBeGreaterThan(0);
  await expect(summary).toHaveAttribute('data-records', String(expected));

  // Node Outputs open: the summary's node count and the number of node cards must agree, every
  // card must name its node, and every card must render a parseable payload.
  const nodes = panel.locator('.preview-node');
  await expect(nodes.first()).toBeVisible();
  const nodeCount = Number(await summary.getAttribute('data-node-count'));
  expect(nodeCount, 'the preview reports at least one node output').toBeGreaterThan(0);
  await expect(nodes).toHaveCount(nodeCount);

  for (let index = 0; index < nodeCount; index += 1) {
    const node = nodes.nth(index);
    const nodeId = await node.getAttribute('data-node-id');
    expect(nodeId, `preview node #${index} names its nodeId`).toBeTruthy();
    // The payload is rendered and parseable, which is what "the node output can be opened" means.
    const opened = JSON.parse((await node.locator('pre').first().textContent()) ?? 'null') as unknown;
    expect(Array.isArray(opened), `node ${nodeId} renders its rows as a JSON array`).toBe(true);
    // outputCount is the node's real row count, so the rows it renders can never outnumber it.
    const outputCount = Number(await node.getAttribute('data-output-count'));
    expect(Number.isInteger(outputCount), `node ${nodeId} reports an integer output-count`).toBe(true);
    expect((opened as unknown[]).length, `node ${nodeId} does not render more rows than it produced`).toBeLessThanOrEqual(outputCount);
  }

  await page.addStyleTag({ content: '.topbar{visibility:hidden}' });
  await page.locator('.studio-preview').screenshot({ path: path.join(OUT, 'pipeline-preview.png') });
});

test('pipeline list remains usable at laptop, mobile and dark mode', async ({ browser }) => {
  fs.mkdirSync(OUT, { recursive: true });
  for (const [width, height, name] of [[1024, 768, 'laptop'], [390, 844, 'mobile']]) {
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    await login(page);
    await page.goto('/pipelines');
    await expect(page.getByRole('heading', { name: 'Pipelines', exact: true })).toBeVisible();
    await page.screenshot({ path: path.join(OUT, `pipeline-list-${name}.png`), fullPage: true });
    await context.close();
  }
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.addInitScript(() => localStorage.setItem('opsweave-theme', 'dark'));
  const page = await context.newPage();
  await login(page);
  await page.goto('/pipelines');
  await expect(page.getByRole('button', { name: 'Switch to light theme' })).toBeVisible();
  await page.screenshot({ path: path.join(OUT, 'pipeline-list-dark.png'), fullPage: true });
  await context.close();
});

test('draft conflict preserves local edits and offers resolution', async ({ page, context }) => {
  fs.mkdirSync(OUT, { recursive: true });
  await login(page);
  await page.goto(`/pipelines/${PIPELINE}/editor`);
  // Every step below is stated as the precondition the product needs instead of being left to the
  // click's own retry loop. Create draft only exists while no draft is attached, Save draft only
  // renders for a loaded draft and only enables on a dirty form, so a missing precondition used to
  // spend the whole 60s test budget inside a click that never becomes actionable - reported as
  // "Test timeout exceeded" with no indication of which state was absent.
  const createDraft = page.getByRole('button', { name: 'Create draft' });
  await expect(createDraft).toBeEnabled();
  await createDraft.click();
  await expect(page.getByTestId('studio-draft')).toHaveValue(/^[a-f0-9-]{36}$/);
  await expect(page.getByTestId('studio-save-state')).toHaveAttribute('data-dirty', 'false');
  // The second tab is pointed at this URL, so the draft id has to be in it before it is read:
  // a URL taken before the editor navigates drops the second tab on the read-only published view.
  await expect(page).toHaveURL(/[?&]draft=[0-9a-f-]{36}/);
  const draftUrl = page.url();
  const pageB = await context.newPage();
  await pageB.goto(draftUrl);
  const saveA = page.getByRole('button', { name: 'Save draft' });
  const saveB = pageB.getByRole('button', { name: 'Save draft' });
  // Save draft renders only when the editor holds a draft, so this is the proof that the second
  // tab attached to the same draft rather than to the published, read-only definition.
  await expect(saveB).toBeVisible();
  // The node is selected by clicking its card on the canvas, and a card that is not visible cannot
  // be clicked: the click waits for it, and a click that waits is invisible in the report - it is
  // reported as "Test timeout of 60000ms exceeded" with no assertion name at all, which is how this
  // case failed on 8f52c61 while every named step in it passed. The visibility is therefore stated
  // here, one line per tab, so the same state costs 10s and names the locator. Both tabs state it:
  // the second tab loads the draft URL on its own, so neither tab's canvas is the other's evidence.
  const nodeCardA = page.getByTestId('graph-node-source');
  const nodeCardB = pageB.getByTestId('graph-node-source');
  await expect(nodeCardA).toBeVisible();
  await expect(nodeCardB).toBeVisible();
  await nodeCardA.click();
  await nodeCardB.click();
  const timeoutA = page.getByTestId('studio-inspector').locator('[data-config-key="timeoutSeconds"]');
  const timeoutB = pageB.getByTestId('studio-inspector').locator('[data-config-key="timeoutSeconds"]');
  // A read-only inspector is the "no draft" state; filling it would wait instead of failing.
  await expect(timeoutA).toBeEnabled();
  await expect(timeoutB).toBeEnabled();
  // Same reason the case above reads the live value: 18 and 19 are only different from what is
  // published until a database has been published to a few times, and a write equal to the live
  // value leaves the form clean - Save draft then stays disabled and the click waits out the test.
  // Derive both numbers from what is live right now.
  const liveTimeout = Number.parseInt(await timeoutA.inputValue(), 10);
  const base = Number.isFinite(liveTimeout) && liveTimeout > 0 ? liveTimeout : 15;
  const savedTimeout = String(base + 1);
  const localTimeout = String(base + 2);
  await timeoutA.fill(savedTimeout);
  await timeoutB.fill(localTimeout);
  // toBeEnabled answers "no disabled attribute", not "there and shown": a hidden element is still
  // enabled, and the click that follows it would wait instead of failing. Every click in this case
  // states the visibility of its target first, for that reason.
  await expect(saveA).toBeVisible();
  await expect(saveA).toBeEnabled();
  await saveA.click();
  await expect(page.getByTestId('studio-notice')).toContainText('Draft saved');
  await expect(page.getByTestId('studio-save-state')).toHaveAttribute('data-dirty', 'false');
  await expect(saveB).toBeVisible();
  await expect(saveB).toBeEnabled();
  const writeReply = () => pageB.waitForResponse(r =>
    new URL(r.url()).pathname.endsWith('/drafts/' + new URL(draftUrl).searchParams.get('draft'))
    && r.request().method() === 'PUT');
  const refused = writeReply();
  await saveB.click();
  const response = await refused;
  expect(response.status()).toBe(409);
  expect((await response.json()).code).toBe('DRAFT_VERSION_CONFLICT');
  const conflict = pageB.getByTestId('studio-conflict');
  await expect(conflict.getByRole('alert')).toBeVisible();
  await expect(timeoutB).toHaveValue(localTimeout);
  const overwrite = pageB.getByTestId('studio-overwrite').getByRole('button');
  await expect(overwrite).toBeVisible();
  const diff = conflict.locator('.diff-node[data-node-id="source"] .diff-field');
  await expect(diff).toHaveCount(1);
  await expect(diff.locator('code')).toContainText('timeoutSeconds');
  await expect(diff.locator('span').first()).toContainText(localTimeout);
  await expect(diff.locator('span').last()).toContainText(savedTimeout);
  await pageB.screenshot({ path: path.join(OUT, 'pipeline-conflict.png') });
  // The native confirmation protects the write. Reject it once and verify
  // that only the subsequent, explicitly confirmed attempt reaches the API.
  let attempts = 0;
  pageB.on('request', r => { if (r.method() === 'PUT') attempts++; });
  const choose = async (accept: boolean) => {
    const dialog = pageB.waitForEvent('dialog').then(async prompt => {
      const kind = prompt.type();
      if (accept) await prompt.accept();
      else await prompt.dismiss();
      return kind;
    });
    await overwrite.click();
    expect(await dialog).toBe('confirm');
  };
  await choose(false);
  await expect(conflict).toBeVisible();
  await expect(timeoutB).toHaveValue(localTimeout);
  expect(attempts).toBe(0);
  await pageB.screenshot({ path: path.join(OUT, 'pipeline-conflict-confirm.png') });
  const accepted = writeReply();
  await choose(true);
  const updated = await accepted;
  expect(updated.ok()).toBe(true);
  expect(attempts).toBe(1);
  await expect(conflict).toHaveCount(0);
  await expect(pageB.getByTestId('studio-notice')).toContainText('Draft saved');
  await expect(pageB.getByTestId('studio-save-state')).toHaveAttribute('data-dirty', 'false');
  await pageB.reload();
  await pageB.locator('.z-palette [data-node="source"]').click();
  await expect(timeoutB).toHaveValue(localTimeout);
  await pageB.close();
});

test('mobile studio node list opens inspector at 390', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await login(page);
  await page.goto(`/pipelines/${PIPELINE}/editor`);
  await page.getByRole('button', { name: 'Nodes', exact: true }).click();
  // The list is the proof that the toggle above switched the canvas to the node list, so it is
  // stated rather than waited for inside the click.
  const mobileNode = page.locator('[data-mobile-node="source"]');
  await expect(mobileNode).toBeVisible();
  await mobileNode.click();
  await expect(page.getByTestId('studio-inspector').locator('[data-config-key="timeoutSeconds"]')).toBeVisible();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  await page.screenshot({ path: path.join(OUT, 'mobile-studio.png') });
  await context.close();
});
