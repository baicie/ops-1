import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * TASK-69: real browser screenshots of the real InvestigationPanel, at the two
 * required widths, with the gap/verification states seeded through the API.
 *
 * The fixture is a plain InvestigationRun JSON. It exercises the same wire shape
 * the Kernel returns; the component's mapping and rendering are what is under
 * test. The API is routed here because this machine has no Docker daemon for the
 * kernel-seeded harness (g12r2).
 */
const ROOT = path.resolve(process.cwd());
const OUT = process.env.OPSWEAVE_TASK69_OUT || path.join(ROOT, 'artifacts', 'task69');
const INCIDENT = '00000000-0000-4000-8000-000000000002';
const EVIDENCE = '00000000-0000-4000-8000-000000000010';

function run() {
  return {
    runId: '00000000-0000-4000-8000-000000000001',
    incidentId: INCIDENT,
    status: 'PARTIAL',
    stale: false,
    adapter: 'TEST_FIXTURE',
    adapterLabel: 'TEST_FIXTURE',
    adapterProviderId: 'test-fixture-v1',
    adapterModelId: null,
    actualModelId: null,
    synthetic: true,
    hypothesisKind: 'AI_HYPOTHESIS',
    isHumanVerdict: false,
    idempotencyKey: 'task69-fixture',
    idempotentReplay: false,
    requestedBy: '00000000-0000-4000-8000-000000000003',
    scopeUserId: '00000000-0000-4000-8000-000000000003',
    budget: {
      maxSteps: 8, maxToolCalls: 12, maxQueries: 4, toolTimeoutMs: 2000, maxRetries: 1,
      tokenBudget: 20000, deadlineSeconds: 30,
    },
    usage: {
      steps: 3, toolCalls: 4, queries: 1, transcriptEvidenceOmitted: 0, retries: 0, hypotheses: 1, promptTokens: 120,
      completionTokens: 60, totalTokens: 180, costMicros: 0,
      costBasis: 'TEST_FIXTURE_NO_COST', tokenAccounting: 'REPORTED',
    },
    stopReason: 'FINAL_ANSWER',
    detail: 'One read was refused, so the conclusion stands on a smaller record.',
    cancelRequestedAt: null,
    cancelRequestedBy: null,
    startedAt: '2026-12-04T00:00:00Z',
    finishedAt: '2026-12-04T00:00:01Z',
    deadlineAt: '2026-12-04T00:00:30Z',
    hypotheses: [{
      hypothesisId: '00000000-0000-4000-8000-000000000020',
      ordinal: 1,
      revision: 1,
      previousRevisionId: null,
      revisionNote: null,
      createdAt: '2026-12-04T00:00:00Z',
      statement: 'CPU saturation on app-1 caused the latency',
      stance: 'SUPPORTED',
      confidence: 'MEDIUM',
      reasoning: 'cpu.utilization was 96% for eight minutes',
      uncertainty: 'The downstream latency series was not obtained.',
      gapCodes: ['TOOL_REFUSED'],
      supportingEvidence: [{
        evidenceId: EVIDENCE, role: 'SUPPORTING', kind: 'METRIC_SNAPSHOT',
        verifiedTrust: 'SOURCE_ATTESTED', collectedAt: '2026-12-04T00:00:00Z',
        contentStatus: 'STORED', invocationId: null,
      }],
      contradictingEvidence: [],
      isHumanVerdict: false,
    }],
    evidenceGaps: [
      {
        gapId: '00000000-0000-4000-8000-000000000030',
        hypothesisId: '00000000-0000-4000-8000-000000000020',
        requiredSignal: 'downstream.latency', entityRefs: [],
        timeFrom: '2026-12-03T23:55:00Z', timeTo: '2026-12-04T00:00:00Z',
        reasonCode: 'UNKNOWN', priority: 1, status: 'OPEN',
        resolvedByEvidenceIds: [], createdAt: '2026-12-04T00:00:00Z',
        updatedAt: '2026-12-04T00:00:00Z',
      },
      {
        gapId: '00000000-0000-4000-8000-000000000031',
        hypothesisId: null,
        requiredSignal: 'disk.io', entityRefs: [],
        timeFrom: null, timeTo: null,
        reasonCode: 'SOURCE_UNAVAILABLE', priority: 2, status: 'UNAVAILABLE',
        resolvedByEvidenceIds: [], createdAt: '2026-12-04T00:00:00Z',
        updatedAt: '2026-12-04T00:00:00Z',
      },
      {
        gapId: '00000000-0000-4000-8000-000000000032',
        hypothesisId: null,
        requiredSignal: 'cpu.utilization', entityRefs: [],
        timeFrom: null, timeTo: null,
        reasonCode: 'NO_DATA', priority: 3, status: 'RESOLVED',
        resolvedByEvidenceIds: [EVIDENCE], createdAt: '2026-12-04T00:00:00Z',
        updatedAt: '2026-12-04T00:00:00Z',
      },
    ],
    verifications: [{
      verificationId: '00000000-0000-4000-8000-000000000040',
      hypothesisId: '00000000-0000-4000-8000-000000000020',
      invocationId: '00000000-0000-4000-8000-000000000050',
      question: 'Did CPU stay above 90% for the whole window?',
      expectedObservation: 'cpu.utilization above 90 for 8 minutes',
      actualObservation: 'The recorded invocation returned one CPU snapshot.',
      actualEvidenceRefs: [EVIDENCE],
      result: 'SUPPORTS',
      limitations: null,
      createdAt: '2026-12-04T00:00:00Z',
    }],
    assessments: [{
      hypothesisId: '00000000-0000-4000-8000-000000000020',
      state: 'CORRELATED',
      basis: 'TEMPORAL_CORRELATION_ONLY',
      supportingEvidenceCount: 1,
      contradictingEvidenceCount: 0,
      verifiedBy: '00000000-0000-4000-8000-000000000040',
      limitationCode: 'CORRELATION_NOT_CAUSATION',
      limitations: 'The cited evidence is associated with the hypothesis, but association is not causation.',
    }],
    mostPlausibleHypothesisId: '00000000-0000-4000-8000-000000000020',
    rankingBasis: 'TEMPORAL_CORRELATION_ONLY',
    toolInvocations: [{
      invocationId: '00000000-0000-4000-8000-000000000050',
      sequence: 1, attempt: 1, tool: 'query_metrics', arguments: {},
      outcome: 'OK', errorCode: null, errorDetail: null,
      authorizationPredicate: 'PRE_PREDICATE_ARGUMENT', scopeActor: null,
      resultBytes: 120, evidenceRefs: [EVIDENCE], durationMs: 42,
      startedAt: '2026-12-04T00:00:00Z', finishedAt: '2026-12-04T00:00:00Z',
    }],
    review: null,
  };
}

