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
    synthetic: true,
    hypothesisKind: 'AI_HYPOTHESIS',
    isHumanVerdict: false,
    idempotencyKey: 'task69-fixture',
    idempotentReplay: false,
    requestedBy: '00000000-0000-4000-8000-000000000003',
    scopeUserId: '00000000-0000-4000-8000-000000000003',
    budget: {
      maxSteps: 8, maxToolCalls: 12, toolTimeoutMs: 2000, maxRetries: 1,
      tokenBudget: 20000, deadlineSeconds: 30,
    },
    usage: {
      steps: 3, toolCalls: 4, retries: 0, hypotheses: 1, promptTokens: 120,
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
      actualEvidenceRefs: [EVIDENCE],
      result: 'SUPPORTS',
      limitations: null,
      createdAt: '2026-12-04T00:00:00Z',
    }],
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
  await page.addInitScript(() => window.localStorage.setItem('opsweave-locale', 'en'));
  await page.route(`**/api/v1/incidents/${INCIDENT}/investigations*`, (route) => {
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([run()]) });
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
  { name: 'mobile-390', width: 390, height: 844 },
]) {
  test(`TASK-69 ${viewport.name}: gaps and verifications are rendered distinctly`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto('/task69-panel.html');
    await expect(page.getByTestId('investigation-run')).toBeVisible();

    await expect(page.getByTestId('investigation-gaps-list')).toBeVisible();
    const statuses = page.getByTestId('investigation-gap-status');
    await expect(statuses).toHaveCount(3);
    const texts = await statuses.allInnerTexts();
    expect(new Set(texts).size).toBe(3);
    const tones = await page.getByTestId('investigation-gap').evaluateAll(
      (nodes) => nodes.map((node) => node.getAttribute('data-gap-status')),
    );
    expect(tones).toEqual(['OPEN', 'UNAVAILABLE', 'RESOLVED']);

    await expect(page.getByTestId('investigation-verification-result')).toHaveText(/supports/i);
    await expect(page.locator('[data-testid=investigation-run] [data-testid=investigation-fixture-notice]')).toBeVisible();

    fs.mkdirSync(OUT, { recursive: true });
    await page.screenshot({ path: path.join(OUT, `${viewport.name}.png`), fullPage: true });
  });
}
