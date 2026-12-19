# OpsWeave 项目协作总规约（平台无关）

本规约适用于人类研发者与任何代码生成/执行助手，不依赖某一编辑器、Agent 产品或云厂商。严格程度：**MUST** 不可违反；**SHOULD** 默认遵循，例外须 ADR；**MAY** 可选。所有实现必须遵循 `docs/standards/` 及 `docs/` 的架构基线。

## 工作步骤（MUST）
1. 读取相关设计文档/ADR，先列出受影响的契约、模块、权限与迁移。
2. 对每项任务写清输入/输出、状态、错误、所有者与验收条件；若需求未定，最小化、明确标注假设。
3. 涉及跨模块 API、数据库、权限、运行时、制品格式、部署语义时必须先更新契约和 ADR，再编码。
4. 测试必须覆盖成功、拒绝、超时、失联、升级失败、恢复、权限变更；报告真实运行过的命令与结果。
5. 若 UI 有变化，必须提交交互状态矩阵和真实浏览器截图，手工审查 1440/1024/390 宽度与明暗主题。
6. 完成后更新实现状态、风险清单、迁移说明和变更摘要；不得伪造通过率、生产就绪声明。
7. **每次 PR 合入后必须清理分支与 worktree**（MUST）：删除**所有已合入**的本地与远端分支，不止当次那一条；移除已合入的 worktree 并 `git worktree prune`。判定"已合入"**不得**用 `git rev-list --count` 或 `git log --grep`——本仓库只允许 squash 合入，分支永远显示 `ahead=0` 而树仍不同。正确做法：取该分支相对 `git merge-base origin/main <branch>` 的每个改动文件，比对 `git rev-parse <branch>:<file>` 与 `git rev-parse origin/main:<file>`，全部一致才可删；并确认对应 PR 为 `MERGED` 而非 `CLOSED`。详见 `docs/standards/08-docs-and-workflow.md`。

## 研发工作区安全（MUST，2026-11-29 事故后新增）

事故背景见 `docs/engineering/workspace-safety.md`。两条真实事故：`rm -rf artifacts`
删除了 450 个 tracked 文件（其中 385 张 UI 基线截图，被 `docs/ui/visual-review.md`
按路径引用），`git add -A` 将删除一并提交；`git stash pop` 应用了属于
`feat/g14-app-authz` 的他人 stash。共同原因：命令的爆炸半径从未与任务的实际所有权
比对过。

- **任务开始时记录**：taskId、repository、baseSha、branch、worktreePath、
  initialGitStatus、ownedTemporaryDirectories、intendedChangeScope。写入 PR 描述，
  不新建任务管理平台。
- **默认使用独立 worktree**，不与其他任务共享 Index。
- **发现非本任务的未提交修改**：停止对该工作区写入，保留原状，改在独立 worktree
  继续。**不得** `git stash`、`git reset`、`git checkout --` 未知修改。
- **stash 属于别的分支时（标签不是本任务分支）不得 pop/apply/drop。**
- **临时目录用 `mktemp -d`**，不得默认写入受版本控制的树；尤其不得把 `artifacts/`
  当作构建产物——它是证据库。
- **删除前必须过** `scripts/ci/workspace-safety.sh check-remove <path> --owned <dir>`。
  它拒绝：空路径或根路径、仓库根、经符号链接逃逸、**包含 tracked 文件**、无 `--owned`
  覆盖。tracked 检查先于所有权检查——有意的证据删除必须走受审查的 commit，不能用
  `--owned` 洗白。
- **显式暂存本任务的文件**；`git add -A` 是把事故 1 从「目录不见了」升级成
  「一个 commit 删了 450 个文件」的那一步。
- **commit 前读** `node tests/ci/check-change-scope.mjs --staged`：大规模删除、
  `artifacts/` 变更、新增二进制、超出 scope 的路径。它**不判决**变更对错——合法的 UI
  基线更新也会触发——它要求有人读这份清单。
- **clean working tree 不证明 commit 正确**。事故 1 之后树是干净的。
- **不得将「检测到 N 个问题」写成「已修复 N 个问题」。**

## 仓库隐私与外部资料（MUST）

- 遵循 [P-12](docs/standards/12-repository-privacy.md)。不得提交雇主或客户的非公开代码、数据、标识、内部地址、私有依赖、个人账户或绝对家目录。来源和使用权必须可核实。
- 工作区原始路径只留本地，PR 和文档使用仓库标识、相对路径和占位符。预览地址和凭据必须显式注入，禁止回退到演示账号。提交前逐张检查截图、日志和诊断附件。
- 显式暂存后执行 `node tests/ci/check-repository-privacy.mjs`。在受信任环境可通过 `OPSWEAVE_PRIVATE_TERMS` 注入本地词表。禁止把实际词条写入项目。检查失败须处理后重跑。

## 前端与国际化（MUST）
- 前端统一 **Vite + React + TypeScript + Tailwind CSS + shadcn/ui**；组件以开源 `shadcn-admin` 模板的既有实现为参考，按 shadcn 的 copy-in 模式进仓库（**G14.2 起为共享包 `packages/ui/src/`**，平台控制台与运维应用共同引用），不引运行时组件包；禁止并列引入 MUI/AntD/Chakra 等第二套 UI 框架。
- **G14.2 起前端分为两个独立应用**：`apps/platform-console`（平台管理）与 `apps/ops-web`（运维业务），各自独立构建产物与路由，**互不 import**；共享层只能是 `packages/ui`、`packages/platform-client`。新增业务应用不得修改 Platform Console 的静态路由，也不得复制 Kernel。
- 所有用户可见文案 **必须**走 i18n 消息目录（默认 `en` + `zh-CN`），禁止硬编码；缺键与未使用键必须可被校验发现；时间/数字/货币用 `Intl` 格式化。
- E2E 选择器 **禁止**依赖本地化后的可见文案（用 role、稳定的 accessible name 或 `data-testid`），否则切换语言即碎。
- 后端返回给用户看的错误必须带稳定错误码，前端按码取本地化文案；不得直接把服务端英文句子渲染给用户。

