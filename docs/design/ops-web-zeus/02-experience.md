# 02 · 页面迁移、交互状态与请求清单

[设计入口](README.md) · [构建边界](01-architecture.md) · [验收](04-verification.md) · [H1–H5](../../../contracts/ops-web-host-v1.md)

以[运维路由](../../../apps/ops-web/zeus/src/app.tsx)和[工作区](../../../apps/ops-web/zeus/src/shell/shell.tsx)为基线。下述线框仅说明交互，实际完成状态以[迁移清单](migration-inventory.json)为准。

## 1. 路由对照和功能追平

路径前缀为 `/app`。候选未迁完的路由在隔离环境明确标为待迁移，禁止把未完成页跳到另一个后端，禁止在正式环境提前替换入口。

| 路由 | 来源与拟迁移区域 | 完成判据 |
| --- | --- | --- |
| `/login`、`/403`、根路径、`/home` | LoginPage、routing、WorkspaceShell、workspace、business-states → shell | 冷启动、直接链接、刷新、退出、跨账号和跨表面正常。根恢复当前用户合法 lastPath，否则去 home。非法或未授权路径不造成重定向循环。无成员与无应用授权分别处理 |
| `/observability` | Observability → pages/fleet | 保留 `state=all/attention/reporting/stale/unobservable`，无效值按 all，局部筛选不多发请求。总览与行状态共享同一快照和判定时钟 |
| `/observability/nodes/:nodeId` | ObservabilityEntity → pages/node | 资源摘要、实例、历史、审计四区独立，切节点与窗口不会串数据。可回到带筛选的列表，缺权限时不提供越权跳转 |
| `/incidents` | Incidents、incident-claim-queue → pages/incidents | 列表、筛选、待领取、创建、角色与成员判断。工作空间查询失败不显示为“没有工作空间”。用户目录拒绝不阻断普通列表 |
| `/incidents/:incidentId` | IncidentDetail、incident-trust、evidence-viewer、incident-collect、investigation-* → pages/incident | 切换 ID、详情、时间线、证据、所有权、结论、关闭、采集、调查比较和审核。每个写动作单独验证权限、并发及结果未知。交接后失权立即清旧行 |
| `/sources` | Sources、sources-config → pages/sources | 保留原有深链和导航隐藏语义。来源、可信状态、授权和配置引用预览可用，禁止新增提交写入、把预览当配置生效或扩大平台查询 |
| `/investigations`、`/investigations/:incidentId` | InvestigationsPage | 必测独立调查入口、切换事件、运行比较、引用、审核、取消和预算限制 |
| `/resources`、`/reports` | SurfaceNotYetPage | 保留原有未交付提示、路由和权限 |
| `/ext/*` | ExtensionsProvider、ExtensionRoute → extensions | 只接纳符合 H5 的工作空间贡献。授权、版本、失败信息与卸载可测，v1 管理贡献不改归属 |
| `/*` 及未匹配路径 | NotFoundPage | 验证 /app 下业务 404、资源 404 和控制台独立路径。不存在的脚本不能得到 HTML 200 |
| `/observability/clusters`、`/observability/clusters/:clusterId` | Clusters、clusters/model | 必测列表和详情。保留授权范围、失联、未知、过期、历史与新样本恢复的区别 |

**导航与操作。** 首屏先应用 `opsweave-locale` 和 `opsweave-theme`、设置 html lang 及 data-theme，保持无偏好默认 zh-CN 和原主题规则。单一登录提交只触发一次最终导航，登录中不由通用守卫抢跳。保持当前 sidebar 顺序、移动端抽屉、标题、面包屑、当前路由高亮和主内容焦点。刷新不抢焦点，跨页定位主标题，Esc 关闭对话框后返回触发点。深链进控制台先检查服务端表面声明，再整页导航。禁用二级 Router 截获 `/admin`。

## 2. 第一条真实链路

