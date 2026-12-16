# 04 · 开发分工与验收步骤

[目标和边界](README.md) / [真实验收](05-acceptance.md) / [执行手册](06-pilot-runbook.md)

**Epic OPS-CLUSTER-P1，尚未派发。** 按 [项目任务模板](../../blueprint/templates/IMPLEMENTATION_PLAN.md) 拆分。H 组负责应用后端与接入工具，S 组负责采集插件与 Web。维护者可以按贡献者专长调整。项目负责人决定范围、ADR 和交互评审结论，指定独立安全复核人员。现有版本路线与发布状态独立。每张任务卡都须写明负责人、基线、实际变更列表、复现命令、通过/失败/未运行和证据位置。无需搭建新任务系统。

## 可以直接复制的两份任务说明

### H 组 · 应用后端与接入工具

> 负责 OPS-CLUSTER-P1 的应用接入链路。以本设计所在提交为基线，先读 AGENTS、三个 Proposed ADR、contracts/cluster-observation-v1.md 和 docs/design/cluster-observation-p1。按 C0/C1 → H1–H3 → H4–H6 → H7–H9 → H10–H12 顺序。先让真实登录通过 Ops 路由，再完成单工作空间配置、查询、独立账本、一次签名调用，最后接入周期采集、控制预算和降级。你拥有 Rust、PG、opsctl、公共契约与 CI 接线。不要改插件和页面，不扩展事件链路。先交一份真实会话和 PG 的最小可复现结果给 S 组。联调用同一插件 digest 和固定 3 个 targetId。每个检查点给出命令、输出和未实测清单。遇契约矛盾先提交协议差异，禁止让前端或插件临时兼容两种答案。

### S 组 · 采集插件与 Web

> 负责 OPS-CLUSTER-P1 的一次 HTTP 检查、值班界面和浏览器验证。先读 AGENTS、三个 Proposed ADR、contracts/cluster-observation-v1.md、01/03/05/06。按 C0/C1 → S1–S3 → S4–S6 → S7–S9 交付。你拥有 plugins/http-probe、独立构建脚本、Ops Web、共享客户端可选 signal、语言目录与 UI 测试。先让离线票据和目标 503 区别于代理 503 的用例通过，交付可被 H 组 调用的 OCI 候选。随后接列表、详情与权限切换。禁止 Web 直连、任意 URL、正文留存、自动建单和静默假数据。真实测试必须去掉路由拦截，和 H 组 一起证明失联后不会误绿，并交付截图、资源记录、演示步骤和未通过项。

## 依赖与切片

```text
C0 → C1 ┬→ H1 → H2 → H3 → H4 → H5 → H6 ───────┐
        └→ S1 → S2 → S3 ────────────┬→ H7 → H8 → H9 ──┐
                                     └→ S4 → S5 → S6    │
                         H6 + S6 → S7 → S8 → S9         │
                         H9 → H10 → H11 → H12           │
                         H12 + S9 + 实机环境 ───────────→ J1 → J2 → J3
```

表内依赖优先于示意图。H7 可在 H3 与 S3 后做独立内部往返实验，H8 等 H6 和 H7。S4 可在 C1 后预先准备。表中编号是任务，不要求一任务一 PR。建议按下方里程碑切纵向 PR，每片都可在未启用时合入，触及超出约五个文件的单项继续拆。共用 `contracts/`、数据库版本、`.github/workflows/` 和 `docs/IMPLEMENTATION_STATUS.md` 由 H 组 串行整合，S 组 以样例差异提出变更。业务页面改动由 S 组 串行落语言目录，禁止手改 generated。

