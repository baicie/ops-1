# 平台设置与引导诊断 · Zeus 候选

2026-12-26 · OPS-UI-ZEUS U3 · 负责人 Codex · [ADR-050](../adr/ADR-050-ui-zeus.md) · [宿主契约](../../contracts/ui-zeus-host-v1.md)

`settings.tsx` 导出 `SettingsPage` 与 `DiagnosticsPage`，挂在平台守卫内的 `/admin/settings` 和 `/admin/settings/diagnostics`。输入为已验证的平台会话和同源 Gateway 只读响应。设置页按常规信息、策略、扩展入口、恢复入口排列。诊断页先显示六项健康事实，再显示明细或 JSON。复用平台现有读控制器、Zeus UI 按钮、双语目录和状态映射。没有新增 API、数据库迁移或写入。

## 交互状态矩阵

| 场景 | 可见结果与操作 | 异常与恢复 |
| --- | --- | --- |
| 会话 | 平台入口和能力有效才读取，角色来自会话 | 校验中、离开路由、切换账号、角色变更和后台取消原读取并清旧数据。迟到响应无效。401 退出，403 或 404 清本资源，重试先复验 |
| 策略 | 仅 admin 读取 `GET /api/v1/settings/runtime-policies`，展示键值并可复制 | 非管理员不请求。空表独立说明。拒绝和损坏显示在本面板，保留其他入口。没有保存操作 |
| 扩展 | `GET /api/v1/extensions` 只列有效的 `settings.section.v1`，旧 `/ext/…` 转成平台路径 | 服务端拒绝项、跨面、越界和非法路径不能生成链接。空目录和读取失败分开。页面不加载远程代码 |
| 恢复 | 平台审计入口、admin 的诊断入口、admin 与 operator 的整页 `/bootstrap` 链接 | 根据既有服务端角色约束收起不可访问的恢复入口。诊断深链单独校验，非 admin 不读诊断 |
| 诊断 | 仅 admin 读取 `GET /api/v1/diagnostics`，可刷新、切换视图、复制原始数据或复制 CLI 示例 | 不执行命令。剪贴板拒绝明确提示。拒绝错误结构、重复节点、越界事件数和已知凭据字段。切换会话时清空原始视图 |
| 观测 | 数量零保留，缺失事实显示 UNKNOWN，无心跳为 NO_DATA。明确空节点、策略和审计列表各自说明 | 诊断成功时间与节点 `lastSeenAt`、事件 `occurredAt` 分开。缺失集合不冒充空列表，不从心跳推断停止 |
| 读取预算 | 两个设置面板各读一次。诊断每 8 秒轮询。每源单飞，单次超时 5 秒 | 失联、超时、429 或 5xx 可保留同权限旧诊断并标过期，超 20 秒也标记。退避至 60 秒，尊重更长的 Retry-After。恢复后刷新时间戳 |
| 可访问性 | 用键盘激活链接与按钮，宽表在窄屏堆叠，保留字段标签。数字和 UTC 时间随语言切换 | 复用 `.health-strip`、`.value-token`、`data-async-state`、`data-notice`、`data-observed-at`。按钮用 `settings-copy`、`diagnostics-toggle`、`diagnostics-refresh` 等稳定选择器 |

## 验证与交付

基线 `a15046b6`，仅在本机使用已有锁定依赖和合成响应。复验时在仓库根执行以下命令。

- `pnpm --dir apps/platform-console/zeus typecheck`
- `pnpm --dir apps/platform-console/zeus test`，脚本限定一个 worker

类型检查通过。平台候选 4 个测试文件、112 项通过，其中本页新增 18 项。使用 Vite 库入口 `src/settings.tsx` 进行内存构建，确认两个具名页面导出，33 个模块中未检出 React、React Router 或运维应用源码。

页面实现和本地回归已完成。总路由、真实 Gateway、扩展目标页、1440/1024/390 宽度明暗主题截图与人工复核待集成，不计为产品验收。诊断原始数据依赖服务端脱敏，客户端敏感键拒绝只提供额外防护。无部署变更。候选升级失败时保持原整包，回退无需修改数据。
