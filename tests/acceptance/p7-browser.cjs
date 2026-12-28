// Private pipe only. A lost response is discarded at this test browser after the
// real Gateway committed it. There is no replacement payload or mock server.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { chromium, expect } = require('@playwright/test');
const sha = (b) => createHash('sha256').update(b).digest('hex');
let stage = 'start';
let browser;
const result = { shots: [], blocked: 0, errors: 0, writes: 0, scripts: [] };
const events = [];
async function main() {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  const { origin, email, password, dataset, source, mappings, screen, consoleHash } = input;
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d{4,5}$/);
  assert.equal(email, 'manager@example.invalid');
  for (const id of [dataset, source]) assert.match(id, /^[a-f0-9-]{36}$/);
  const root = '/api/v1/gateway/opsweave.';
  const a = root + 'data-catalog/api/data-catalog/datasets/' + dataset + '/records';
  const b = root + 'data-integration/api/data-integration/';
  const login = '/api/v1/auth/login';
  let permit = login, lose = false, discarded, lostKey, runKey;
  const keys = new Set();
  browser = await chromium.launch({ headless: true, args: ['--no-proxy-server',
    '--disable-background-networking', '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const context = await browser.newContext({ acceptDownloads: false, serviceWorkers: 'block',
    locale: 'en-US', viewport: { width: 1440, height: 900 } });
  await context.routeWebSocket('**/*', ws => { result.blocked++; return ws.close(); });
  await context.route('**/*', async route => {
    const req = route.request(), u = new URL(req.url());
    const reject = () => { result.blocked++; return route.abort('blockedbyclient'); };
    if (u.origin !== origin || u.username || u.password || u.hash || req.redirectedFrom()) return reject();
    if (req.method() === 'GET' && !u.pathname.startsWith('/internal/')) return route.continue();
    if (req.method() !== 'POST' || u.search || u.pathname !== permit) return reject();
    permit = null;
    if (u.pathname === login) return route.continue();
    const key = req.headers()['idempotency-key'];
    if (!req.headers()['x-csrf-token'] || !key || key.length < 8 || keys.has(key)) return reject();
    keys.add(key);
    result.writes++;
    if (lose) {
      lose = false;
      lostKey = key;
      const real = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 22000 });
      assert.equal(real.status(), 202);
      discarded = await real.json();
      await real.dispose();
      return route.abort('connectionreset');
    }
    if (u.pathname.endsWith('/runs')) runKey = key;
    return route.continue();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(25000);
  page.on('pageerror', () => result.errors++);
  page.on('response', r => { if (r.status() >= 400) events.push(r.status()); });
  const f = id => page.getByTestId(id);
  const button = id => f(id).locator('button');
  const response = (method, path) => page.waitForResponse(r => new URL(r.url()).pathname === path &&
    r.request().method() === method);
  async function capture(name) {
    await page.evaluate(() => document.fonts.ready);
    const image = await page.screenshot({ fullPage: true, animations: 'disabled' });
    fs.writeFileSync(name + '.png', image, { flag:'wx', mode:0o600 });
    result.shots.push({ name, sha256:sha(image) });
  }
  async function open(key, first = false) {
    stage = key + '-open';
    const { route, asset, hash, marker } = screen[key];
    const script = response('GET', asset);
    script.catch(() => {});
    const html = await page.goto(origin + route, { waitUntil:'domcontentloaded' });
    assert.equal(sha(await html.body()), consoleHash);
    if (first) {
      stage = 'sign-in';
      await f('login-email').fill(email);
      await f('login-password').fill(password);
      const [auth] = await Promise.all([response('POST', login), button('login-submit').click()]);
      assert.equal(auth.status(), 200);
    }
    stage = key + '-script';
    await expect(page).toHaveURL(origin + route, { timeout:20000 });
    const r = await script;
    assert.equal(sha(await r.body()), hash);
    result.scripts.push({ key, hash });
    await expect(f(marker)).toBeVisible({timeout:20000});
  }
  async function records(name, count) {
    await open('data-catalog', count === 0);
    stage = name + '-records';
    await page.locator('tr[data-dataset-id="' + dataset + '"] button').click();
    const [r] = await Promise.all([response('GET',a),button('catalog-load-records').click()]);
    assert.equal(r.status(),200);
    const { items } = await r.json();
    assert.equal(items.length,count);
    await expect(f('catalog-records')).toBeVisible({timeout:10000});
    for (const row of items) {
      assert.match(row.recordId,/^[a-f0-9-]{36}$/);
      await expect(f('catalog-records')).toContainText(row.recordId);
    }
    await capture(name);
    return items.map(row=>row.recordId).sort();
  }
  async function post(id, path, expected) {
    stage = id;
    permit = path;
    const [r] = await Promise.all([response('POST',path),button(id).click()]);
    assert.equal(r.status(),expected);
    return r.json();
  }
  result.before = await records('before',0);
  await open('data-integration');
  stage = 'mapping';
  await f('integration-source-row').click();
  await f('integration-dataset-id').fill(dataset);
  await f('integration-mapping').fill(JSON.stringify(mappings));
  const spec = await post('integration-publish-spec', b + 'sources/' + source + '/ingestion-specs',201);
  assert.equal(spec.targetDatasetId, dataset);
  const path = b + 'ingestion-specs/' + spec.specId + '/runs';
  const run = await post('integration-run',path,202);
  assert.equal(run.status,'SUCCEEDED');
  assert.equal(run.accepted,2);
  await expect(f('integration-run-row').locator('code[title="' + run.runId + '"]')).toBeVisible({timeout:12000});
  await capture('run');
  stage = 'lost-reply';
  permit = path;
  lose = true;
  const [readback] = await Promise.all([response('GET',b+'ingestion-runs'),button('integration-run').click()]);
  const rows = await readback.json();
  assert.equal(rows.length,2);
  assert.deepEqual(rows.find(r=>r.runId===discarded.runId), discarded);
  assert.equal(discarded.status,'SUCCEEDED');
  assert.equal(discarded.accepted,2);
  assert.notEqual(discarded.receiptId,run.receiptId);
  await expect(f('integration-run-row')).toHaveCount(2);
  await expect(button('integration-run')).toBeDisabled();
  await expect(f('integration-page').getByRole('alert').first()).toBeVisible();
  await capture('uncertain');
  result.after = await records('after',4);
  assert.equal(new Set(result.after).size,4);
  assert.deepEqual([result.errors,result.blocked,result.writes,permit],[0,0,3,null]);
  await context.close();
  return { result, spec:spec.specId, run, discarded, runKey, lostKey };
}
main().then(value => process.stdout.write(JSON.stringify(value))).catch(e=>{
  process.stderr.write(JSON.stringify({ stage, type:e.name, codes:events, result }));
  process.exitCode = 1;
}).finally(async()=>{ await browser?.close(); });
