# 05 · 制品切换、故障与恢复手册

[总览](README.md) · [ADR-041](../../adr/ADR-041-ops-web-cutover.md) · [验收 V0–V9](04-verification.md) · [现有镜像](../../../deployments/staging/Dockerfile)

**PLANNED。** 以下为 Z32–Z36 的实现和演练要求。没有执行部署。每次演练由 dsh 负责制品与服务恢复，ds 负责浏览器和业务核验。未经发布授权只完成隔离演练与签收材料。

## 1. 先分清三种环境

| 环境 | 入口与制品 | 可做的切换 |
| --- | --- | --- |
| 开发 / G1 | 在同一隔离测试环境顺序运行同一 Kernel，控制台路径固定。每次启动配置一个 `OPSWEAVE_OPS_WEB_DIST`，分别指向 A 或 B 的完整绝对目录 | 通过受控重启改变挂载。重新登录并验证实际脚本内容。禁止在运行中覆盖文件、以空路径模拟停用或把 Vite 代理当正式服务 |
| 完整产品 | `runtime` 镜像内 `/app/web` 和 `/app/ops-web`，对外仍是 `/admin/…` 和 `/app/…` | 只切已认证的完整镜像。按部署清单确认 Kernel 与同镜像承担的其他角色，记录每个角色前后摘要。不能只改容器内文件 |
| 平台精简产品 | `platform` 不带 Ops 包、业务 worker 或启用 Ops 的变量 | 保持现有产品边界。`/app` 和业务 API 预期拒绝，控制台可用。精简镜像不能作为 Ops 的回退目标 |

## 2. Z32 需要实现的构建语义

1. 保留 `webbuild-console → webbuild → runtime` 的单向依赖，`platform` 不依赖 Ops 编译。隔离安装也要测，当前 console 阶段装全仓依赖，坏的 Ops 依赖仍可能影响安装。验证只装控制台所需依赖闭包的可行性，保留锁文件完整性校验，不允许把冻结安装错误吞掉。
2. 在 `webbuild` 引入拟议的构建参数 `OPS_WEB_VARIANT=react|zeus`，省略时为 react，空值或其他值失败。只给构建阶段使用。A 调用旧 `@opsweave/ops-web build`，B 调用 `@opsweave/ops-web-zeus build`。过滤器必须 `--fail-if-no-match`。构建后将选中目录完整复制到构建阶段的空白专用目录，再按既有路径装入镜像。不能先把 A 放进去再覆盖 B。验证无多余 index 和混版 chunk。
3. 只有 G4 批准推广后才改变后续构建默认值。**切换当次使用已经验收的 B digest**。改变默认值后的构建属于下个候选，必须重新认证，不覆盖本次 B。保留根 `build:web`、`@opsweave/ops-web` 的 build/typecheck/test 和 `apps/ops-web/dist` 作为稳定脚本和目录。默认切换时父包应委托选定的子构建并在全新输出位置生成这一目录，候选的独立 `zeus/dist` 仍用于对照。不能从子包回调父包形成递归。
4. 审查 `.github/workflows/ci.yml`、`scripts/demo_up.sh`、`scripts/opsweave.sh`、`scripts/platform_up.sh`、Dockerfile、工作区和扫描清单。现有 CI 会故意破坏 `apps/ops-web/src/main.tsx`，切换后同步改为实际生效的入口。保证未命中包、未产出 HTML 或未执行测试会失败。
5. 继续使用现有 release artifact 及相应签收机制。每个候选另附证据，记录任务、Git tree、构建配置、锁文件、实际 Node 与工具链、控制台/Kernel/插件身份、两个静态包的逐文件摘要索引、HTML 入口哈希、镜像平台及 digest、SBOM、扫描和实测结果。不得私加 release manifest 字段，也不可将静态包哈希当镜像身份。

以下参数仅在 Z32 实现后有效。**Docker 接受未使用的 build arg，现有 Dockerfile 直接跑可能得到两份 React**。必须核验阶段、候选独有构建信息、真实资源图和负例。

