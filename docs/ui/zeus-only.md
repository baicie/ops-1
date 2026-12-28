# OpsWeave · Zeus 唯一构建路径

> 本页记录源码退役与当时运行的检查。当前研发基线为 `75cbd7a1`，补充的真实联调、资源测量和恢复验证见[首版研发验收](zeus-initial.md)。

2026-12-27 · OPS-UI-NATIVE-ONLY · 负责人 Codex · 源码基线 `99fc4eac` · [ADR-051](../adr/ADR-051-zeus-only.md) · [宿主契约](../../contracts/ui-zeus-host-v1.md) · [验收路线](../roadmap/opsweave-ui-zeus.md)

## 实现与升级

两个应用在原包名下分别构建 Zeus Native 与 Zeus UI。流程画布使用原生控件和 SVG。共享层保留领域逻辑、原生组件、同源传输和授权校验。已移除第二套页面、框架适配器、扩展兼容加载器、嵌套工作区及构建选择参数。旧实验中的包名、命令和切换顺序只供追溯。

- 完整产品使用 `apps/platform-console/dist` 与 `apps/ops-web/dist`，精简产品仅使用前者。应用继续分别挂载在 `/admin` 与 `/app`。无需迁移数据库，身份、业务权限及已有深链不变。
- 发布前盘点所有已激活的前端扩展。只允许 `frontend/remoteEntry.zeus-v1.js`。不支持的入口在下载前拒绝。三个自有插件均已改为原生构建。旧包必须按新版本重新构建、签名和验证，随宿主协调激活。缺包即停止推广，不覆写已签名文件、不卸载插件或清理用户数据。
- 只允许恢复到同产品、兼容且已验收的完整 Zeus 版本，并使用与之匹配的原生扩展。恢复前核对签名、摘要、授权、数据兼容及未确认写入。没有合格基准时停止发布。详见[整包恢复手册](../design/ops-web-zeus/05-rollout.md)。

## 本机验证

Node 22.23.3，pnpm 10.34.3。以下均为本地开发与隔离测试，不涉及远程服务器。原始测试目录和临时凭据不入仓。

| 范围 | 执行与结果 |
| --- | --- |
| 依赖与构建 | `pnpm install --offline --frozen-lockfile`、`pnpm --workspace-concurrency=2 -r typecheck`、`pnpm build:web` 和 `pnpm --fail-if-no-match --workspace-concurrency=1 --filter './plugins/*/web' run build` 通过。两端各自再次构建到独立目录，逐文件比较相同。锁中 270 个包的版本与完整性值均来自原锁。Zeus 按钮的可选同级依赖声明与工作区排除规则保留，安装树没有额外渲染器 |
| 单元测试 | 分包运行 Vitest，运维 433、平台 398、共享客户端 162、共享 UI 95、三个插件合计 48 项通过。修正一项已退役样式断言后重跑运维。最终收紧状态类型及改名后再次运行平台 91 项与共享 UI 95 项，均通过，未重复计数 |
| 质量检查 | `node scripts/check-status-vocabulary.mjs` 扫描 169 个文件、43 个协议码。状态字段改为只接收既有健康枚举并按目录翻译。`node scripts/check-i18n.mjs` 双语 2298 键，无缺键，216 个未使用键警告待逐项确认。`node scripts/check-ui-tokens.mjs --ratchet docs/design/ui-visual-v3/spec/ui-debt.json` 通过，退役样式后同步收紧预算 |
| 契约与扩展 | `python3 -B tests/contract/validate_contracts.py` 通过 28 个 schema、8 个样例，当前工作区无 dist/plugins，未检查正式包。另用隔离临时签名与占位镜像引用核对插件包结构和签名，未验证真实 OCI 激活 |
| 故障与拒绝 | Node 构建、镜像、路由、退役路径、影响范围及样式检查共 73 项通过。`node --test tests/ci/candidate-gates.test.mjs` 6 项通过，坏翻译键、违规颜色、缺源码根、未知包及各端单独损坏均触发失败。`python3 -B tests/acceptance/zeus-rollback.test.py` 13 项通过。合成版本仅用于预检 |
| 真实会话 | `python3 -B tests/acceptance/zeus-local.py --kernel "$LOCAL_KERNEL"` 通过 8 项。使用已有本机开发版 Kernel、临时 PostgreSQL 私有套接字与 Chromium。覆盖登录、深链刷新、退出后退、拒绝、撤权后重读、静态 404 和切换账号。未启动真实采集、作业执行器或 OCI 容器 |