| 任务和负责人 | 依赖与主要文件 | 输入 → 输出和失败条件 | 通过与核验 |
| --- | --- | --- | --- |
| C0 负责人 + 两人 | 无。README、ADR-034/035/036、03 | 三个已授权健康接口、测试环境、两个空间、账号职责 → 评审决定和演练基线。缺项标 BLOCKED | 记录 15 分钟计时边界、空载资源、原人工排障用时、目标只读约定及回退版本 |
| C1 H 组，S 组复核 | C0。contracts、tests/contract/validate_contracts.py、现有 contracts 工作流 | 锁定五操作与字节向量 → 将专用检查纳入已有 CI。冲突先修订契约 | V1，故意让一个负例通过应使门禁红，恢复后再绿。不用“解析 YAML 成功”代替验证 |

### H 组 · 先让一个集群可以被登记和读回

下列 Rust 新文件省略前缀 `apps/kernel/src/ops_clusters/`。现有文件按模块定位。

| ID | 依赖和主要文件 | 输入 → 输出和失败处理 | 可复现验收 |
| --- | --- | --- | --- |
| H1 | C1。routes.rs、applications.rs、路由集成测试 | 有效会话、空授权、Cookie → 先复现 [实测 401](01-system-design.md)，修正中间件顺序。保留 public 和原路径 | V2，真实 /auth/me 与 Fleet 同会话，401/403/200、缺 CSRF 的既有写、精简版 404 |
| H2 | H1。main.rs、mod.rs、policy.rs、policy_tests.rs | 模式、Policy → 合法不可变快照，未知参数、重复 ID、错误目的地关闭子系统 | V2，off 无任务，坏文件无外发，旧平台可用 |
| H3 | H2。ops-migrations/0001、pg.rs、migration_tests.rs | 隔离 PG 基线 → 独立账本、约束、审批快照。迁移失败拒启 | V2 + M1，并发启动、二次启动、旧账本未变。**检查点 K1** |
| H4 | H3。service.rs、repository.rs、pg.rs、apply_tests.rs | 完整配置 → 原子 upsert、revision、绑定代次和同事务审计。重复或竞争可对账 | V2，同配重放、缺目标、重复名称、跨域、撤销与审计失败 |
| H5 | H4。http.rs、routes.rs、应用权限测试、部署授权工具及测试 | 现有会话 → PUT 与 configuration GET，读回完整引用。实现手册的受控授权与撤回 | V2 + A4，新账号空授权拒绝，撤权后下一次拒绝，限额与错误体一致 |
| H6 | H5。projection.rs、pg.rs、http.rs、projection_tests.rs | 快照 → 列表和详情，首测前 NO_DATA，未知/混杂状态不误绿 | V2 + A2，边界 89.999s/90s、混合计数、禁用和 JSON 字段白名单。**K2** 给 S 组 真接口 |
| H7 | H3 + S3。gateway.rs、dispatch.rs、签名向量测试 | 选定位置 → 单次票据通过内部代理，位置不匹配拒绝。不得暴露调试路由 | V2 + V3，真实插件收到一次，伪造/错版本拒绝。旧 Gateway 路由负例保持通过 |
| H8 | H6 + H7。worker.rs、repository.rs、pg.rs、worker_tests.rs | 到期目标 → 领取、路由窗口、4 并发与一次调用。重复锁竞争不双派 | V2 + D1，双领取者争用、固定时钟注入每轮延迟、恢复无补打且时槽不漂移 |
| H9 | H8。dispatch.rs、pg.rs、settle_tests.rs | 返回结果 → 结算、过期、CAS 与 last 指针。旧代迟到不能更新 | V2 + D2，目标 503、插件 503、断网和迟到结果。**K3** 一条真实自动采集可读 |
| H10 | H9。apps/opsctl/src/main.rs、clusters.rs、CLI 测试 | 本地文件 → apply/get-config 和读回。超时和版本冲突不可自动覆盖 | V4 + A1，按手册完成创建、重复、改名、停用、未知结果 |
| H11 | H9。retention.rs、worker.rs、容量与时间测试 | 超限/历史 → 有界清理、停采、低水位恢复与原因聚合 | V2 + B1，用小阈值测试越界，保留 last 和审计，不对所有周期记审计 |
| H12 | H10 + H11。部署模板、部署说明、PG 回归测试、运行手册 | 模式、策略挂载和可回装版本 → read/collect/off 启停、旧二进制回退 | M1 + U1 + V6，带 Ops 和精简版都能启动，回退保留数据。**K4** 候选可演练 |
### S 组 · 先把一次检查跑通，再让人看懂