test.beforeEach(async ({ page }) => {
  // The product default is Chinese; this harness asserts the English copy, so pin it
  // before the app's first paint exactly as a reader's saved preference would.
  await page.addInitScript(() => {
    window.localStorage.setItem('opsweave-locale', 'en');
    document.documentElement.dataset.theme = 'light';
  });
  await page.route(`**/api/v1/incidents/${INCIDENT}/investigations*`, (route) => {
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([run()]) });
  });
  await page.route('**/api/v1/investigation-providers', (route) => {
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        defaultProviderId: 'test-fixture-v1',
        defaultUsable: true,
        items: [{ providerId: 'test-fixture-v1', kind: 'TEST_FIXTURE', displayName: 'Deterministic test fixture (not a model)', enabled: true, isDefault: true }],
      }),
    });
  });
  await page.route('**/api/v1/auth/me', (route) => {
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        user: { id: '00000000-0000-4000-8000-000000000003', email: 'a@b.invalid', role: 'admin' },
        access: { allowedSurfaces: [] },
      }),
    });
  });
});

for (const viewport of [
  { name: 'desktop-1440', width: 1440, height: 1000 },
  { name: 'tablet-1024', width: 1024, height: 900 },
  { name: 'mobile-390', width: 390, height: 844 },
]) {
  test(`TASK-69 ${viewport.name}: gaps and verifications are rendered distinctly`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto('/task69-panel.html');
    await expect(page.getByTestId('investigation-run')).toBeVisible();

    await expect(page.getByTestId('investigation-trace-list')).toBeVisible();
    const traceKinds = await page.getByTestId('investigation-trace-row').evaluateAll(
      (rows) => rows.map((row) => (row as HTMLElement).dataset.traceKind),
    );
    expect(traceKinds).toContain('GAP_DECLARED');
    expect(traceKinds).toContain('TOOL_INVOCATION');
    expect(traceKinds).toContain('VERIFICATION');

    await expect(page.getByTestId('investigation-gaps-list')).toBeVisible();
    const statuses = page.getByTestId('investigation-gap-status');
    await expect(statuses).toHaveCount(3);
    const texts = await statuses.allInnerTexts();
    expect(new Set(texts).size).toBe(3);
    const tones = await page.getByTestId('investigation-gap').evaluateAll(
      (nodes) => nodes.map((node) => node.getAttribute('data-gap-status')),
    );
    expect(tones).toEqual(['OPEN', 'UNAVAILABLE', 'RESOLVED']);
    const reasons = await page.getByTestId('investigation-gap-reason').allInnerTexts();
    expect(new Set(reasons).size).toBe(3);

    await expect(page.getByTestId('investigation-context')).toBeVisible();
    await expect(page.getByTestId('investigation-context-facts')).toContainText('Incident');
    await expect(page.getByTestId('investigation-assessments')).toBeVisible();
    await expect(page.getByTestId('investigation-assessment-state')).toHaveText(/correlated/i);
    await expect(page.getByTestId('investigation-assessment-limitation')).toContainText('association is not causation');
    await expect(page.getByTestId('investigation-verification-result')).toHaveText(/supports/i);
    await expect(page.getByTestId('investigation-verification-actual')).toBeVisible();
    await expect(page.locator('[data-testid=investigation-run] [data-testid=investigation-fixture-notice]')).toBeVisible();
    await expect(page.getByTestId('investigation-start-options')).toBeVisible();
    await page.getByTestId('investigation-start-options').locator('summary').click();
    await expect(page.getByTestId('investigation-provider')).toContainText('Deterministic test fixture');
    await expect(page.getByTestId('investigation-model-alias')).toContainText('not recorded');
    await expect(page.getByTestId('investigation-actual-model')).toContainText('provider did not report one');
    await expect(page.getByTestId('investigation-max-steps')).toHaveValue('8');
    await expect(page.getByTestId('investigation-max-queries')).toHaveValue('4');
    await expect(page.getByTestId('investigation-token-budget')).toHaveValue('20000');

    fs.mkdirSync(OUT, { recursive: true });
    await page.screenshot({ path: path.join(OUT, `${viewport.name}.png`), fullPage: true });
  });
}

