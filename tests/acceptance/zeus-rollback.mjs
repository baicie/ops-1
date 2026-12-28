// Driven over private pipes by zeus-rollback.py. No URL, credentials or output
// directories from the environment. Never log Playwright errors or page data.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { chromium, expect } from '@playwright/test';
import ts from 'typescript';
import { adminMenu } from '../ui/support/admin-menu.mjs';

const overview = '/admin/overview';
const home = '/app/home';
const fleet = '/app/observability?state=attention';
const login = '/api/v1/auth/login';
const baseline = process.argv[2] === '--initial-baseline';
const write = process.argv[2] === '--rollback-write' || (baseline && process.argv[3] === '--check-write');
const access = '/admin/access';
const users = '/api/v1/users';
const publishers = '/api/v1/publishers';
const platformOnly = process.argv[2] === '--platform-only' || (baseline && process.argv[3] === '--platform-only');
const screenshots = platformOnly && process.argv[3] === '--screens';
const absent = new Map([
  ['/api/v1/incidents', 'BUSINESS_ROUTE_NOT_BUILT'],
  ['/api/v1/business-workspaces', 'BUSINESS_ROUTE_NOT_BUILT'],
  ['/api/v1/telemetry/sources', 'BUSINESS_ROUTE_NOT_BUILT'],
  ['/api/v1/apps/opsweave.ops/observability/fleet', 'NOT_FOUND'],
  ['/api/v1/apps/opsweave.ops/incidents', 'NOT_FOUND'],
]);
const reads = new Map([
  [overview, '/api/v1/overview'],
  [home, '/api/v1/version'],
  [fleet, '/api/v1/apps/opsweave.ops/observability/fleet'],
]);
const allowed = new Set([...reads.keys(), ...reads.values(), '/admin/login', '/favicon.ico', '/favicon.svg',
  '/api/v1/auth/me', '/api/v1/extensions', '/api/v1/diagnostics', '/api/v1/applications']);
if (platformOnly) {
  for (const path of [home, fleet, ...absent.keys()]) allowed.delete(path);
}
const timeout = 15_000;
const sha = body => createHash('sha256').update(body).digest('hex');
let stage = 'input';
let browser, origin, user, uid, viewerId;
let rejected = false;

async function isolated() {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 }, serviceWorkers: 'block', colorScheme: 'light',
  });
  context.setDefaultTimeout(timeout);
  const session = { context, loginAllowed: false, paused: false, assets: new Set(), probe: null };
  context.on('page', page => page.on('pageerror', () => { rejected = true; }));
  await context.routeWebSocket('**/*', socket => { rejected = true; return socket.close(); });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const target = url.pathname + url.search;
    if (url.origin === origin && !url.username && !url.password && !rejected) {
      const check = session.viewer;
      if (write && check && !session.paused && !request.redirectedFrom()
          && request.frame() === check.page.mainFrame()) {
        if (request.method() === 'GET' && [access, users, publishers].includes(target)) {
          if (target === users) {
            check.reads++;
            if (check.dropped) {
              // No optimistic confirmation before the independent list GET.
              try {
                assert.equal(await check.page.locator('[data-testid="confirm-dialog"][data-confirm-state="pending"]').count(), 1);
                assert.equal(await check.page.getByTestId('access-result').count(), 0);
              } catch {
                rejected = true;
                return route.abort();
              }
            }
          }
          return route.continue();
        }
        if (check.armed && request.method() === 'PATCH' && target === users + '/' + viewerId) {
          check.armed = false;
          try {
            assert.equal(request.resourceType(), 'fetch');
            assert.ok(request.headers()['x-csrf-token']);
            assert.deepEqual(request.postDataJSON(), { disabled: true });
            // Forward once to the private Kernel. Only the driver sees its reply.
            const saved = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 4_500 });
            try {
              assert.equal(saved.status(), 200);
              assert.deepEqual(await saved.json(), { ...check.initial, disabled: true });
              check.dropped = true;
            } finally { await saved.dispose(); }
          } catch { rejected = true; }
          return route.abort('failed');
        }
      }
      if (platformOnly && !session.paused && request.method() === 'GET' && request.resourceType() === 'fetch'
          && !request.redirectedFrom() && session.absent?.delete(target)) return route.continue();
      if (request.method() === 'GET' && (allowed.has(target) || session.assets.has(target))) {
        if (session.paused) return route.abort('internetdisconnected');
        return route.continue();
      }
      // One missing URL, only in the old document making the deliberate probe.
      const probe = session.probe;
      if (request.method() === 'GET' && !session.paused && probe?.target === target && !probe.seen
          && request.resourceType() === probe.kind && request.frame() === probe.frame && !request.redirectedFrom()) {
        probe.seen = true;
        return route.continue();
      }
      if (session.loginAllowed && !session.paused && request.method() === 'POST' && target === login) {
        session.loginAllowed = false;
        try {
          assert.deepEqual(request.postDataJSON(), user);
          return route.continue();
        } catch { /* Reject a different identity or unexpected payload. */ }
      }
    }
    rejected = true;
    return route.abort();
  });
  return session;
}

