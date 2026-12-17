# ADR-041 · Ops Web 按完整制品切换并验证回退

**Proposed · 2026-12-17 · OPS-WEB-ZEUS · 维护人 dsh，ds 验收**

依据 [022](ADR-022-platform-core-and-applications.md)、[032](ADR-032-immutable-release-artifact-identity.md)、[038](ADR-038-ops-web-zeus-candidate.md)、[040](ADR-040-ops-extension-compatibility.md) 与 [发布规则](../standards/07-testing-release.md)。

## 背景

[Kernel 的静态服务](../../apps/kernel/src/static_site.rs) 按 `/app` 前缀将深链交给同一个入口。[现有镜像](../../deployments/staging/Dockerfile) 在构建时复制 Ops 目录。两个页面路由器同时处理同一路径会使刷新、返回、旧页签懒加载和权限恢复变得不可预测。随意替换磁盘目录也无法用镜像摘要复现服务内容。

## 决定

- 按页面开发，按整个应用部署。开发和验收时 A、B 用隔离环境或同一测试环境顺序部署，每次一个 `/app`。保留相同 API、授权集、样本与控制台。无新公共前缀、Cookie 分流、查询参数开关或失败自动跳转。
- 正式候选 A 为已验证 React 完整镜像，B 为 Zeus 完整镜像。必须核对二者共用的 Kernel、控制台、插件、配置和 Schema 兼容性，优先锁定相同部分的实际摘要。记录独立构建、锁文件、静态资产与镜像身份。不能以 commit 或标签当作镜像身份。只晋级已验收的 digest。平台精简镜像保持独立、无 Ops。
- 先隔离验证，再小范围完整环境试用，最后扩展到其余环境。同一环境不能让两版实例随机响应同源资源。无法保障一致路由时使用受控维护窗口。可用性要求不允许该窗口且没有隔离能力时停止推广。
- 发生门槛违规，停止推广并按 [手册](../design/ops-web-zeus/05-rollout.md) 恢复 A。写结果未知先核实。旧页面资源缺失可以提示安全刷新，禁止自动重放操作。回退不删除业务数据、安装记录、授权或样本。

## 备选与代价

分路由上线能缩短首个页面投产时间，但需要新的 URL 协调、跨壳身份与版本路由。页面出错时客户端切回旧模块会掩盖验收失败。整包切换需要等页面功能追平，换取一次可观测的版本变化和简单的回退判据。

## 退出条件

切换前必须拿到 A→B→A 实机证据、过时页签和写请求中的回退案例、精简镜像 404 以及完整镜像两套入口独立性证据。任一依赖不兼容时在部署前拒绝，禁止未经验证的数据库降级。验收后按 [R-11](../standards/11-refactor-retirement-and-cleanup.md) 原子退役过渡入口。
