# TASK-69: investigation workspace UX — gaps and verifications

Status: **content and real-browser screenshots implemented; the required state
matrix is covered at 1440, and the main state at both required widths, both
themes and both locales. The standalone `/app/investigations` list/detail route
and Kernel-authorized provider/budget controls are implemented.**

## What changed

- The Investigation Run view now renders an **Incident context** strip (incident
  id, run count, answering-adapter availability) plus the two sections it was
  missing: **Evidence gaps** (status, required signal, reason, priority,
  resolution count)
  and **Verifications** (question, expected observation, cited evidence count,
  limitations, result).
- Gap statuses have distinct message keys and tones: `OPEN`, `QUERYING`,
  `RESOLVED`, `UNAVAILABLE`, `REFUSED`, `BUDGET_EXHAUSTED`; reason codes keep
  `NO_DATA`, `UNKNOWN`, `SOURCE_UNAVAILABLE` and `TIMEOUT` separate rather than
  collapsing them into one "no data" label.
- All strings are in `en` and `zh-CN`; no server sentence is rendered.
- `/app/investigations` is now a real list/detail workspace over the incident and
  investigation APIs. It reuses the shipped panel instead of creating a second
  investigator; `/app/investigations/:incidentId` is deep-linkable.
- The start controls read provider identities from
  `GET /api/v1/investigation-providers`, which requires the operator role and
  deliberately omits endpoint, model id and credential-variable name. The
  operator can set step, tool-call, token and deadline limits; the Kernel remains
  the authority that enforces them.

## Verification

```
pnpm --filter @opsweave/ops-web typecheck      clean
pnpm --filter @opsweave/ops-web test           242 passed (7 files)
node scripts/check-i18n.mjs                    OK, 2114 keys, 2 locales
pnpm --filter @opsweave/ui-tests exec playwright test \
  task69-panel.spec.ts --config task69-visual.config.ts 12 passed
pnpm --filter @opsweave/ops-web test           242 passed (7 files)
```

Screenshots (real Chromium, real component, real stylesheet) are written by the
spec into the job's screenshot output directory:

They are uploaded by the `task69-panel-screenshots` CI job rather than committed:
the repository has a hard tracked-PNG ceiling (`tests/ci/tracked-png-budget.json`,
420 files), and raising a shared evidence budget for two component screenshots
would blur an existing capture policy.

The harness (`tests/ui/task69-panel.html`, `task69-panel-main.tsx`,
`task69-vite.config.mjs`, `task69-visual.config.ts`) mounts the shipped
`InvestigationPanel` inside the shipped providers and routes the provider list
and investigation API calls to deterministic fixtures. It exists because this
machine has no Docker daemon, so the kernel-seeded `g12r2` harness cannot run
here.

CI on PR #309 head `24064942`: `task69-panel-screenshots`, `spec-coverage` and
`ci-governance` all pass. The first CI attempt failed for two real reasons that are
now fixed: the Vite harness resolved `@opsweave/ui/icons` through a case-sensitive
directory guess (the real export is `src/Icons.tsx`), and the doc cited two
screenshots that are not tracked. The harness now derives its aliases from each
package's `exports` map, and the doc no longer names untracked files.

## What the screenshots show

At both 1440 and 390: the run header and adapter label; the budget strip; the
expanded start options with the Kernel-provided provider choice and numeric
limits; a
hypothesis with its uncertainty and citation; the `query_metrics` tool call; three
gap rows whose badges read **Open gap**, **Source unavailable** and **Resolved by
evidence** (three distinct strings, asserted by the spec); a verification whose
result is **Supports**; and the review controls. The mobile layout wraps text
instead of hiding sections.

Additional 1440 states, each asserted before the screenshot:

| state | what the screenshot must show |
|---|---|
| loading | `investigation-loading`, `data-state=loading` |
| empty | `investigation-empty` and the start control |
| failed / permission refused | the refusal sentence, `Retry`, no start control |
| unavailable provider | the non-fixture adapter badge, no fixture notice |
| cancelled | the `CANCELLED` status badge |
| long timeline | 40 tool-call rows, in order |

The theme/locale matrix adds eight captures: the main state at 1440 and 390 in
light/dark and en/zh-CN. The first matrix produced byte-identical "dark" and
"light" images because the harness page pins `data-theme="light"` and the injected
pre-navigation script did not survive the app's first paint. The spec now sets the
attribute after navigation; the inspected pixels are `#0d1015` (dark) and
`#f4f5f7` (light).

**A real UX defect was found and fixed by these tests.** On the *first* read, a 403
produced a banner saying "showing the last successful read" when no such read
existed, and it made the proper unavailable panel unreachable. The panel now marks
a stale view only when there is one; the 240 web unit tests stay green.

## Real dynamic lifecycle and refusal (TASK-89 closure)

The component matrix above is not the whole closure. Two real-Kernel browser
specs now run inside `phase11-real-zabbix.yml` before teardown:

- `task90-scenario-a.spec.ts` (run `47595157578`) selects the actual Scenario A
  run, requires a `RESOLVED` gap with resolved-evidence text and a
  gap/query/revision trace row, and captures 1440/390 from the real page.
- `task90-cross-scope.spec.ts` (run `47596590213`) runs a real
  `CROSS_SCOPE_PROBE` from the claimed automation incident against a different
  workspace's incident. All five reads were `REFUSED`, the run ended `PARTIAL`,
  and the browser spec requires a `REFUSED` tool-invocation trace row at
  1440/390. No out-of-scope Evidence was written.

## Not claimed

- The screenshots are of an API fixture, not of a Kernel-run investigation. This is
  a component-level visual proof, not real telemetry or a real model.
- The provider list and budget controls are component-tested against a fixture;
  their live Kernel route is exercised by the normal application/CI path, not by
  these screenshots alone.
- The additional non-matrix states are 1440 only; the main state has 390 captures.
- "Unavailable provider" is a run labelled with a non-fixture adapter, not a
  provider that actually failed to answer.
- The theme/locale matrix uses the component harness, not a kernel-seeded
  incident; the real-Kernel view is captured separately by TASK-70.
- No pixel-diff against a baseline was added; the spec asserts content and states,
  not exact pixels.