async function identity(page) {
  // Return only a boolean to the driver. Never copy session or CSRF to the report.
  assert.equal(new URL(page.url()).origin, origin);
  assert.ok(await page.evaluate(async ({ id, platform }) => {
    const reply = await fetch('/api/v1/auth/me', { cache: 'no-store', redirect: 'error' });
    if (reply.status !== 200) return false;
    const body = await reply.json();
    const hasOps = body.applications.applications.some(item => item.applicationId === 'opsweave.ops');
    return body.user.id === id && body.user.role === 'admin' && body.session.viaCookie === true
      && body.access.allowedSurfaces.includes('admin') && body.access.capabilities.includes('platform:access')
      && (platform ? !hasOps : hasOps && body.access.allowedSurfaces.includes('workspace'))
      && !body.applications.denied.includes('opsweave.ops');
  }, { id: uid, platform: platformOnly }));
}

async function verifyPlatform(session, page) {
  stage = 'platform-catalog';
  assert.ok(await page.evaluate(async () => {
    const response = await fetch('/api/v1/applications', { cache: 'no-store', redirect: 'error' });
    if (response.status !== 200) return false;
    const body = await response.json();
    return !body.applications.some(item => item.applicationId === 'opsweave.ops')
      && !body.denied.includes('opsweave.ops');
  }));
  stage = 'platform-business';
  session.absent = new Set(absent.keys());
  assert.ok(await page.evaluate(async entries => {
    for (const [path, code] of entries) {
      const response = await fetch(path, { cache: 'no-store', redirect: 'error' });
      if (response.status !== 404 || !response.headers.get('content-type')?.startsWith('application/json')) return false;
      const body = await response.json();
      if (body.code !== code || body.retryable !== false || !body.requestId) return false;
    }
    return true;
  }, [...absent]));
  assert.equal(session.absent.size, 0);
  await platformMenu(page);
}

async function platformMenu(page) {
  stage = 'platform-menu';
  await adminMenu(page);
  await expect(page.getByTestId('sign-out')).toBeVisible();
  stage = 'platform-unavailable-link';
  assert.equal(await page.getByTestId('surface-switch-workspace').count(), 0);
  assert.equal(await page.locator('a[href^="/app/"]').count(), 0);
}