```text
宽屏 · /app/observability
  导航   观测 / 运行节点                         [刷新]
         最后一次观测时间             覆盖内容 / 缺失内容
         需要关注     正在上报      样本过期     不可观测
         当前筛选 [清除]                      已显示 / 总数
         节点 | 状态及原因 | CPU | 内存 | 文件系统 | 最近心跳
                  ↓ Enter 或主链接

宽屏 · /app/observability/nodes/:nodeId
  返回列表   节点名称 · 生命周期描述             [刷新]
             上报时间 / 观测时间 / 当前可读性
             资源与副本概览                [1h] [6h] [24h]
             趋势与缺口说明 · 单位 · 数据范围及截断提示
             实例与可访问操作            审计事件与拒绝原因

390 · 同一路由
  [菜单] 标题 [刷新] → 状态 / 时间 → 摘要 → 窗口及趋势
  → 实例卡片 → 事件列表。筛选与时间窗口只在各自区域内滚动
```

1024 收起常驻侧栏，缩减辅助列，保留身份、状态、最后时间和主操作。不要将密集数据全改成大卡片。趋势缺测必须断线并提供文字摘要。指针悬浮不能成为唯一读值方式。加载、空、失败、失联分别占用相同区域，避免周期更新改变行高和焦点位置。

下表省略 `/api/v1`。`O` 代表 `/apps/opsweave.ops/observability`。所有路径段编码，query 用 URLSearchParams 构造，不接受用户提供的任意站点。默认时间上限、单飞和取消见 H3。

| 数据 | 现有读取入口 | 生命周期与状态 |
| --- | --- | --- |
| Fleet | `GET O/fleet` | 页面可见时初读并每 5s 刷新。保留 covers、doesNotCover、staleAfterSeconds，空列表不能形成 0/0 可用率 |
| 节点 | `GET O/nodes/{nodeId}` | 初读并每 10s 刷新。主对象拒绝或不存在，立即清除下属三个区域并停止相关计时。失联显示 UNKNOWN/不可达，不推断实例已停 |
| 实例 | `GET O/nodes/{nodeId}/instances` | 同节点独立 10s。列表与期望运行数口径对齐 #321，不把库存计数当作新鲜观测。失败不改写节点事实 |
| 历史 | `GET O/nodes/{nodeId}/history` | 不定时轮询。进入、切窗或显式刷新时读取。绑定 from、to、resolution、limit=500。1h 和 6h 用 raw，24h 用 hour。复用 resolutionFor、maxGapFor、buildSeries。代次变化断线，空值不补零，到达上限显示可能截断 |
| 审计 | `GET /audit?subjectType=node&subjectId=…&limit=40` | 进入及手动刷新，独立授权，拒绝仅影响审计区域。保留原始时间和重复事件折叠。不得读全平台审计后再在前端过滤 |

**先决条件。** 时间窗和 generation/observedAt 行为以 #321 集成结果为准。`sampledAt` 表示采样或小时桶起点，`observedAt` 按已确认的观测时间解释，客户端接收时间仅用于连接提示。时钟偏移显示诊断。不能把缺字段改成当前时间，也不能将平台 `/nodes` 查询作为降级。

## 3. 业务接口与写入边界

