# Zeus 候选逐项复核

> 本表保留 2026-12-26 的实现和测试索引。后续节点、作业、插件与书签联调见[首版验收记录](zeus-initial.md)和[逐项结果](../design/ops-web-zeus/initial-acceptance.json)。原有缺口按当时的运行条件记录，产品审批单独保留。

2026-12-26 · Codex · [实施路线](../roadmap/opsweave-ui-zeus.md) · [机器清单](../design/ops-web-zeus/migration-inventory.json) · [状态与截图](zeus-migration-review.md)

本表把实现、已覆盖场景与尚缺证据分开。每行分别链接对应实现说明和测试入口。状态表示当前证据来源，不给整页签收。全部 65 项仍待产品验收。既有书签单列，不将目标页成功折算为旧地址在完整镜像上通过。

“会话”使用本地 Kernel、临时账号及数据库。“模拟”使用 Chromium 与可控响应。“混合”同时具备真实读取或操作和模拟边界用例。“分段”分别验证脚本、宿主和发布者信任，没有真实激活。三机试点、生产服务、模型和正式镜像均不在本轮。

通用要求包括保留应用和对象授权、拒绝时清理对应数据、离页停止读取与订阅、写入结果未知时先回查。失联和无数据保持原语义。外层兜底分别按两个应用记录。独立产品验收须按 [ADR-050](../adr/ADR-050-ui-zeus.md) 和[放行手册](../design/ops-web-zeus/05-rollout.md) 另行记录。

## 运维端 · 17 项

| 路径 | 来源 | 复核范围 | 尚缺或保留的边界 | 依据 |
| --- | --- | --- | --- | --- |
| `/app/login` | 会话 | 表单、拒绝与登录后返回目标 | 签收镜像重放登录与异常会话 | [说明](zeus-ops-shell.md) · [测试](../../tests/ui/ops-zeus-session.spec.ts) |
| `/app/403` | 会话 | 应用未获准时不发运维读取，重试授权 | 现场角色变更 | [说明](zeus-ops-shell.md) · [测试](../../tests/ui/ops-zeus-session.spec.ts) |
| `/app` | 会话 | 身份校验后选默认页或安全的上次路径 | 跨版本路径记忆全组合 | [说明](zeus-ops-shell.md) · [测试](../../tests/acceptance/zeus-console.mjs) |
| `/app/home` | 混合 | 真实登录回跳、折叠菜单和跨面导航，扩展目录冲突与撤回 | 完整镜像双端导航，工作区真实扩展 | [说明](zeus-ops-shell.md) · [测试](../../tests/acceptance/zeus-console.mjs) · [目录](../../tests/ui/ops-zeus-extensions.spec.ts) |
| `/app/observability` | 混合 | 空态、筛选、刷新、可见性、失联、撤权与深链恢复 | 稳定的首屏提交时延及真实采集 | [说明](zeus-migration-review.md) · [测试](../../tests/ui/ops-zeus-fixtures.spec.ts) |
| `/app/observability/nodes/:nodeId` | 混合 | 节点、历史、审计、切窗和迟到响应 | 冷启动波动与真实节点恢复 | [说明](zeus-migration-review.md) · [测试](../../tests/ui/ops-zeus-fixtures.spec.ts) |
| `/app/observability/clusters/:clusterId?` | 混合 | 真实会话与权限、切空间、列表详情、拒绝、恢复和迟到返回 | 真实采集与独立三机试点仍未验收 | [说明](zeus-clusters.md) · [会话](../../tests/acceptance/cluster-observation-session.py) · [测试](../../tests/ui/cluster-observation.spec.ts) |
| `/app/resources` | 会话 | 原有未交付提示及返回，未添加资源功能 | 仅验入口与提示 | [说明](zeus-ops-shell.md) · [测试](../../tests/acceptance/zeus-console.mjs) |
| `/app/reports` | 会话 | 原有未交付提示及刷新，未添加报表功能 | 仅验入口与提示 | [说明](zeus-ops-shell.md) · [测试](../../tests/acceptance/zeus-console.mjs) |
| `/app/incidents` | 混合 | 临时队列认领、释放、创建、交接后移出列表和成员范围 | 实际来源和多人同时争抢 | [说明](zeus-incidents.md) · [测试](../../tests/ui/ops-zeus-incidents.spec.ts) |
| `/app/incidents/:incidentId` | 混合 | 追加证据、人工判定、关闭、审计、范围清除及恢复、[操作员交接与旧版本拒绝](zeus-incidents-live.md) | 真实采集、超时写入和非管理员间交接 | [说明](zeus-incidents.md) · [测试](../../tests/ui/ops-zeus-incidents.spec.ts) |
| `/app/investigations` | 混合 | 选事件和打开分析，来源为内置测试适配器 | 签名适配器和受控故障恢复 | [说明](zeus-investigations.md) · [测试](../../tests/ui/ops-zeus-incidents.spec.ts) |
| `/app/investigations/:incidentId` | 混合 | 引用、审核、成员撤销后重试与重载 | 实体、模型和运行中取消 | [说明](zeus-investigations.md) · [测试](../../tests/ui/ops-zeus-incidents.spec.ts) |
| `/app/sources` | 混合 | 真实会话入口、合成配置与权限、凭据拒绝及故障 | 真实来源连接及授权变更 | [说明](zeus-sources.md) · [测试](../../tests/ui/sources-audit.spec.ts) |
| `/app/ext/*` | 模拟 | 按准入选贡献、旧版分块 404 与主动重试、挂载撤销和迟到拒绝 | 真实签名激活、升级及回退 | [说明](zeus-extension-host.md) · [测试](../../tests/ui/ops-zeus-extensions.spec.ts) |
| `/app/*` | 模拟 | 未知业务书签返回观测，无写入 | 已签收静态包深链 | [说明](zeus-ops-shell.md) · [测试](../../tests/ui/ops-zeus-fixtures.spec.ts) |
| `*` | 模拟 | 错配文档不接管其他应用路径 | 实际静态服务隔离 | [说明](zeus-extension-host.md) · [测试](../../tests/ui/ops-zeus-fixtures.spec.ts) |

