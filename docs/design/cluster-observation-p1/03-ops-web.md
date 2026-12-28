# 03 · 值班视角的观测页面

[交接目录](README.md) / [字段与状态](../../../contracts/cluster-observation-v1.md) / [验收](05-acceptance.md)

本页保留最初的文字线框。React 实现、交互状态矩阵、截图检查与实机限制见[界面复核](../../ui/cluster-observation-review.md)和[试点记录](07-pilot-evidence.md)。

## 用户任务和导航

值班人员选择有权限的工作空间，进入一个集群，定位异常服务，核对最近一次检查与数据缺口，复制当前服务的定位链接交接。当目标不可测时，知道应该联系采集器维护人。页面不提供执行、重启、立即探测或地址编辑。配置由接入管理员走 CLI。

| 位置 | 主任务 | 一个主要动作 |
| --- | --- | --- |
| `/app/observability` | 原有「运行节点」和原来的节点详情继续工作 | 有应用 read 动词时显示同级「业务集群」链接。无权限时不发集群请求。服务器仍独立校验 |
| `/app/observability/clusters?workspaceId=…` | 选择工作空间，按集群查看目标覆盖情况 | 打开集群 |
| `/app/observability/clusters/:clusterId?workspaceId=…` | 目标表，默认异常 → 未知 → 等待 → 正常 → 停用，同类按名称与 ID 稳定排序 | 查看目标 |
| 同一路径再加 `&targetId=…` | 选中当前快照里的目标，展示当次与历史事实，支持浏览器返回 | 复制定位链接，禁止带名称、端点或用户信息 |

从深链进入时先用应用授权和成员列表确认上下文。无 workspaceId 且只有一个 member=true 的空间才自动选择并 replace URL。多空间时要求选择，不猜第一个。切换空间时移除 clusterId、targetId 与旧筛选。无权深链不自动切到别的空间。目标在当前快照中不存在时显示对象不可见，禁止跨集群搜索。查询目标详情只消费集群详情里的最多 20 条目标，无第二套详情请求。

## 线框与信息顺序

```text
1440 · 列表
观测     运行节点 | 业务集群                   工作空间 [演示环境 ▾]  刷新
集群               正常    异常    未知   等待    停用     覆盖       状态
示例服务集群          1       1       1      0       0      2/3      部分可观测 >

1440 · 详情
观测 / 示例服务集群           平台快照 16:00:10 UTC+8         刷新
部分可观测   已测 2/3   检查异常 1   未知 1         [仅需关注]
目标   当前判定         本轮 HTTP    耗时      实测时间   采集点      │ 订单
订单   ! 检查异常          503       121 ms   16:00:01   示例采集点  │ HTTP 503
查询   ? 观测未知           —         —         —        示例采集点  │ 实测时间 / 接收时间
登录   ✓ 检查通过          204        28 ms   16:00:03   示例采集点  │ 耗时 / 采集点
                                                                │ 最近有效结果与原因
                                                                │ [复制定位链接]

1024 · 紧凑表
观测 / 示例服务集群           [工作空间 ▾]   刷新
已测 2/3   异常 1   未知 1    [仅需关注]
目标              状态 / 原因       HTTP / 耗时       实测时间
订单              ! 检查异常         503 / 121 ms     16:00:01  >
打开右侧抽屉后显示采集点、完整时间、历史和复制入口。

390 · 单列
< 示例服务集群        刷新
[演示环境 ▾]   已测 2/3
异常 1  未知 1  仅需关注
────────────────────────
订单           ! 检查异常 >
HTTP 503      121 ms
16:00:01      示例采集点
────────────────────────
查询           ? 观测未知 >
检查超时      最近有效 15:59:32
点行进入全屏详情，返回保留筛选和滚动。
```

时间带时区，详情可读完整 UTC 原值。实测时间取 occurredAt，平台接收取 observedAt，快照为 asOf，浏览器收到响应只用于本地断联提示。最近一次 HTTP 为 503 也是有效观测。未知行的“本轮 HTTP”必须留空值标记，不能把上次成功塞回当前列。超时耗时可在详情显示，不能把缺值当 0ms。覆盖为 (healthy+unhealthy) / (总数−disabled)，分母为零显示“无启用目标”。示意中的三个目标是混合状态场景，另有 [503 示例](../../../contracts/examples/cluster-observation-v1.json) 为 2 正常、1 异常。

## 交互状态矩阵

