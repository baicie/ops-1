# 平台审计活动 · Zeus 候选

2026-12-26 · OPS-UI-ZEUS U3 · Codex · [ADR-050](../adr/ADR-050-ui-zeus.md) · [宿主契约](../../contracts/ui-zeus-host-v1.md)

输入为平台会话、同源审计列表及其 scope。输出为筛选、分页和折叠明细。沿用 Kernel 的按行授权与原 GET，不增加权限、网络目标、写入或数据库迁移。独立候选由平台壳挂载，原包保留回退。

| 交互 | 成功 | 拒绝、错误与恢复 |
| --- | --- | --- |
| 深链与范围 | 平台双重准入后读取，主题参数白名单 | 缺权限不发请求，401 封闭会话，403 停止审计读取 |
| 查找 | 最新 200 条内按时间、事件、操作者、结果和文本筛选，按主题重新读取 | 受限、筛空、无事件分别说明，旧主题响应不得覆盖新结果 |
| 详情 | 先折叠再按 25 行分页，键盘展开单行，保留事件原始时刻与成员 | 路由与身份变化清详情。仅已知站内对象路径可链接 |
| 刷新 | 8 秒轮询、5 秒超时、可手动刷新 | 同范围前次结果标过期并注明客户端读取时刻；撤权、失联后重新验证、隐藏和卸载撤销在途读取 |

## 路由与验收

- 在平台守卫下挂载 `src/activity.tsx` 的 `ActivityPage`。入口为 `/admin/activity`，主题筛选写入唯一的 `subjectType`，仅接收原有五项。浏览器前进、返回及刷新恢复主题。搜索、操作者、事件、结果、时间与展开项只保存在本页内存。
- 读取 `GET /api/v1/audit?limit=200`，仅主题改变时追加服务端参数。复用 `audit-scope`、平台已有的 `activity-facts` 和 `status-tone`。不依据角色推断可见行。无 scope 的旧响应不推断权限原因。矛盾范围、无效字段及超限响应拒绝显示。
- 事件按 `occurredAt` 筛选并展示原始时间。读取完成时刻只标记本次读取。刷新失败或读取超过 20 秒时标记过期。短暂失联、超时和服务故障可保留同一范围的快照，轮询逐级退避至 60 秒，遵循更长的 Retry-After。审计 403 或 404 清空本页且不扩大查询范围，手动重试先复验。重新可见由平台壳触发会话复验。
- `activity-filter-toggle` 和 `activity-disclosure` 使用原生按钮的 Enter、Space 与展开关联属性，Escape 关闭并恢复焦点。刷新、清除、翻页采用共享 WC。筛选用 `filter-*` 选择器，展开区保留 `activity-detail`、`activity-payload` 和 `activity-members`。窄屏按行堆叠，允许长标识和 JSON 换行。

## 验证记录

2026-12-26T06:34:43Z，基线 `bf24aaa9`，仅本机离线测试。一次只运行一个测试 worker。

| 检查 | 结果 |
| --- | --- |
| `pnpm install --offline --frozen-lockfile` | 使用现有锁文件，未新增依赖 |
| `pnpm --filter @opsweave/platform-console-zeus typecheck` | TypeScript 通过 |
| `pnpm --filter @opsweave/platform-console-zeus test` | 52 项通过，其中活动页 22 项。真实路由、WC 及共享传输，HTTP 边界使用受控响应 |
| Vite 8.3.8 单页编译 | 以 `src/activity.tsx` 为 ES 库入口，`write: false`。导出 ActivityPage，输出的 29 个模块未检出 React、React Router 或运维端路径 |
| `node scripts/check-i18n.mjs` | 两种语言共 2269 键，检查通过，另有 19 条未用键告警 |

初测发现编译器不支持 JSX 列表回调参数解构、展开属性的布尔序列化不符合 ARIA、响应式自写以及身份变更后输入框残留。已调整并复测。键盘自动化覆盖 Escape、焦点恢复及同一事件刷新后的焦点。真实 Kernel 会话、原生键盘激活、三档宽度、中英明暗主题、整包路由和截图仍由集成验证。对象链接保留原地址，目的页的迁移进度独立记录。

## 2026-12-26 · 集成复核

已接入 /admin/activity 与 /activity。12 组真实本地审计页验证含展开、搜索、筛选、Escape、刷新和旧地址重定向。测试数据为临时管理员创建临时用户的审计事件。 详见[测试和截图索引](zeus-migration-review.md)。保留产品验收状态为待核对。
