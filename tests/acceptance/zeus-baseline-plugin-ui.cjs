// Driven over private pipes by zeus-baseline-plugin-ui.py. Never print page text,
// errors, cookies or request data. The five business writes need explicit permits.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto'),
  fs = require('node:fs'),
  path = require('node:path');
const { chromium, expect } = require('@playwright/test');
const io = require('node:readline').createInterface({ input: process.stdin, crlfDelay: Infinity });
const commands = io[Symbol.asyncIterator]();
async function read() {
  const next = await commands.next();
  assert.ok(!next.done);
  return JSON.parse(next.value);
}
function say(row) {
  console.log(JSON.stringify(row));
}
let stage = 'init',
  browser,
  blocked = 0,
  pageErrors = 0;
let assetRequests = 0;
const codes = [],
  names = ['hello-ops', 'data-catalog', 'data-integration'];
const sha = (x) => createHash('sha256').update(x).digest('hex');
const title = 'Zeus disposable dataset',
  sourceName = 'Zeus disposable source';
async function run() {
  const { origin, admin, screen, helloInstance, consoleHash, staticPaths } = await read();
  const root = fs.realpathSync(process.cwd());
  const output = path.join(root, 'shots');
  assert.equal(path.dirname(root), fs.realpathSync('/tmp'));
  assert.match(path.basename(root), /^ow-zeus-\w{8}$/);
  assert.equal(fs.statSync(root).mode & 0o077, 0);
  assert.equal(fs.realpathSync(output), output);
  assert.deepEqual(fs.readdirSync(output), []);
  assert.equal(fs.readFileSync(path.join(root, 'origin'), 'utf8'), origin);
  assert.deepEqual(Object.keys(screen).sort(), [...names].sort());
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d{4,5}$/);
  assert.equal(admin.email, 'manager@example.invalid');

  const prefix = '/api/v1/gateway/';
  const hello = prefix + 'dev.opsweave.hello/api/hello';
  const datasets = prefix + 'opsweave.data-catalog/api/data-catalog/datasets';
  const sources = prefix + 'opsweave.data-integration/api/data-integration/sources';
  const runs = prefix + 'opsweave.data-integration/api/data-integration/ingestion-runs';
  const login = '/api/v1/auth/login';
  let permit = login,
    signedIn = false,
    grant = true;
  const keys = new Set(),
    verifiedAssets = new Set(),
    shots = [];
  const posts = [],
    gets = [];
  const allowed = new Set([
    ...staticPaths,
    ...Object.values(screen).map((view) => view.route),
    '/favicon.svg',
    '/favicon.ico',
    '/api/v1/overview',
    '/api/v1/version',
    '/api/v1/auth/me',
    '/api/v1/extensions',
  ]);
  const catalogRead =
    /^\/[0-9a-f-]{36}\/(?:schemas|schemas\/2\/diff\?against=1|quality-rules|(?:quality-runs|lineage)\?limit=50)$/;
  const assets = new Set(Object.values(screen).map((view) => view.asset));
  const isLogin = (u) =>
    u.pathname === '/admin/login' &&
    Object.values(screen).some((view) => u.search === '?next=' + encodeURIComponent(view.route));
  stage = 'chromium';
  browser = await chromium.launch({
    headless: true,
    args: [
      '--no-proxy-server',
      '--disable-background-networking',
      '--disable-quic',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
  });
  const context = await browser.newContext({
    serviceWorkers: 'block',
    acceptDownloads: false,
    viewport: { width: 1440, height: 900 },
    locale: 'en-US',
  });
  await context.routeWebSocket('**/*', (socket) => {
    blocked++;
    return socket.close();
  });
  await context.route('**/*', async (route) => {
    const req = route.request(),
      u = new URL(req.url()),
      p = u.pathname;
    const refuse = () => {
      blocked++;
      return route.abort('blockedbyclient');
    };
    if (u.origin !== origin || u.username || u.password || u.hash || req.redirectedFrom()) return refuse();
    if (req.method() === 'GET') {
      if ((!u.search && allowed.has(p)) || isLogin(u)) return route.continue();
      if (!signedIn) return refuse();
      if (!u.search && assets.has(p) && req.resourceType() === 'script') {
        assetRequests++;
        return route.continue();
      }
      if (
        (!u.search && [sources, runs, hello, datasets].includes(p)) ||
        (p.startsWith(datasets + '/') && catalogRead.test(p.slice(datasets.length) + u.search))
      ) {
        gets.push(p);
        return route.continue();
      }
      return refuse();
    }
    if (req.method() !== 'POST' || p !== permit || u.search || u.hash) return refuse();
    permit = null;
    if (p === login) return route.continue();
    const h = req.headers(),
      k = h['idempotency-key'];
    if (!grant || !signedIn || !h['x-csrf-token'] || !k || k.length < 8 || keys.has(k)) return refuse();
    keys.add(k);
    posts.push(p);
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror', () => {
    pageErrors++;
  });
  page.on('response', (r) => {
    const u = new URL(r.url()),
      p = u.pathname;
    if (!p.startsWith(prefix) && r.status() < 400) return;
    let subject =
      p === hello
        ? 'hello'
        : p === hello + '/echo'
          ? 'echo'
          : p === sources
            ? 'sources'
            : p === runs
              ? 'runs'
              : p.startsWith(datasets)
                ? 'datasets'
                : p.startsWith('/assets/')
                  ? 'asset'
                  : p.endsWith('/me')
                    ? 'session'
                    : 'host';
    codes.push([subject, r.request().method(), r.status()]);
  });
  const f = (name) => page.getByTestId(name);
  const button = (id) => f(id).locator('button');
  async function save(name) {
    await page.evaluate(() => document.fonts.ready);
    await page.waitForFunction(() =>
      [...document.querySelectorAll('zw-button')].every(
        (x) => !x.getClientRects().length || x.querySelector('button'),
      ),
    );
    const overflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth));
    assert.equal(overflow, 0);
    const shot = await page.screenshot({
      path: path.join(output, name + '.png'),
      animations: 'disabled',
      fullPage: true,
    });
    shots.push({ name, width: page.viewportSize().width, overflow, sha256: sha(shot) });
  }
  function check() {
    assert.ok(blocked === 0 && pageErrors === 0 && !permit);
  }
  async function post(id, target, expected) {
    check();
    permit = target;
    const [reply] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && r.url() === origin + target),
      button(id).click(),
    ]);
    assert.equal(reply.status(), expected);
    check();
    return reply.json();
  }
  async function open(name, first = false) {
    const { asset, hash, route, marker } = screen[name];
    stage = name + '-open';
    const script = page.waitForResponse(
      (r) => r.url() === origin + asset && r.request().resourceType() === 'script',
    );
    script.catch(() => {});
    const html = await page.goto(origin + route, { waitUntil: 'domcontentloaded' });
    assert.equal(html.status(), 200);
    assert.equal(sha(await html.body()), consoleHash);
    if (first) {
      stage = 'login';
      await expect(f('login-email')).toBeVisible();
      await f('login-email').fill(admin.email);
      await f('login-password').fill(admin.password);
      signedIn = true;
      const [r] = await Promise.all([
        page.waitForResponse((r) => r.url() === origin + login),
        button('login-submit').click(),
      ]);
      assert.equal(r.status(), 200);
      assert.equal((await r.json()).user.role, 'admin');
    }
    stage = name + '-asset';
    await expect(page).toHaveURL(origin + route);
    const reply = await script;
    assert.equal(reply.status(), 200);
    assert.equal(sha(await reply.body()), hash);
    verifiedAssets.add(name);
    stage = name + '-mount';
    await expect(f('extension-root').getByTestId(marker)).toBeVisible();
    check();
  }
  // Match the live Hello process before and after the signed Gateway echo.
  await open('hello-ops', true);
  stage = 'hello-read';
  await expect(f('hello-response')).toContainText('TypeScript');
  const instance = JSON.parse(await f('hello-response').textContent()).instanceId;
  assert.equal(instance, helloInstance);
  stage = 'echo';
  const echoed = await post('hello-echo', hello + '/echo', 200);
  assert.equal(echoed.deliveredSignedContext, true);
  assert.equal(echoed.deliveredUnsignedRole, null);
  assert.equal(echoed.instanceId, instance);
  await expect(f('hello-response')).toContainText('"deliveredSignedContext": true');
  await save('hello-echo');
  say({ event: 'hello', assetMatch: true, matchedInstance: true, signedEcho: true, confirmedWrites: 1 });
  // The draft is compatible with revision 1 and must survive a full navigation.
  await open('data-catalog');
  stage = 'catalog-read';
  await expect(f('catalog-empty')).toBeVisible();
  await f('catalog-dataset-name').fill(title);
  stage = 'catalog-create';
  const created = await post('catalog-create-dataset', datasets, 201);
  assert.equal(created.name, title);
  assert.equal(created.schemaRevision, 1);
  assert.match(created.datasetId, /^[0-9a-f-]{36}$/);
  const row = page.locator('[data-dataset-id="' + created.datasetId + '"]');
  await expect(row).toBeVisible();
  stage = 'catalog-edit';
  const fields = f('catalog-draft-fields');
  await expect(fields).toHaveAttribute('data-draft-state', 'ready');
  const data = JSON.parse(await fields.inputValue());
  data.push({ name: 'region', type: 'string', ordinal: data.length, nullable: true });
  await fields.fill(JSON.stringify(data, null, 2));
  const pathPrefix = datasets + '/' + created.datasetId;
  stage = 'catalog-draft';
  const draft = await post('catalog-create-draft', pathPrefix + '/schemas/drafts', 201);
  assert.equal(draft.status, 'DRAFT');
  assert.equal(draft.schemaRevision, 2);
  await expect(f('catalog-schema-diff')).toContainText('"compatible": true');
  stage = 'catalog-publish';
  const published = await post('catalog-publish-draft', pathPrefix + '/schemas/2/publish', 200);
  assert.equal(published.status, 'PUBLISHED');
  assert.equal(published.schemaRevision, 2);
  await expect(f('catalog-schema-revisions')).toContainText('"schemaRevision": 2');
  await expect(f('catalog-schema-revisions')).not.toContainText('DRAFT');
  await expect(row).toContainText('r2');
  await expect(f('catalog-page').getByRole('alert')).toHaveCount(0);
  await save('catalog-revision');
  say({ event: 'catalog', assetMatch: true, created: 1, schemaPublished: 2, confirmedWrites: 3 });
  // Register an unused loopback value. Never run a probe or integration job.
  await open('data-integration');
  stage = 'integration-read';
  await expect(f('integration-empty-sources')).toBeVisible();
  await expect(f('integration-empty-runs')).toBeVisible();
  await f('integration-source-name').fill(sourceName);
  const endpoint = origin + '/nonexistent-private-source';
  await f('integration-source-endpoint').fill(endpoint);
  stage = 'integration-create';
  const createdSource = await post('integration-create-source', sources, 201);
  assert.equal(createdSource.endpoint, endpoint);
  assert.equal(createdSource.status, 'UNVERIFIED');
  assert.equal(createdSource.name, sourceName);
  await expect(f('integration-source-row')).toHaveCount(1);
  await expect(f('integration-source-row')).toContainText('UNVERIFIED');
  await expect(f('integration-page').getByRole('alert')).toHaveCount(0);
  await save('integration-unverified');
  say({
    event: 'integration',
    assetMatch: true,
    created: 1,
    sourceState: 'UNVERIFIED',
    probes: 0,
    confirmedWrites: 1,
  });
  // The same live session must forget previous data after losing its membership.
  stage = 'revoke';
  grant = false;
  say({ action: 'revoke' });
  assert.equal((await read()).ok, true);
  stage = 'integration-denied';
  const denied = page.waitForResponse((r) => r.url() === origin + sources && r.request().method() === 'GET');
  await button('integration-refresh').click();
  const r = await denied;
  assert.equal(r.status(), 400);
  const reason = (await r.json()).code;
  assert.equal(reason, 'WORKSPACE_REQUIRED');
  await expect(f('integration-source-row')).toHaveCount(0);
  await expect(f('integration-page').getByRole('alert').first()).toBeVisible();
  await save('integration-revoked');
  stage = 'restore';
  say({ action: 'restore' });
  assert.equal((await read()).ok, true);
  grant = true;
  stage = 'integration-restored';
  await button('integration-refresh').click();
  await expect(f('integration-source-row')).toHaveCount(1);
  await expect(f('integration-source-row')).toContainText('UNVERIFIED');
  await expect(f('integration-page').getByRole('alert')).toHaveCount(0);
  assert.equal(posts.length, 5);
  stage = 'catalog-reload';
  await open('data-catalog');
  await expect(row).toContainText('r2');
  check();
  assert.equal(verifiedAssets.size, 3);
  assert.equal(posts.length, 5);
  assert.equal(keys.size, 5);

  stage = 'matrix';
  for (const width of [1440, 1024, 390])
    for (const theme of ['light', 'dark'])
      for (const lang of ['en', 'zh-CN']) {
        const suffix = '-' + width + '-' + theme + '-' + lang;
        await page.setViewportSize({ width, height: width === 390 ? 844 : width === 1024 ? 768 : 900 });
        await page.evaluate(
          ({ lang, theme }) => {
            localStorage.setItem('opsweave-locale', lang);
            localStorage.setItem('opsweave-theme', theme);
          },
          { lang, theme },
        );
        for (const name of names) {
          await open(name);
          stage = name + '-matrix' + suffix;
          if (name === 'hello-ops') await expect(f('hello-response')).toContainText('TypeScript');
          if (name === 'data-catalog') await expect(row).toContainText('r2');
          if (name === 'data-integration') {
            await expect(f('integration-source-row')).toContainText('UNVERIFIED');
            await expect(f('integration-empty-runs')).toBeVisible();
          }
          const marker = f(screen[name].marker);
          await expect(marker).toHaveAttribute('lang', lang);
          await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
          await expect(marker.getByRole('alert')).toHaveCount(0);
          await save(name + suffix);
        }
        say({ event: 'matrix', width, theme, lang, verifiedAssets: 3 });
      }
  // Revoked assets and Gateway traffic must be absent even on direct deep links.
  stage = 'revoke-publisher';
  const before = assetRequests,
    calls = gets.length;
  say({ action: 'revoke-publisher' });
  assert.equal((await read()).ok, true);
  for (const name of names) {
    stage = name + '-publisher-denied';
    const deniedPage = await page.goto(origin + screen[name].route, { waitUntil: 'domcontentloaded' });
    assert.equal(deniedPage.status(), 200);
    assert.equal(sha(await deniedPage.body()), consoleHash);
    await expect(page).toHaveURL(origin + screen[name].route);
    await expect(f('extension-denied')).toBeVisible();
    await expect(f(screen[name].marker)).toHaveCount(0);
    check();
  }
  assert.equal(assetRequests, before);
  assert.equal(gets.length, calls);
  assert.equal(posts.length, 5);
  stage = 'restore-publisher';
  say({ action: 'restore-publisher' });
  assert.equal((await read()).ok, true);
  for (const name of names) {
    await open(name);
    if (name === 'hello-ops') await expect(f('hello-response')).toContainText('TypeScript');
    if (name === 'data-catalog') await expect(row).toContainText('r2');
    if (name === 'data-integration') await expect(f('integration-source-row')).toContainText('UNVERIFIED');
    check();
  }
  assert.equal(posts.length, 5);
  assert.equal(assetRequests - before, 3);
  assert.equal(shots.length, 40);
  const serialized = JSON.stringify(shots, null, 2) + '\n';
  fs.writeFileSync(path.join(output, 'images.json'), serialized, { flag: 'wx', mode: 0o600 });
  say({ event: 'publisher', denied: 3, deniedRequests: 0, recovered: 3, unchangedWrites: 5 });
  stage = 'done';
  say({
    event: 'verified',
    matchedScripts: verifiedAssets.size,
    reads: gets.length,
    confirmedPosts: posts.length,
    distinctKeys: keys.size,
    offOriginOrUnexpected: blocked,
    pageErrors,
    revokedStatus: r.status(),
    reason,
    restoreRead: true,
    screenshots: shots.length,
    listSha256: sha(serialized),
  });
  await context.close();
}
run()
  .catch((e) => {
    say({
      event: 'failed',
      stage,
      line: e.stack?.match(/zeus-baseline-plugin-ui\.cjs:(\d+)/)?.[1],
      timeout: e.name === 'TimeoutError',
      blocked,
      pageErrors,
      codes: codes.slice(-14),
    });
    process.exitCode = 1;
  })
  .finally(async () => {
    if (browser) await browser.close();
    io.close();
  });
