# 首版 Zeus 研发验收

这是首版历史记录。后续观测、告警和性能调整见[单机 P0–P2 复核](opsweave-p012.md)。本页的版本校验仅适用于首版产品源码。

2026-12-27 · OPS-UI-ZEUS-INITIAL · 负责人 Codex · [决策](../adr/ADR-052-zeus-initial-acceptance.md) · [宿主契约](../../contracts/ui-zeus-host-v1.md) · [路线](../roadmap/opsweave-ui-zeus.md)

## 判定与范围

| 维度 | 结果 | 依据 |
| --- | --- | --- |
| 实现 | 运维 17、平台 26、原有深链 19、原生插件 3 | [迁移清单](../design/ops-web-zeus/migration-inventory.json)按入口计数。流程编辑器含画布，两个共享包随两端覆盖。资源和报表继续显示原有未交付提示 |
| 研发验收 | **65/65**，26 组记录 | [逐项清单](../design/ops-web-zeus/initial-acceptance.json)中每行给出区域、路径、操作结果和实测编号。节点和执行器是同一次综合运行的两个部分。场景可能重叠，不累加为用例总数 |
| 产品与发布 | **0/65** 正式签收，未申请推广 | [发布手册](../design/ops-web-zeus/05-rollout.md)继续要求独立评审、受信制品、真实环境和兼容版本演练。本次没有上线或远程变更。[三机试点](../design/cluster-observation-p1/08-local-recheck.md)单独记录 |

初始基线是 `codex/ops-ui-zeus` 的 `75cbd7a1e1c634da41d1e4df429cc0bd610111c5`。本次只改验收工具、契约说明、测试和记录。双应用、插件与锁文件均与初始提交一致。安装路径、运行时 API、角色与数据模型无变化，使用[现有纯 Zeus 构建与扩展升级要求](zeus-only.md)。没有数据库迁移。后续产品变动需重新构建、测量和评审，原记录只代表这一版。

## 如何核对

```sh
node tests/ci/check-zeus-development.mjs
node tests/ci/check-zeus-development.mjs --evidence-dir "$REPORT/runs"
(cd "$REPORT" && shasum -a 256 -c SHA256SUMS)
node tests/ci/check-zeus-routes.mjs
node tests/ci/check-zeus-routes.mjs --require-complete
```

第一条按当前工作树验证产品摘要、条目、必需证据索引与长测采样。第二和第三条需要同次本机私有归档，`REPORT` 指向含 `index.html` 的目录。第二条还验证逐份记录和 84 张矩阵原图的 SHA-256，第三条覆盖整个归档。归档缺失时只能核对仓内索引，不能声称完成原件核验。末两条依次报告实现状态和独立产品签收状态。本次前四条返回 0，末条按预期返回 1。仓内记录不写入正式签收字段，不能授予发布权限。

## 实测结果与交互状态

| 证据编号 | 实际操作、拒绝与恢复 | 证据边界 |
| --- | --- | --- |
| unit、browser、visual | Vitest 运维 433、平台 398、共享客户端 162、共享 UI 95、三个插件 12 / 18 / 18，合计 1,136。Chromium 运维 110、平台 123，均通过，零跳过、重试或失败。核对 1440、1024、390 三宽度、明暗两主题、简中和英文 | 浏览器回归有受控接口，包含键盘、触屏、焦点、冲突、断流与超时。归档含同摘要的四个宿主页面 48 张原图及本轮插件 36 张原图。[宿主交互矩阵](zeus-migration-review.md)及[原逐项表](zeus-route-review.md)可追溯实现和测试路径 |
| session、workspace、console、bookmarks | 临时账号登录、退出、拒绝、撤权重读、换号及跨端导航。19 条书签分别检查匿名、登录返回与刷新，共 383 次请求、零业务写入。两次丢失回复后恢复 | 真实 Chromium、私有 PostgreSQL 和 Kernel。覆盖当前产品行为，未增加原来没有的业务功能 |
| actions、incidents、handover、cluster | 用户创建、停用、恢复共 5 条审计。事件处理、调查与交接后原操作者越权读取失败，写入 404，旧修订 409。集群 49 项接口检查，含失联、撤权、切换与迟到响应 | 调查使用内置适配器。没有外部模型或采集流量，未读线上日志 |
| studio、submit、cancel | 编辑并发布修订 2，核对作业及审计。分别在提交、排队取消时丢弃回包，经读回确认一份作业和单一终态 | 这一组使用受控目录元数据。实际执行另见 worker |
| node、worker | 真实 Rust Node 就绪、失联、恢复到代次 2、撤销。缺权限、缺 CSRF 与撤销后心跳均为 403。真实 Worker 首次提交两行，重复执行拒绝。浏览器取消运行中作业后旧写入遇到 STALE_FENCE。来源 503 后到期，显示 JOB_DEADLINE_EXCEEDED，行数和回执不变。新任务成功，卸载数据目录后网关 503、下游零请求，重装后仍有四行和两份回执 | 同一综合运行共 94 项接口检查，9 段浏览器操作。仅向真实 Node 透传本机 Docker 版本和带本次节点及安装标识过滤的只读列表。Worker 读取回环测试源 |
| plugins、plugin-ui、plugin-lifecycle | 三个临时签名包暂存、加载、读写、失权及恢复。浏览器核对 3 个脚本，74 次读取含撤权后 2 次预期 400，5 次写入各有独立幂等键。发布者撤销后 3 个脚本均为 404，恢复后重新读回。40 张视图无横向溢出。错签升级拒绝且原包有效，依赖保护生效，停用后 503，重启后数据保留。单独停止示例实例时集成插件仍返回 200 | 真实 Gateway 和仓库内三个 JS 后端。临时副本仅收窄监听到回环地址，部署与转发使用开发态 Node 协议夹具。没有 OCI 隔离或真实镜像签发结论 |
| rebuild、runtime-recovery、platform-recovery | 从基线独立离线复建，比较两端、三插件、锁和两份清单均一致。分别破坏隔离副本，在提供服务前拒绝，重新核验原整包。完整包恢复阶段 6,773 ms，2 个旧页签，11 次静态读取、4 次预期 404。精简包 5,402 ms，1 个旧页签，5 次读取、2 次预期 404 | 两次各自保留原临时库。完整包的停用用户写入丢失回复后未重发。精简包仍排除运维端。仅验证同版本整包恢复，未计作跨版本切换 |

