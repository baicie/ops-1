// Driven by zeus-incidents.py. Route interception is a deny-by-default guard, never a response stub.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { externalDirectory } from '../ui/support/zeus-targets.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha = data => createHash('sha256').update(data).digest('hex');
const api = '/api/v1/incidents';
const login = '/api/v1/auth/login';
const list = '/app/incidents';
const workspace = '/app/investigations';
const fixture = 'test-fixture-v1';
const title = 'Local exercise of a delayed response';
const text = 'Local sample · latency observation\nTwo delayed responses. No external probe.';
const source = 'local-manual-note';
const note = 'The sample confirms a timing observation only.';
const rationale = 'The isolated sample does not establish the underlying cause.';
const closure = 'Exercise complete. No production action taken.';
const allowed = new Set([api, api + '/claimable', '/api/v1/auth/me', '/api/v1/users', '/api/v1/extensions',
  '/api/v1/applications', '/api/v1/business-workspaces', '/api/v1/investigation-providers',
  '/api/v1/entities', '/app/login', list, workspace, '/favicon.ico', '/favicon.svg']);
const sizes = [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, { width: 390, height: 844 }];
let browser;
let stage = 'fixture';
let status = 0;

function readable(path) {
  return allowed.has(path) || /^\/app\/assets\/[a-zA-Z0-9._-]+\.(js|css|woff2|svg)$/.test(path)
    || /^\/app\/(incidents|investigations)\/[a-f0-9-]{36}$/.test(path)
    || /^\/api\/v1\/incidents\/[a-f0-9-]{36}(?:\/(timeline|investigations|evidence(?:\/[a-f0-9-]{36}\/content)?))?$/.test(path);
}