| 输入或动作 | 页面、缓存与下一步 | 验收锚点 |
| --- | --- | --- |
| 会话未就绪、首次请求 | 骨架与加载标记，不显示 0、绿色或空列表 | clusters-loading |
| 无可进入空间 / 有权但未登记 | 分别提示联系授权管理员 / 请接入管理员登记。无配置 CTA | clusters-no-membership / clusters-empty |
| 筛选后空 | 只说明无匹配，提供清除筛选 | clusters-no-match |
| 首次等待 NO_DATA | “等待首次检查”或“采集点已更换，等待新结果”，附历史代次说明 | target-waiting |
| HEALTHY / UNHEALTHY | 图形和文字同时展示，异常保留 HTTP 数字，2xx 不展开业务成功结论 | target-health |
| PARTIAL | 给出已测比例、异常数和不可测数，允许筛选异常和未知，禁止全绿 | cluster-coverage |
| UNKNOWN / STALE | 分开显示采集位置不可用、策略缺失、过期、超时与 TLS 错误。最后事实明确为历史 | target-gap |
| DISABLED、read 模式 | “已停采”或“采集已暂停”，不计作健康。无另行执行入口 | target-disabled |
| 401、403、撤权、工作空间 404 | 立即清除列表、详情、复制内容和旧计数，停止轮询。401 交由现有认证流程。403 提示无权，404 不透露存在性 | clusters-forbidden |
| 刷新失败、网络断开、响应非 JSON、应用未部署 | 首次失败显示错误。暂时网络故障提示“上次快照”，停止当前健康展示。未部署或不可用明确提示，不切换到其他接口 | clusters-error / clusters-stale |
| 429 / 503 | 退避 10s → 20s → 40s → 60s 上限，成功回到正常周期。手动刷新仍合并同一请求 | clusters-retry |
| 工作空间切换、浏览器前进后退、退出 | 取消旧请求、递增请求代次，仅接收当前账号、空间和当前路由最后一个结果，清除不相关的选中项 | clusters-workspace |
| 配置更新 / 409 | 页面只读，新版本到来按 ID 保留选中或清空。409 冲突由 CLI 展示当前 revision 与读回提示，无强制覆盖按钮 | 版本变化 E2E 与 CLI 用例 |

表中锚点为建议的 data-testid，用目标行的 data-target-id 区分重复行。禁止用已翻译文案定位。行内可聚焦链接，Tab 可达，Esc 退回触发点，焦点可见，aria-live 只读状态变化，轮询不抢焦点或让操作中的行忽然重排。390 宽不依赖悬浮，不让全页横向滚动。

## 实现约束

- 复用 [App 路由](../../../apps/ops-web/src/App.tsx)、[观测页面](../../../apps/ops-web/src/Observability.tsx) 与 [共享组件](../../../packages/ui/src)。PageHeader、Table、table-kit、StatusIndicator、NoticeBar、AsyncBoundary 按用途使用。状态映射保留本域语义。严禁修改 `resources/sources.shipped` 或挪用平台 API。双应用保持独立构建。
- [useBusinessWorkspaces](../../../packages/platform-client/src/workspaces.ts) 的结果必须过滤 member，且其现状为挂载时读取一次。授权变更后重新拉取，不能把初始值当永久许可。应用能力从 `/api/v1/applications` 的授权列表判定。深链始终走服务端门禁。
- [api.get](../../../packages/platform-client/src/api.ts) 当前只接收 path。可给共享 get 增加可选 signal 并向 request 透传，兼容既有调用。[现有 usePolling](../../../packages/platform-client/src/hooks.ts) 以 setInterval 调度，不会取消重叠请求或丢弃旧代结果。用一个页面级 hook 实现 10s 单飞轮询，请求上限 5s。路由变化、隐藏或卸载取消在途并停止计时，重新可见先复验再显示。超过 20s 未得到新快照就屏蔽所有当前健康标识，仅保留历史。权限失败优先于缓存显示，禁用持久化和服务工作线程缓存。
- [useObservedPolling](../../../packages/ui/src/async-boundary.tsx) 的本地 observedAt 是浏览器时间，不可替代样本时间。状态解释由服务端提供，UI 不用客户端时钟重算 TargetState。数量、时间与耗时用 Intl。en 和 zh-CN 扩充 `packages/platform-client/src/i18n/catalogs/`，固定键映射如 `clusters.reason.timeout`，未知码使用通用本地化文案和 requestId，禁止直接显示 message。
- 评审必须使用 [视觉评分表](../dual-workspace-v2/pack/checklists/visual-review-rubric.md) 和 [Gate 清单](../dual-workspace-v2/pack/checklists/gate-checklist.md)。列表与详情分别留 1440/1024/390 × light/dark × en/zh-CN 共 24 张真实截图，额外覆盖未知和撤权。合成 fixture 与实机证据分目录。人工记录检查人、时间、裁切、可访问性和结论。