async function capturePlatform(page, current) {
  for (const [width, height] of [[390, 844], [1024, 768], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    for (const theme of ['light', 'dark']) for (const lang of ['en', 'zh-CN']) {
      stage = 'platform-appearance';
      await page.evaluate(({ theme, lang }) => {
        localStorage.setItem('opsweave-locale', lang);
        localStorage.setItem('opsweave-theme', theme);
      }, { theme, lang });
      await navigate(page, overview, current, () => page.reload());
      await platformMenu(page);
      stage = 'platform-geometry';
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      assert.ok(await page.evaluate(async () => {
        await document.fonts.ready;
        return document.documentElement.scrollWidth <= innerWidth;
      }));
      await page.screenshot({
        path: 'screens/' + [current.build, width, theme, lang].join('-') + '.png', animations: 'disabled',
        mask: [page.getByTestId('signed-in-as')],
      });
    }
  }
}

async function control(page, id) {
  const host = page.getByTestId(id);
  // Verifies implementation identity independently of the supplied A/B names.
  const button = host.locator('button');
  await expect(button).toBeVisible({ timeout });
  assert.equal(await host.evaluate(el => el.localName), 'zw-button');
  return button;
}

function response(page, path) {
  return page.waitForResponse(r => r.url() === origin + path, { timeout });
}

async function loaded(page, path) {
  await expect(page).toHaveURL(origin + path, { timeout });
  if (path === home) {
    await expect(page.getByTestId('workspace-home')).toBeVisible({ timeout });
    await expect(page.getByTestId('business-platform')).toHaveAttribute('data-state', 'ready', { timeout });
  } else if (path === overview) {
    await expect(page.getByTestId('overview-observed')).toBeVisible({ timeout });
  } else if (path === access) {
    stage = 'viewer-rows';
    await expect(page.locator('tr[data-user]')).toHaveCount(3, { timeout });
  } else {
    await expect(page.getByTestId('observability-page')).toBeVisible({ timeout });
    await expect(page.getByTestId('observability-empty-fleet')).toBeVisible({ timeout });
  }
  if (platformOnly) await adminMenu(page);
  if (path === access) stage = 'viewer-controls';
  await control(page, path.startsWith('/app/') ? 'theme-switch' : 'theme-toggle');
  if (path === access) stage = 'viewer-identity';
  await identity(page);
}

async function navigate(page, path, current, action, anonymous = false) {
  const bundle = path.startsWith('/admin/') ? current.assets.admin : current.assets.app;
  const [html, script, style, data] = await Promise.all([
    response(page, path), response(page, bundle.module), response(page, bundle.style),
    anonymous ? response(page, '/api/v1/auth/me') : response(page, path === access ? publishers : reads.get(path)),
    action(),
  ]);
  assert.equal(html.request().resourceType(), 'document');
  assert.equal(script.request().resourceType(), 'script');
  assert.equal(style.request().resourceType(), 'stylesheet');
  let scriptBytes;
  for (const [reply, expected] of [
    [html, bundle.html], [script, bundle.files[bundle.module]], [style, bundle.files[bundle.style]],
  ]) {
    assert.equal(reply.status(), 200);
    const bytes = await reply.body();
    assert.equal(sha(bytes), expected);
    if (reply === script) scriptBytes = bytes;
  }
  assert.equal(data.status(), anonymous ? 401 : 200);
  if (path === fleet) assert.deepEqual((await data.json()).nodes, []);
  if (!anonymous) await loaded(page, path);
  return scriptBytes;
}

function activate(session, current) {
  session.assets = new Set(Object.values(current.assets).flatMap(bundle => Object.keys(bundle.files)));
}

// Pin the actual literal lazy edges returned by the gateway. A shared chunk
// may survive a release unchanged, so select the obsolete URL only on resume.
function lazyTargets(current, app, bytes) {
  const bundle = current.assets[app];
  const entry = ts.createSourceFile('entry.js', bytes.toString('utf8'), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  assert.equal(entry.parseDiagnostics.length, 0);
  const targets = new Set();
  const stack = [entry];
  while (stack.length) {
    const node = stack.pop();
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
        && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0])) {
      const specifier = node.arguments[0].text;
      if (specifier.startsWith('./') && specifier.endsWith('.js')) {
        const target = '/' + app + '/assets/' + specifier.slice(2);
        assert.ok(Object.hasOwn(bundle.files, target) && target !== bundle.module);
        assert.equal(new URL(specifier, origin + bundle.module).href, origin + target);
        targets.add(target);
      }
    }
    ts.forEachChild(node, child => { stack.push(child); });
  }
  return [...targets].sort();
}

async function missingAsset(session, page, target, kind) {
  assert.ok(!session.assets.has(target));
  // The native button chunk has already been imported during login. A fresh
  // same-origin module map forces a real script request without changing the
  // old page's URL, state or cache keys. Never give the frame a network URL.
  const child = kind === 'script' ? await page.evaluateHandle(() => {
    const frame = document.createElement('iframe');
    frame.hidden = true;
    document.body.append(frame);
    return frame;
  }) : null;
  try {
    const frame = child ? await child.asElement().contentFrame() : page.mainFrame();
    assert.ok(frame);
    if (child) {
      assert.equal(frame.parentFrame(), page.mainFrame());
      assert.equal(frame.url(), 'about:blank');
    }
    const probe = { target, kind, frame, seen: false };
    session.probe = probe;
    const [reply, failed] = await Promise.all([
      response(page, target),
      frame.evaluate(async ({ url, kind }) => {
        if (kind === 'fetch') {
          const result = await fetch(url, { cache: 'no-store', redirect: 'error' });
          return result.status === 404;
        }
        try {
          await import(url);
          return false;
        } catch (error) {
          return error instanceof TypeError;
        }
      }, { url: origin + target, kind }),
    ]);
    assert.ok(probe.seen && failed && !reply.fromServiceWorker());
    assert.equal(reply.request().resourceType(), kind);
    assert.equal(reply.status(), 404);
    assert.doesNotMatch(reply.headers()['content-type'] ?? '', /text\/html/i);
  } finally {
    session.probe = null;
    if (child) {
      await child.evaluate(el => el.remove());
      await child.dispose();
    }
  }
}

