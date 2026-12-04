# TASK-69: investigation workspace UX — gaps and verifications

Status: **content and real-browser screenshots implemented for the two required
widths; the full state matrix (loading/empty/failed/cancelled/unavailable
provider/permission refusal/long timeline) is not captured.**

## What changed

- The Investigation Run view now renders two sections it was missing:
  **Evidence gaps** (status, required signal, reason, priority, resolution count)
  and **Verifications** (question, expected observation, cited evidence count,
  limitations, result).
- Gap statuses have distinct message keys and tones: `OPEN`, `QUERYING`,
  `RESOLVED`, `UNAVAILABLE`, `REFUSED`, `BUDGET_EXHAUSTED`; reason codes keep
  `NO_DATA`, `UNKNOWN`, `SOURCE_UNAVAILABLE` and `TIMEOUT` separate rather than
  collapsing them into one "no data" label.
- All strings are in `en` and `zh-CN`; no server sentence is rendered.

## Verification

```
pnpm --filter @opsweave/ops-web typecheck      clean
pnpm --filter @opsweave/ops-web test           240 passed (7 files)
pnpm --filter @opsweave/ops-web build          built
node scripts/check-i18n.mjs                    OK, 2071 keys, 2 locales
node node_modules/@playwright/test/cli.js test \
  --config tests/ui/task69-visual.config.ts    2 passed
```

Screenshots (real Chromium, real component, real stylesheet) are written by the
spec into the job's screenshot output directory:

They are uploaded by the `task69-panel-screenshots` CI job rather than committed:
the repository has a hard tracked-PNG ceiling (`tests/ci/tracked-png-budget.json`,
410 files), and raising a shared evidence budget for two component screenshots
would blur an existing capture policy.

The harness (`tests/ui/task69-panel.html`, `task69-panel-main.tsx`,
`task69-vite.config.mjs`, `task69-visual.config.ts`) mounts the shipped
`InvestigationPanel` inside the shipped providers and routes the two API calls to
a deterministic fixture. It exists because this machine has no Docker daemon, so
the kernel-seeded `g12r2` harness cannot run here.

CI on PR #309 head `24064942`: `task69-panel-screenshots`, `spec-coverage` and
`ci-governance` all pass. The first CI attempt failed for two real reasons that are
now fixed: the Vite harness resolved `@opsweave/ui/icons` through a case-sensitive
directory guess (the real export is `src/Icons.tsx`), and the doc cited two
screenshots that are not tracked. The harness now derives its aliases from each
package's `exports` map, and the doc no longer names untracked files.

## What the screenshots show

At both 1440 and 390: the run header and adapter label; the budget strip; a
hypothesis with its uncertainty and citation; the `query_metrics` tool call; three
gap rows whose badges read **Open gap**, **Source unavailable** and **Resolved by
evidence** (three distinct strings, asserted by the spec); a verification whose
result is **Supports**; and the review controls. The mobile layout wraps text
instead of hiding sections.

## Not claimed

- The screenshots are of an API fixture, not of a Kernel-run investigation. This is
  a component-level visual proof, not real telemetry or a real model.
- No loading, empty, failed, cancelled, unavailable-provider, permission-refused or
  long-timeline screenshots were produced.
- Dark theme and Chinese copy were not screenshotted in this harness.
- No pixel-diff against a baseline was added; the spec asserts content and states,
  not exact pixels.