## 性能与资源

Chromium 156.0.8078.4、Node 22.23.3、pnpm 10.34.3。使用真实本机 Kernel、临时库、合成离线节点、模拟标签页可见性。每项预热 3 次，计 20 个有效样本。首版固定绝对值，下一份不同制品才按相同环境与 1.10 倍上限对照。首版不做自我比较。结果不代表生产负载或实时采集性能。

| 证据编号与指标 | p50 | p95 |
| --- | ---: | ---: |
| console-perf 平台冷启动 | 278.9 ms | 825.8 ms |
| console-perf 平台脚本传输 | 260,279 B | 260,303 B |
| ops-perf Fleet 冷启动 | 219.0 ms | 247.5 ms |
| ops-perf Fleet 响应至显示 | 13.15 ms | 23.6 ms |
| ops-perf 节点冷启动 | 208.6 ms | 223.7 ms |
| ops-perf Fleet 与节点各自脚本传输 | 237,768 B | 237,768 B |
| history-perf 历史 1h 切至 6h，响应至图表提交 | 80.65 ms | 92.2 ms |

前台 60 秒窗口内，Fleet 请求 12 次。节点页节点和实例各 6 次，历史与审计各 1 次。隐藏 12 秒无新增请求，恢复显示后重新读取。lifetime 完整观察 30 分钟，切换节点 100 次、扩展进出 20 次，首尾五个堆样本中位数分别为 5,387,480 B 和 5,899,908 B，增长 **9.51%**，上限 10%。各次退出后未留请求、迟到提交、视图根或新增监听器。持续跟踪堆增长，短周期测试不能替代长测。

## 本轮运行与复验

使用非特权用户、离线依赖缓存、已安装 Chromium 和 PostgreSQL 17 工具。下列变量指向受信的本地输入。完整 Kernel 为 `K`、精简 Kernel 为 `KS`、命令行为 `O`、节点和执行器为 `NODE_BIN` 和 `WORKER_BIN`、本地 Docker Unix 套接字为 `SOCKET`。不接受既有站点或数据库。各组使用独立临时目录，输出路径必须是新路径。首次复建使用 `git archive` 导出的基线源码和离线锁定依赖。

```sh
umask 077
export PATH="$(pg_config --bindir):$PATH"
D="$(mktemp -d)"
D="$(cd "$D" && pwd -P)"
pnpm install --offline --frozen-lockfile
pnpm --workspace-concurrency=1 -r typecheck
pnpm build:web
pnpm --fail-if-no-match --workspace-concurrency=1 --filter './plugins/*/web' run build
pnpm --fail-if-no-match --workspace-concurrency=1 --filter './plugins/*/web' run check:repro
for package in apps/ops-web apps/platform-console packages/platform-client packages/ui plugins/hello-ops/web plugins/data-integration/web plugins/data-catalog/web
do
  pnpm --dir "$package" run test
done
pnpm exec tsc --noEmit --module esnext --moduleResolution bundler --target es2022 --allowJs --skipLibCheck --strict tests/ui/*zeus*benchmark.spec.ts
```

归档中的 `baseline/runtime` 与 `baseline/platform` 保留两份未发布的静态基线，`baseline/plugins` 仅保存三个原生入口，不能作签名包使用。自行复建时在仓库外分别准备 `FULL` 和 `SLIM` 两个私有目录。各放入原始锁文件、按应用包目录命名的静态文件夹及对应的 `zeus-bundle.json`。完整包放入 `platform-console` 和 `ops-web`，精简包只放入 `platform-console`。清单由 `node tests/ci/zeus-bundle.mjs --json` 和增加 `--target platform` 的命令产生。用独立记录的摘要核对，不能在运行时把被测输入重新计算成期望值。

