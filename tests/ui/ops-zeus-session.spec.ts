import { expect, request as playwrightRequest, test, type BrowserContext, type Locator, type Page, type Response } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Z16 live session / invalidation suite for Ops Web (A = React build, B = Zeus
 * candidate). Run with `playwright.ops-live.config.ts` and an explicit live
 * Kernel harness; the config refuses a missing account/target/output dir.
 *
 * This file never intercepts business APIs. Cases that need stubbed/delayed
 * responses are marked [FIXTURE] in the skipped block at the bottom and are
 * NOT part of the live claims. Real DB grant changes use psql against
 * OPSWEAVE_TEST_DATABASE_URL when provided; without it those cases skip.
 */
const LIVE = Boolean(
  process.env.OPSWEAVE_URL
  && process.env.OPSWEAVE_TEST_EMAIL
  && process.env.OPSWEAVE_TEST_PASSWORD
  && process.env.OPSWEAVE_ZEUS_OUT,
);
test.skip(!LIVE, 'requires playwright.ops-live.config.ts (OPSWEAVE_URL, OPSWEAVE_TEST_EMAIL/PASSWORD, OPSWEAVE_ZEUS_OUT)');

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASE_URL = process.env.OPSWEAVE_URL ?? '';
const EMAIL = process.env.OPSWEAVE_TEST_EMAIL ?? '';
const PASSWORD = process.env.OPSWEAVE_TEST_PASSWORD ?? '';
const BUILD = (process.env.OPSWEAVE_OPS_BUILD ?? 'unknown').toLowerCase();
const DB_URL = process.env.OPSWEAVE_TEST_DATABASE_URL ?? '';
const NODE_ID = process.env.OPSWEAVE_ZEUS_NODE_ID || '00000000-0000-4000-8000-0000000000b1';
const NODE_NAME = process.env.OPSWEAVE_ZEUS_NODE_NAME || 'ow-zeus-live-node';
const OPS_PREFIX = '/api/v1/apps/opsweave.ops/';
const AUDIT_PREFIX = '/api/v1/audit';

interface Seen {
  url: string;
  method: string;
  status: number | null;
}

function trackOps(page: Page): { requests: Seen[]; reset(): void } {
  const requests: Seen[] = [];
  page.on('request', (request) => {
    if (request.url().includes(OPS_PREFIX) || request.url().includes(AUDIT_PREFIX)) {
      requests.push({ url: request.url(), method: request.method(), status: null });
    }
  });
  page.on('response', (response) => {
    if (response.url().includes(OPS_PREFIX) || response.url().includes(AUDIT_PREFIX)) {
      const entry = requests.find((item) => item.url === response.url() && item.status === null);
      if (entry) entry.status = response.status();
      else requests.push({ url: response.url(), method: response.request().method(), status: response.status() });
    }
  });
  return { requests, reset: () => { requests.length = 0; } };
}