async function checkViewer(session, current) {
  stage = 'viewer-list';
  const page = await session.context.newPage();
  const check = session.viewer = { page, reads: 0, armed: false, dropped: false };
  const [list] = await Promise.all([
    response(page, users), navigate(page, access, current, () => page.goto(origin + access)),
  ]);
  stage = 'viewer-account';
  assert.equal(list.status(), 200);
  const rows = await list.json();
  assert.equal(rows.length, 3);
  const initial = check.initial = rows.find(item => item.id === viewerId);
  assert.equal(initial.email, 'viewer@example.invalid');
  assert.equal(initial.role, 'viewer');
  assert.equal(initial.displayName, 'Temporary viewer');
  assert.equal(initial.disabled, current.phase === 'restore');
  const row = page.locator('tr[data-user="' + viewerId + '"]');
  const status = row.locator('[data-status]');
  await expect(status).toHaveAttribute('data-status', initial.disabled ? 'DISABLED' : 'READY');
  if (current.phase === (baseline ? 'initial' : 'upgrade')) {
    stage = 'viewer-disable';
    await row.getByTestId('access-user-toggle').locator('button').click();
    const dialog = page.getByTestId('confirm-dialog');
    const submit = dialog.locator('button[data-confirm-submit]');
    await expect(submit).toHaveAttribute('data-danger', 'true');
    const before = check.reads;
    stage = 'viewer-drop';
    check.armed = true;
    const [failed, refreshed] = await Promise.all([
      page.waitForEvent('requestfailed', r => r.method() === 'PATCH' && r.url() === origin + users + '/' + viewerId),
      response(page, users), submit.click(),
    ]);
    stage = 'viewer-readback';
    assert.ok(check.dropped && !check.armed && failed.failure());
    assert.equal(await failed.response(), null);
    assert.equal(refreshed.status(), 200);
    const observed = await refreshed.json();
    assert.equal(observed.length, 3);
    assert.deepEqual(observed.find(item => item.id === viewerId), { ...initial, disabled: true });
    await expect(page.getByTestId('access-result')).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await expect(status).toHaveAttribute('data-status', 'DISABLED');
    assert.equal(check.reads, before + 1);
  }
  await page.close();
  session.viewer = null;
}

async function fresh(current) {
  stage = 'anonymous';
  const session = await isolated();
  activate(session, current);
  const { context } = session;
  const admin = await context.newPage();
  await navigate(admin, overview, current, () => admin.goto(origin + overview), true);
  const button = await control(admin, 'login-submit');
  assert.equal(new URL(admin.url()).origin, origin);
  assert.equal(new URL(admin.url()).pathname, '/admin/login');
  stage = 'sign-in';
  await admin.locator('input[type="email"]').fill(user.email);
  await admin.locator('input[type="password"]').fill(user.password);
  session.loginAllowed = true;
  const [signed, read] = await Promise.all([response(admin, login), response(admin, reads.get(overview)), button.click()]);
  assert.ok(!session.loginAllowed && signed.status() === 200 && read.status() === 200);
  await loaded(admin, overview);

  let script;
  if (platformOnly) {
    await verifyPlatform(session, admin);
    if (screenshots && current.phase !== 'restore') await capturePlatform(admin, current);
    stage = 'platform-refresh';
    script = await navigate(admin, overview, current, () => admin.reload());
  } else {
    for (const path of [home, overview]) {
      stage = path === home ? 'to-workspace' : 'to-admin';
      const link = admin.getByTestId(path === home ? 'surface-switch-workspace' : 'workspace-to-admin');
      await expect(link).toHaveAttribute('href', path);
      script = await navigate(admin, path, current, () => link.click());
    }
  }
  const tabs = [[admin, overview, 'admin', script]];
  if (!platformOnly) {
    stage = 'fleet';
    const ops = await context.newPage();
    const opsScript = await navigate(ops, fleet, current, () => ops.goto(origin + fleet));
    tabs.push([ops, fleet, 'app', opsScript]);
  }
  if (write) await checkViewer(session, current);
  session.tabs = [];
  for (const [page, path, app, bytes] of tabs) {
    const start = await page.evaluate(() => performance.timeOrigin);
    stage = 'pin-' + app + '-module';
    const lazy = lazyTargets(current, app, bytes);
    session.tabs.push({ page, path, app, start, module: current.assets[app].module, lazy });
  }
  // Freeze all browser traffic before allowing Python to release the port.
  session.paused = true;
  await context.setOffline(true);
  return session;
}

