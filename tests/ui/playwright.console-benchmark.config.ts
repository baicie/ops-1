import { defineConfig } from '@playwright/test';
import live from './playwright.ops-live.config';

// Share the single Chromium worker, verified origin policy, private output and disabled recording.
if (process.env.OPSWEAVE_ZEUS_LOCAL_BENCH !== '1' || !process.env.OPSWEAVE_ZEUS_CONSOLE_FILES) {
  throw Error('Use zeus-local.py --console-benchmark with a new external directory');
}
export default defineConfig({ ...live, testMatch: ['console-zeus-benchmark.spec.ts'] });