## 绝对禁止（MUST NOT）
- 将业务插件功能写入 Kernel；未经 ADR 添加新的不可卸载能力。
- 从 Web 直接连接 Node Runtime、插件容器端口或数据库；绕过 Gateway 的 RBAC 和资源范围。
- 将业务插件作为任意 Rust dylib 加载进 Kernel，或允许插件获得宿主 Docker Socket、root Shell、任意宿主文件访问。
- 用心跳离线推断实例已停止；把 `UNKNOWN`、`PARTIAL`、`NO_DATA` 伪装成健康状态。
- 在禁用、卸载、回滚时隐式删除业务数据；假定任意 Schema 迁移可自动回滚。
- 在生产/测试失败后静默回退 Mock；用组件存在/页面显示代替实际 E2E。
- 为满足演示而给公共接口暴露 dev token、宽泛 CORS、明文密钥、未鉴权 SSE。
- 让用户、插件或模型自报的 tenant/subject/permissions 代替可信身份。
- 给前端远程模块共享原始认证令牌、密钥；依赖 Prompt/CSS 隐藏来实现权限控制。
- 引入 Kafka、Service Mesh、Wasm、任意动态插件商店、通用 DAG 等无对应交付 Gate 的基础设施。

## 文档约束
- 源协议只在 `contracts/`；Generated code 不得手改；兼容性改变必须有升级和回滚/拒绝策略。
- 版本号按 `plan/` 管理；**实现状态、测试状态、产品状态独立记录**。
- 所有时间戳 UTC ISO 8601；跨语言事件 `occurred_at` / `observed_at` 不得混淆；Opaque cursor 不得反推出宿主路径。
- 任何 AI、采集、网络、存储成本要有预算、上限和失败语义。
- 所有依赖与容器制品通过锁文件/摘要/可重复构建管理，升级单独审查。

## 2026-12-17 Ops Web Zeus 候选限定例外（与 ADR-038 同期限）

- 仅 `apps/ops-web/zeus`（私有包 `@opsweave/ops-web-zeus`）这一个受控候选工具链目录可使用 Zeus 编译器与已列名的 Zeus UI 包（`@zeus-js/zeus`、`@zeus-js/router`、`@zeus-js/vite-plugin`、`@zeus-web/button`，逐包变更须附锁、依赖树、许可证与体积）。上节「前端技术栈（MUST）」的 React 统一规则对其余全部目标继续生效：`apps/platform-console`、`apps/ops-web` 的 React 入口与插件不因本例外获得豁免，也不得引入 Zeus 或第二套 UI 运行时包。
- 例外不降低 TypeScript、Tailwind、`--ow-*` 语义令牌、i18n 消息目录、无障碍、双应用独立构建与 1440/1024/390 × Light/Dark 截图门槛；候选仍经根 pnpm 锁文件与现有共享包的显式子路径接入，禁止 `latest`、canary、`link:`、`file:` 或兄弟仓库引用。
- 到期动作：双构建截止 **2027-03-31T00:00:00Z**。到期前完成切换并退役 React 页面入口，或保留 React 并撤销候选构建、本例外及全部活引用；不得把到期实现为线上时间开关，延期须另记 ADR。依据 [ADR-038](docs/adr/ADR-038-ops-web-zeus-candidate.md)。

## 规则索引
- `docs/standards/01-architecture.md`；`02-plugin-runtime.md`；`03-security.md`；`04-distributed.md`；`05-data.md`；`06-ui-ux.md`；`07-testing-release.md`；`08-docs-and-workflow.md`；`11-refactor-retirement-and-cleanup.md`、`12-repository-privacy.md`。
- 任务专用流程位于 `docs/blueprint/skills/*/SKILL.md`，任何团队成员均可手工遵循。

## 2026-10-22 OCI 多语言增补（与原规约同等效力）
- 0.0.1 Plugin Runtime HTTP/JSON v1 不绑定 Java/Go/TypeScript/Rust/Python；官方 SDK 是可选便利包。修改协议先升级 `contracts/`、用 Java/Go/TS 同一黑盒测试验证。
- 生产后端 OCI 镜像通过 Digest 固定、签名验证、独立镜像仓库分发；开发本机进程/HMR 只能是 DEV_ONLY。
- 发布包 Backend Image、Web 静态资产索引、Registry ZIP Bundle 属于不同受信内容；禁止自引用 ZIP 哈希或误用 Tag。
- Rootless Docker Node Adapter 是 0.0.1 参考实现，不能被业务容器获取 socket；cgroup 资源/用户权限与网络隔离必须实测。
- 发布到真实两节点前必须通过 [OCI Release Review](docs/blueprint/skills/oci-release-review/SKILL.md) 和 [Multi-language Conformance](docs/blueprint/skills/multilang-conformance/SKILL.md)。
- 新增平台无关强制 Rules：`docs/standards/09-oci-supply-chain.md` 与 `docs/standards/10-language-agnostic.md`；新增 0.0.1 子任务见 `plan/04-001-oci-multilang-acceptance.md`。
