# Ops Web Zeus candidate — interaction states and visual review

**2026-12-19 · OPS-WEB-ZEUS G0/G1 · draft PR [#326](https://github.com/baicie/ops-1/pull/326)**

Scope: [phase 1 design](../roadmap/opsweave-phase-1-implementation-report.md),
[page specification](../design/ops-web-zeus/02-experience.md) and
[V5/V8 verification](../design/ops-web-zeus/04-verification.md). A is the React
Ops Web; B is `apps/ops-web/zeus`. The candidate is not the default `/app`
artifact and does not receive production traffic.

## 1. Interaction state matrix

Every row distinguishes fixture evidence from live-backend evidence. Unit test
names live under `apps/ops-web/zeus/tests/`; the fixture browser suite is
[`ops-zeus-fixtures.spec.ts`](../../tests/ui/ops-zeus-fixtures.spec.ts), run
with [`playwright.ops-zeus-fixtures.config.ts`](../../tests/ui/playwright.ops-zeus-fixtures.config.ts).
Live login, revocation and recovery are in
[`ops-zeus-session.spec.ts`](../../tests/ui/ops-zeus-session.spec.ts).

| Region | Loading / empty | Success / partial | Missing or unknown | Denied / recovery | Evidence |
| --- | --- | --- | --- | --- | --- |
| Shell, login and gate | Splash; form pending; one final navigation; logout then Back | Workspace + `opsweave.ops` grant opens the shell | Missing applications closes data entry with a stated reason | 403 page issues no Ops read; re-verify restores; sign-out keeps an unconfirmed note | `session.test.ts`, `router.test.tsx`, live T01/T03/T06 (B 8/8, then A 8/8) |
| Fleet | Loading; empty fleet vs filtered-empty | Rows show name, state, stale/no-sample qualifier, instance count; state filter only changes URL/local view | `NO_DATA` / `UNKNOWN` are tokens, never 0%; unreachable never shows stored instances as current | 403 stops polling and keeps no protected rows; 503 keeps dated rows; retry replaces; hidden pausesthen re-verifies | `pages-fleet.test.tsx`, fixture T04/T05, live revocation |
| Node detail | Loading; main-object 404 clears the detail scope | Current readings, expected-running instances, one-shot audit; independent panels | Unreachable masks snapshot as `UNKNOWN`; never-observed instance is `UNKNOWN` | Main 403 clears the scope and asks the session to re-verify; instances/history 403/404 show a panel error instead of loading forever; audit denial closes only its panel | `pages-node.test.tsx`, fixture T05 |
| History | Idle/loading; empty window; all-missing metric | 1h/6h raw, 24h hour, fixed `from`/`to`, limit 500; lines break at sample gaps and generation changes | Missing reading is counted, not plotted; 500-row cap states possible truncation | Old 1h response cannot replace the selected 6h window; late node-A history cannot replace node B; denied/missing history shows a failure panel | `pages-node.test.tsx`, fixture T02 (two cases), T05, live deep link |
| Instances | Loading; empty expected-running set | Only `desiredAction=RUN` counts; 1/2 means ready over expected; STOP inventory stays out | Failed/unreadable status uses `UNKNOWN` token | 403/404 closes only the instances panel and stops its polling; node and others continue | `pages-node.test.tsx`, fixture T05 |
| Audit | Loading; empty | One-shot read; runs of ≥3 identical events fold with count and span | UNKNOWN result code stays visible with the raw protocol code | 403/404 closes only the audit panel; retry is real; node/instances keep updating | `pages-node.test.tsx` |
| Theme, language, width | — | en + zh-CN catalogs, `Intl` values, light/dark tokens, 1440/1024/390 | — | — | 24 B fixture captures + 24 A captures below; token/i18n gates |

**Not yet covered by this matrix.** Browser-level old-account 401/body return
(F03), wrong-clock samples (F06), extension load/unload failures (F08) and
production-image old-tab recovery (F09) remain `NOT_RUN`. Their deterministic
unit-level analogues exist where noted in the [implementation
report](../roadmap/opsweave-phase-1-implementation-report.md).

## 2. Visual matrix and manual review

Run output is always a fresh directory outside the repository. The tracked PNG
budget is already **420 / 420 files**, so these per-run captures stay in the run
output (the same policy as the 2026-12-17 OPS-PUBLIC-OBS review); no tracked
baseline was added or replaced.

```sh
# B candidate fixtures: 4 labels × 3 widths × 2 pages = 24 screenshots
pnpm --fail-if-no-match --filter @opsweave/ops-web-zeus build
OPS_ZEUS_VISUAL_OUT="$(mktemp -d)" \
  pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test \
  --config=playwright.ops-zeus-fixtures.config.ts

# A React baseline, same fixture data and widths
OPSWEAVE_URL="$A_KERNEL_URL" OBS_OUT="$(mktemp -d)" OBS_DATA=fixtures \
  pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test \
  observability-surface.spec.ts --project=chromium
```

| Page | 1440×900 | 1024×768 | 390×844 | Result |
| --- | --- | --- | --- | --- |
| Fleet `/app/observability` | en/zh × light/dark | en/zh × light/dark | en/zh × light/dark | Pass; no horizontal overflow at any of 12 combinations |
| Node `/app/observability/nodes/node-a` | en/zh × light/dark | en/zh × light/dark | en/zh × light/dark | Pass; no horizontal overflow; series show breaks at the fixture gap and generation change |

Measured on 2026-12-19: both B fixture capture sets and the A baseline captured
24/24 matrix images; every recorded viewport had `scrollWidth - innerWidth = -15`
(the scrollbar gutter, i.e. **no horizontal overflow**) in all four
theme/locale labels. The B fixture suite passed **10/10** tests (four visual
matrices plus T02 ×2, T03, T04, T05 and `state snapshots`); the A baseline
passed **11/11**. The state test additionally writes 8 temporary captures:
loading, empty fleet, filtered-empty (390 dark zh), stale (390 dark zh),
forbidden (390 dark zh), unreachable node (390 dark zh), and history/instances
403 at 1440 light en.

### Manual review findings

- **Fixed during this round:** at 390 the first B draft kept a three-column
  table (`ow-table` desktop rules), wrapping “Ready” / “Stale” into single
  characters. The candidate now mirrors the shared table-kit breakpoint classes
  in `apps/ops-web/zeus/src/ui/table.ts`: below 768px rows become label/value
  cards, table headers hide, and values stay right aligned. Re-captured all 24
  B images; the 390 zh-CN light/dark and en light/dark views now read
  “Node / Status / Instances” without squeezed words.
- **Also fixed during this round:** the 390 forbidden-gate state originally put
  every child of `.forbidden-page` in one horizontal flex row (one-character-
  per-line stack). `AccessDeniedPage` now wraps its content in the shared
  `.page-stack`, and the 390 dark zh-CN capture plus a bounding-box assertion
  (heading wider than 200 px) pass. History and instances 403/404 states also
  render their own failure panels rather than an endless loading line.
- **A/B pairing:** A (React baseline) keeps its full workspace shell
  (sidebar at desktop, top bar with menu/theme at 390); B's G1 shell is the
  compact header + nav + sign-out, with the same content, state words, token
  palette and two-line history breaks. The larger shell parity belongs to
  Z17–Z28 (G2/G3), not this G1 slice.
- **State language:** `NO_DATA` and `UNKNOWN` are dashed/word tokens, health
  states combine shape + text, and stale/unreachable rows never print stored
  readings as current. Charts keep a gap instead of joining across silence or
  agent-generation change.
- **Dark/light and i18n:** reviewed the 1440/1024/390 captures in both themes
  and both catalogs; no clipped controls or horizontal scroll observed in the
  fixture set.
- **Not claimed:** pixel diff, real-backend visual matrix, production image
  switching, long-ID mobile stress beyond the fixture data, and extension
  compatibility views are `NOT_RUN`.

## 3. Live session evidence (same isolated Kernel)

With the real Kernel, PostgreSQL test database and dedicated fixture account,
`OPSWEAVE_OPS_BUILD=b` ran **8/8** live cases: selected shell identity, direct
login with one final navigation, signed-in deep-link refresh, logout + Back,
no-grant 403 with zero Ops API calls, revoke → 403 → restore re-read, missing
static asset 404 + reload recovery, and account-switch path clearing. The same
suite then ran against the A React build (served from a second Kernel on the
same database) and passed **8/8**, covering the B → A restore path. The
60-second request windows, 20-round cold starts and hidden-tab counts are in
the [implementation report](../roadmap/opsweave-phase-1-implementation-report.md).