async function resume(session, current) {
  activate(session, current);
  session.paused = false;
  await session.context.setOffline(false);
  const recovered = {};
  for (const { page, path, app, start, module, lazy } of session.tabs) {
    stage = path === overview ? 'old-admin' : 'old-fleet';
    await page.bringToFront();
    assert.equal(await page.evaluate(() => performance.timeOrigin), start);
    assert.equal(page.url(), origin + path);
    await expect(page.locator('script[type=module]')).toHaveAttribute('src', module);
    let probe;
    if (baseline) {
      // The exact original module must still be available after restoring a clean copy.
      assert.equal(current.assets[app].module, module);
      probe = '/' + app + '/assets/absent-u6-check.js';
    } else {
      probe = lazy.find(target => !session.assets.has(target)) ?? module;
    }
    await missingAsset(session, page, baseline ? probe : module, 'fetch');
    stage = 'missing-' + app + '-module';
    await missingAsset(session, page, probe, 'script');
    stage = 'old-' + app + '-usable';
    await identity(page);
    const button = await control(page, path === fleet ? 'theme-switch' : 'theme-toggle');
    const html = page.locator('html');
    const next = (await html.getAttribute('data-theme')) === 'light' ? 'dark' : 'light';
    await button.click();
    await expect(html).toHaveAttribute('data-theme', next);
    assert.equal(await page.evaluate(() => performance.timeOrigin), start);
    assert.equal(page.url(), origin + path);
    stage = path === overview ? 'reload-admin' : 'reload-fleet';
    await navigate(page, path, current, () => page.reload());
    await expect(html).toHaveAttribute('data-theme', next);
    assert.notEqual(await page.evaluate(() => performance.timeOrigin), start);
    recovered[app] = baseline ? module : probe;
  }
  await session.context.close();
  return recovered;
}

const lines = createInterface({ input: process.stdin });
try {
  const dir = realpathSync('.');
  assert.equal(dirname(dir), realpathSync('/tmp'));
  assert.match(basename(dir), /^ow-zeus-[A-Za-z0-9]{8}$/);
  assert.equal(lstatSync(dir).mode & 0o077, 0);
  assert.ok(lstatSync('pg/postmaster.pid').isFile() && lstatSync('.s.PGSQL.5432').isSocket());
  const steps = baseline
    ? [['initial', 'a'], ['restore', 'a']]
    : [['initial', 'a'], ['upgrade', 'b'], ['restore', 'a']];
  let previous;
  for await (const line of lines) {
    stage = 'protocol';
    const current = JSON.parse(line);
    assert.deepEqual(steps.shift(), [current.phase, current.build]);
    assert.deepEqual(Object.keys(current.assets).sort(), platformOnly ? ['admin'] : ['admin', 'app']);
    let recovered = {};
    if (!previous) {
      ({ origin, user, uid } = current);
      assert.match(origin, /^http:\/\/127\.0\.0\.1:\d{4,5}$/);
      assert.equal(new URL(origin).origin, origin);
      assert.equal(readFileSync('origin', 'utf8'), origin);
      assert.equal(user.email, 'manager@example.invalid');
      assert.match(user.password, /^[a-zA-Z0-9_-]{32}$/);
      assert.match(uid, /^[a-f0-9-]{36}$/);
      assert.equal(Object.hasOwn(current, 'viewerId'), write);
      if (write) {
        viewerId = current.viewerId;
        assert.match(viewerId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
        assert.notEqual(viewerId, uid);
        assert.notEqual(viewerId, '00000000-0000-4000-8000-0000000000a1');
      }
      stage = 'launch';
      browser = await chromium.launch({ args: [
        '--disable-background-networking', '--disable-quic',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      ] });
    } else {
      recovered = await resume(previous, current);
    }
    previous = await fresh(current);
    assert.ok(!rejected);
    process.stdout.write('verified ' + current.phase + ' ' + JSON.stringify(recovered) + '\n');
    if (!steps.length) break;
  }
  assert.equal(steps.length, 0);
} catch {
  process.stdout.write('failed ' + stage + '\n');
  process.exitCode = 1;
} finally {
  lines.close();
  await browser?.close();
}
