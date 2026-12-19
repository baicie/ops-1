# 第一阶段 G0/G1 实施报告 · 做了什么、没做什么

**2026-12-19 · 基线 `ede8f874e7f4578a068a32942675098f13d7ad84` · 分支 `feat/ops-phase1-zeus-g1` · 草稿 PR [#326](https://github.com/baicie/ops-1/pull/326)**

范围依据：[第一阶段详细设计](https://github.com/baicie/ops-1/blob/codex/ops-product-roadmap/docs/roadmap/opsweave-phase-1.md)（PR #325）、[03-delivery.md](../design/ops-web-zeus/03-delivery.md) 的 Z01–Z16，以及执行计划里的 C1。实现提交 `8bf96e89`（74 文件，+10727 / −594）与本报告提交都在这一个草稿 PR 中。

## 1. 结论

- **做了**：G0/G1 中所有能在本地隔离环境实现并验证的部分——共享无框架核心、Zeus Native 候选（登录 → Fleet → 节点 → 历史）、扫描门禁与 CI、C1 集群契约检查、Z16 的 A/B 会话与性能对照。本地隔离验证全部通过（5 个包共 607 项测试、5 个 typecheck、3 个构建、门禁与负例、Kernel 授权回归、A 基线与 B 会话）。
- **没做**：依赖真实预览环境、外部集群实机、远端 TLS、完整镜像、实机切换演练、A/B 视觉成对审查，以及 G2–G4（Z17–Z36）的部分——按设计记 `NOT_RUN` / `BLOCKED`，没有改写成通过。
- **依据（本轮确认的决定）**：范围 = G0/G1 全量；批准 ADR-038 的限定范围规则例外并引入锁定版本 Zeus 依赖；从 `origin/main` 新建独立分支与 worktree、新开 PR（PR #325 保持文档草稿）；验证做到本地隔离全量（含安装 Playwright 浏览器、浏览器/截图矩阵），live/预览项记 `NOT_RUN`。

## 2. 做了什么（按任务）

| 任务 | 负责人 | 交付物 | 实际结果 |
| --- | --- | --- | --- |
| Z01 | dsh | 基线 `ede8f874` 核对 | 6 个 PR（#309/#320/#321/#322/#323/#324）逐条 diff/测试证据；A = 现有 React Ops Web；Kernel 迁移账本至 `0050`；契约清单（11 md / 14 OpenAPI / 28 schema / 35 examples）；未满足项单列 |
| Z02 | ds | `AGENTS.md`、`docs/standards/06-ui-ux.md`、ADR-038..041 | 仅 `apps/ops-web/zeus` 的限定例外，到期动作 `2027-03-31T00:00:00Z`；ADR-038..041 记 Accepted（2026-12-17）；ADR-034–036 保持 Proposed |
| Z03 | ds | `apps/ops-web/zeus/**`、`pnpm-workspace.yaml`、`pnpm-lock.yaml` | `@opsweave/ops-web-zeus`；`@zeus-js/zeus` / `@zeus-js/router` / `@zeus-web/button` `0.2.0-rc.8`、`@zeus-js/vite-plugin@0.0.6`、`vite@8.3.8`、TS `5.9.3`；冻结安装 + `--strict-peer-dependencies` 通过 |
| Z04 | dsh | Kernel 授权回归（隔离 PostgreSQL） | `ops_routes_…` 1、`ops_views_…` 1、`applications::` 6、`static_site::` 14 通过；slim 构建 404；授权矩阵（无会话 401、无 grant 403、撤权 403、缺 CSRF 403 `CSRF_FAILED`、错误空间/对象 404、独立审计拒绝） |
| Z05 | ds | React A 基线（本地 Kernel harness） | `observability-surface.spec.ts` **11 passed**；24 PNG + 4 metrics JSON（全部临时目录）；构建身份、锁摘要、浏览器版本已记录 |
| Z06–Z08 | dsh | `packages/platform-client/src/core/{transport,access,messages}.ts` + 兼容导出 | 文本读先取票、旧 401/旧正文不跨会话、CSRF、返回地址白名单、应用授权补查 `/auth/me`（单飞）、纯目录/Intl；`transport.outcome()` 供候选消费；包测试 116 → **160** |
| Z09 | ds | 候选壳（router、Button WC 包装、错误边界、样式入口） | 构建 `apps/ops-web/zeus/dist/index.html`；`/app` basename；module graph 无 React/Vue 运行时 |
| Z10 | dsh | `scripts/check-{i18n,status-vocabulary,ui-tokens}.mjs`、CI、`tests/ci/candidate-gates.test.mjs` | 候选根纳入扫描；缺根/零文件 fail-closed；6 个负例 + 双向构建隔离；Tailwind 候选独有工具类生成证明 |
| Z11 | ds | `apps/ops-web/zeus/src/session/session.ts`、`pages/{login,gate}.tsx`、`shell/` | 启动 `/auth/me` 一次、登录缺授权单飞补查、403 门禁、退出/换人/存储禁用、返回地址白名单；12 tests |
| Z12 | ds | `resources/read-port.ts`、`resources/observability.ts` | H1 状态机 + H3：A→B→A、旧 finally、隐藏恢复、零定时首读、并发 4/8、5s/10s 超时、2/4/8× 退避（上限 60s）、429 Retry-After；候选 HTTP 消费共享 `transport.outcome`；18+8 tests |
| Z13 | ds | `pages/fleet.tsx` | 5s 单飞、URL 状态筛选、空 vs 无节点、覆盖/失鲜语义；6 tests |
| Z14 | ds | `pages/node.tsx` | 节点/实例 10s、审计单次读取且独立失败、主对象 404 清整页、实例只计期望运行；9 tests |
| Z15 | ds | `pages/node.tsx`、`ui/series.tsx` | 1h/6h `raw`、24h `hour`、固定 from/to、limit 500、代次/缺口断线、截断提示、可访问文字摘要 |
| Z16 | dsh | `tests/ui/playwright.ops-live.config.ts`、`ops-zeus-session.spec.ts`、`ops-zeus-benchmark.spec.ts` | 配置缺 env exit 2；A 8/8、B 8/8、B→A 8/8；基准 n=20 交替（数字见 §3） |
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
| tests | platform-client **160**、ui **58**、ops-web **255**、ops-web-zeus **72**、platform-console **62**（合计 607）全通过 |
| builds | platform-console / ops-web / ops-web-zeus exit 0；候选主包 520.53 kB（gzip 151.00 kB）+ 懒加载 `zw-button.entry` 2.66 kB + CSS 139.49 kB；module graph 无 React/Vue 运行时包 |
| 门禁 | `check-i18n`（179 文件，候选 19；2195 键；缺键 0，未用键 19 基线）exit 0；`check-status-vocabulary`（88 TSX，候选 11）exit 0；`check-ui-tokens --ratchet`（115 文件，候选 19；`spacing-off-scale` 161/161 不变，`colour-token` 0/0）exit 0；`retired-paths` / `spec-coverage` / `gate-contract` exit 0 |
| 负例/回归测试 | `scripts/check-ui-tokens.test.mjs` 8/8；`tests/ci/candidate-gates.test.mjs` 6/6（坏键/非令牌色/缺根/无效包名/双向构建隔离） |
| 契约 | `python3 tests/contract/validate_contracts.py` exit 0（28 schema，8 examples）；`check_cluster_observation.py` → `OK: 5 operations, 11 valid, 12 rejected, manifest, Ed25519 valid + tamper rejected`；Node 交叉校验 OK；`test_cluster_observation_check.py` 6/6 |
| Kernel V4（隔离库 `opsweave_phase1_ui`） | `ops_routes_enforce_session_before_grant_and_cookie_csrf` 1 passed；`ops_views_agree_on_start_rows_and_bound_history_by_observation` 1 passed（前轮另跑 `applications::` 6、`static_site::` 14、slim 构建 1+1+1） |
| Z16 live 会话 | `ops-zeus-session.spec.ts`：A **8/8**、B **8/8**、B→A 恢复 **8/8**；独立复跑 B **8/8**（15.3 s）。覆盖：直接登录（单一最终导航）、已登录深链+刷新、退出后浏览器后退、403/无 grant 不请求 Ops API、撤权→恢复、静态资源缺失 404 + 重载恢复、账号切换清记忆路径 |
| Z16 基准（n=20，3 次预热，交替顺序） | coldStart p95 A 353 / B 247 ms（0.70×，median 318.5 / 197）；responseToCommit p95 68.8 / 27.7 ms（0.40×）；jsBytesFleet 293,173 / 152,086（0.52×）；node 路由 n=5（p95 344 / 213 ms）。60s 前台窗口 fleet=12（≤13）；node/instances=6（≤7）、history=1、audit=1；隐藏标签页 B 新增轮询 **0**（A 为 2） |
| 仓库合规 | `check-change-scope --staged`：74 paths — nothing needs a human decision；`check-repository-privacy`：0 findings；提交作者为仓库历史一致的 noreply 身份 |

## 4. 没做什么（NOT_RUN / BLOCKED / 不在本轮范围）

| 项 | 状态 | 原因与后续 |
| --- | --- | --- |
| 真实预览环境（`OPSWEAVE_URL`、专用账号、部署 digest）上的 live 登录、真实多节点、预览配置验收 | `NOT_RUN` | 本轮没有可用凭据/部署环境；配置契约的预检逻辑与失败名已存在，需环境负责人注入后另跑 |
| 外部集群 C0（3 个受控目标、2 个工作空间、专用账号、可恢复环境） | `BLOCKED` | 需维护者准备并批准；不阻塞其它任务 |
| C1 的实机部分（真实签发/授权/网络） | `NOT_RUN` | 本轮只做离线契约、样例、Manifest 与 Ed25519 向量校验 |
| 远端 TLS 实机握手 | `NOT_RUN` | 无获批远端目标；`playwright.ops-live.config.ts` 的拒绝逻辑已验（缺 env / 非回环 http / 未授权 origin / 输出目录在仓库内 → exit 2） |
| fixture 竞态浏览器用例（延迟 A→B→A、旧 401、超时/断网/429/503、隐藏/恢复的浏览器级重放） | `NOT_RUN` | 本轮由确定性时钟单元测试覆盖（Z12/Z14/Z15 的 72 项中）；设计要求的 fixture 标记浏览器用例未跑 |
| 完整镜像构建（V9）与实机 A→B→A 切换演练 | `NOT_RUN` | 需要 Docker 构建与实机环境；本轮只在本地临时目录做目录切换级验证 |
| A/B 视觉 12 组合成对审查（1440/1024/390 × en/zh-CN × light/dark） | `NOT_RUN`（仅 A 基线） | 只采集了 A 的 fixture 基线 24 张截图 + 4 份 metrics；B 的截图/视觉矩阵未采集未审 |
| Z17–Z36（事件/调查/来源页面迁移、扩展兼容桥、候选构建与正式切换） | 不在本轮范围 | 属 G2–G4，设计规定 G1 通过且获准后才排期 |
| `ops-zeus-session` / `ops-zeus-benchmark` 接入 CI | 未接入 | 需要显式 Kernel harness 与专用账号；已登记为 `tests/ci/check-spec-coverage.mjs` 的显式手工 live 层（owner dsh，复核 2027-01-31） |
| node 路由基准 n=20 | 未完成 | 实际 n=5（已按设计标注，未从分母中剔除） |
| `STATUS_MAP` 补 `SUCCESS`/`FAILURE`/`DENIED` 结果码 | 未改 | 候选按 React chip 现状显示 `unknown` + 原码；是否补共享表待评审 |
| `docs/IMPLEMENTATION_STATUS.md` 的产品状态更新 | 未改 | 本轮只交付 G0/G1 实现与证据；该文件维持独立记录，发布判断仍由接口人决定 |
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
| 视觉证据只覆盖 A 基线 | 记录；B 的视觉矩阵与真实浏览器截图列为后续（G1 决策前补） |

## 6. 复现入口

```sh
# 依赖与测试（候选需要 Node >=22.18 / 24.11；仓库其余包用默认 Node 22 即可）
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm --fail-if-no-match --filter @opsweave/platform-client test   # 160
pnpm --fail-if-no-match --filter @opsweave/ui test               # 58
pnpm --fail-if-no-match --filter @opsweave/ops-web test          # 255
pnpm --fail-if-no-match --filter @opsweave/ops-web-zeus test     # 72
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

# Z16 live 会话（需先起一个本地 Kernel，OPSWEAVE_OPS_WEB_DIST 指向 A 或 B 的 dist）
OPSWEAVE_URL=http://127.0.0.1:<port> \
OPSWEAVE_TEST_EMAIL=... OPSWEAVE_TEST_PASSWORD=... OPSWEAVE_ZEUS_OUT="$(mktemp -d)" \
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test \
  --config=playwright.ops-live.config.ts ops-zeus-session.spec.ts
```

本地 Kernel harness 使用隔离 PostgreSQL 数据库、`mktemp -d` 的数据目录与输出目录；所有浏览器输出与基准 JSON 留在临时目录，不写入 `artifacts/`、`test-results/` 等受控目录。
