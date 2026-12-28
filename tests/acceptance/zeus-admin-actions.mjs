// Invoked only by zeus-admin-actions.py. Two fresh contexts, one disposable
// Kernel. Never log assertion errors, traffic, identities or page contents.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, expect } from '@playwright/test';

const users = '/api/v1/users';
const me = '/api/v1/auth/me';
const login = '/api/v1/auth/login';
const logout = '/api/v1/auth/logout';
const access = '/admin/access';
const displayName = 'Temporary viewer';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const button = (root, id) => root.getByTestId(id).locator('button');
let stage = 'input';
let status = 0;
function step(name) { stage = name; status = 0; }

async function open(browser, origin) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 }, acceptDownloads: false, serviceWorkers: 'block',
  });
  let rejected = false;
  let adminReads = false;
  let permit = null;
  let changes = 0;
  let userReads = 0;
  let awaitingReadback = false;
  const reads = new Set([users, '/api/v1/publishers', '/api/v1/extensions', '/api/v1/overview']);
  await context.routeWebSocket('**/*', socket => { rejected = true; return socket.close(); });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname + url.search;
    if (!rejected && url.origin === origin && !url.username && !url.password && !request.redirectedFrom()) {
      if (request.method() === 'GET') {
        if (adminReads && path === users) {
          userReads++;
          if (awaitingReadback) {
            // Pause the GET before delivery. The action must still be
            // pending and there must be no optimistic success notice.
            awaitingReadback = false;
            try {
              assert.equal(await page.locator('[data-testid="confirm-dialog"][data-confirm-state="pending"]').count(), 1);
              assert.equal(await page.getByTestId('access-result').count(), 0);
            } catch {
              rejected = true;
              return route.abort();
            }
          }
        }
        if ([access, '/admin/403', '/admin/login', '/favicon.ico', '/favicon.svg', me].includes(path)
          || /^\/admin\/assets\/[\w.-]+$/.test(path) || (adminReads && reads.has(path))) return route.continue();
      }
      if (permit && path === permit.path && request.method() === permit.method) {
        try {
          if (permit.method !== 'GET') {
            const headers = request.headers();
            if (path !== login) assert.ok(headers['x-csrf-token']);
            if (path === users) assert.ok(headers['idempotency-key']);
            assert.deepEqual(request.postDataJSON(), permit.body);
            if (path === users || path.startsWith(users + '/')) changes++;
          }
          const interrupt = permit.interrupt;
          permit = null;
          return interrupt ? interrupt(route) : route.continue();
        } catch { /* Reject a mismatched write before it reaches the Kernel. */ }
      }
    }
    rejected = true;
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on('pageerror', () => { rejected = true; });
  const response = (path, method = 'GET') => page.waitForResponse(
    r => r.url() === origin + path && r.request().method() === method);
  function clean() { assert.ok(!rejected && !permit && !awaitingReadback); }

  async function send(control, path, body, expected = 200, method = 'POST') {
    clean();
    permit = { method, path, body };
    const [reply] = await Promise.all([response(path, method), control.click()]);
    status = reply.status();
    assert.equal(status, expected);
    clean();
    return reply;
  }

  async function interruptPatch(control, path, body, fault) {
    clean();
    assert.ok(adminReads && (fault === 'before' || fault === 'after'));
    const readsBefore = userReads;
    let saved = null;
    let dropped = false;
    permit = { method: 'PATCH', path, body, interrupt: async route => {
      try {
        if (fault === 'after') {
          // Forward the original local PATCH exactly once. Only the harness
          // sees the real reply. Never fulfill it or replace browser data.
          const reply = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 4_500 });
          try {
            status = reply.status();
            assert.equal(status, 200);
            saved = await reply.json();
            assert.equal(path, users + '/' + saved.id);
            assert.equal(saved.disabled, body.disabled);
          } finally { await reply.dispose(); }
        }
        assert.equal(userReads, readsBefore);
        awaitingReadback = true;
        dropped = true;
      } catch { rejected = true; }
      return route.abort('failed');
    } };
    const [failed, refreshed] = await Promise.all([
      page.waitForEvent('requestfailed', r => r.method() === 'PATCH' && r.url() === origin + path),
      response(users), control.click(),
    ]);
    clean();
    assert.ok(dropped && failed.failure());
    assert.equal(await failed.response(), null);
    assert.equal(userReads, readsBefore + 1);
    assert.equal(!!saved, fault === 'after');
    return { saved, refreshed };
  }

  async function signIn(account, role, expected = 200) {
    await expect(page.getByTestId('login-page')).toBeVisible();
    await page.getByTestId('login-email').fill(account.email);
    await page.getByTestId('login-password').fill(account.password);
    adminReads = role === 'admin';
    const reply = await send(button(page, 'login-submit'), login, account, expected);
    if (expected === 401) {
      await expect(page.getByTestId('login-error')).toBeVisible();
      await expect(page.getByTestId('login-password')).toHaveValue('');
      return;
    }
    const value = await reply.json();
    assert.match(value.user.id, uuid);
    assert.equal(value.user.email, account.email);
    assert.equal(value.user.role, role);
    assert.equal(value.access.allowedSurfaces.includes('admin'), adminReads);
    assert.equal(value.access.capabilities.includes('platform:access'), adminReads);
    if (adminReads) {
      await expect(page).toHaveURL(origin + access);
      await expect(button(page, 'access-add-user')).toBeEnabled();
    } else {
      await expect(page.getByTestId('forbidden-panel')).toBeVisible();
      await expect(page.getByTestId('access-page')).toHaveCount(0);
      await expect(page.locator('[data-user]')).toHaveCount(0);
      await expect(page.getByTestId('access-add-publisher')).toHaveCount(0);
    }
    clean();
    return value.user.id;
  }

  async function signOut() {
    await send(button(page, adminReads ? 'sign-out' : 'forbidden-sign-out'), logout, {});
    adminReads = false;
    await expect(page.getByTestId('login-page')).toBeVisible();
    await expect(page.getByTestId('login-logout-unconfirmed')).toHaveCount(0);
    await expect(page.getByTestId('access-users')).toHaveCount(0);
    clean();
  }

  async function viewerDenied() {
    // Separately exercise the real read gate. No list is allowed through
    // during normal viewer navigation, even if the request would fail.
    clean();
    assert(!adminReads);
    permit = { method: 'GET', path: users };
    const denied = await page.evaluate(async path => {
      const result = await fetch(path, { cache: 'no-store', redirect: 'error' });
      return { status: result.status, code: (await result.json()).code };
    }, users);
    status = denied.status;
    assert.deepEqual(denied, { status: 403, code: 'FORBIDDEN' });
    clean();
  }

  await page.goto(origin + access, { waitUntil: 'domcontentloaded' });
  await expect(page.getByTestId('login-email')).toBeVisible();
  clean();
  return { page, response, send, interruptPatch, signIn, signOut, clean, viewerDenied,
    changes: () => changes, userReads: () => userReads };
}