async function exercise(context, { origin, user: manager, queue, workspaceId, reader, reason }, out, recipient = false) {
  const operator = !!reader && !recipient;
  const user = operator ? reader : manager;
  const target = recipient ? origin + list + '/' + queue : origin + list;
  let rejected = false;
  let permit;
  let csrf;
  const keys = new Set();
  const records = [];
  await context.routeWebSocket('**/*', socket => { rejected = true; return socket.close(); });
  await context.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (!rejected && url.origin === origin && !url.username && !url.password && !request.redirectedFrom()) {
      if (request.method() === 'GET' && readable(url.pathname)) return route.continue();
      if (request.method() === 'POST' && permit && url.pathname === permit.path && !url.search) {
        try {
          const body = request.postDataJSON();
          if (permit.path === login) {
            assert.deepEqual(body, { email: user.email, password: user.password });
          } else {
            const headers = request.headers();
            assert.ok(csrf && headers['x-csrf-token'] === csrf);
            const key = headers['idempotency-key'];
            assert.ok(key && !keys.has(key));
            permit.inspect(body, key);
            keys.add(key);
          }
          permit = null;
          return route.continue();
        } catch { /* Never log a rejected body. */ }
      }
    }
    rejected = true;
    return route.abort();
  });

  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror', () => { rejected = true; });
  const field = name => page.getByTestId(name);
  const button = name => field(name).locator('button');
  const detail = id => origin + list + '/' + id;
  const state = value => expect(field('incident-detail-status').locator('[data-status]')).toHaveAttribute('data-status', value);
  const revision = number => expect(field('incident-revision')).toHaveAttribute('data-revision', String(number));

  async function submit(name, path, inspect, code = 200) {
    stage = name;
    status = 0;
    assert.ok(!permit && !rejected);
    permit = { path, inspect };
    const [response] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'POST' && r.url() === origin + path, { timeout: 40000 }),
      (name === 'incident-claim-button' ? field(name) : button(name)).click(),
    ]);
    status = response.status();
    assert.equal(status, code);
    assert.ok(!permit && !rejected);
    return response.json();
  }

  stage = 'login';
  await page.goto(target);
  await expect(field('login-email')).toBeVisible();
  assert.equal(new URL(page.url()).origin, origin);
  assert.equal(new URL(page.url()).pathname, '/app/login');
  await field('login-email').fill(user.email);
  await field('login-password').fill(user.password);
  const get = path => page.waitForResponse(r => r.request().method() === 'GET' && r.url() === origin + path);
  const [session, directory] = await Promise.all([
    submit('login-submit', login), operator ? get('/api/v1/users') : null,
  ]);
  csrf = session.csrfToken;
  assert.equal(session.user.id, user.userId);
  assert.equal(session.user.role, operator ? 'operator' : 'admin');
  await expect(page).toHaveURL(target);
  if (operator) assert.equal(directory.status(), 403);
  if (recipient) {
    stage = 'recipient-detail';
    await expect(field('incident-header-owner')).toHaveAttribute('data-owner', manager.userId);
    await state('OPEN');
    await revision(3);
    await expect(field('incident-transfer-form')).toHaveAttribute('data-expected-revision', '3');
    await expect(field('incident-claim-detail')).toHaveCount(0);
    const events = field('incident-audit-list').locator('li[data-audit-event]');
    await expect(events).toHaveCount(2);
    for (const [index, kind] of ['INCIDENT_CLAIMED', 'INCIDENT_OWNER_TRANSFERRED'].entries()) {
      await expect(events.nth(index)).toHaveAttribute('data-audit-event', kind);
      await expect(events.nth(index)).toHaveAttribute('data-audit-actor', reader.userId);
    }
    await expect(events.last().getByTestId('audit-owner-change')).toBeVisible();
    await expect(events.last().getByTestId('audit-reason')).toContainText(reason);
    await context.close();
    assert.ok(!rejected && !permit && keys.size === 0);
    return;
  }
  await expect(field('incident-claim-button')).toHaveAttribute('data-incident-id', queue);
  const claimed = await submit('incident-claim-button', api + '/' + queue + '/claim',
    body => assert.deepEqual(body, { expectedRevision: 1 }));
  assert.equal(claimed.id, queue);
  assert.equal(claimed.owner, user.userId);
  assert.equal(claimed.revision, 2);
  await expect(page).toHaveURL(detail(queue));
  await expect(field('zeus-shell')).toBeVisible();
  await expect(field('incident-header-owner')).toHaveAttribute('data-owner', user.userId);
  await expect(page.locator('[data-audit-event="INCIDENT_CLAIMED"]')).toBeVisible();
  if (operator) {
    stage = 'handover-form';
    await revision(2);
    await expect(field('incident-transfer-form')).toHaveAttribute('data-expected-revision', '2');
    // The operator cannot enumerate platform users. Use the documented manual UUID input.
    await field('incident-transfer-target').fill(manager.userId);
    await field('incident-transfer-reason').fill(reason);
    const path = api + '/' + queue;
    const receipt = await submit('incident-transfer-submit', path + '/owner', body =>
      assert.deepEqual(body, { expectedRevision: 2, toOwner: manager.userId, reason }));
    assert.ok(Number.isFinite(Date.parse(receipt.transferredAt)));
    assert.deepEqual(receipt, {
      incidentId: queue, previousOwner: reader.userId, owner: manager.userId, revision: 3, reason,
      transferredBy: reader.userId, transferredAt: receipt.transferredAt, ownerAssignedAt: receipt.transferredAt,
    });
    stage = 'handover-scope';
    await expect(field('incident-handover-complete')).toBeVisible();
    await expect(field('incident-handover-scope-lost')).toBeVisible();
    await expect(field('incident-handover-reason')).toContainText(reason);
    async function noRecord() {
      await expect(page.locator('body')).not.toContainText(claimed.title);
      for (const name of ['incident-header-owner', 'incident-revision', 'incident-audit-list',
        'incident-transfer-form', 'incident-release-detail', 'incident-evidence-submit',
        'incident-verdict-submit', 'investigation-start']) await expect(field(name)).toHaveCount(0);
    }
    await noRecord();
    stage = 'handover-deeplink';
    const [denied] = await Promise.all([get(path), page.reload()]);
    status = denied.status();
    assert.equal(status, 404);
    assert.equal((await denied.json()).code, 'INCIDENT_NOT_FOUND');
    await expect(field('incident-not-found')).toBeVisible();
    await expect(field('incident-handover-complete')).toHaveCount(0);
    await noRecord();
    await context.close();
    assert.ok(!rejected && !permit && keys.size === 2);
    return;
  }
  const released = await submit('incident-release-detail', api + '/' + queue + '/release',
    body => assert.deepEqual(body, { expectedRevision: 2 }));
  assert.equal(released.incidentId, queue);
  assert.equal(released.revision, 3);
  await expect(page).toHaveURL(origin + list);
  await expect(field('incident-claim-button')).toHaveAttribute('data-incident-id', queue);

  stage = 'create';
  await button('incident-create-open').click();
  await field('incident-create-title').fill(title);
  const row = await submit('incident-create-submit', api, body => {
    assert.ok(Number.isFinite(Date.parse(body.startedAt)));
    assert.deepEqual(body, { title, severity: 'MAJOR', source: 'MANUAL', startedAt: body.startedAt });
  }, 201);
  assert.match(row.id, uuid);
  assert.equal(row.owner, user.userId);
  assert.equal(row.claimable, false);
  const path = api + '/' + row.id;
  await expect(page).toHaveURL(detail(row.id));
  await state('OPEN');
  await revision(1);
  await expect(field('incident-claim-detail')).toHaveCount(0);
  await field('incident-evidence-source').fill(source);
  await field('incident-evidence-content').fill(text);
  const evidence = await submit('incident-evidence-submit', path + '/evidence', body => {
    assert.ok(Date.parse(body.collectedAt) >= Date.parse(row.startedAt));
    assert.deepEqual(body, { kind: 'LOG_EXCERPT', source, collectedAt: body.collectedAt,
      claimedTrust: 'OPERATOR_ASSERTED', content: { contentType: 'text/plain', body: text } });
  }, 201);
  assert.match(evidence.id, uuid);
  assert.equal(evidence.incidentId, row.id);
  assert.equal(evidence.contentRef, 'sha256:' + sha(text));
  assert.equal(evidence.contentSha256, sha(text));
  assert.equal(evidence.verifiedTrust, 'OPERATOR_ASSERTED');
  assert.equal(evidence.verificationMethod, 'OPERATOR_IDENTITY');
  await state('INVESTIGATING');
  await revision(2);
  stage = 'content';
  await expect(field('evidence-open')).toHaveAttribute('data-evidence-id', evidence.id);
  await field('evidence-open').click();
  await expect(field('evidence-content-panel')).toHaveAttribute('data-digest-verdict', 'match');
  assert.equal(await field('evidence-content-text').textContent(), text);
  await button('evidence-content-close').click();
  await expect(field('investigation-empty')).toBeVisible();

  stage = 'investigation';
  await page.goto(origin + workspace);
  const option = field('investigation-incident-option').filter({ has: page.locator('[data-source="MANUAL"]') });
  await expect(option).toHaveCount(1);
  await option.click();
  const investigation = origin + workspace + '/' + row.id;
  await expect(page).toHaveURL(investigation);
  await expect(field('entity-context-empty')).toBeVisible();
  await expect(field('investigation-empty')).toBeVisible();
  await field('investigation-start-options').locator('summary').click();
  await expect(field('investigation-provider').locator('option')).toHaveCount(1);
  await expect(field('investigation-provider')).toHaveValue(fixture);
  const run = await submit('investigation-start', path + '/investigations', (body, key) => {
    assert.deepEqual(body, { providerId: fixture, idempotencyKey: key, maxSteps: 8, maxToolCalls: 12,
      maxQueries: 4, tokenBudget: 20000, deadlineSeconds: 30 });
  }, 201);
  assert.match(run.runId, uuid);
  assert.equal(run.status, 'SUCCEEDED');
  assert.equal(run.synthetic, true);
  assert.equal(run.adapter, 'TEST_FIXTURE');
  assert.equal(run.adapterProviderId, fixture);
  assert.equal(run.isHumanVerdict, false);
  assert.equal(run.usage.queries, 0);
  assert.equal(run.usage.costBasis, 'TEST_FIXTURE_NO_COST');
  assert.deepEqual(run.toolInvocations.map(item => [item.tool, item.outcome]), [['get_incident', 'OK'], ['list_evidence', 'OK']]);
  assert.match(run.reportSnapshot.contentDigest, /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(run.hypotheses.flatMap(item => item.supportingEvidence.map(ref => ref.evidenceId)), [evidence.id]);
  stage = 'citation';
  await expect(field('investigation-fixture-notice')).toBeVisible();
  await expect(field('investigation-citation')).toHaveAttribute('data-evidence-id', evidence.id);
  await field('investigation-citation').click();
  await expect(field('investigation-citation-content')).toHaveAttribute('data-content-state', 'stored');
  assert.equal(await field('investigation-citation-content').locator('pre').textContent(), text);
  await field('investigation-review-note').fill(note);
  const reviewed = await submit('investigation-review-accept', path + '/investigations/' + run.runId + '/review',
    body => assert.deepEqual(body, { decision: 'ACCEPTED', note }));
  assert.equal(reviewed.review.isHumanVerdict, false);
  assert.equal(reviewed.review.reviewedBy, user.userId);
  assert.equal(reviewed.reportSnapshot.contentDigest, run.reportSnapshot.contentDigest);
  await expect(field('investigation-review')).toHaveAttribute('data-decision', 'ACCEPTED');
  const [refreshed] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'GET' && r.url() === origin + path + '/investigations'),
    button('investigation-refresh').click(),
  ]);
  assert.deepEqual(await refreshed.json(), [reviewed]);
  await expect(field('investigation-review').locator('p')).toHaveText(note);
  await field('investigation-open-incident').click();
  await expect(page).toHaveURL(detail(row.id));
  await state('INVESTIGATING');
  await revision(2);
  await expect(field('incident-verdict-record')).toHaveCount(0);
  await field('incident-verdict-rationale').fill(rationale);
  const verdict = await submit('incident-verdict-submit', path + '/verdict',
    body => assert.deepEqual(body, { verdict: 'INCONCLUSIVE', rationale }), 201);
  assert.equal(verdict.incidentId, row.id);
  assert.equal(verdict.decidedBy, user.userId);
  assert.equal(verdict.snapshotKind, 'RECORDED');
  assert.equal(verdict.consideredEvidenceCount, 1);
  assert.match(verdict.consideredEvidenceDigest, /^[a-f0-9]{64}$/);
  await state('CONCLUDED');
  await revision(3);
  await expect(field('incident-verdict-digest')).toHaveText(verdict.consideredEvidenceDigest);
  await field('incident-close-note').fill(closure);
  const closed = await submit('incident-close-submit', path + '/close', (body, key) =>
    assert.deepEqual(body, { expectedRevision: 3, note: closure, idempotencyKey: key }));
  assert.equal(closed.status, 'CLOSED');
  assert.equal(closed.closedBy, user.userId);
  assert.equal(closed.revision, 4);
  assert.deepEqual(closed.humanVerdict, verdict);
  await state('CLOSED');
  await revision(4);
  assert.equal(keys.size, 8);

  async function checkClosed() {
    await state('CLOSED');
    await revision(4);
    await expect(field('incident-closure-note')).toHaveText(closure);
    await expect(field('incident-evidence-sealed')).toHaveCount(1);
    await expect(field('incident-verdict-sealed')).toBeVisible();
    await expect(field('incident-verdict-digest')).toHaveText(verdict.consideredEvidenceDigest);
    await expect(field('incident-close-submit')).toHaveCount(0);
    await expect(field('incident-evidence-submit')).toHaveCount(0);
    await expect(field('incident-verdict-submit')).toHaveCount(0);
    const events = field('incident-audit-list').locator('li[data-audit-event]');
    await expect(events).toHaveCount(7);
    assert.deepEqual(await events.evaluateAll(rows => rows.map(el => el.dataset.auditEvent)), [
      'INCIDENT_CREATED', 'INCIDENT_EVIDENCE_ADDED', 'INVESTIGATION_STARTED', 'INVESTIGATION_FINISHED',
      'INVESTIGATION_REVIEWED', 'INCIDENT_VERDICT_RECORDED', 'INCIDENT_CLOSED',
    ]);
  }

  stage = 'readback';
  const [read] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'GET' && r.url() === origin + path),
    button('incident-refresh').click(),
  ]);
  assert.deepEqual(await read.json(), closed);
  await checkClosed();
  await page.reload();
  await checkClosed();
  // The fixture owns exactly one workspace and member. The browser page
  // still has no membership write permission in the request allowlist.
  const members = origin + '/api/v1/business-workspaces/' + workspaceId + '/members';
  const options = { headers: { 'X-CSRF-Token': csrf }, timeout: 8000, maxRedirects: 0, maxRetries: 0 };
  for (const standalone of [false, true]) {
    stage = standalone ? 'workspace-revoke' : 'detail-revoke';
    if (standalone) await page.goto(investigation);
    await expect(field('investigation-review')).toHaveAttribute('data-decision', 'ACCEPTED');
    await expect(field('investigation-citation')).toHaveAttribute('data-evidence-id', evidence.id);
    await expect(page.locator('body')).toContainText(title);
    await expect(button('investigation-refresh')).toBeEnabled();
    const removed = await context.request.delete(members + '/' + user.userId, options);
    status = removed.status();
    assert.equal(status, 204);
    const [denied] = await Promise.all([
      page.waitForResponse(r => r.request().method() === 'GET' && r.url() === origin + path + '/investigations'),
      button('investigation-refresh').click(),
    ]);
    status = denied.status();
    assert.equal(status, 404);
    assert.equal((await denied.json()).code, 'INCIDENT_NOT_FOUND');
    const retry = button(standalone ? 'investigation-list-retry' : 'incident-scope-retry');
    await expect(retry).toBeVisible();
    for (const id of ['investigation-review', 'investigation-citation', 'investigation-workspace-context',
      'incident-header-owner', 'incident-evidence-sealed', 'investigation-incident-option', 'entity-context-empty']) {
      await expect(field(id)).toHaveCount(0);
    }
    await expect(page.locator('body')).not.toContainText(title);
    assert.equal(await page.locator('body').evaluate((body, id) => body.innerHTML.includes(id), evidence.id), false);
    stage = standalone ? 'workspace-restore' : 'detail-restore';
    const restored = await context.request.post(members, { ...options, data: { userId: user.userId } });
    status = restored.status();
    assert.equal(status, 201);
    await retry.click();
    await expect(field('investigation-review')).toHaveAttribute('data-decision', 'ACCEPTED');
    await expect(field('investigation-citation')).toHaveAttribute('data-evidence-id', evidence.id);
    await page.reload();
    await expect(page).toHaveURL(standalone ? investigation : detail(row.id));
    await expect(field('investigation-review')).toHaveAttribute('data-decision', 'ACCEPTED');
    await expect(field('investigation-citation')).toHaveAttribute('data-evidence-id', evidence.id);
    if (!standalone) await checkClosed();
  }
  for (const viewport of sizes) for (const theme of ['light', 'dark']) for (const lang of ['en', 'zh-CN']) {
    stage = 'preferences';
    await page.setViewportSize(viewport);
    await page.evaluate(({ lang, theme }) => {
      localStorage.setItem('opsweave-locale', lang);
      localStorage.setItem('opsweave-theme', theme);
    }, { lang, theme });
    for (const label of ['review', 'closed']) {
      stage = 'capture-' + label;
      await page.goto(label === 'review' ? investigation : detail(row.id));
      const html = page.locator('html');
      await expect(html).toHaveAttribute('lang', lang);
      await expect(html).toHaveAttribute('data-theme', theme);
      await expect(field('investigation-review')).toHaveAttribute('data-decision', 'ACCEPTED');
      await expect(field('investigation-fixture-notice')).toBeVisible();
      if (label === 'closed') {
        await expect(field('incident-evidence-sealed')).toBeVisible();
        if (viewport.width === 390) {
          await field('investigation-tab-analysis').press('End');
          await expect(field('investigation-tab-detail')).toHaveAttribute('aria-selected', 'true');
        }
        await checkClosed();
      } else {
        await expect(field('investigation-citation')).toHaveAttribute('data-evidence-id', evidence.id);
        await expect(field('entity-context-empty')).toHaveCount(1);
      }
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      });
      const overflow = await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth));
      assert.ok(overflow <= 1 && !rejected && !permit);
      await expect(page.locator('input[type="password"]')).toHaveCount(0);
      const name = [label, viewport.width, theme, lang].join('-');
      assert.ok(!await page.evaluate(email => document.body.innerText.includes(email) &&
        Array.from(document.body.querySelectorAll('*')).some(el => !el.children.length &&
          el.textContent.includes(email) && !el.closest('[data-testid="signed-in-as"],[data-testid="incident-header-owner"],[data-testid="incident-detail-owner"],[data-testid="incident-verdict-attribution"],[data-testid="audit-actor"],[data-testid="incident-closure-record"]')), user.email));
      const png = await page.screenshot({
        path: join(out, name + '.png'), fullPage: true, animations: 'disabled',
        mask: [field('signed-in-as'), field('incident-header-owner'), field('incident-detail-owner'),
          field('incident-verdict-attribution'), field('audit-actor'), field('incident-closure-record').locator('p').first(),
          field('investigation-workspace-context').locator('.kv').nth(2).locator('dd')],
      });
      records.push({ name, ...viewport, theme, lang, overflow, sha256: sha(png) });
    }
  }
  await context.close();
  assert.ok(!rejected && !permit && records.length === 24);
  writeFileSync(join(out, 'geometry.json'), JSON.stringify(records, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

try {
  const dir = realpathSync('.');
  assert.equal(dirname(dir), realpathSync('/tmp'));
  assert.match(basename(dir), /^ow-zeus-[A-Za-z0-9]{8}$/);
  assert.equal(lstatSync(dir).mode & 0o077, 0);
  assert.ok(lstatSync('pg/postmaster.pid').isFile() && lstatSync('.s.PGSQL.5432').isSocket());
  const request = JSON.parse(readFileSync(0, 'utf8'));
  assert.match(request.origin, /^http:\/\/127\.0\.0\.1:\d{4,5}$/);
  assert.equal(new URL(request.origin).origin, request.origin);
  assert.equal(readFileSync('origin', 'utf8'), request.origin);
  assert.equal(request.user.email, 'manager@example.invalid');
  assert.match(request.user.password, /^[A-Za-z0-9_-]{32}$/);
  assert.match(request.user.userId, uuid);
  assert.match(request.queue, uuid);
  assert.match(request.workspaceId, uuid);
  let out;
  if (request.reader) {
    assert.equal(request.output, undefined);
    assert.equal(request.reader.email, 'reader@example.invalid');
    assert.match(request.reader.password, /^[A-Za-z0-9_-]{32}$/);
    assert.match(request.reader.userId, uuid);
    assert.notEqual(request.reader.userId, request.user.userId);
    assert.equal(request.reason, 'Local exercise of an ownership change.');
  } else {
    out = externalDirectory(fileURLToPath(new URL('../../', import.meta.url)), request.output);
    assert.equal(lstatSync(out).mode & 0o077, 0);
  }
  stage = 'launch';
  browser = await chromium.launch({ args: ['--disable-background-networking', '--disable-quic',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const isolatedContext = () => browser.newContext({ serviceWorkers: 'block', acceptDownloads: false,
    viewport: sizes[0], timezoneId: 'UTC', locale: 'en-US' });
  await exercise(await isolatedContext(), request, out);
  if (request.reader) await exercise(await isolatedContext(), request, undefined, true);
  process.stdout.write(request.reader ? 'handover-verified\n' : 'verified\n');
} catch (error) {
  const line = String(error?.stack ?? '').match(/zeus-incidents\.mjs:(\d+):/)?.[1] ?? '0';
  process.stdout.write('failed ' + stage + ' ' + status + ' ' + line + '\n');
  process.exitCode = 1;
} finally {
  await browser?.close();
}