## 控制台 · 26 项

| 路径 | 来源 | 复核范围 | 尚缺或保留的边界 | 依据 |
| --- | --- | --- | --- | --- |
| `/` | 模拟 | 平台根入口与整页定向 | 发行镜像根路径 | [说明](zeus-console.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/admin` | 模拟 | 索引路由与权限守卫 | 发行镜像索引 | [说明](zeus-console.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/admin/login` | 会话 | 管理员和查看者登录、旧会话失效 | 完整和精简镜像复测 | [说明](zeus-console.md) · [测试](../../tests/acceptance/zeus-console.mjs) |
| `/admin/403` | 会话 | 拒绝说明和键盘重试，不发业务读 | 现场恢复原授权 | [说明](zeus-console.md) · [测试](../../tests/acceptance/zeus-console.mjs) |
| `/admin/overview` | 会话 | 概览、诊断及首个操作，未上报节点和空态 | 真实节点信号变化 | [说明](zeus-console.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/admin/activity` | 会话 | 活动、筛选、空结果、清除、身份退出 | 高负载审计及真实持续流量 | [说明](zeus-activity.md) · [测试](../../tests/acceptance/zeus-console.mjs) |
| `/admin/access` | 混合 | 用户创建、停用恢复、会话作废与中断回查 | 真实信任调整及多主体并发 | [说明](zeus-access.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/admin/plugins` | 混合 | 真实列表读取。其他模拟场景含列表、筛选、键盘切页与拒绝 | 受信激活制品列表 | [书签](../../tests/acceptance/zeus-bookmarks.mjs) · [说明](zeus-plugins.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/admin/plugins/install` | 混合 | 安装界面拒绝、签名暂存、[审阅和重传去重](zeus-signed-plugins.md) | 通过页面完整安装及升级失败恢复 | [说明](zeus-install.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/admin/plugins/:id` | 混合 | 缺失插件 404。其他模拟场景含版本、设置、标签切换及写入未确认 | 运行实例生命周期及兼容回退 | [书签](../../tests/acceptance/zeus-bookmarks.mjs) · [说明](zeus-plugins.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/admin/nodes` | 混合 | 空节点列表。其他模拟场景含节点名单、接入表单和权限差异 | 真实节点注册与撤销 | [书签](../../tests/acceptance/zeus-bookmarks.mjs) · [说明](zeus-nodes.md) · [测试](../../tests/ui/console-zeus-nodes.spec.ts) |
| `/admin/nodes/:id` | 混合 | 缺失节点 404。其他模拟场景含节点状态、详情、确认与失败 | 真实失联和恢复 | [书签](../../tests/acceptance/zeus-bookmarks.mjs) · [说明](zeus-nodes.md) · [测试](../../tests/ui/console-zeus-nodes.spec.ts) |
| `/admin/governance` | 混合 | 无成员空间。其他模拟场景含成员空间、部分失败、目录入口判定 | 真实目录服务和权限切换 | [书签](../../tests/acceptance/zeus-bookmarks.mjs) · [说明](zeus-governance.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/admin/instances/:id/logs` | 混合 | 缺失实例 404。其他模拟场景含鉴权流、缺口提示、游标恢复、离页清理 | 真实实例重启与续读 | [书签](../../tests/acceptance/zeus-bookmarks.mjs) · [说明](zeus-governance.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/admin/settings` | 混合 | 运行策略读取。其他模拟场景含设置项、跳转及能力边界 | 实际环境差异 | [书签](../../tests/acceptance/zeus-bookmarks.mjs) · [说明](zeus-settings.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/admin/settings/diagnostics` | 混合 | 丢失回执、旧数据提示与手动恢复。其他模拟场景含诊断结果和不可用提示 | 真实依赖中断与恢复 | [书签](../../tests/acceptance/zeus-bookmarks.mjs) · [说明](zeus-settings.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/admin/ops-center` | 混合 | 概览失联标为 STALE、重新读取并保留节点空态。其他模拟场景含复用健康判定、导航和部分失败 | 实际跨面联动 | [书签](../../tests/acceptance/zeus-bookmarks.mjs) · [说明](zeus-ops-center.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/admin/pipelines` | 混合 | 流程列表及真实创建 | 跨账号草稿权限复测 | [说明](zeus-pipelines.md) · [测试](../../tests/ui/console-zeus-studio.spec.ts) |
| `/admin/pipelines/:pipelineId` | 混合 | 修订、发布读回和编辑入口 | 真实目录与历史升级 | [说明](zeus-pipelines.md) · [测试](../../tests/ui/console-zeus-studio.spec.ts) |
| `/admin/pipelines/:pipelineId/editor` | 混合 | 连线、执行顺序、撤销、键盘、[同账号双页签真实 409](zeus-studio-live.md)、离开保护、错误定位、保存、校验及发布 | 真实双人争用和作业执行 | [说明](zeus-studio.md) · [测试](../../tests/ui/console-zeus-studio.spec.ts) |
| `/admin/pipelines/:pipelineId/run` | 混合 | [实际提交、丢失回包及最近记录](zeus-studio-live.md) | 执行器和运行中断 | [说明](zeus-pipelines.md) · [测试](../../tests/ui/console-zeus-studio.spec.ts) |
| `/admin/jobs` | 混合 | [实际排队取消后的列表、筛选和重开](zeus-studio-live.md) | 真实执行器记录 | [说明](zeus-jobs.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/admin/jobs/:jobId` | 混合 | [排队取消、键盘确认、丢失回包后读回](zeus-studio-live.md) | 执行中取消、失败和恢复 | [说明](zeus-jobs.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/admin/ext/*` | 混合 | 未激活时拒绝。其他模拟场景含受权路由、脚本拒绝、旧版兼容与清理 | 真实激活和撤权后的旧版处理 | [书签](../../tests/acceptance/zeus-bookmarks.mjs) · [说明](zeus-extension-host.md) · [测试](../../tests/ui/console-zeus-plugins.spec.ts) |
| `/admin/*` | 模拟 | 业务兜底与安全返回 | 签收制品未知书签 | [说明](zeus-console.md) · [测试](../../tests/acceptance/zeus-console.mjs) |
| `*` | 模拟 | 不接管任意外部地址 | 实际静态路由隔离 | [说明](zeus-console.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |

## 旧深链 · 19 项

全部 19 项已补[本机会话与刷新](zeus-console.md)及[导航核对](../../tests/acceptance/zeus-bookmarks.mjs)，覆盖匿名回跳、参数白名单、管理员登录后重访及刷新。空业务库下的对象拒绝与原有完整内容模拟分别计证。

| 路径 | 来源 | 复核范围 | 尚缺或保留的边界 | 依据 |
| --- | --- | --- | --- | --- |
| `/pipelines` | 混合 | 迁移到 `/admin/pipelines`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-pipelines.md) · [测试](../../tests/ui/console-zeus-studio.spec.ts) |
| `/pipelines/:pipelineId` | 混合 | 迁移到 `/admin/pipelines/:pipelineId`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-pipelines.md) · [测试](../../tests/ui/console-zeus-studio.spec.ts) |
| `/pipelines/:pipelineId/editor` | 混合 | 迁移到 `/admin/pipelines/:pipelineId/editor`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-studio.md) · [测试](../../tests/ui/console-zeus-studio.spec.ts) |
| `/pipelines/:pipelineId/run` | 混合 | 迁移到 `/admin/pipelines/:pipelineId/run`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-pipelines.md) · [测试](../../tests/ui/console-zeus-studio.spec.ts) |
| `/ext/*` | 混合 | 迁移到 `/admin/ext/*`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-extension-host.md) · [测试](../../tests/ui/console-zeus-plugins.spec.ts) |
| `/plugins` | 混合 | 迁移到 `/admin/plugins`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-plugins.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/plugins/install` | 混合 | 迁移到 `/admin/plugins/install`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-install.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/plugins/:id` | 混合 | 迁移到 `/admin/plugins/:id`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-plugins.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/governance` | 混合 | 迁移到 `/admin/governance`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-governance.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/instances/:id/logs` | 混合 | 迁移到 `/admin/instances/:id/logs`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-governance.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/settings` | 混合 | 迁移到 `/admin/settings`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-settings.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/settings/diagnostics` | 混合 | 迁移到 `/admin/settings/diagnostics`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-settings.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/ops-center` | 混合 | 迁移到 `/admin/ops-center`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-ops-center.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/access` | 混合 | 迁移到 `/admin/access`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-access.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/jobs` | 混合 | 迁移到 `/admin/jobs`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-jobs.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/jobs/:jobId` | 混合 | 迁移到 `/admin/jobs/:jobId`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-jobs.md) · [测试](../../tests/ui/console-zeus-management.spec.ts) |
| `/nodes` | 混合 | 迁移到 `/admin/nodes`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-nodes.md) · [测试](../../tests/ui/console-zeus-nodes.spec.ts) |
| `/nodes/:id` | 混合 | 迁移到 `/admin/nodes/:id`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-nodes.md) · [测试](../../tests/ui/console-zeus-nodes.spec.ts) |
| `/activity` | 混合 | 迁移到 `/admin/activity`，沿用目标页守卫 | 签收镜像原书签及参数恢复 | [说明](zeus-activity.md) · [测试](../../tests/acceptance/zeus-console.mjs) |

## 自有插件 · 3 项

| 路径 | 来源 | 复核范围 | 尚缺或保留的边界 | 依据 |
| --- | --- | --- | --- | --- |
| `/ext/trusted-team/data-catalog` | 分段 | 原生候选独立编译、模拟宿主、真实签名暂存及撤销 | 可信后端激活、失败升级、卸载重装 | [说明](zeus-data-catalog.md) · [测试](../../tests/ui/console-zeus-plugins.spec.ts) |
| `/ext/trusted-team/data-integration` | 分段 | 原生候选独立编译、模拟宿主、真实签名暂存及撤销 | 可信后端激活、失败升级、卸载重装 | [说明](zeus-data-integration.md) · [测试](../../tests/ui/console-zeus-plugins.spec.ts) |
| `/ext/trusted-team/hello` | 分段 | 原生候选独立编译、模拟宿主、真实签名暂存及撤销 | 可信后端激活、失败升级、卸载重装 | [说明](zeus-hello.md) · [测试](../../tests/ui/console-zeus-plugins.spec.ts) |