```sh
test -d "$RUN_DIR" || exit 1
grep -q '^ARG OPS_WEB_VARIANT' deployments/staging/Dockerfile || exit 1
docker build --target runtime --build-arg OPS_WEB_VARIANT=react -f deployments/staging/Dockerfile --iidfile "$RUN_DIR/a.id" .
docker build --target runtime --build-arg OPS_WEB_VARIANT=zeus -f deployments/staging/Dockerfile --iidfile "$RUN_DIR/b.id" .
docker build --target platform -f deployments/staging/Dockerfile --iidfile "$RUN_DIR/p.id" .
```

额外用非法值验证失败原因。两个完整镜像都要有 `/app/ops-web/index.html`，B 页面确认已使用 Zeus 渲染，P 不含该文件。分发前验证每个平台的实际清单摘要和签名。本地 iid 只能用于构建对照。

## 3. 切换前清单

- [ ] 对照 A 含已核验的观测接口能力。A、B 使用同一完整产品配置。核对数据库迁移台账、配置、静态资源、服务端、插件修订和浏览器偏好兼容。记录可恢复的 A，完成离线提取或拉取校验，不能用标签临时寻找旧版。
- [ ] Z28 已逐页对齐。若 #320 在此之前发布，A 和 B 都要验证集群页面与数据兼容。避免将采集开关、后端升级、数据库变更和框架切换捆绑。若不可拆开，另立变更窗口和契约。
- [ ] 真实应用读取、成员撤权、CSRF、旧会话、插件、视觉和性能达到门槛。可用于恢复的完整配置受控保管。签收中不能记录明文口令、连接串、会话、令牌或证据正文。
- [ ] 记录恢复责任人、原有维护方式、预计停机和允许的最长恢复时间。建议隔离演练从决定撤回至 A 恢复关键读链路不超过 15 分钟。目标由发布评审确认，未达标暂停推广。
- [ ] 有能力按环境排空流量、停止新增变更并识别未完成写请求。若多个实例不能保证同一前缀始终来自同一版本，选择维护窗口或暂缓。不得假定已有服务端只读开关或新建第二套公网 API。

## 4. A → B → A 隔离演练

| 阶段 | 操作 | 通过条件 |
| --- | --- | --- |
| 锁定 A | 记录 UTC 和实际运行摘要，开两个浏览器上下文，保存深链、授权与一条已确认写入的对象版本 | 一个页签停留在 A，另一个可重新登录。记录样本、授权与插件修订，敏感字段不出测试环境 |
| 切向 B | 停止测试写入，核对在途结果，按同一部署流程切完整 B，静态与 API 探针分别执行 | 确认实际 digest 和 HTML/脚本与 B 对应。若升级失败，保留或恢复 A，禁止只看健康检查 |
| 验证 B | 新窗口直达节点、切窗、切换事件、浏览插件。撤销和恢复授权。在隔离用例中模拟写后断连、插件失败升级 | V6–V8 通过，应用拒绝不泄漏，失联无假健康，已有数据不变，没有第二次写 |
| 处理旧窗口 | 从 A 的存量页签触发旧路由懒加载、切主题、前进后退、无权限深链 | 资源存在则仍逐请求鉴权。旧哈希失效明确提示重载，禁止无限重试或给 JS 资源返回 HTML。未确认写入先核实 |
| 回到 A | 记录触发时刻，隔离 B，按预存摘要恢复 A 全套受影响角色与兼容配置。保留数据库、业务授权和所有样本 | 重新核对实际摘要、控制台、登录、节点、事件、插件、权限和时间线。B 期间产生的已确认业务记录仍在，写入次数不变 |
| 验证反向恢复 | 用停留在 B 的页签再重复旧资源用例，记录 UTC 结束时刻、耗时和任何人工介入 | A 可独立服务，旧页签没有混用入口，无悬挂状态。记录此次演练的失败与恢复均可复现 |

