# 04 · 验收脚本、负例和性能基线

[总览](README.md) · [任务编号](03-delivery.md) · [页面矩阵](02-experience.md) · [推广与回退](05-rollout.md)

以下是**后续开发的执行清单**。A 为 React 对照，B 为 Zeus 候选。命令默认从仓库根执行，使用任务独立工作树、隔离测试数据库、授权的非生产账号和独立输出目录。标注“拟新增”的目标目前不存在。用例不存在、环境缺失、跳过、过滤到零个测试均记 BLOCKED 或 NOT_RUN。不得把下列清单当成运行记录。

## V0 · 锁定范围和基线

```sh
git status --short --branch
git rev-parse HEAD
git diff --check
git diff --cached --check
node tests/ci/check-change-scope.mjs --staged
node tests/ci/check-retired-paths.mjs
python3 tests/contract/validate_contracts.py
```

记录分支、基线、工作区和已合入的授权修复。按 [#321](https://github.com/baicie/ops-1/pull/321) 的行为逐项验证，重点是应用路由认证链、CSRF、观测窗口、取消和撤权。不能单凭分支名推断包含修复。Python 校验器检查已有 schema/example，不能验证本次 Markdown 里的生命周期，也不能在没有生成 bundle 时证明其完整性。

## V1 · 当前工程门禁与独立构建

```sh
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm --fail-if-no-match --filter @opsweave/platform-console typecheck
pnpm --fail-if-no-match --filter @opsweave/platform-console build
pnpm --fail-if-no-match --filter @opsweave/ops-web typecheck
pnpm --fail-if-no-match --filter @opsweave/ops-web build
node scripts/check-i18n.mjs
node scripts/check-status-vocabulary.mjs
node scripts/check-ui-tokens.mjs --ratchet docs/design/ui-visual-v3/spec/ui-debt.json
node --test scripts/check-ui-tokens.test.mjs tests/ci/check-retired-paths.test.mjs
```

对照版本保留既有告警基数，要求候选缺键为零、无新增未使用键、无新增硬编码和状态词违规。新增扫描根后记录目录、文件和命中数。单独在临时副本引入坏键、非令牌色值、缺失源码根、失效包名，逐个证明相应命令返回非零。故意破坏 B 入口应仅使 B 构建失败，破坏控制台入口时反向成立。禁止在其他人的工作区做故障注入。

## V2 · 共享层、React 对照与模型

```sh
pnpm --fail-if-no-match --filter @opsweave/platform-client typecheck
pnpm --fail-if-no-match --filter @opsweave/platform-client test
pnpm --fail-if-no-match --filter @opsweave/ui typecheck
pnpm --fail-if-no-match --filter @opsweave/ui test
pnpm --fail-if-no-match --filter @opsweave/ops-web test
```

增加纯 TS 参数化测试，React 和 Zeus 用同一组授权、翻译、贡献、权限和消息向量。至少覆盖旧票据、失效 surface、非法返回地址、文本证据 401、既有调用无 signal、撤销已开始的读取、命名占位值和浏览器禁存储。检查共享入口导入图，不能靠 tree shaking 碰巧去掉 React。

## V3 · 候选工具链与控制器（Z03、Z09、Z12 拟新增）

```sh
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm --fail-if-no-match --filter @opsweave/ops-web-zeus list --depth 2
pnpm --fail-if-no-match --filter @opsweave/ops-web-zeus typecheck
pnpm --fail-if-no-match --filter @opsweave/ops-web-zeus build
pnpm --fail-if-no-match --filter @opsweave/ops-web-zeus test
test -s apps/ops-web/zeus/dist/index.html
```

Z03 先核实安装和配对，Z09 后构建，首个有测试的切片起执行全部。每个构建从空白专用目录生成。记录每个依赖解析版本、锁摘要与 peer。对照编译器输出及浏览器网络，确保页面没有 React 入口、根 JSX 运行时泄入或重复自定义元素注册。兼容桥只能从授权扩展路径动态加载。

## V4 · 后端和数据库

仅用隔离 PG，设置 `OPSWEAVE_TEST_DATABASE_URL`，禁止打印连接串。以下两条按 #321 测试名，主线不含修复时对应测试数为零，必须停止。迁移测试会写入测试库。

```sh
export OPSWEAVE_REQUIRE_TEST_DATABASE=1
test -n "$OPSWEAVE_TEST_DATABASE_URL" || exit 1
psql "$OPSWEAVE_TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -Atc 'select 1'
cargo test --locked -p opsweave-kernel ops_routes_enforce_session_before_grant_and_cookie_csrf
cargo test --locked -p opsweave-kernel ops_views_agree_on_start_rows_and_bound_history_by_observation
cargo test --locked -p opsweave-kernel applications::
cargo test --locked -p opsweave-kernel static_site::
```

对每个应用、事件、证据、审计、来源及 Gateway 方法分别记录 `角色 × grant × 成员 × 方法 × 期望码 × 实际码 × 可见字段`。直接访问 API 验证服务器裁决，再验证 UI。按端点契约区分 401、CSRF 403、应用 403 和范围 404。应用授权清单为空时不可假设服务已确认此人无成员。精简构建单独验证业务入口不可用。

## V5 · 观测页面对照（现有规格，live 采用 #321 版本）

先启动有控制台和单套 Ops 静态资源的真实 Kernel。提供 OPSWEAVE_URL、测试账号与 OBS_NODE_ID，按 A/B 两个部署各跑一次，分别保存输出。fixture 也需要满足相应登录条件。fixture 登录可能经过控制台 `/login`，#321 的 live 登录直接请求 API。两者均不能证明 Ops 登录表单可用，因此 V6 必须补测直接登录 `/app/login`。

```sh
export RUN_DIR="$(mktemp -d)"
test -n "$OPSWEAVE_URL" && test -n "$OPSWEAVE_ADMIN_EMAIL" && test -n "$OPSWEAVE_ADMIN_PASSWORD" || exit 1
OBS_OUT="$RUN_DIR/fixture" OBS_DATA=fixtures pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test observability-surface.spec.ts --project=chromium --output="$RUN_DIR/fixture-log"
test -n "$OBS_NODE_ID" || exit 1
OBS_OUT="$RUN_DIR/live" OBS_DATA=live pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test observability-surface.spec.ts --project=chromium --grep 'observability matrix' --output="$RUN_DIR/live-log"
```

真实模式仅跑矩阵组，禁止业务 API 拦截。对实际节点 id 的历史查询和 Fleet 请求验证返回码、身份与响应内容，确认指标实际被消费。fixture 用于状态覆盖和可重复测量。现有 [Playwright 配置](../../../tests/ui/playwright.config.ts) 开启 ignoreHTTPSErrors。发布证据须由 Z16 增加的独立 live 配置强制校验证书，不允许以现有默认配置替代。

## V6 · 身份、路由和扩展

```sh
test -n "$OPSWEAVE_URL" && test -d "$RUN_DIR" || exit 1
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test dual-surface.spec.ts plugin-surfaces.spec.ts --project=chromium --output="$RUN_DIR/routes"
```

现有用例中模拟贡献只能验证规则。以下由 Z16、Z31、Z33 依次补齐，会话、扩展和制品用例分开运行。配置须拒绝环境变量缺失、测试账号不足、目标不在授权测试环境或证书无效。Z16 启动阶段仅选 session 文件，Z31 再加 extensions。G3 三组均为必需。

```sh
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test --config=playwright.ops-live.config.ts ops-zeus-session.spec.ts ops-zeus-extensions.spec.ts ops-zeus-assets.spec.ts --project=chromium --output="$RUN_DIR/live-ops"
```

## V7 · 业务回归

`g11-incident-state-gaps`、`g12-evidence-content` 和 `g13-collect-evidence` 当前直接向仓库证据目录写截图。Z18 首先让它们支持独立的 `OPSWEAVE_MIGRATION_SHOTS` 输出根并按规格分子目录。检查路径均在任务临时目录内，禁止用 Playwright 的 `--output` 推断手写截图路径也会改变。改造前以下成组命令应阻断。

以下测试可能创建或修改测试数据。仅在隔离全产品环境执行，逐个检查用例的 seed 和输出目录，固定 A/B 相同初始数据。对写入用例分别使用可恢复的独立数据副本，禁止在同一对象上连续重复操作作为对照。

```sh
test -n "$OPSWEAVE_URL" && test -d "$RUN_DIR" || exit 1
export OPSWEAVE_G11_SHOTS="$RUN_DIR/g11" OPSWEAVE_LIFECYCLE_OUT="$RUN_DIR/g12c"
export OPSWEAVE_G13B14_OUT="$RUN_DIR/g13b14" OPSWEAVE_MIGRATION_SHOTS="$RUN_DIR/migration-shots"
for spec in g11-incident-state-gaps g12-evidence-content g13-collect-evidence
do
  grep -q OPSWEAVE_MIGRATION_SHOTS "tests/ui/$spec.spec.ts" || exit 1
done
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test g11-incident-slice.spec.ts g11-incident-state-gaps.spec.ts g11-viewer-write-entries.spec.ts g12-incident-route-identity.spec.ts g12-evidence-content.spec.ts g12-lifecycle.spec.ts g13-collect-evidence.spec.ts g13b14-claim.spec.ts --project=chromium --output="$RUN_DIR/business"
SOURCES_OUT="$RUN_DIR/sources" pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test sources-audit.spec.ts --project=chromium --output="$RUN_DIR/sources-log"
test -n "$G13A1_INCIDENT_ID" && test -n "$G13A1_SOURCE_ID" || exit 1
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test g13a1-real-collect.spec.ts --project=chromium --output="$RUN_DIR/collect"
```

真实采集脚本依赖 Gateway、Node、OCI 插件和已登记来源。真实插件连测试上游与真实生产流量须分开记录。调查比较竞态另用 `g12r2-races.spec.ts`，显式提供 `OPSWEAVE_SEED_JSON` 和 `OPSWEAVE_G12R2_OUT`。对应页面未覆盖操作的用例由 Z19–Z28 补齐。候选 CI 不得把当前仓库的默认截图目录当临时输出。

## V8 · 性能、视觉和故障矩阵

Z16 拟新增 `tests/ui/ops-zeus-benchmark.spec.ts`，对照使用同一台机器、浏览器版本、网络条件、后端、账号授权、样本量、时区和构建模式。A/B 使用独立浏览器上下文，先做各 3 次预热不计入，再交错各跑 20 轮冷启动，报告中位数与 p95、分母和原始样本。fixture 可比较重复负载，实机结果单列。记录 Node、pnpm、Vite、锁摘要、浏览器、页面和样本时间范围。

```sh
test -n "$OPSWEAVE_URL" && test -n "$OBS_NODE_ID" && test -d "$RUN_DIR" || exit 1
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test --config=playwright.ops-live.config.ts ops-zeus-benchmark.spec.ts --project=chromium --workers=1 --output="$RUN_DIR/bench"
```

建议在 G0 确认以下**试点预算**，这些数字不代表现状或性能承诺。超标先复现并查明原因，变更预算需重新评审。优先判断可用性与数据正确性，再考虑性能差异。

| 指标 | 测法 | 建议放行条件 |
| --- | --- | --- |
| 冷启动 | 导航开始至真实首批数据或已确认空态可操作。分别报告接口等待和加载后渲染 | 每页 B 的 p95 不超过 A 的 1.10 倍。未完成轮次计失败，禁止剔除 |
| JS 与交互 | 同浏览器同压缩配置，统计首次进入两个观测路由各自的脚本传输量，以及筛选或切窗后获响应至图表提交 | JS 不超过 A 的 1.10 倍，提交耗时 p95 不超过 A 的 1.10 倍。非扩展路由不下载 React 兼容模块 |
| 请求数量 | 可见前台稳定 60s 无操作，从首次请求计时，健康响应无重试 | Fleet 最多 13 次。详情节点、实例各最多 7 次，历史和审计各 1 次。身份复验与业务请求分开计。隐藏后无新轮询 |
| 资源释放 | 100 次 A/B 节点切换，20 次进出扩展，连续 30 分钟观测。记录定时器、请求、监听、活动根及回收后堆趋势 | 离页后相关活动项回到初始数量，迟到提交零次。稳定段最后五次回收后堆中位数相对首五次增长不超过 10%，无法可靠测量则标未验证 |
| 正确性收益 | 对比真实刷新时发生变动的行、重复请求、渲染时间、包大小和维护成本 | 权限、状态、路由、写入全部通过。G1 记录量化收益或明确采用 Zeus 的维护理由，单纯能运行不能放行 |

**视觉。** 每个变更页面 1440×900、1024×768、390×844，分别 en/zh-CN、light/dark 共 12 种组合。两张观测页每版本至少 24 份基线。同状态 A/B 成对审查，另补 loading、empty、error、partial、unknown、stale、forbidden、conflict、弹窗、键盘及焦点返回。检查长 ID、图表断线、无整页横滚、WC 控件在辅助技术树中的名称与角色。按 [视觉评分](../dual-workspace-v2/pack/checklists/visual-review-rubric.md) 和 [检查表](../dual-workspace-v2/pack/checklists/gate-checklist.md) 人工复核。只提交脱敏且获选的真实截图，标清 fixture 或 live。不得覆盖旧证据。

| 编号 | 注入与动作 | 必须观察到 | 责任人 |
| --- | --- | --- | --- |
| F01 | 正常登录后复用当前会话，刷新深链，前进后退，切换语言主题 | 一次最终导航，无跨应用 SPA 重写，偏好与焦点正确 | ds |
| F02 | 延迟节点 A，切到 B 再回 A。切窗后旧请求才报错。禁用计时器 | 旧结果、旧错误与 finally 都不影响最后一次请求。零周期仍有首次读取 | ds |
| F03 | 旧用户请求未完时切账号，再返回旧 401 和证据正文 | 不登出新用户，无旧正文、路径或操作残留 | dsh |
| F04 | 先读成功，再撤销应用、成员、审计或插件能力并直接请求 | 服务器按各自契约拒绝，页面只清除对应范围。恢复授权后须重新读回，零旧值复活 | dsh |
| F05 | 5s 超时、断网、429、503、非 JSON、隐藏/恢复 | 只保留同键历史并标陈旧，无额外请求风暴。恢复后真实新快照替换 | ds |
| F06 | 节点停止上报、代次变化、小时窗口缺点、错误时钟 | 失联、停止、缺测与过期分开，历史不跨代连线，无假零与假健康 | ds |
| F07 | 用户双击、并行领取、提交已生效但响应丢失、交接后失权 | 只一次副作用，冲突读回，结果不明不自动重发，原主体不可继续操作 | dsh |
| F08 | 远端脚本加载中撤权、注册失败、旧版本迟到、升级失败再恢复 | 未授权不取脚本，旧根撤销，不挂错版本，主壳可用。平台侧旧扩展正常 | ds |
| F09 | 浏览器保留旧页签，切 B 后请求旧哈希、载入失败再回 A | 资源缺失明确报错，旧页签能安全重载，无 HTML 假 JS、无写重放、旧版可验证 | dsh |

## V9 · 构建与切换

当前 Dockerfile 的完整目标为 `runtime`，精简目标为 `platform`。以下为隔离环境构建检查，不对外推送。Z32 再加入手册定义的候选构建参数及脚本。镜像标签仅用于本机测试，发布认证另按不可变摘要。

```sh
test -d "$RUN_DIR" || exit 1
docker build --target platform -f deployments/staging/Dockerfile --iidfile "$RUN_DIR/platform.id" .
docker build --target runtime -f deployments/staging/Dockerfile --iidfile "$RUN_DIR/full.id" .
```

配合 [05 的检查命令](05-rollout.md) 验证镜像实际文件、独立路由、故意故障及 A→B→A。完整候选必须在相同制品上重跑 V4–V8 对应部分。真实环境不足时保留 NOT_RUN，禁止用 Docker 构建或本地模拟替代实机发布验收。

## 证据最小结构

按 `任务、commit、构建摘要、运行环境、UTC 起止、命令、退出码、实际/跳过数量、预期与实测、复现步骤、脱敏附件、复核人、后续风险` 记录。每份结果区分 fixture、真实浏览器、真实后端与完整实机。失败截图和 trace 可能包含 Cookie、令牌、用户输入或证据正文，原始文件留在受控临时区。人工核实后只提交必要的脱敏片段。
