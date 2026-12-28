// U5 child of zeus-signed-plugins.py. Only read bytes, never import or execute a STAGED remote.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { chromium, expect } from '@playwright/test';

let browser;
let stage = 'fixture';
const signed = [
  ['hello-ops', 'dev.opsweave.hello', '0.0.1-u5.fixture'],
  ['data-catalog', 'opsweave.data-catalog', '0.0.3-u5.fixture'],
  ['data-integration', 'opsweave.data-integration', '0.0.3-u5.fixture'],
];
const hash = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

async function reviewPackages(dir, { origin, admin, review, consoleHtml, revoked, damaged }) {
  stage = 'review-input';
  assert.equal(admin.email, 'manager@example.invalid');
  assert.match(admin.password, /^[a-zA-Z0-9_-]{32}$/);
  assert.match(consoleHtml, /^sha256:[a-f0-9]{64}$/);
  assert.equal(review.length, signed.length);
  assert.equal(typeof revoked, 'boolean');
  assert.equal(damaged.length, revoked ? 0 : signed.length);
  assert.equal(new Set(review.map(pkg => pkg.packageId)).size, signed.length);
  const packages = signed.map(([name, pluginId, version], index) => {
    const pkg = review[index];
    assert.match(pkg.packageId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    assert.equal(pkg.pluginId, pluginId);
    assert.equal(pkg.version, version);
    assert.equal(pkg.publisher, 'zeus-u5-fixture');
    assert.equal(pkg.status, 'STAGED');
    assert.equal(pkg.signatureState, 'VERIFIED');
    // Only the three bounded archives from this private run, never arbitrary paths.
    const file = join(dir, name, 'signed.zip');
    assert.equal(realpathSync(file), file);
    const stat = lstatSync(file);
    assert.ok(stat.isFile() && stat.size > 0 && stat.size <= 2 * 1024 * 1024);
    const bytes = readFileSync(file);
    assert.equal(hash(bytes), pkg.bundleDigest);
    const controls = revoked ? [] : ['signature', 'asset'].map(kind => {
      const encoded = damaged[index][kind];
      assert.ok(typeof encoded === 'string' && encoded.length <= 3 * 1024 * 1024);
      const altered = Buffer.from(encoded, 'base64');
      assert.ok(altered.length > 0 && altered.length <= 2 * 1024 * 1024 && !altered.equals(bytes));
      return { kind, bytes: altered };
    });
    if (!revoked) assert.ok(!controls[0].bytes.equals(controls[1].bytes));
    return { pkg, bytes, controls, list: '/api/v1/plugins/' + pluginId + '/packages' };
  });

  const install = '/admin/plugins/install';
  const login = '/api/v1/auth/login';
  const logout = '/api/v1/auth/logout';
  const upload = '/api/v1/plugins/packages';
  const reads = new Set([install, '/admin/login', '/favicon.ico', '/favicon.svg',
    '/api/v1/auth/me', '/api/v1/extensions', '/api/v1/overview']);
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false,
    viewport: { width: 1440, height: 900 } });
  const keys = new Set();
  let blocked = false;
  let permit = null;
  let readback = null;
  let versionReads = 0;
  let overlapPath = null;
  let holdIdentity = null;
  await context.routeWebSocket('**/*', socket => { blocked = true; return socket.close(); });
  await context.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname + url.search;
    try {
      assert.ok(!blocked && !req.redirectedFrom() && !url.username && !url.password && url.origin === origin);
      if (req.method() === 'GET') {
        if (path === readback) {
          readback = null;
          versionReads++;
        } else assert.ok(reads.has(path) || /^\/admin\/assets\/[\w.-]+$/.test(path));
      } else {
        // One permit per deliberate action. Never allow a deployment, activation,
        // lifecycle mutation, gateway request or script from the staged packages.
        assert.ok(req.method() === 'POST' && permit && permit.path === path);
        const current = permit;
        permit = null;
        const headers = req.headers();
        if (path !== login) assert.ok(headers['x-csrf-token']);
        if (path === upload) {
          const key = headers['idempotency-key'];
          assert.ok(key && !keys.has(key));
          keys.add(key);
          assert.equal(headers['content-type'], 'application/octet-stream');
          // Chromium can omit file parts here. The ZIP digest is also checked
          // both before selection and on the real Kernel receipt and list.
          const bytes = req.postDataBuffer();
          if (bytes?.length) assert.ok(bytes.equals(current.item.bytes));
          if (headers['content-length']) assert.equal(Number(headers['content-length']), current.item.bytes.length);
          // An earlier alert must disappear before the real response can arrive.
          // A rejected input grants no permission to read a version list.
          assert.equal(await page.locator('[data-install-error]').count(), 0);
          readback = current.item.list ?? null;
        } else {
          assert.ok(path === login || path === logout);
          assert.deepEqual(req.postDataJSON(), path === login ? admin : {});
        }
      }
      // Exercise a focus check while a single authorized upload or list
      // read is in flight. Neither reply is fabricated or replayed.
      if (path === overlapPath) {
        overlapPath = null;
        await Promise.all([
          page.waitForRequest(origin + '/api/v1/auth/me', { timeout: 2500 }),
          page.evaluate(() => window.dispatchEvent(new Event('focus'))),
        ]);
      } else if (path === '/api/v1/auth/me' && holdIdentity) {
        assert.equal(overlapPath, null);
        await holdIdentity;
      }
      await route.continue();
    } catch {
      blocked = true;
      await route.abort().catch(() => undefined);
    }
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on('pageerror', () => { blocked = true; });
  const byId = key => page.getByTestId(key);
  const button = key => byId(key).locator('button');
  const reply = (path, method) => page.waitForResponse(r => r.url() === origin + path && r.request().method() === method);
  const clean = () => assert.ok(!blocked && !permit && !readback);

  stage = 'review-login';
  const entry = await page.goto(origin + install, { waitUntil: 'domcontentloaded' });
  assert.equal(entry.status(), 200);
  assert.equal(hash(await entry.body()), consoleHtml);
  await byId('login-email').fill(admin.email);
  await byId('login-password').fill(admin.password);
  clean();
  permit = { path: login };
  const [session] = await Promise.all([reply(login, 'POST'), button('login-submit').click()]);
  assert.equal(session.status(), 200);
  const { user, access } = await session.json();
  assert.ok(user.role === 'admin' && user.email === admin.email);
  assert.ok(access.allowedSurfaces.includes('admin') && access.capabilities.includes('platform:access'));
  await expect(page).toHaveURL(origin + install);
  const select = buffer => byId('install-file').setInputFiles({
    name: 'signed.zip', mimeType: 'application/zip', buffer,
  });
  async function reviewUpload(item) {
    const before = versionReads;
    const path = before === 0 ? upload : before === 1 ? item.list : null;
    let release;
    overlapPath = path;
    if (path) holdIdentity = new Promise(resolve => { release = resolve; });
    permit = { path: upload, item };
    const posted = reply(upload, 'POST');
    const listed = reply(item.list, 'GET');
    const verified = release ? reply('/api/v1/auth/me', 'GET') : null;
    const check = async () => {
      try {
        await select(item.bytes);
        if (!release) return;
        const response = await (path === upload ? posted : listed);
        assert.ok((await response.body()).length > 0);
        // No review or error may be committed during the verification.
        await expect(byId('install-dropzone')).toHaveCount(0);
        await expect(byId('install-review')).toHaveCount(0);
        await expect(page.locator('[data-install-error]')).toHaveCount(0);
        assert.equal(versionReads, before + Number(path === item.list));
        assert.equal(overlapPath, null);
      } finally {
        holdIdentity = null;
        release?.();
      }
    };
    const [receipt, list, identity] = await Promise.all([posted, listed, verified, check()]);
    if (identity) {
      assert.equal(identity.status(), 200);
      assert.equal((await identity.json()).user.id, user.id);
    }
    return [receipt, list];
  }
  async function reject(bytes, kind) {
    stage = 'review-' + kind;
    const withdrawn = kind === 'revoked';
    await expect(byId('install-dropzone')).toBeEnabled();
    clean();
    const before = versionReads;
    permit = { path: upload, item: { bytes } };
    const [posted, checked] = await Promise.all([
      reply(upload, 'POST'), withdrawn ? reply('/api/v1/auth/me', 'GET') : null, select(bytes),
    ]);
    assert.equal(posted.status(), withdrawn ? 403 : 400);
    const failure = await posted.json();
    assert.equal(failure.code, withdrawn ? 'FORBIDDEN' : 'SIGNATURE_OR_BUNDLE_INVALID');
    if (withdrawn) {
      // Publisher trust changed, the private administrator's authority did not.
      assert.equal(checked.status(), 200);
      const me = await checked.json();
      assert.ok(me.user.id === user.id && me.user.role === 'admin');
    }
    const alert = page.locator('[role="alert"][data-install-error]');
    await expect(alert).toHaveAttribute('data-install-error', withdrawn ? 'web.error.forbidden' : 'api.packageUploadFailed');
    await expect(alert).toBeVisible();
    await expect(alert).toHaveText(/\S/);
    if (typeof failure.message === 'string' && failure.message) {
      await expect(page.locator('body')).not.toContainText(failure.message);
    }
    await expect(page.locator('[data-step="1"][aria-current="step"]')).toBeVisible();
    await expect(byId('install-dropzone')).toBeEnabled();
    await expect(byId('install-file')).toHaveValue('');
    for (const id of ['install-review', 'install-continue', 'install-deploy', 'install-activate']) {
      await expect(byId(id)).toHaveCount(0);
    }
    clean();
    assert.equal(versionReads, before);
  }

  for (const item of packages) {
    if (revoked) {
      await reject(item.bytes, 'revoked');
      continue;
    }
    // Recover in the same wizard, without navigation or a new login.
    for (const control of item.controls) await reject(control.bytes, control.kind);
    stage = 'review-select';
    await expect(byId('install-dropzone')).toBeEnabled();
    await expect(byId('install-review')).toHaveCount(0);
    clean();
    const [posted, listed] = await reviewUpload(item);
    clean();
    stage = 'review-receipt';
    assert.equal(posted.status(), 202);
    const receipt = await posted.json();
    for (const [field, expected] of Object.entries(item.pkg)) assert.deepEqual(receipt[field], expected);
    stage = 'review-list';
    assert.equal(listed.status(), 200);
    const versions = await listed.json();
    assert.ok(Array.isArray(versions) && versions.length === 1);
    for (const key of ['version', 'status', 'signatureState', 'bundleDigest', 'artifactDigest', 'imageRef']) {
      assert.equal(versions[0][key], item.pkg[key]);
    }
    stage = 'review-state';
    const panel = byId('install-review');
    await expect(panel).toBeVisible();
    await expect(page.locator('[data-step="2"][aria-current="step"]')).toBeVisible();
    for (const code of ['VERIFIED', 'STAGED']) await expect(panel.locator('[data-status="' + code + '"]')).toBeVisible();
    for (const key of ['pluginId', 'version', 'publisher', 'bundleDigest', 'artifactDigest', 'imageRef']) {
      await expect(panel).toContainText(item.pkg[key]);
    }
    await expect(button('install-continue')).toBeEnabled();
    await expect(page.locator('[data-install-error]')).toHaveCount(0);
    await expect(byId('install-deploy')).toHaveCount(0);
    await expect(byId('install-activate')).toHaveCount(0);
    stage = 'review-reset';
    await button('install-reselect').click();
    await expect(byId('install-dropzone')).toBeEnabled();
    await expect(byId('install-file')).toHaveValue('');
    clean();
  }
  stage = 'review-logout';
  permit = { path: logout };
  const [ended] = await Promise.all([reply(logout, 'POST'), button('sign-out').click()]);
  assert.equal(ended.status(), 200);
  await expect(byId('login-page')).toBeVisible();
  await expect(byId('login-logout-unconfirmed')).toHaveCount(0);
  stage = 'review-guard';
  await context.close();
  clean();
  assert.equal(versionReads, revoked ? 0 : signed.length);
  assert.equal(keys.size, signed.length * (revoked ? 1 : 3));
}