最小静态探针如下。`OPSWEAVE_URL` 为不带尾斜线的完整产品测试来源，`OBS_NODE_ID` 为已确认合法的测试节点。它只验证静态路由，业务验收仍需真实登录。对两个版本分别使用新建的输出目录。

```sh
set -eu
test -n "$OPSWEAVE_URL" && test -n "$OBS_NODE_ID"
probe_dir="$(mktemp -d)"
curl -fsS "$OPSWEAVE_URL/app" -o "$probe_dir/app.html"
curl -fsS "$OPSWEAVE_URL/app/observability/nodes/$OBS_NODE_ID" -o "$probe_dir/deep.html"
curl -fsS "$OPSWEAVE_URL/admin/overview" -o "$probe_dir/admin.html"
cmp "$probe_dir/app.html" "$probe_dir/deep.html"
if cmp -s "$probe_dir/app.html" "$probe_dir/admin.html"
then
  exit 1
fi
grep -q '/app/assets/' "$probe_dir/app.html"
test "$(curl -sS -o /dev/null -w '%{http_code}' "$OPSWEAVE_URL/app/assets/missing-ops-zeus.js")" = 404
```

Z33 的资产用例还须解析实际 HTML 资源并 GET，逐项核对状态码、内容类型、摘要、压缩与缓存重验证，检查首屏和懒加载错误。故意请求不存在的旧 JS 和 CSS，验证 404。严禁在浏览器 console 或发布报告里写入原始会话数据。

## 5. 推广、停止与风险

先完成隔离实机演练，再按一个获准的完整环境试用。建议观察至少 24h，覆盖一次值班交接、两种语言、一个实际授权变化和正常业务量。无流量不能证明通过。分批扩大，每批重新验证关键读写。建议稳定 7 天后才退役旧入口，具体时限由 G0 和发布评审确认。

| 触发信号 | 立即动作 | 恢复判据 / 责任人 |
| --- | --- | --- |
| 跨账号或跨工作空间数据、越权脚本、误写或重复写 | 立即停推广，按现有流程隔离访问，保留脱敏审计并核实受影响对象。回退无法撤销已经发生的写入 | dsh 组织影响评估及授权复核，ds 验证残留。未明确前不恢复相关写操作 |
| 入口空白、深链错壳、脚本混版、插件主路径不可用、UNKNOWN 被显示为健康 | 停止当前批次，恢复通过签收的 A，禁止切到 Mock 或跳过故障页 | ds 复验浏览器，dsh 核对摘要与服务角色 |
| 更新失败、健康检查失败、观测请求超过预算或主要交互持续退化 | 停止扩大，抓取请求计数与版本证据。无法在批准窗口解除时回退 | dsh 复查部署，ds 重跑 V8。缺失数据不能以零错误放行 |
| A 不兼容、签名或摘要不符、数据库不可降级 | 拒绝自动回退，保留可用版本或隔离服务。只使用已验证兼容候选或人工恢复流程 | dsh 明确拒绝原因并重新验收。禁止重建同标签、回滚数据库或清空数据 |

现有监控不足时，用授权测试环境的业务探针、浏览器网络记录和现有日志做人工判断，不把新遥测平台当迁移前提。每次故障记录版本、请求编号、影响范围、处置和剩余未知。

## 6. 收尾

Z36 保留父包及目录的稳定脚本，把 B 收敛为唯一业务入口。保留可复用纯模型与旧客户端兼容导出，移除旧页面、过渡 selector、临时输出和无用途依赖。同步改 CI、脚本、根文档、标准、扫描根、锁文件和测试。不得删除历史证据。切换到单栈后的控制台仍依赖 React，不能做根级 React 清除。按 R-11 提交活引用零命中、故意破坏为红和实际构建结果。旧 A 只按现有制品保留政策归档，不保留第二个运行入口。

存量插件桥跟踪 ADR-040 的独立期限。只有订阅者、已安装版本和回退窗口均允许时才移除。平台控制台及流程画布迁移需要新的决策、成本对照和回退计划，本轮不自动启动。
