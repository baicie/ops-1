# 第一阶段 G0/G1 实施报告 · 做了什么、没做什么

**2026-12-19 · 基线 `ede8f874e7f4578a068a32942675098f13d7ad84` · 分支 `feat/ops-phase1-zeus-g1` · 草稿 PR [#326](https://github.com/baicie/ops-1/pull/326)**

范围依据：[第一阶段详细设计](https://github.com/baicie/ops-1/blob/codex/ops-product-roadmap/docs/roadmap/opsweave-phase-1.md)（PR #325）、[03-delivery.md](../design/ops-web-zeus/03-delivery.md) 的 Z01–Z16，以及执行计划里的 C1。初版实现 `8bf96e89`、登录/错误态修复 `529e56d1` 与后续补验都在这一个草稿 PR 中。

## 1. 结论

- **做了**：G0/G1 中所有能在本地隔离环境实现并验证的部分——共享无框架核心、Zeus Native 候选（登录 → Fleet → 节点 → 历史）、扫描门禁与 CI、C1 集群契约检查、Z16 的 A/B 会话与性能对照，以及候选的 24 张 fixture 截图矩阵、竞态/权限/断连/观测 fixture 浏览器用例。本地隔离验证全部通过（5 个包共 609 项测试、5 个 typecheck、3 个构建、门禁与负例、Kernel 授权回归、A 基线、B fixture 矩阵与 A/B 真实会话）。
- **没做**：依赖真实预览环境、外部集群实机、远端 TLS、完整镜像、实机切换演练、真实预览环境的 A/B 视觉审查，以及 G2–G4（Z17–Z36）的部分——按设计记 `NOT_RUN` / `BLOCKED`，没有改写成通过。
- **依据（本轮确认的决定）**：范围 = G0/G1 全量；批准 ADR-038 的限定范围规则例外并引入锁定版本 Zeus 依赖；从 `origin/main` 新建独立分支与 worktree、新开 PR（PR #325 保持文档草稿）；验证做到本地隔离全量（含安装 Playwright 浏览器、浏览器/截图矩阵），live/预览项记 `NOT_RUN`。

## 2. 做了什么（按任务）

| 任务 | 负责人 | 交付物 | 实际结果 |
| --- | --- | --- | --- |
| Z01 | dsh | 基线 `ede8f874` 核对 | 6 个 PR（#309/#320/#321/#322/#323/#324）逐条 diff/测试证据；A = 现有 React Ops Web；Kernel 迁移账本至 `0050`；契约清单（11 md / 14 OpenAPI / 28 schema / 35 examples）；未满足项单列 |
| Z02 | ds | `AGENTS.md`、`docs/standards/06-ui-ux.md`、ADR-038..041 | 仅 `apps/ops-web/zeus` 的限定例外，到期动作 `2027-03-31T00:00:00Z`；ADR-038..041 记 Accepted（2026-12-17）；ADR-034–036 保持 Proposed |
| Z03 | ds | `apps/ops-web/zeus/**`、`pnpm-workspace.yaml`、`pnpm-lock.yaml` | `@opsweave/ops-web-zeus`；`@zeus-js/zeus` / `@zeus-js/router` / `@zeus-web/button` `0.2.0-rc.8`、`@zeus-js/vite-plugin@0.0.6`、`vite@8.3.8`、TS `5.9.3`；冻结安装 + `--strict-peer-dependencies` 通过 |
| Z04 | dsh | Kernel 授权回归（隔离 PostgreSQL） | `ops_routes_…` 1、`ops_views_…` 1、`applications::` 6、`static_site::` 14 通过；slim 构建 404；授权矩阵（无会话 401、无 grant 403、撤权 403、缺 CSRF 403 `CSRF_FAILED`、错误空间/对象 404、独立审计拒绝） |
| Z05 | ds | React A 基线（本地 Kernel harness） | `observability-surface.spec.ts` **11 passed**；24 PNG + 4 metrics JSON（全部临时目录）；构建身份、锁摘要、浏览器版本已记录；2026-12-19 复跑并与 B 24 张 fixture 截图成对审阅（[审阅记录](../ui/ops-zeus-visual-review.md)） |
| Z06–Z08 | dsh | `packages/platform-client/src/core/{transport,access,messages}.ts` + 兼容导出 | 文本读先取票、旧 401/旧正文不跨会话、CSRF、返回地址白名单、应用授权补查 `/auth/me`（单飞）、纯目录/Intl；`transport.outcome()` 供候选消费；包测试 116 → **160** |
| Z09 | ds | 候选壳（router、Button WC 包装、错误边界、样式入口） | 构建 `apps/ops-web/zeus/dist/index.html`；`/app` basename；module graph 无 React/Vue 运行时 |
| Z10 | dsh | `scripts/check-{i18n,status-vocabulary,ui-tokens}.mjs`、CI、`tests/ci/candidate-gates.test.mjs` | 候选根纳入扫描；缺根/零文件 fail-closed；6 个负例 + 双向构建隔离；Tailwind 候选独有工具类生成证明 |
| Z11 | ds | `apps/ops-web/zeus/src/session/session.ts`、`pages/{login,gate}.tsx`、`shell/` | 启动 `/auth/me` 一次、登录缺授权单飞补查、403 门禁、退出/换人/存储禁用、返回地址白名单；12 tests |
| Z12 | ds | `resources/read-port.ts`、`resources/observability.ts` | H1 状态机 + H3：A→B→A、旧 finally、隐藏恢复、零定时首读、并发 4/8、5s/10s 超时、2/4/8× 退避（上限 60s）、429 Retry-After；候选 HTTP 消费共享 `transport.outcome`；18+8 tests |
| Z13 | ds | `pages/fleet.tsx` | 5s 单飞、URL 状态筛选、空 vs 无节点、覆盖/失鲜语义；6 tests |
| Z14 | ds | `pages/node.tsx` | 节点/实例 10s、审计单次读取且独立失败、主对象 404 清整页、实例只计期望运行；11 tests（含实例/历史 403/404 错误态不再是无限加载） |
| Z15 | ds | `pages/node.tsx`、`ui/series.tsx` | 1h/6h `raw`、24h `hour`、固定 from/to、limit 500、代次/缺口断线、截断提示、可访问文字摘要 |
| Z16 | dsh | `tests/ui/playwright.ops-live.config.ts`、`ops-zeus-session.spec.ts`、`ops-zeus-benchmark.spec.ts`、`playwright.ops-zeus-fixtures.config.ts`、`ops-zeus-fixtures.spec.ts` | 配置缺 env exit 2；A 8/8、B 8/8、B→A 8/8；fixture 浏览器套件 10/10（4 个视觉矩阵 + T02×2、T03、T04、T05、8 个状态截图）；基准 n=20 交替、node 路由 n=20（数字见 §3） |
| C1 | dsh | `tests/contract/check_cluster_observation.{py,mjs}` + 变异测试 + CI | 5 operationId、11 正例、12 负例、Manifest、Ed25519 及 Node 交叉校验；缺样例/篡改/放行负例均非零退出 |

**复核后回炉并已修复的三处偏差**（均已复验）：

1. 候选原先自建 `fetch` 请求栈 → dsh 给共享 transport 加 `outcome()`；ds 把 `resources/observability.ts` 与 `session.ts` 切到共享入口，候选源码 grep 无直接 `fetch(`。
2. `packages/ui/src/status-tone.ts` 仍 type-only 导入 React barrel、候选复制了一份 `STATUS_MAP` → 改纯子路径 `core/messages`，`IndicatorState` 统一到 `packages/ui/src/display-types.ts`，候选删除镜像表。
3. pnpm 重解析把 `packages/ui`、`packages/platform-client` 的 vitest peer 落到了 vite 8.3.8（React 项应留 Vite 7）→ 两包加显式 `vite ^7.1.0` devDependency；readlink 确认 vitest 回到 vite 7.3.7 快照，候选仍是 vite 8.3.8。

## 3. 验证证据（本地隔离，实际运行）

| 检查 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --strict-peer-dependencies` | exit 0 |
| typecheck ×5（platform-client / ui / ops-web / ops-web-zeus / platform-console） | 全部 exit 0 |
| tests | platform-client **160**、ui **58**、ops-web **255**、ops-web-zeus **74**、platform-console **62**（合计 609）全通过 |
| builds | platform-console / ops-web / ops-web-zeus exit 0；候选主包 520.53 kB（gzip 151.00 kB）+ 懒加载 `zw-button.entry` 2.66 kB + CSS 139.49 kB；module graph 无 React/Vue 运行时包 |
| 门禁 | `check-i18n`（179 文件，候选 19；2195 键；缺键 0，未用键 19 基线）exit 0；`check-status-vocabulary`（88 TSX，候选 11）exit 0；`check-ui-tokens --ratchet`（116 文件，候选 20；`spacing-off-scale` 161/161 不变，`colour-token` 0/0）exit 0；`retired-paths` / `spec-coverage` / `unwired-tests` exit 0 |
| 负例/回归测试 | `scripts/check-ui-tokens.test.mjs` 8/8；`tests/ci/candidate-gates.test.mjs` 6/6（坏键/非令牌色/缺根/无效包名/双向构建隔离） |
| 契约 | `python3 tests/contract/validate_contracts.py` exit 0（28 schema，8 examples）；`check_cluster_observation.py` → `OK: 5 operations, 11 valid, 12 rejected, manifest, Ed25519 valid + tamper rejected`；Node 交叉校验 OK；`test_cluster_observation_check.py` 6/6 |
| Kernel V4（隔离库 `opsweave_phase1_ui`） | `ops_routes_enforce_session_before_grant_and_cookie_csrf` 1 passed；`ops_views_agree_on_start_rows_and_bound_history_by_observation` 1 passed（前轮另跑 `applications::` 6、`static_site::` 14、slim 构建 1+1+1） |
| Z16 live 会话 | `ops-zeus-session.spec.ts`：B **8/8**、A **8/8**（2026-12-19 在隔离 Kernel + 隔离 PostgreSQL 上复跑，B→A 恢复路径）。覆盖：直接登录（单一最终导航）、已登录深链+刷新、退出后浏览器后退、403/无 grant 不请求 Ops API、撤权→恢复、静态资源缺失 404 + 重载恢复、账号切换清记忆路径 |
| Z16 基准（n=20，3 次预热，交替顺序） | coldStart p95 A 330 / B 189 ms（0.573×，median 307.5 / 183）；responseToCommit p95 52 / 31.6 ms（0.608×）；jsBytesFleet 293,107 / 153,355（0.523×）；node 路由 n=20（p95 304 / 194 ms）。60s 前台窗口 fleet=12（≤13）；node/instances=6（≤7）、history=1、audit=1；隐藏标签页 B 新增轮询 **0**（A 为 2） |
| Z16 fixture 浏览器 | `ops-zeus-fixtures.spec.ts` **10/10**：4 个视觉矩阵（24 张截图）+ T02 窗口/节点竞态 + T03 撤权/恢复 + T04 503 保留旧行、隐藏暂停与恢复复验 + T05 缺口/缺测/500 行截断/仅期望运行实例/不可达节点 + 8 个状态截图（loading/empty/filtered/stale/forbidden/unreachable/history 403/instances 403）；所有矩阵组 `scrollWidth - innerWidth = -15`（无横向溢出） |
| 仓库合规 | `check-change-scope --staged`：74 paths — nothing needs a human decision；`check-repository-privacy`：0 findings；提交作者为仓库历史一致的 noreply 身份 |

## 4. 没做什么（NOT_RUN / BLOCKED / 不在本轮范围）

| 项 | 状态 | 原因与后续 |
| --- | --- | --- |
| 真实预览环境（`OPSWEAVE_URL`、专用账号、部署 digest）上的 live 登录、真实多节点、预览配置验收 | `NOT_RUN` | 本轮没有可用凭据/部署环境；配置契约的预检逻辑与失败名已存在，需环境负责人注入后另跑 |
| 外部集群 C0（3 个受控目标、2 个工作空间、专用账号、可恢复环境） | `BLOCKED` | 需维护者准备并批准；不阻塞其它任务 |
| C1 的实机部分（真实签发/授权/网络） | `NOT_RUN` | 本轮只做离线契约、样例、Manifest 与 Ed25519 向量校验 |
| 远端 TLS 实机握手 | `NOT_RUN` | 无获批远端目标；`playwright.ops-live.config.ts` 的拒绝逻辑已验（缺 env / 非回环 http / 未授权 origin / 输出目录在仓库内 → exit 2） |
| fixture 竞态浏览器用例 | **部分通过** | T02/T03/T04/T05 的浏览器级 fixture 用例已过（10/10）；旧账号 401/正文返回（F03）、错误时钟（F06）、扩展装卸（F08）与旧页签生产镜像恢复（F09）仍 `NOT_RUN`，由单元测试的对应变体覆盖 |
| 完整镜像构建（V9）与实机 A→B→A 切换演练 | `NOT_RUN` | 需要 Docker 构建与实机环境；本轮只在本地临时目录做目录切换级验证 |
| A/B 视觉 12 组合成对审查（1440/1024/390 × en/zh-CN × light/dark） | **fixture 已审，真实预览 `NOT_RUN`** | A 与 B 各 24 张矩阵截图 + B 8 张非默认状态截图（临时目录），人工审阅记录见 [ops-zeus-visual-review.md](../ui/ops-zeus-visual-review.md)；PNG 预算 420/420，不加入 tracked 基线；真实后端视觉矩阵仍未跑 |
| Z17–Z36（事件/调查/来源页面迁移、扩展兼容桥、候选构建与正式切换） | 不在本轮范围 | 属 G2–G4，设计规定 G1 通过且获准后才排期 |
| `ops-zeus-session` / `ops-zeus-benchmark` 接入 CI | 未接入 | 需要显式 Kernel harness 与专用账号；已登记为 `tests/ci/check-spec-coverage.mjs` 的显式手工 live 层（owner dsh，复核 2027-01-31） |
| 真实预览环境下的 A/B 基准 | `NOT_RUN` | 本轮 n=20 基准在本地隔离 Kernel 上完成，不代表真实预览环境 |
| `STATUS_MAP` 补 `SUCCESS`/`FAILURE`/`DENIED` 结果码 | 未改 | 候选按 React chip 现状显示 `unknown` + 原码；是否补共享表待评审 |
| `docs/IMPLEMENTATION_STATUS.md` 的产品状态更新 | 已更新为本地实现/验证记录 | 发布判断仍由接口人决定；对外发布仍 `NO_GO` |
| 控制台、外部路由前缀、插件注册协议、服务器认证边界、数据库结构 | 按设计保持原样 | 候选不承接生产流量、不在浏览器按开关切换框架、不修改 Kernel 数据模型（无迁移） |

## 5. 风险与记录（发现 → 处置）

| 项 | 处置 |
| --- | --- |
| 候选某轮测试套件挂起（dsh 报告） | 回派 ds：测试迁 `tests/` + jsdom；复验 72 通过 |
| 候选自建 fetch 请求栈 | 回派：dsh 加 `transport.outcome`，ds 切换；grep 无 `fetch(` |
| `status-tone` 的 React barrel type-only 导入、候选镜像 `STATUS_MAP` | 回派 ds：纯子路径 + 统一 `display-types` + 删除镜像表 |
| vitest peer 被 pnpm 解析到 vite 8.3.8 | ds 加显式 `vite ^7.1.0` devDep；readlink 复验 7.3.7 |
| 候选主包 520 kB（gzip 151 kB） | 记录；实测 JS 传输为 A 的 0.52×，在 1.10× 门槛内；G2/G3 继续观察 |
| `outcome.ticket` 用共享 `authGeneration`，候选 session 有自有 `sessionEpoch` | 记录；候选按自身 scope 校验，未使用该 metadata |
| 旧 React `AuthProvider.login` 曾同步等待被挂起的 `/auth/me`，令控制台登录超时 | 修复为登录体立即放行、后台单飞补查 applications（`529e56d1`）；`auth.test.tsx` 断言不再等待，CI `acceptance` 复跑通过 |
| 节点实例/历史 403/404 曾显示为无限 loading | `pages-node.tsx` 按 `denied`/`missing` 显示独立失败面板；新增 2 个单测；候选 fixture T03/T05 复验 |
| 候选 390 宽度表格把“就绪/观测陈旧”挤成竖排 | 复用共享表布局的断点类（不引入 React）改为标签/值卡片；B 24 张截图复跑，无横向溢出 |
| 候选 390 宽度禁止访问页被 flex 挤压成单字竖排 | `AccessDeniedPage` 包入共享 `.page-stack`；状态截图 + 标题宽度断言（>200px）复验 |
| 视觉证据覆盖 | A/B fixture 各 24 张并人工审阅；真实预览视觉与完整镜像切换仍 `NOT_RUN` |
| CI `legacy-regression` 在 `529e56d1` 上失败 | 日志为 `verify-dependency-manifest.sh` 解析 Maven 依赖 600s 超时，与本次 POM/依赖无关；待 CI 重跑；不把基础设施超时写成通过 |

## 6. 复现入口

```sh
# 依赖与测试（候选需要 Node >=22.18 / 24.11；仓库其余包用默认 Node 22 即可）
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm --fail-if-no-match --filter @opsweave/platform-client test   # 160
pnpm --fail-if-no-match --filter @opsweave/ui test               # 58
pnpm --fail-if-no-match --filter @opsweave/ops-web test          # 255
pnpm --fail-if-no-match --filter @opsweave/ops-web-zeus test     # 74
pnpm --fail-if-no-match --filter @opsweave/ops-web-zeus build

# 门禁与负例
node scripts/check-i18n.mjs
node scripts/check-status-vocabulary.mjs
node scripts/check-ui-tokens.mjs --ratchet docs/design/ui-visual-v3/spec/ui-debt.json
node --test scripts/check-ui-tokens.test.mjs tests/ci/candidate-gates.test.mjs

# C1 契约检查
python3 tests/contract/check_cluster_observation.py
node tests/contract/check_cluster_observation.mjs
python3 tests/contract/test_cluster_observation_check.py

# Z16 fixture 浏览器：视觉矩阵 + 竞态/权限/断连/观测状态（需先 build 候选）
OPS_ZEUS_VISUAL_OUT="$(mktemp -d)" \
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test \
  --config=playwright.ops-zeus-fixtures.config.ts

# Z16 live 会话（需先起一个本地 Kernel，OPSWEAVE_OPS_WEB_DIST 指向 A 或 B 的 dist）
OPSWEAVE_URL=http://127.0.0.1:<port> \
OPSWEAVE_TEST_EMAIL=... OPSWEAVE_TEST_PASSWORD=... OPSWEAVE_ZEUS_OUT="$(mktemp -d)" \
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test \
  --config=playwright.ops-live.config.ts ops-zeus-session.spec.ts
```

本地 Kernel harness 使用隔离 PostgreSQL 数据库、`mktemp -d` 的数据目录与输出目录；所有浏览器输出与基准 JSON 留在临时目录，不写入 `artifacts/`、`test-results/` 等受控目录。

## 7. 2026-12-19 补验、修正与迁移说明

- **补验**：B 候选 24 张 fixture 截图矩阵、8 张非默认状态截图与 10 项 fixture 浏览器用例通过；A React 同条件 24 张/11 项通过；同一隔离 Kernel + PostgreSQL 上 B 与 A 的真实会话各 8/8 通过（B→A 恢复）；A/B 交替基准与 node 路由各 20 轮完成（B 各项 0.52–0.61× A，均低于 1.10× 门槛）；`cargo test --locked` 的 Z04 两个隔离库回归各 1 passed，精简构建 1 passed；5 个包 609 项单测、5 个 typecheck、3 个构建、门禁与 C1 检查通过。人工审阅记录：[ops-zeus-visual-review.md](../ui/ops-zeus-visual-review.md)。
- **本轮修复**：`AuthProvider.login` 改为立即使用登录体放行、后台单飞补查 applications（修复旧控制台登录等待被挂起 `/auth/me` 的回归）；节点实例/历史 403/404 显示失败面板而非无限加载；候选 390 表格改为标签/值卡片布局；候选 390 禁止访问页补 `.page-stack` 容器，不再被 flex 压成单字竖排；无 React 运行时进入候选。
- **迁移说明**：无数据库结构/数据迁移，无契约字段或权限模型变更；候选仅在 `OPSWEAVE_OPS_WEB_DIST` 指向 `apps/ops-web/zeus/dist` 时由同源 `/app` 提供，默认构建仍为 React A。回退时把 `OPSWEAVE_OPS_WEB_DIST` 指回 `apps/ops-web/dist` 并重启受控实例，无需修改数据或删除业务表；完整镜像与生产切换仍按 G4 另行审批。
- **状态**：实现与本地证据为 `IMPLEMENTED / VERIFIED(local)`；真实预览、外部集群 C0、远端 TLS、完整镜像与实机 A→B→A 仍 `NOT_RUN`/`BLOCKED`，对外发布仍 `NO_GO`，PR #326 保持草稿。
