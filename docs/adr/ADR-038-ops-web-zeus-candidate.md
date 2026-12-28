# ADR-038 · 在 Ops Web 内隔离 Zeus Native 候选构建

**Accepted · 2026-12-17 · OPS-WEB-ZEUS · 负责人 Codex**

沿用候选分支 adf1fa98 已记录的决策。2026-12-26 起适用范围由 [ADR-050](ADR-050-ui-zeus.md) 扩展。切换与发布另行验收。

依据 [ADR-022](ADR-022-platform-core-and-applications.md)、[U-06](../standards/06-ui-ux.md)、[R-11](../standards/11-refactor-retirement-and-cleanup.md)。[设计入口](../design/ops-web-zeus/README.md)

## 背景

现有 Ops 与控制台分别构建。前者的 TSX 由 React JSX 和 Vite 7 处理，后者还使用 React Flow。Zeus Native 要求编译 TSX 并跟踪信号。考察的 Zeus Vite 插件 0.0.6 声明 Vite ^8.2.1。把两个插件套在一个 TSX 根上，可能出现编译通过但运行时使用错误 JSX 或清理机制的故障。Zeus UI 的 React 模板仍引入运行时包，也触及当前 copy-in 约束。

## 决定

1. 仅 `apps/ops-web/zeus` 作为同一应用的候选编译目录。独立私有 workspace 项只隔离工具链与 JSX 类型。没有第三个业务应用、独立后台、额外对外路径或新的共享包。控制台不依赖候选。两套 Ops 实现仅共享无框架模型、现有两个包的显式子路径和同一套样式令牌。
2. 优先迁移 Zeus Native + Router，用 Zeus UI 的受审 Web Components 构建新页面。监听、清理、语言与错误处理按 [内部契约](../../contracts/ops-web-host-v1.md) 验收。只引入已配对的发布包，禁止引用兄弟仓库源码、演示 API、跨应用 import 或浮动版本。
3. **先修订规则后加依赖**。如获批准，Z02 同步修订 AGENTS 和 U-06，明确仅上述受控目标可使用 Zeus 编译器及已列名的 Zeus UI 包，React 栈不引入第二套 UI 包，控制台和插件不获通用豁免。维持 TS、Tailwind、令牌、国际化、无障碍、双应用及截图门槛。逐包变更附锁、依赖树、许可证与体积。未经批准继续沿用现行规则。
4. 建议双构建截止 **2027-03-31T00:00:00Z**。到期前选择完成切换并退役 React 页面入口，或保留 React 并撤销候选、例外和活引用。未达标冻结推广，需延期时另记 ADR，不能把到期实现成线上时间开关。存量扩展的限期兼容见 [040](ADR-040-ops-extension-compatibility.md)。

## 备选与代价

| 方案 | 可取之处 | 淘汰或保留条件 |
| --- | --- | --- |
| 保持 React，继续现有组件 | 改动和风险最低 | 作为试点失败后的默认交付选择，无法验证 Native 的状态和销毁路径 |
| React 页面内逐块嵌 Zeus UI | 适合只验证外观或个别控件 | 保留两套生命周期，无法回答整条观测链路是否可迁 |
| 两应用同步改写或直接使用 Admin 示例 | 统一外观快 | 把流程画布和示例身份体系也带入范围，无法独立回退 |
| 单应用独立候选 | 原路由和后端可做同条件对照 | 多维护一条 CI 构建，需限制时间与工作量 |

## 证伪与恢复

用故意编译失败的 Ops 入口验证控制台独立构建，反向也要通过。并验证生产 Ops 页面没有意外加载 React。工具链不能冻结、性能或真实权限回归未过，止于 G1。旧制品继续服务。通过评审也不等于允许切换，切换另见 [041](ADR-041-ops-web-cutover.md)。