async function run() {
  const dir = realpathSync('.');
  assert.equal(dirname(dir), realpathSync('/tmp'));
  assert.match(basename(dir), /^ow-zeus-[A-Za-z0-9]{8}$/);
  assert.equal(lstatSync(dir).mode & 0o077, 0);
  assert.ok(lstatSync('pg/postmaster.pid').isFile() && lstatSync('.s.PGSQL.5432').isSocket());
  const payload = JSON.parse(readFileSync(0, 'utf8'));
  const { origin, assets, trusted } = payload;
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d{4,5}$/);
  assert.equal(new URL(origin).origin, origin);
  assert.equal(readFileSync('origin', 'utf8'), origin);
  stage = 'launch';
  browser = await chromium.launch({ timeout: 15000, args: [
    '--disable-background-networking', '--disable-quic', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ] });
  if (payload.review) {
    await reviewPackages(dir, payload);
    process.stdout.write(payload.revoked ? 'revocation-verified\n' : 'reviewed\n');
    return;
  }
  stage = 'fixture';
  assert.equal(typeof trusted, 'boolean');
  assert.deepEqual(assets.map(asset => asset.path), signed.map(([, plugin, version]) =>
    '/assets/zeus-u5-fixture/' + plugin + '/' + version + '/frontend/remoteEntry.zeus-v1.js'));
  const pending = new Set([origin + '/readyz', ...assets.map(asset => origin + asset.path)]);
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: false });
  let blocked = false;
  await context.routeWebSocket('**/*', async socket => {
    blocked = true;
    await socket.close();
  });
  await context.route('**/*', async route => {
    const request = route.request();
    if (request.method() === 'GET' && !request.redirectedFrom() && pending.delete(request.url())) {
      return route.continue();
    }
    blocked = true;
    return route.abort();
  });

  stage = 'ready';
  const page = await context.newPage();
  const ready = await page.goto(origin + '/readyz', { timeout: 10000 });
  assert.equal(ready.status(), 200);
  assert.deepEqual(await ready.json(), { status: 'ready', database: 'connected' });
  for (const { path, digest, size } of assets) {
    stage = 'fetch';
    assert.match(digest, /^sha256:[0-9a-f]{64}$/);
    assert.ok(Number.isSafeInteger(size) && size > 0 && size <= 1024 * 1024);
    const result = await page.evaluate(async path => {
      const response = await fetch(path, {
        cache: 'no-store', credentials: 'omit', redirect: 'error', mode: 'same-origin',
        signal: AbortSignal.timeout(6000),
      });
      const body = await response.arrayBuffer();
      const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', body));
      return {
        status: response.status, url: response.url, size: body.byteLength,
        digest: 'sha256:' + Array.from(bytes, n => n.toString(16).padStart(2, '0')).join(''),
        code: response.status === 404 ? JSON.parse(new TextDecoder().decode(body)).code : null,
        type: response.headers.get('content-type')?.split(';')[0],
        cache: response.headers.get('cache-control'),
        nosniff: response.headers.get('x-content-type-options'),
      };
    }, path);
    assert.equal(result.url, origin + path);
    if (trusted) {
      stage = 'digest';
      assert.equal(result.status, 200);
      assert.equal(result.digest, digest);
      assert.equal(result.size, size);
      assert.match(result.type, /^(text|application)\/javascript$/);
      assert.equal(result.cache, 'public, max-age=31536000, immutable');
      assert.equal(result.nosniff, 'nosniff');
    } else {
      stage = 'revoked';
      assert.equal(result.status, 404);
      assert.equal(result.type, 'application/json');
      assert.equal(result.code, 'NOT_FOUND');
      assert.notEqual(result.digest, digest);
    }
  }
  stage = 'isolation';
  assert.ok(await page.evaluate(() => !('__OPSWEAVE_REMOTES__' in window)));
  await context.close();
  assert.equal(pending.size, 0);
  assert.equal(blocked, false);
  process.stdout.write('verified\n');
}

try {
  await run();
} catch {
  // Keep all browser diagnostics private, return only a stage from this file.
  process.exitCode = 1;
  process.stdout.write('failed ' + stage + '\n');
} finally {
  await browser?.close();
}