```sh
SHA=73eaafff61f335e278005cb5dc5a49c9477b6fa140692f091074e0533fbc0ffb
SLIM_SHA=5d2bd21f0a28cf544ae265fbc50b6b9d2baa885122f28061370727fe731e6241
A=tests/acceptance
python3 -B "$A/zeus-local.py" --kernel "$K"
python3 -B "$A/zeus-local.py" --kernel "$K" --legacy-check
python3 -B "$A/zeus-local.py" --kernel "$K" --workspace-shots "$D/workspace"
python3 -B "$A/zeus-local.py" --kernel "$K" --console-shots "$D/console"
python3 -B "$A/zeus-admin-actions.py" --kernel "$K"
python3 -B "$A/zeus-incidents.py" --kernel "$K" --shots "$D/incidents"
python3 -B "$A/zeus-incidents.py" --kernel "$K" --handover
python3 -B "$A/cluster-observation-session.py" --kernel "$K" --opsctl "$O"
python3 -B "$A/zeus-local.py" --kernel "$K" --studio-job-shots "$D/studio"
for action in submit cancel
do
  python3 -B "$A/zeus-local.py" --kernel "$K" --studio-job-shots "$D/$action" --studio-drop "$action"
done
python3 -B "$A/zeus-signed-plugins.py" --kernel "$K" --opsctl "$O" --console-review
python3 -B -O "$A/zeus-baseline-plugins.py" --kernel "$K" --opsctl "$O" --scratch-parent "$D"
python3 -B "$A/zeus-baseline-plugin-ui.py" --kernel "$K" --opsctl "$O" --baseline-dir "$FULL" --baseline-sha256 "$SHA" --shots "$D/native"
python3 -B "$A/zeus-baseline-runtime.py" --kernel "$K" --opsctl "$O" --node "$NODE_BIN" --worker "$WORKER_BIN" --docker-socket "$SOCKET" --baseline-dir "$FULL" --baseline-sha256 "$SHA"
python3 -B "$A/zeus-baseline-benchmark.py" --kernel "$K" --baseline-dir "$FULL" --baseline-sha256 "$SHA" --output "$D/metrics"
python3 -B "$A/zeus-baseline-recovery.py" --kernel "$K" --baseline-dir "$FULL" --baseline-sha256 "$SHA"
python3 -B "$A/zeus-baseline-recovery.py" --kernel "$KS" --baseline-dir "$SLIM" --baseline-sha256 "$SLIM_SHA" --platform-only
```

```sh
export OPS_ZEUS_VISUAL_OUT="$(mktemp -d "$D/shots.XXXXXXXX")"
export OPS_CLUSTER_VISUAL_OUT="$OPS_ZEUS_VISUAL_OUT"
export OPS_ZEUS_SNAPSHOT="$FULL/ops-web"
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test --config=playwright.ops-zeus-fixtures.config.ts --trace off
OPS_ZEUS_LIFETIME=full pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test ops-zeus-fixtures.spec.ts --config=playwright.ops-zeus-fixtures.config.ts --trace off -g 'workspace resource lifetime'
unset OPS_ZEUS_SNAPSHOT
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test --config=playwright.console-zeus-fixtures.config.ts --trace off
python3 -B tests/acceptance/zeus-rollback.test.py
python3 -B tests/acceptance/zeus-baseline-benchmark.test.py
node --test tests/ci/{zeus-development,zeus-bundle,zeus-extracted,zeus-image,zeus-routes,zeus-targets,check-retired-paths,candidate-gates}.test.mjs
```

## 重试、风险与后续

- 三组启动被私有目录检查拒绝后改用各脚本的独立临时目录。早期联调修正浏览器通信、选择器、插件包身份、停止状态上报和测试库权限配置后复跑。静态分析指出恢复脚本的跨阶段变量赋值不明确及测试变量遮蔽。修正后 Ruff 与两种整包恢复均重跑通过，以上计时采用复跑值。执行器使用 Kernel 分配的隔离数据权限，未绕过写入保护。无效摘要、输出冲突及非本地 Docker 地址均实测拒绝。
- 本轮执行 `python3 -B tests/contract/validate_contracts.py`，通过 28 个 schema 和 8 个样例。两个 Python 验收工具测试分别通过 14 和 8 项。协议词汇、样式和两种语言的 2,298 个消息键检查通过。仍有 216 个未使用键警告，需另行核实。保留上游可选同级依赖声明和工作区排除规则，实际依赖树只有一套渲染器。测试包没有独立的 tsconfig，因此显式指定三个性能规格并以严格模式检查。
- 上述 Node 测试共 51 项通过。归档核验 131 个文件，离线报告验证 65 条筛选记录、84 张原图和本地链接。退役路径、测试接入、规格覆盖、引用、影响范围和仓库隐私检查均返回 0。路径检查仍有一个由脚本变量决定的 Docker 构建上下文无法静态解析，影响范围检查保留 56 条工作流匹配警告。以上检查未授予发布权限。
- 本机容器存储在准备镜像时报告元数据只读。未修改 Docker 存储，未运行 OCI 隔离或生产镜像验证。外部采集、外部模型、真实跨版本演练、签名镜像晋级和正式 G4 审批单独跟进。发布条件未满足时继续停止推广。