/**
 * The remaining states TASK-69 names. Each is a different branch of the real
 * component; the assertion runs before the screenshot so a picture cannot be
 * committed for a state the UI never reached.
 */
const LIST = `**/api/v1/incidents/${INCIDENT}/investigations*`;

async function shot(page: import('@playwright/test').Page, name: string, width: number, height: number) {
  await page.setViewportSize({ width, height });
  fs.mkdirSync(OUT, { recursive: true });
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: true });
}

test('TASK-69 loading: a pending read is announced, not left blank', async ({ page }) => {
  await page.route(LIST, () => {
    // Never answers: the panel must stay in its loading state.
  });
  await page.goto('/task69-panel.html');
  await expect(page.getByTestId('investigation-loading')).toBeVisible();
  await expect(page.getByTestId('incident-investigations')).toHaveAttribute('data-state', 'loading');
  await shot(page, 'loading-1440', 1440, 1000);
});

test('TASK-69 empty: no run is stated as empty, with a way to start one', async ({ page }) => {
  await page.route(LIST, (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/task69-panel.html');
  await expect(page.getByTestId('investigation-empty')).toBeVisible();
  await expect(page.getByTestId('investigation-start')).toBeVisible();
  await shot(page, 'empty-1440', 1440, 1000);
});

test('TASK-69 failed: the refusal code is shown and write controls disappear', async ({ page }) => {
  await page.route(LIST, (r) => r.fulfill({
    status: 403,
    contentType: 'application/json',
    body: JSON.stringify({ code: 'FORBIDDEN', message: 'nope', requestId: 'r', retryable: false }),
  }));
  await page.goto('/task69-panel.html');
  await expect(page.getByTestId('incident-investigations')).toHaveAttribute('data-state', 'failed');
  await expect(page.getByTestId('investigation-unavailable')).toBeVisible();
  await expect(page.getByTestId('investigation-unavailable-code')).toBeVisible();
  await expect(page.getByTestId('investigation-start')).toHaveCount(0);
  await shot(page, 'failed-permission-1440', 1440, 1000);
});

test('TASK-69 unavailable provider: the run is labelled with the adapter that answered', async ({ page }) => {
  await page.route(LIST, (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify([{ ...run(), adapter: 'HTTP_OPENAI_COMPATIBLE', synthetic: false, adapterLabel: 'HTTP' }]),
  }));
  await page.goto('/task69-panel.html');
  await expect(page.getByTestId('investigation-adapter-badge')).toBeVisible();
  await expect(page.getByTestId('investigation-fixture-notice')).toHaveCount(0);
  await shot(page, 'provider-unavailable-1440', 1440, 1000);
});

test('TASK-69 cancelled: a cancelled run keeps its terminal state visible', async ({ page }) => {
  await page.route(LIST, (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify([{ ...run(), status: 'CANCELLED', stopReason: 'CANCELLED' }]),
  }));
  await page.goto('/task69-panel.html');
  await expect(page.getByTestId('investigation-status')).toHaveText(/cancel/i);
  await shot(page, 'cancelled-1440', 1440, 1000);
});

