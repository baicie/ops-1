import { expect, type Page } from '@playwright/test';
import { WORKBENCH_ADMIN_EMAIL, WORKBENCH_ADMIN_PASSWORD } from './workbench-fixtures';

// Use the user who owns this incident. Platform login does not establish Ops access.
export async function openIncident(page: Page, incident: string, actor: 'admin' | 'operator') {
  const operator = actor === 'operator';
  const email = operator ? process.env.G13A1_OPERATOR_EMAIL : WORKBENCH_ADMIN_EMAIL;
  const password = operator ? process.env.G13A1_OPERATOR_PASSWORD : WORKBENCH_ADMIN_PASSWORD;
  const id = process.env.G13A1_BROWSER_USER_ID;
  if (!email || !password || !id) throw new Error('Missing real harness browser identity');
  await page.goto('/app/login');
  await page.getByTestId('login-email').fill(email);
  await page.getByTestId('login-password').fill(password);
  await page.getByTestId('login-submit').getByRole('button').click();
  await page.waitForURL(url => url.pathname.startsWith('/app/') && url.pathname !== '/app/login');
  const response = await page.request.get('/api/v1/auth/me', { maxRedirects: 0 });
  expect(response.status()).toBe(200);
  const me = await response.json();
  expect(me.user.id).toBe(id);
  expect(me.user.role).toBe(actor);
  expect(me.applications.applications).toContainEqual(expect.objectContaining({
    applicationId: 'opsweave.ops', permissions: [],
  }));
  await page.goto('/app/incidents/' + incident);
  const detail = page.getByTestId('incident-detail');
  await expect(detail).toHaveAttribute('data-incident-id', incident);
  await expect(detail).toHaveAttribute('data-detail-state', 'ready');
  await expect(detail.getByTestId('incident-header-owner')).toHaveAttribute('data-owner', id);
}

export async function selectInvestigation(page: Page, incident: string, runId: string) {
  await openIncident(page, incident, 'operator');
  const panel = page.getByTestId('incident-investigations');
  await expect(panel).toHaveAttribute('data-state', 'ready');
  await expect(panel).toHaveAttribute('data-stale', 'false');
  const row = panel.getByTestId('investigation-history-list').locator('[data-run-id="' + runId + '"]');
  await expect(row).toBeVisible();
  const select = row.getByTestId('investigation-select');
  await select.click();
  await expect(select).toHaveAttribute('data-selected', 'true');
  const report = panel.getByTestId('investigation-run');
  await expect(report).toBeVisible();
  await expect(report).toHaveAttribute('data-stale', 'false');
  await expect(report).toHaveAttribute('data-run-status', (await row.getAttribute('data-run-status'))!);
  return report;
}