async function exercise(browser, origin, admin, viewer) {
  step('admin-sign-in');
  const manager = await open(browser, origin);
  const { page } = manager;
  const adminId = await manager.signIn(admin, 'admin');
  const row = id => page.locator('tr[data-user="' + id + '"]');
  await expect(row(adminId)).toBeVisible();
  await expect(row(adminId).getByTestId('access-user-toggle')).toHaveCount(0);
  await expect(page.locator('tr[data-user]')).toHaveCount(2);

  async function change(control, disabled, id, fault) {
    const body = id ? { disabled } : { ...viewer, displayName, role: 'viewer' };
    const path = id ? users + '/' + id : users;
    const readsBefore = manager.userReads();
    const changesBefore = manager.changes();
    let saved, refreshed;
    if (fault) {
      assert.match(id, uuid);
      assert.notEqual(id, adminId);
      ({ saved, refreshed } = await manager.interruptPatch(control, path, body, fault));
    } else {
      const [reply, checked] = await Promise.all([
        manager.send(control, path, body, 200, id ? 'PATCH' : 'POST'), manager.response(users),
      ]);
      saved = await reply.json();
      refreshed = checked;
    }
    assert.equal(refreshed.status(), 200);
    const list = await refreshed.json();
    assert.equal(list.length, 3);
    const unchanged = fault === 'before';
    const expected = unchanged ? !disabled : disabled;
    const account = unchanged ? list.find(item => item.id === id) : saved;
    assert.match(account.id, uuid);
    assert.notEqual(account.id, adminId);
    if (id) assert.equal(account.id, id);
    assert.equal(account.email, viewer.email);
    assert.equal(account.role, 'viewer');
    assert.equal(account.displayName, displayName);
    assert.equal(account.disabled, expected);
    assert.ok(list.some(item => item.id === '00000000-0000-4000-8000-0000000000a1'
      && item.role === 'viewer' && item.email === 'automation@opsweave.invalid'));
    assert.deepEqual(list.find(item => item.id === account.id), account);
    assert.ok(list.some(item => item.id === adminId && item.role === 'admin' && !item.disabled));
    if (unchanged) {
      const modal = page.getByTestId('confirm-dialog');
      await expect(modal.locator('[data-confirm-error]')).toHaveAttribute('data-outcome', 'unchanged');
      await expect(page.getByTestId('access-result')).toHaveCount(0);
      await expect(modal.locator('[data-confirm-submit]')).toHaveCount(0);
      await button(modal, 'access-cancel').click();
    } else {
      await expect(page.getByTestId('access-result')).toBeVisible();
    }
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(row(account.id).locator('[data-status]')).toHaveAttribute('data-status', expected ? 'DISABLED' : 'READY');
    assert.equal(manager.changes(), changesBefore + 1);
    if (fault) assert.equal(manager.userReads(), readsBefore + 1);
    await expect(row(adminId).getByTestId('access-user-toggle')).toHaveCount(0);
    manager.clean();
    return account.id;
  }

  step('create');
  await button(page, 'access-add-user').click();
  const create = page.getByTestId('access-create-dialog');
  await create.getByTestId('access-name').fill(displayName);
  await create.getByTestId('access-email').fill(viewer.email);
  await create.getByTestId('access-role').selectOption('viewer');
  await create.getByTestId('access-password').fill(viewer.password);
  const viewerId = await change(button(create, 'access-submit'), false);
  await expect(page.getByTestId('access-password')).toHaveCount(0);

  step('viewer-denied');
  const other = await open(browser, origin);
  assert.equal(await other.signIn(viewer, 'viewer'), viewerId);
  await other.viewerDenied();
  await button(other.page, 'forbidden-retry').click();
  await expect(other.page.getByTestId('forbidden-retry-result')).toHaveAttribute('data-still-denied', 'true');

  step('cancel-disable');
  await page.bringToFront();
  const toggle = button(row(viewerId), 'access-user-toggle');
  const dialog = page.getByTestId('confirm-dialog');
  const confirm = dialog.locator('button[data-confirm-submit]');
  await toggle.click();
  await expect(confirm).toHaveAttribute('data-danger', 'true');
  await button(dialog, 'access-cancel').click();
  await expect(dialog).toHaveCount(0);
  assert.equal(manager.changes(), 1);
  manager.clean();

  async function checkViewerSession(expected) {
    const current = await other.page.evaluate(async path => {
      const result = await fetch(path, { cache: 'no-store', redirect: 'error' });
      if (!result.ok) return { status: result.status };
      const { user } = await result.json();
      return { status: result.status, id: user.id, role: user.role };
    }, me);
    status = current.status;
    assert.deepEqual(current, expected === 200
      ? { status: 200, id: viewerId, role: 'viewer' } : { status: expected });
    other.clean();
  }

  async function cycle(fault) {
    step(fault ? 'disable-lost' : 'disable');
    await page.bringToFront();
    await toggle.click();
    await expect(confirm).toHaveAttribute('data-danger', 'true');
    await change(confirm, true, viewerId, fault);
    step(fault ? 'revoked-session-lost' : 'revoked-session');
    const [expired] = await Promise.all([
      other.response(me), other.page.goto(origin + access, { waitUntil: 'domcontentloaded' }),
    ]);
    status = expired.status();
    assert.equal(status, 401);
    await expect(other.page.getByTestId('login-page')).toBeVisible();
    await expect(other.page.getByTestId('forbidden-panel')).toHaveCount(0);
    step(fault ? 'disabled-login-lost' : 'disabled-login');
    await other.signIn(viewer, 'viewer', 401);

    step(fault ? 'restore-lost' : 'restore');
    await page.bringToFront();
    await toggle.click();
    await expect(confirm).toHaveAttribute('data-danger', 'false');
    await change(confirm, false, viewerId, fault);
    step(fault ? 'restored-login-lost' : 'restored-login');
    await checkViewerSession(401);
    assert.equal(await other.signIn(viewer, 'viewer'), viewerId);
    await other.viewerDenied();
  }

  await cycle();
  step('disable-not-delivered');
  await page.bringToFront();
  await toggle.click();
  await expect(confirm).toHaveAttribute('data-danger', 'true');
  await change(confirm, true, viewerId, 'before');
  await checkViewerSession(200);
  await other.viewerDenied();
  await cycle('after');
  await other.signOut();

  // Reuse the former administrator's actual tab and storage, not a clean
  // context. The second login must not revive the privileged data or actions.
  step('switch-account');
  await page.bringToFront();
  await manager.signOut();
  assert.equal(await manager.signIn(viewer, 'viewer'), viewerId);
  await manager.viewerDenied();
  await manager.signOut();
  manager.clean();
  other.clean();
  // Three ordinary writes, one pre-delivery abort and two dropped replies.
  assert.equal(manager.changes(), 6);
  assert.equal(other.changes(), 0);
}

try {
  const { origin, admin, viewer } = JSON.parse(readFileSync(0, 'utf8'));
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(new URL(origin).origin, origin);
  assert.equal(admin.email, 'manager@example.invalid');
  assert.equal(viewer.email, 'viewer@example.invalid');
  for (const account of [admin, viewer]) assert.match(account.password, /^[a-zA-Z0-9_-]{32}$/);
  step('browser');
  const browser = await chromium.launch({ args: ['--disable-background-networking', '--no-proxy-server'] });
  try { await exercise(browser, origin, admin, viewer); }
  finally { await browser.close(); }
  console.log('admin-actions-ok');
} catch {
  console.log('admin-actions-failed', stage, status);
  process.exitCode = 1;
}
