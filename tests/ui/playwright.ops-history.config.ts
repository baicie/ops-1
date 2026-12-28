import { defineConfig } from '@playwright/test';
import live from './playwright.ops-live.config';

// Keep this private fixture out of the cold benchmark and the live session suite.
if (process.env.OPSWEAVE_ZEUS_LOCAL_BENCH !== '1' || !process.env.OPSWEAVE_ZEUS_HISTORY_TIMES) {
  throw Error('Use zeus-local.py --history-benchmark with a new external directory');
}
export default defineConfig({ ...live, testMatch: ['ops-zeus-history-benchmark.spec.ts'] });
