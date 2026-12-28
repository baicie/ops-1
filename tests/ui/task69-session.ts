import type { Page } from '@playwright/test';

// Install at context level so replacing page routes for a new entity response
// cannot also remove the session used by the next navigation.
export async function serveInvestigationSession(page: Page) {
  await page.context().route('**/api/v1/auth/me', route => route.fulfill({
    json: {
      user: { id: '00000000-0000-4000-8000-000000000003', email: 'a@b.invalid', displayName: 'Fixture', role: 'admin' },
      csrfToken: 'visual-fixture-only',
      access: { allowedSurfaces: ['workspace'], capabilities: ['workspace:access'] },
      applications: { applications: [{ applicationId: 'opsweave.ops', permissions: ['incident.read'] }], denied: [] },
    },
  }));
}
