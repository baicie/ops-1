# 可信插件加载与旧版渲染

> 以下为分阶段实验记录。当前构建、插件准入和恢复命令见[唯一构建路径](zeus-only.md)。历史包和历史命令不再用于发布。

2026-12-26 · OPS-UI-ZEUS U5 · 负责人 Codex · [ADR-040](../adr/ADR-040-ops-extension-compatibility.md) · [ADR-050](../adr/ADR-050-ui-zeus.md) · [宿主契约](../../contracts/ui-zeus-host-v1.md)

## 接入与权限

宿主用当前主体的激活清单和[贡献规则](zeus-extension-core.md)完成授权与唯一匹配。导航不加载脚本。仅对命中的页面调用 `mountRemote(extension, contributionId, container, host)`。使用独占容器，传入与当前会话代次绑定的 `RemoteHost`。宿主负责 Gateway 范围、请求时限、幂等键和错误脱敏。成功返回可重复执行的清理函数。撤权、换路由和切换语言时宿主先中止信号再清理，切换语言后用新语言重新挂载。

`isRemoteAsset` 校验发布者、插件标识、版本组成的资产基址、激活修订及入口。遵循 Manifest 的 `frontend/*.js` 规则。浏览器按当前源构造脚本地址，忽略文档 base。签名、摘要、发布者信任和激活状态仍由 Kernel 核验。脚本与宿主共享 JavaScript 环境，不能隔离恶意代码或中断同步阻塞。未受信代码禁止执行。

| 状态与输入 | 执行与清理 |
| --- | --- |
| 入口或修订无效、页面未声明或被拒绝 | 在插入脚本前拒绝，返回 `INVALID_ASSET`。信号已中止返回 `CANCELLED` |
| 同一激活并发请求 | 共用一份在途脚本，后一次挂载取代旧视图。每份文档最多一个可见根。已撤销的调用和迟到的响应均失效 |
| 原生入口 | 仅接受 `frontend/remoteEntry.zeus-v1.js`。经典脚本在执行时向全局表写入同 ID 模块。核对 currentScript、唯一登记、自有注册方法与页面组件。原生注册同步返回，挂载须返回清理函数 |
| 原协议入口 | 按需导入 `legacy-runtime.ts` 并提供 React 与 ReactDOM。注册只收到 pluginId、version、activationRevision 和限定 api。异步注册共用本次载入的剩余时限。React 根及错误边界只管理指定容器 |
| 载入失败 | 脚本加载上限 10 秒。未登记就收到加载错误时返回 `LOAD_FAILED`，允许显式重试相同激活。超时返回 `TIMEOUT`，不换渲染器，不自动重试 |
| 登记或渲染失败 | 向宿主返回 `INVALID_REGISTRATION`、`NO_COMPONENT` 或 `MOUNT_FAILED`。挂载后 React 报错或登记被覆盖时先销毁旧视图，再由容器发送无详情的 `opsweave:remote-error` 事件 |
| 文档失效 | 主体改变时检查 `hasRemoteCode()`。清单刷新或失败后检查 `requiresRemoteReload(extensions)`。曾尝试加载的激活消失、重复、元数据变化、登记冲突、超时或清理不可靠时，宿主撤权、清理并要求整页重新核验。加载器拒绝复用失效登记，返回 `RELOAD_REQUIRED` |

## 状态与验证

- 独立加载器和按需兼容桥已实现。无新增服务器接口、数据库迁移或授权。部署先更新兼容宿主，再激活原生插件。回退先恢复原插件版本，再恢复旧宿主整包，缺少兼容制品时阻断回退，不删除业务数据。
- 本地 `pnpm --dir packages/ui exec vitest run --maxWorkers=1 src/zeus/remote-loader.test.ts` 通过 23 项。jsdom 模拟经典脚本登记、载入事件和故障，使用实际 React 根验证挂载、异常与释放。未发起外部请求。
- 在 `packages/ui` 运行 `pnpm exec tsc --noEmit --target ES2022 --lib es2022,dom,dom.iterable --moduleResolution bundler --module esnext --skipLibCheck --isolatedModules --strict src/zeus/legacy-runtime.ts src/zeus/remote-loader*.ts`。国际化检查通过，隔离分支仍有 20 个与扩展无关的未使用键。
- 产品尚未切换。浏览器、签名制品、激活与回退、旧页签、首屏分包及视觉审阅均为 NOT_RUN，须在宿主集成后另验。