### 静态文件与可重复构建

运行 `node tests/ci/zeus-bundle.mjs --json`，精简版另加 `--target platform`。入口、异步块和依赖检查均无违规。静态目录按镜像挂载位置组装后用 `node tests/ci/check-zeus-extracted.mjs` 复核。精简目录故意加入运维文件时退出 1，错误码为 `PLATFORM_CONTAINS_OPS`。以下是报告文件的 SHA-256，不是已签名的镜像摘要。

| 目标 | 文件数 | 报告 SHA-256 |
| --- | ---: | --- |
| runtime | 8 | `73eaafff61f335e278005cb5dc5a49c9477b6fa140692f091074e0533fbc0ffb` |
| platform | 4 | `5d2bd21f0a28cf544ae265fbc50b6b9d2baa885122f28061370727fe731e6241` |

### 浏览器与交互状态矩阵

在工作区外用私有目录保存合成数据截图。以下命令使用本地预览和模拟接口。真实会话结果单独记录在上表。

```sh
export OPS_ZEUS_VISUAL_OUT="$(mktemp -d)"
export OPS_CLUSTER_VISUAL_OUT="$OPS_ZEUS_VISUAL_OUT"
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test --config=playwright.ops-zeus-fixtures.config.ts
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test --config=playwright.console-zeus-fixtures.config.ts
```

| 场景 | 正常交互 | 拒绝、故障与恢复 |
| --- | --- | --- |
| 运行节点与集群 | 切换节点、窗口和空间，检查列表、详情与返回 | 旧响应不覆盖新选择。拒绝、失联、无样本和过期分别呈现。恢复后重读 |
| 事件与调查 | 打开详情、核对证据、执行授权操作 | 只读账号无写入口。写后失联先核对结果，阻止重复提交 |
| 平台概览与授权管理 | 检查模块状态和权限。已验证的预发布及开发环境显示部署信息 | 生产环境不展示提交号。版本读取超时不影响概览，失权后清理，重新授权后读取 |
| 流程与作业 | 键盘和触屏选择、连线、编辑、撤销与预览 | 冲突保留草稿，发布或提交结果未知时查证，不自动重试 |
| 原生扩展 | 按授权、资产和版本挂载，离开页面时卸载 | 拒绝旧入口、无权和冲突贡献，不执行脚本。撤权或切换身份后旧调用失效 |

### 最终浏览器复核

2026-12-27，Chromium 运维 110 项、平台 123 项通过。复核页 `zeus-only/index.html` 与 48 张原始 PNG 单独交付，覆盖运行节点、授权管理、概览、流程编辑器各 12 种组合。每张可按界面、宽度、明暗和中英文切换。已核对图片解码、实际宽度与原图链接，51 个文件摘要校验通过。校验清单本身的 SHA-256 为 `e5a47efdd81c4a90b0b7a08cef41edfca4b93ebe156afb6d707e1e7d97f73177`。

| 宽度 | 明暗主题和中英文人工复核 |
| --- | --- |
| 390 | 运行节点采用窄屏列表，权限与部署信息分行排列。编辑器控件换行，画布与检查器上下排列，长页面需纵向滚动 |
| 1024 | 运行节点保留表格，概览分区堆叠，流程画布和检查器并排。工具栏换行后无明显覆盖 |
| 1440 | 运行节点显示侧栏，概览与授权信息分栏。流程工具、节点和属性区域可辨，明暗两套背景下均未发现明显裁切 |

## 待验与风险

- `node tests/ci/check-zeus-routes.mjs` 覆盖运维 17、平台 26、旧深链 19 和自有插件 3 项。[清单](../design/ops-web-zeus/migration-inventory.json)的产品签收仍为 **0/65**。`--require-complete` 退出 1，保持禁止发布。没有推送或部署。
- 主脚本未压缩分别为 888905 和 961165 字节，构建工具仍有大包提示。新版本的性能预算、长时间资源回收、真实节点与执行器、签名镜像及正式升级和恢复均待实测。
- 实际恢复演练要求两个独立、位于仓库外的受信 Zeus 目录。各含对应 `pnpm-lock.yaml`、`zeus-bundle.json`、`platform-console/` 和完整产品所需的 `ops-web/`。向 `zeus-local.py --rollback` 传入 `--previous-dir`、`--current-dir`、`--previous-sha256`、`--current-sha256`。两个摘要分别来自已核验清单中的报告哈希，缺失或相同必须拒绝。静态校验不能替代签名、兼容性核对和独立 G4 签收。