| 链路 | 当前路径或能力 | 迁移方法和阻断项 |
| --- | --- | --- |
| 身份与工作空间 | `/auth/login`、`/auth/me`、`/auth/logout`、`/business-workspaces`、`/version` | 按 H2，读取 app grant 与成员两个维度。版本读取失败单独提示，不伪造版本。角色不等价于应用许可 |
| 事件基础操作 | `/incidents`、`/incidents/claimable`、`/incidents/{id}` 及 claim、release、evidence、verdict、close | 现有页面走旧路径。Kernel 另有一部分 `/apps/opsweave.ops/incidents` 对应路由。先锁原调用、原错误和原权限行为，禁止在框架 PR 内批量换前缀。若需统一应用授权，先独立评审并验证后端，再让 A/B 同时使用同一策略 |
| 事件附属操作 | `/users`、timeline、owner、证据 content、investigations、cancel、review | 不能推定都有应用前缀等价路由。列出每个方法、权限、可见性、读回锚点。403/404 不探测另一条别名。对只允许管理员的目录请求保留原拒绝降级，不在前端自行扩大目录访问 |
| 采集与信任 | `incident-collect.ts` 中 Gateway 的 sources、hosts、items、collect、attestation，随后 append evidence | 每步校验当前事件与范围，前一步失败禁止进入下一步。采集成功但追加失败时保留已完成阶段和可核实结果，禁止整链重跑。正文只用文本节点展示，保留摘要、字节数、内容类型与不可读提示 |
| 调查 | `investigation-model.ts`、调查面板和比较视图 | 保持 start、cancel、review、引用、运行比较原有能力与预算。无自动新建、AI 重试或提升 token、步骤、工具调用、超时上限。拒绝与未完成分开显示 |
| 来源 | `/plugins`、`/capabilities`、`/capability-grants`、`/publishers`、`/extensions` | 沿用现有读取和 30s 周期，合并同轮相同请求。主列表拒绝清页，辅助拒绝仅显示相应区域不可见，不能解释为未配置。凭据只允许通过既有校验的脱敏引用，预览表单禁提交 |
| 扩展 | `/extensions`、获准资产、`/gateway/{pluginId}/…` | 贡献元数据与脚本执行分开。未获权时零脚本请求。按 H5 切换、销毁与恢复 |

[现有路由](../../../apps/kernel/src/routes.rs) 并未把所有事件旧路径纳入应用中间件。**发布前 Codex 须给出逐路径授权对照**。至少直接验证无应用授权、无成员、只读、可操作、撤权五种情况，区分“原路径本就允许”和“新版本放宽”。不能把客户端过滤宣称为服务端修复。若产品要求应用撤权必须同时封闭旧路径，先独立完成服务端契约与迁移，未完成时对应推广受阻。

## 4. 交互状态矩阵

标识沿用已有 data-testid，新增标识须在两语言下稳定。测试要断言请求、状态转移与最终数据，不能只查元素存在。

| 输入 | 当下可见与操作 | 恢复及验收 |
| --- | --- | --- |
| 首读、无登录、拒绝 | 骨架、登录、403 分支互斥，无保护内容闪现 | 登录后只跳一次，浏览器返回不绕过守卫 |
| 有权空集合、筛选空、NO_DATA | 分别显示业务空态、清除筛选、等待采样 | 清筛选不产生后台新请求，首个样本到达可恢复 |
| 有值、缺字段、PARTIAL | 有值按 Intl 展示，缺字段有语义标记，部分覆盖显示分母与原因 | 数据补齐才恢复完整状态。未知状态不显示绿色 |
| 失联、STALE、快照时间异常 | 当前读值不可用，最后一次事实带时间和历史标签。停止与失联分开 | 新鲜且匹配代次的真实快照才恢复 |
| 超时、离线、429、5xx | 首次明确失败，后续仅保留同键历史并标陈旧。手动刷新与在途合并 | 恢复后清失败提示，无重试风暴 |
| 切节点、切窗、隐藏、退出、换人 | 清除不匹配的值、图表、复制来源和交互，忽略迟到响应 | 返回先重验，旧 401 不能踢掉新用户 |
| 事件只读、冲突、结果不明 | 操作不可用原因，409 读回，超时提示核实，禁重复提交 | 新 revision 经人工确认才允许新动作。失权后不再展示原详情 |
| 插件或异步模块加载失败 | 仅失败区提示，释放焦点，显示可安全重载入口 | 新文档重新核权。加载失败不得令其他业务页失效 |
| 键盘、触屏、语言或主题切换 | 可见焦点、单一主要动作、无颜色独占含义、长 ID 可读 | 切语言、刷新和控制台切换保留选择，无新业务写入 |

集群扩展按 [开发顺序](03-delivery.md#cluster) 保留 #320 的独立状态矩阵。它与节点页共用展示模式，不能合并数据含义或请求范围。