function psql(sql: string): string {
  if (!DB_URL) throw new Error('psql requires OPSWEAVE_TEST_DATABASE_URL');
  return execFileSync('psql', [DB_URL, '-v', 'ON_ERROR_STOP=1', '-Atc', sql], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function sqlString(value: string): string {
  return "'" + value.replaceAll("'", "''") + "'";
}

test.beforeAll(() => {
  if (!DB_URL) return;
  psql(`INSERT INTO kernel.nodes (id,name,control_token_hash,data_token,os,arch,status,last_seen_at)
        VALUES (${sqlString(NODE_ID)}, ${sqlString(NODE_NAME)}, 'live-fixture-hash', 'live-fixture-token', 'linux', 'arm64', 'READY', now())
        ON CONFLICT (id) DO UPDATE SET revoked_at = NULL, status = 'READY', last_seen_at = now(), name = EXCLUDED.name`);
  psql(`INSERT INTO kernel.application_grants (application_id, user_id)
        SELECT 'opsweave.ops', id FROM kernel.users WHERE lower(email) = lower(${sqlString(EMAIL)})
        ON CONFLICT DO NOTHING`);
});

async function loginUi(page: Page, email = EMAIL, password = PASSWORD): Promise<void> {
  await page.goto('/app/login');
  const emailInput = page.locator('[data-testid="login-email"], input[type="email"]').first();
  await expect(emailInput).toBeVisible();
  await emailInput.fill(email);
  await page.locator('[data-testid="login-password"], input[type="password"]').first().fill(password);
  await clickControl(page.locator('[data-testid="login-submit"]').first());
  await expect(page).not.toHaveURL(/\/login(\?|$)/, { timeout: 30_000 });
}

/** A candidate zw-button is a custom element whose inner native button receives the click. */
async function clickControl(control: Locator): Promise<void> {
  const inner = control.locator('button').first();
  if (await inner.count()) await inner.click();
  else await control.click();
}

async function apiLogin(context: BrowserContext, email = EMAIL, password = PASSWORD): Promise<void> {
  const response = await context.request.post(BASE_URL + '/api/v1/auth/login', {
    data: { email, password },
    headers: { 'content-type': 'application/json' },
  });
  expect(response.ok(), 'API login for live session setup').toBeTruthy();
}

async function logoutUi(page: Page): Promise<void> {
  // The candidate closes local access synchronously and lets the guard route
  // to /login while POST /auth/logout is still in flight. Wait for the real
  // response before any full navigation: a page.goto() here would abort the
  // request and leave the server session alive.
  const completed = page.waitForResponse((response) => response.url().includes('/api/v1/auth/logout'), { timeout: 20_000 });
  const direct = page.locator('[data-testid="sign-out"]').first();
  if (await direct.isVisible().catch(() => false)) {
    await clickControl(direct);
  } else {
    await page.locator('[data-testid="user-menu-trigger"]').first().click();
    await page.getByRole('menuitem', { name: 'Sign out' }).click();
  }
  const response = await completed;
  expect(response.status(), 'POST /api/v1/auth/logout completes with 200').toBe(200);
  await expect(page).not.toHaveURL(/\/app\/observability/, { timeout: 30_000 });
}

async function gotoFleetReady(page: Page): Promise<void> {
  await expect(page.getByTestId('observability-page')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(NODE_NAME).first()).toBeVisible({ timeout: 30_000 });
}

async function gotoObservability(page: Page): Promise<void> {
  if (!/\/app\/observability(\?|$)/.test(new URL(page.url()).pathname + new URL(page.url()).search)) {
    await page.goto('/app/observability?state=attention');
  }
  await gotoFleetReady(page);
}

test('the served /app shell is the selected build (A/B identity and restore)', async ({ request }) => {
  test.skip(BUILD !== 'a' && BUILD !== 'b', 'set OPSWEAVE_OPS_BUILD=a|b');
  const selected = readFileSync(resolve(REPO, BUILD === 'b' ? 'apps/ops-web/zeus/dist/index.html' : 'apps/ops-web/dist/index.html'), 'utf8');
  const other = readFileSync(resolve(REPO, BUILD === 'b' ? 'apps/ops-web/dist/index.html' : 'apps/ops-web/zeus/dist/index.html'), 'utf8');
  const assetOf = (html: string) => html.match(/src="(\/app\/assets\/index-[^"]+\.js)"/)?.[1];
  const selectedAsset = assetOf(selected);
  const otherAsset = assetOf(other);
  expect(selectedAsset, 'selected dist index.html carries an /app/assets script').toBeTruthy();
  const response = await request.get('/app/');
  expect(response.status()).toBe(200);
  const html = await response.text();
  expect(html).toContain(`src="${selectedAsset}"`);
  expect(html).not.toContain(`src="${otherAsset}"`);
  console.log(`[ops-live] served shell matches ${BUILD === 'b' ? 'Zeus candidate (B)' : 'React (A)'}: ${selectedAsset}`);
});

test('direct login at /app/login: one final navigation and no ops data before the session grant', async ({ page }) => {
  const ops = trackOps(page);
  // Anonymous deep link must bounce to login without any Ops application request.
  await page.goto('/app/observability?state=attention');
  await expect(page).toHaveURL(/\/app\/login(\?|$)/, { timeout: 20_000 });
  await expect(page.getByTestId('login-submit')).toBeVisible();
  expect(ops.requests, 'no Ops API request before authentication').toHaveLength(0);
  await expect(page.getByText(NODE_NAME)).toHaveCount(0);

  const navigations: string[] = [];
  const onNav = (frame: { url(): string }) => {
    if (frame === page.mainFrame()) navigations.push(frame.url());
  };
  page.on('framenavigated', onNav);
  try {
    const emailInput = page.locator('[data-testid="login-email"], input[type="email"]').first();
    await emailInput.fill(EMAIL);
    await page.locator('[data-testid="login-password"], input[type="password"]').first().fill(PASSWORD);
    await clickControl(page.locator('[data-testid="login-submit"]').first());
    await expect(page).not.toHaveURL(/\/login(\?|$)/, { timeout: 30_000 });
    // Settle on whichever landing this build chooses: B lands on the Ops
    // observability view; A sends an admin account to the console bundle
    // (document navigation) and a workspace-only account to /app/home.
    await expect(page.locator(
      '[data-testid="observability-page"], [data-testid="workspace-home"], .admin-sidebar',
    ).first()).toBeVisible({ timeout: 30_000 });
  } finally {
    page.off('framenavigated', onNav);
  }
  // ONE final navigation from the login page (no intermediate hub / second hop).
  const distinct = [...new Set(navigations.map((url) => new URL(url).pathname + new URL(url).search))];
  expect(distinct.length, `post-submit navigations: ${JSON.stringify(distinct)}`).toBe(1);
  if (BUILD === 'b') {
    expect(new URL(page.url()).pathname).toBe('/app/observability');
  } else {
    expect(['/app/home', '/app/observability', '/admin/overview']).toContain(new URL(page.url()).pathname);
    if (new URL(page.url()).pathname !== '/app/observability') {
      await page.goto('/app/observability?state=attention');
    }
  }
  await gotoFleetReady(page);
  console.log(`[ops-live] direct login final navigation: ${distinct[0]} (build=${BUILD || 'unknown'})`);
});

test('signed-in deep link and refresh keep /app/observability/nodes/:nodeId', async ({ page }) => {
  test.skip(!DB_URL, 'real node fixture requires OPSWEAVE_TEST_DATABASE_URL');
  await apiLogin(page.context());
  await page.goto(`/app/observability/nodes/${NODE_ID}`);
  await expect(page.getByTestId('observability-entity')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(NODE_NAME).first()).toBeVisible({ timeout: 30_000 });
  await expect(page).toHaveURL(new RegExp(`/app/observability/nodes/${NODE_ID}$`));

  const responses: Response[] = [];
  page.on('response', (response) => {
    if (response.url().includes(`/observability/nodes/${NODE_ID}`)) responses.push(response);
  });
  await page.reload();
  await expect(page.getByTestId('observability-entity')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(NODE_NAME).first()).toBeVisible({ timeout: 30_000 });
  await expect(page).toHaveURL(new RegExp(`/app/observability/nodes/${NODE_ID}$`));
  expect(responses.some((response) => response.status() === 200), 'node read returns 200 after refresh').toBeTruthy();
});

test('logout then browser back shows no protected content', async ({ page }) => {
  await loginUi(page);
  await page.goto(`/app/observability/nodes/${NODE_ID}`);
  await expect(page.getByTestId('observability-entity')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(NODE_NAME).first()).toBeVisible();

  await logoutUi(page);
  await expect(page.getByTestId('observability-page')).toHaveCount(0);
  await expect(page.getByText(NODE_NAME)).toHaveCount(0);
  const afterLogout = await page.context().request.get(BASE_URL + OPS_PREFIX + 'observability/fleet');
  expect(afterLogout.status(), 'logout ends the server session too').toBe(401);
  await expect(afterLogout).not.toBeOK();

  await page.goBack();
  await expect(page).toHaveURL(/\/login/, { timeout: 20_000 });
  await expect(page.getByTestId('observability-page')).toHaveCount(0);
  await expect(page.getByText(NODE_NAME)).toHaveCount(0);
});

test('403/denied renders without receiving Ops data (and without Ops calls on the candidate gate)', async ({ page }) => {
  test.skip(!DB_URL, 'real grant revocation requires OPSWEAVE_TEST_DATABASE_URL');
  const ops = trackOps(page);
  psql(`DELETE FROM kernel.application_grants
        WHERE application_id = 'opsweave.ops'
          AND user_id = (SELECT id FROM kernel.users WHERE lower(email) = lower(${sqlString(EMAIL)}))`);
  try {
    await loginUi(page);
    // Through the post-login landing no Ops application request may have been made.
    expect(ops.requests, 'no Ops request while landing without a grant').toHaveLength(0);
    await expect(page.getByText(NODE_NAME)).toHaveCount(0);
    if (BUILD === 'b') {
      await expect(page.getByTestId('access-denied-page')).toBeVisible({ timeout: 20_000 });
      expect(new URL(page.url()).pathname).toMatch(/^\/app\/(403|login)$/);
      console.log('[ops-live] no-grant login rendered access-denied-page with 0 ops requests');
      // Even a direct protected route must not fetch Ops data for the candidate.
      await page.goto('/app/observability');
      await expect(page.getByTestId('access-denied-page')).toBeVisible({ timeout: 20_000 });
      expect(ops.requests, 'no Ops request on the denied candidate gate').toHaveLength(0);
      await expect(page.getByText(NODE_NAME)).toHaveCount(0);
    } else {
      // React A has no application-grant gate in its router; the server answers
      // 403 to the Ops read and the page must show no data.
      const refused = page.waitForResponse((response) => response.url().includes(OPS_PREFIX) && response.status() === 403, { timeout: 20_000 });
      await page.goto('/app/observability');
      expect((await refused).status()).toBe(403);
      await expect(page.getByTestId('observability-page')).toBeVisible();
      await expect(page.getByText(NODE_NAME)).toHaveCount(0);
      console.log('[ops-live] no-grant Ops route answered 403 and rendered no data (React A)');
    }
  } finally {
    psql(`INSERT INTO kernel.application_grants (application_id, user_id)
          SELECT 'opsweave.ops', id FROM kernel.users WHERE lower(email) = lower(${sqlString(EMAIL)})
          ON CONFLICT DO NOTHING`);
  }
});

test('revoked grant rejects the next read; restoring it re-reads', async ({ page }) => {
  test.skip(!DB_URL, 'real grant revocation requires OPSWEAVE_TEST_DATABASE_URL');
  const ops = trackOps(page);
  await loginUi(page);
  await gotoObservability(page);

  psql(`DELETE FROM kernel.application_grants
        WHERE application_id = 'opsweave.ops'
          AND user_id = (SELECT id FROM kernel.users WHERE lower(email) = lower(${sqlString(EMAIL)}))`);
  try {
    ops.reset();
    let refused: Response | null = null;
    if (BUILD !== 'b') {
      // React A has no application-grant gate in its router; the server answers 403
      // to the next read and the page must clear its data.
      const waiting = page.waitForResponse((response) => response.url().includes(OPS_PREFIX) && response.status() === 403, { timeout: 20_000 });
      await page.reload();
      refused = await waiting;
    } else {
      await page.reload();
    }
    if (BUILD === 'b') {
      await expect(page.getByTestId('access-denied-page')).toBeVisible({ timeout: 20_000 });
      expect(ops.requests, 'no Ops read after revocation on the candidate gate').toHaveLength(0);
    } else {
      expect(refused?.status(), 'first read after revocation is refused by the server').toBe(403);
      const observed = await page.waitForResponse((response) => response.url().includes(OPS_PREFIX) && response.status() === 403, { timeout: 5_000 }).catch(() => null);
      expect(refused || observed).not.toBeNull();
    }
    await expect(page.getByText(NODE_NAME)).toHaveCount(0);
    console.log(`[ops-live] revoked grant: ${BUILD === 'b' ? 'candidate gate' : 'server 403'} -> no data visible`);

    psql(`INSERT INTO kernel.application_grants (application_id, user_id)
          SELECT 'opsweave.ops', id FROM kernel.users WHERE lower(email) = lower(${sqlString(EMAIL)})
          ON CONFLICT DO NOTHING`);
    await page.reload();
    await gotoFleetReady(page);
    await expect(page.getByText(NODE_NAME).first()).toBeVisible({ timeout: 30_000 });
    console.log('[ops-live] restored grant: re-read shows the node again');
  } finally {
    psql(`INSERT INTO kernel.application_grants (application_id, user_id)
          SELECT 'opsweave.ops', id FROM kernel.users WHERE lower(email) = lower(${sqlString(EMAIL)})
          ON CONFLICT DO NOTHING`);
  }
});

test('missing static asset is 404 and a reload recovers the live page', async ({ page, request }) => {
  const missing = await request.get(`/app/assets/zeus-live-missing-${Date.now()}.js`);
  expect(missing.status()).toBe(404);
  expect(missing.headers()['content-type'] ?? '').not.toContain('text/html');

  await apiLogin(page.context());
  await gotoObservability(page);
  const navigation = await page.reload();
  expect(navigation?.status(), 'reload of the live observability route is a real document response').toBe(200);
  await gotoFleetReady(page);
});

test('account switch clears the previous owner remembered path', async ({ page }) => {
  test.skip(!DB_URL, 'account switch requires OPSWEAVE_TEST_DATABASE_URL');
  const stamp = Date.now();
  const secondEmail = `zeus-switch-${stamp}@opsweave.invalid`;
  const secondPassword = `Zeus!Switch-${stamp}`;

  const adminSession = await playwrightRequest.newContext({ baseURL: BASE_URL });
  try {
    const login = await adminSession.post(BASE_URL + '/api/v1/auth/login', { data: { email: EMAIL, password: PASSWORD } });
    expect(login.ok()).toBeTruthy();
    const { csrfToken } = await login.json() as { csrfToken: string };
    const created = await adminSession.post(BASE_URL + '/api/v1/users', {
      headers: { 'x-csrf-token': csrfToken },
      data: { email: secondEmail, displayName: 'Zeus Switch', password: secondPassword, role: 'viewer' },
    });
    expect([200, 201]).toContain(created.status());
    const { id } = await created.json() as { id: string };
    psql(`INSERT INTO kernel.application_grants (application_id, user_id) VALUES ('opsweave.ops', ${sqlString(id)}) ON CONFLICT DO NOTHING`);

    // First owner records a node deep link in the surface memory.
    await loginUi(page);
    await page.goto(`/app/observability/nodes/${NODE_ID}`);
    await expect(page.getByTestId('observability-entity')).toBeVisible({ timeout: 30_000 });
    const remembered = await page.evaluate(() => window.localStorage.getItem('opsweave-surface-path:workspace'));
    expect(remembered, 'first owner remembered the node path').toContain(`/observability/nodes/${NODE_ID}`);

    await logoutUi(page);
    await loginUi(page, secondEmail, secondPassword);
    const landing = new URL(page.url());
    expect(landing.pathname, 'second account does not land on the first owner path').not.toContain(`/nodes/${NODE_ID}`);
    // Wait for either landing page, then verify the remembered path was cleared.
    await expect(page.locator('[data-testid="observability-page"], [data-testid="workspace-home"]').first()).toBeVisible({ timeout: 30_000 });
    if (BUILD !== 'b') await page.goto('/app/observability?state=attention');
    await gotoFleetReady(page);
    const afterSwitch = await page.evaluate(() => ({
      owner: window.localStorage.getItem('opsweave-surface-owner'),
      path: window.localStorage.getItem('opsweave-surface-path:workspace'),
    }));
    expect(afterSwitch.owner).not.toBe(EMAIL);
    expect(afterSwitch.path ?? '').not.toContain(`/nodes/${NODE_ID}`);
    console.log(`[ops-live] account switch landing=${landing.pathname} cleared previous path`);
  } finally {
    await adminSession.dispose();
    if (DB_URL) {
      psql(`DELETE FROM kernel.application_grants WHERE application_id='opsweave.ops' AND user_id IN (SELECT id FROM kernel.users WHERE lower(email)=lower(${sqlString(secondEmail)}))`);
      psql(`DELETE FROM kernel.sessions WHERE user_id IN (SELECT id FROM kernel.users WHERE lower(email)=lower(${sqlString(secondEmail)}))`);
      psql(`DELETE FROM kernel.users WHERE lower(email)=lower(${sqlString(secondEmail)})`);
    }
  }
});

/**
 * [FIXTURE — NOT LIVE, NOT_RUN] Cases that need stubbed/delayed APIs are
 * deliberately NOT part of this live suite and are not claimed by it:
 *   - A->B->A delayed history race
 *   - stale 401 after account switch
 *   - timeout / offline / 429 / 503
 *   - hidden / visible with stubbed requests
 * The benchmark separately records a live-API hidden/visible check (DOM
 * visibility simulation, no API interception); that is not a fixture case and
 * does not claim the stubbed failure variants above.
 */