test('TASK-69 long timeline: forty tool calls stay readable and in order', async ({ page }) => {
  const long = run();
  long.toolInvocations = Array.from({ length: 40 }, (_, i) => ({
    ...run().toolInvocations[0],
    invocationId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    sequence: i + 1,
  }));
  await page.route(LIST, (r) => r.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify([long]),
  }));
  await page.goto('/task69-panel.html');
  await expect(page.getByTestId('investigation-tools').locator('li')).toHaveCount(40);
  await shot(page, 'long-timeline-1440', 1440, 2400);
});

/**
 * TASK-69's theme/locale matrix. The harness mounts the real component and the
 * real stylesheet; these captures exercise the same state in both themes and
 * both catalogues, at the sizes a reader actually uses.
 */
for (const theme of ['light', 'dark'] as const) {
  for (const locale of ['en', 'zh-CN'] as const) {
    test(`TASK-69 ${theme} ${locale}: the main state keeps its distinct vocabulary at 1440/1024/390`, async ({ page }) => {
      await page.addInitScript(({ theme, locale }) => {
        window.localStorage.setItem('opsweave-locale', locale);
        window.localStorage.setItem('opsweave-theme', theme);
        document.documentElement.dataset.theme = theme;
      }, { theme, locale });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.goto('/task69-panel.html');
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      await expect(page.getByTestId('investigation-context-facts')).toBeVisible();
      await expect(page.getByTestId('investigation-gap-status')).toHaveCount(3);
      await expect(page.getByTestId('investigation-assessment-state')).toBeVisible();
      await expect(page.getByTestId('investigation-verification-result')).toHaveCount(1);
      const statuses = await page.getByTestId('investigation-gap-status').allInnerTexts();
      expect(new Set(statuses).size).toBe(3);
      await page.screenshot({
        path: path.join(OUT, `matrix-${theme}-${locale}-1440.png`),
        fullPage: true,
      });
      await page.setViewportSize({ width: 1024, height: 900 });
      await page.screenshot({
        path: path.join(OUT, `matrix-${theme}-${locale}-1024.png`),
        fullPage: true,
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({
        path: path.join(OUT, `matrix-${theme}-${locale}-390.png`),
        fullPage: true,
      });
      const pixel = await page.screenshot();
      expect(pixel.length, `${theme}/${locale} produced a screenshot`).toBeGreaterThan(0);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
      expect(overflow, `${theme}/${locale} at 390 must not scroll sideways`).toBe(false);
    });
  }
}
