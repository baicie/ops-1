# 扩展贡献与路由匹配

2026-12-26 · OPS-UI-ZEUS U5 · 负责人 Codex · [ADR-040](../adr/ADR-040-ops-extension-compatibility.md) · [ADR-050](../adr/ADR-050-ui-zeus.md) · [宿主契约](../../contracts/ui-zeus-host-v1.md)

`@opsweave/ui/extension-core` 只处理当前会话的贡献元数据。输入由宿主核实，含 `GET /api/v1/extensions` 的当前激活列表、可信授权、当前界面和含 `/admin` 或 `/app` 的绝对 pathname。模块无运行时依赖、存储、网络或脚本执行能力。不修改清单、HTTP 协议、授权和数据库。

## 行为矩阵

| 输入与操作 | 输出与边界 |
| --- | --- |
| `collectContributions(extensions)` | 逐插件先排除服务端拒绝的贡献 ID，再解析页面和导航。结果分为 accepted、rejected、serverRejections。拒绝列表损坏或归属不符时跳过该插件 |
| `visibleContributions(catalog.accepted, access, surface)` | 同时核对界面、界面能力和贡献要求的全部能力。v1 的 `/ext/…` 映射至管理端。v2 必须位于本插件的界面命名空间。导航只读元数据 |
| `resolveExtensionRoute(catalog, access, surface, pathname)` | 先按当前授权过滤。只有可见页面参与完整路径段匹配。唯一最深项返回 `match` 与 contribution。同深歧义仅返回 `conflict`，不回退浅层，不返回候选列表 |
| 失权、跨界面、路径不安全或无对应项 | 返回 `not-found`。路径拒绝点段、重复斜线和编码别名。当前界面内同插件的协议拒绝可返回 `rejected` 或 `server-rejected`，界面只使用本地化原因和计数，不直接展示上游文字 |
| 会话或修订变化 | 宿主丢弃目录、撤销旧能力，重新验证激活与授权。重新获取成功后重建目录。只有 `match` 才能进入宿主对发布者、版本、入口和资产的校验，匹配本身不授予执行权限 |

旧入口 `@opsweave/ui/extensions` 保留原导出、可达插件加载时机、同深取首项和拒绝展示顺序。`legacyExtensions` 仅用于旧宿主。候选必须经目录筛选和完整路由判定，不单凭单项解析结果执行脚本。

## 验证与限制

- 本地合成测试 `pnpm --dir packages/ui exec vitest run --maxWorkers=1 src/extensions.test.ts src/extension-core.test.ts` 共 29 项通过。覆盖拒绝优先、跨面、授权变化和恢复、路径边界、冲突与旧宿主兼容。
- `pnpm --dir packages/ui typecheck` 通过。单独检查纯模块的 TypeScript 依赖图，未引入 TSX。`node scripts/check-i18n.mjs` 通过，隔离分支有 20 条非扩展未使用键警告。本次未改界面文案。
- 本提交限共享逻辑。真实签名制品、浏览器、明暗主题截图、失联与载入超时、升级失败及恢复均为 NOT_RUN，须由宿主集成验证。尚未切换或发布。回退恢复与已激活入口兼容的完整制品，不删除插件数据。