| ID | 依赖和主要文件 | 输入 → 输出和失败处理 | 可复现验收 |
| --- | --- | --- | --- |
| S1 | C1。plugins/http-probe/backend 下 identity.mjs、identity.test.mjs、package.json | 测试票据与环境 → 严格验签、失效、实例与防重放。失败不触网 | V3，固定向量通过，换头、篡改、过期、错实例和重放拒绝 |
| S2 | S1。probe.mjs、probe.test.mjs、测试服务 | 确切目的地 → 单次只读探测，分别处理 HTTP、TLS、超时、头超限 | V3，受控服务 200/204/302/503、超时、拒绝、禁止重定向、无正文落盘 |
| S3 | S2。server.mjs、server.test.mjs、Dockerfile、manifest.template.json、scripts/build-http-probe-plugin.sh | Runtime v1 和内部动作 → 签名候选、digest、限额与退出。启动失败不 Ready | V3 + V6，交给 H 组 真实单次调用，探测到 503 时插件自身仍 Ready。**K1** |
| S4 | C1。packages/platform-client/src/api.ts、对应测试、apps/ops-web/src/clusters/model.ts 及测试 | App grant、契约样例 → 类型化读取、可取消请求、错误与能力区分 | V5，旧调用不变，401 代次保护和无权限清除 |
| S5 | S4。clusters/useClusters.ts、hook 测试、workspace 适配 | 会话、空间、路由 → 单飞轮询、撤权清理，迟到响应丢弃 | V5，在延迟、切空间和切账号时没有旧数据闪回 |
| S6 | S5。App.tsx、Observability.tsx、clusters/List.tsx、en.json、zh-CN.json | 授权的列表 → 集群导航、空态、覆盖度和错误态 | V5，深链、筛选、无授权与多空间，已有 Fleet 仍可访问，核对入口包大小变化。**K2** |
| S7 | S6 + H6。clusters/Detail.tsx、TargetPanel.tsx、App.tsx、两份语言目录 | 详情 → 目标、时间、历史和复制，错误状态独立呈现 | V5，目标级链接、换代、过期、部分、禁用、键盘 |
| S8 | S7。tests/ui/cluster-observation.spec.ts、support 下 fixture、视觉评审记录 | 可控状态矩阵 → 双语三宽明暗截图和无障碍检查。fixture 单独标记 | V5 + V6，原页面和新页面回归，向 H 组 交付 CI 命令。**K3** |
| S9 | S8 + H9。tests/ui/cluster-observation-real.spec.ts、实机浏览器配置、证据索引 | 同一候选、真实登录和接口 → 实机脚本。无真实环境显式失败或记 NOT_RUN | V6 + A1–A5，不拦截目标业务 API、证据脱敏，不得用 fixture 过关。**K4** |

### 联合交付

| 任务 | 负责人和依赖 | 验收物 |
| --- | --- | --- |
| J1 | H12 + S9。S 组 演示，H 组 采样核对 | 现场 A1–A5、D1–D2、M1、U1，三端时间及版本一致，无越权。失败以独立缺陷记录并回归 |
| J2 | J1。H 组 记录资源，S 组 整理真实 UI 证据，独立同事按手册复现 | B1、A6、双语截图、环境差异和试点预算。标注未实测的物理拓扑 |
| J3 | J2。项目负责人组织安全与产品评审 | 更新实现状态、接口说明、风险、迁移、运行手册和变更摘要。发布资格独立判定。未过关只报告实际证据 |

## 命令索引

