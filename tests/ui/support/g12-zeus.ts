import { spawnSync } from 'node:child_process';
import { expect, type Page } from '@playwright/test';
import { createAccount } from './accounts';
import { isLoopback } from './preview.mjs';

/** G14.2 splits the shells. Target the Ops login and wait for the authenticated route. */
export async function signInOps(page: Page, email: string, password: string) {
  await page.goto('/app/login');
  await page.getByTestId('login-email').fill(email);
  await page.getByTestId('login-password').fill(password);
  await page.getByTestId('login-submit').getByRole('button').click();
  await expect(page).toHaveURL(/\/app\/(?!login|403)/);
}

/** Only the new fixture account may enter Ops. Roles and D5 workspace grants remain independent. */
export async function createOpsAccount(...args: Parameters<typeof createAccount>) {
  const db = process.env.OPSWEAVE_DATABASE_URL;
  const origin = process.env.OPSWEAVE_URL;
  if (!db || !origin || !URL.canParse(db) || !URL.canParse(origin) || !isLoopback(new URL(origin))) {
    throw new Error('G12 account fixtures require a local test kernel and database');
  }
  const target = new URL(db);
  const local = isLoopback(target) || target.hostname.toLowerCase().startsWith('%2f');
  if (!local || !['postgres:', 'postgresql:'].includes(target.protocol)
    || [...target.searchParams.keys()].some(key => key !== 'sslmode')) {
    throw new Error('Expected a loopback or Unix-socket G12 database');
  }
  expect(args[2].email).toMatch(/@example\.invalid$/);
  const account = await createAccount(...args);
  const granted = spawnSync('psql', [
    db, '-XqAtw', '-v', 'ON_ERROR_STOP=1', '-v', `uid=${account.id}`, '-v', `email=${account.email}`,
  ], {
    encoding: 'utf8', timeout: 10_000,
    input: `
      INSERT INTO kernel.application_grants (application_id, user_id)
      SELECT 'opsweave.ops', id FROM kernel.users WHERE id = :'uid'::uuid AND email = :'email'
      RETURNING cardinality(permissions);
    `,
  });
  expect(granted.status, 'the isolated database must grant the new account access to Ops').toBe(0);
  expect(granted.stdout.trim(), 'the Ops entry must carry no resource permissions').toBe('0');
  return account;
}