所有命令在**未来实现对应切片后**从仓库根执行，保存版本、执行范围、退出码与计数。代码测试必须命中用例。独立测试库需空库或专用可丢弃环境，严禁用共享业务库。[离线核对](contract-check.md) 和 [基线会话回归](01-system-design.md) 已单独记录。新功能仍须执行下列验证。

```sh
# V1   另执行 contract-check.md。依赖使用项目批准版本和锁文件。
python3 tests/contract/validate_contracts.py
uvx --from openapi-spec-validator==0.7.2 openapi-spec-validator contracts/openapi/ops-clusters-v1.yaml contracts/openapi/http-probe-v1.yaml

# V2   测试连接由隔离环境安全注入，不在日志回显
: "${OPSWEAVE_TEST_DATABASE_URL:?dedicated test database required}"
export OPSWEAVE_REQUIRE_TEST_DATABASE=1
cargo test --locked -p opsweave-kernel -- --test-threads=1
cargo test --locked -p opsweave-kernel --no-default-features -- --test-threads=1
cargo clippy --locked -p opsweave-kernel --all-targets -- -D warnings
cargo clippy --locked -p opsweave-kernel --no-default-features --all-targets -- -D warnings
cargo fmt --all -- --check

# V3   待新插件落地。构建需提供由部署环境保护的测试签名及镜像仓库配置
node --test plugins/http-probe/backend/*.test.mjs
bash scripts/build-http-probe-plugin.sh
cargo test --locked -p opsweave-node

# V4
cargo test --locked -p opsweave-opsctl
cargo run --locked -p opsweave-opsctl --bin opsctl -- cluster --help

# V5
pnpm install --frozen-lockfile
pnpm --fail-if-no-match --filter @opsweave/ops-web test
pnpm --fail-if-no-match --filter @opsweave/ops-web typecheck
pnpm run build:web
node scripts/check-i18n.mjs
node scripts/check-ui-tokens.mjs

# V6   需要已运行的隔离站点、授权测试账号和受控目标
: "${OPSWEAVE_URL:?isolated deployment required}"
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test cluster-observation.spec.ts observability-surface.spec.ts
OPSWEAVE_CLUSTER_REAL=1 pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test --config=cluster-real.config.ts cluster-observation-real.spec.ts
node tests/ci/check-spec-coverage.mjs
node tests/ci/check-unwired-tests.mjs
node tests/ci/check-retired-paths.mjs
git diff --check
```

V3 在 S1/S2 只运行已有测试部分。完整 V3 在 S3。V6 真实配置须显式校验证书，不能照搬现有 Playwright 的 ignoreHTTPSErrors=true。插件激活、实机隔离与迁移回退另按 [验收表](05-acceptance.md) 观察，命令全绿不代表实机通过。

## 合入与排期建议

- **第 1–2 天 K1** 优先验证会话、PG 迁移隔离及真实出站的可行性。拿到第一个端点的观测成本和阻塞清单，评审工期。并行处理镜像、节点、证书和现场授权。
- **第 3–5 天 K2/K3 起步** 聚焦一条路径。单目标能在同一工作空间登记、收到真实 HTTP 结果、从 API 看见，并验证另一个空间不可读。暂用单目标演示时在证据标记范围。
- **第 6–8 天 K3/K4** 配置扩至 3 个目标，补齐 UI、启停、失联及重启。失败时先修复缺口，不引入告警。
- **第 9–10 天 J1–J3** 预留联调和独立复核。任一前置延误时按最早未通过的 K 点重估。这是演示目标，不能代替按实测确认的排期。
- 每条开发线使用独立 worktree，禁止共用 Index，先核对并保留现有回执改动。每片按 AGENTS 留 PR 元数据，显式暂存，查看 `node tests/ci/check-change-scope.mjs --staged`。截图遵守受控证据库预算，未批准新增二进制时交受控外部证据链接。合并后严格按 [08 工作流](../../standards/08-docs-and-workflow.md) 核对内容与 MERGED 状态再清理。
