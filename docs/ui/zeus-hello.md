# U5 Hello Ops 原生候选

负责人 Codex。任务 OPS-UI-ZEUS-U5-PLUGINS。依据 ADR-040、ADR-050、[宿主契约](../../contracts/ui-zeus-host-v1.md) 的可信扩展原生入口约定。保留 dev.opsweave.hello 的 v1 管理面路径、原有 sample.hello.read、sample.hello.echo 及 Gateway 复核。未改变权限、存储、后端、清单模板或现行入口。

## 交互和验收

|入口和输入|界面顺序和成功输出|异常与恢复|
|---|---|---|
|已验证的 /admin/ext/trusted-team/hello，host 传入版本、激活修订和语言|标题、修订、实例和请求摘要、GET /api/hello 结果、刷新和 POST echo，保留导航编号 20|等待时不呈现旧回包。空值、插件或版本不符按不可验证处理。超时、断连、拒绝本地化，刷新可恢复|
|明确调用 /api/hello/echo|使用既有 greeting 和 UTC sentAt 发送一次，显示同次回显和请求标识|串行请求，超时不自动重试。刷新只读状态，不能证明先前回显的结果。拒绝时清除旧数据|
|hello-settings|只读展示当前插件、版本和修订，不发送请求|原清单已有本节，旧脚本没有对应组件。候选仅展示授权上下文，不写入任何配置|
|退出、撤权、切换语言或版本|取消后解绑、清空专属容器。绑定新语言后重新挂载|忽略晚到响应，重复清理无副作用。重复注册、错误入口与失效信号均拒绝。升级失败保留旧制品，回退先恢复原激活版本再恢复宿主|

## 实现与验证

候选插件只从 Zeus 原生运行时加载执行代码。宿主预先定义 Zeus UI 按钮，并提供受限请求方法、15 秒调用上限和撤销信号。样式限定在当前组件，清理后移除。两个语言目录按键检查，诊断 JSON 仅输出成功响应中的既有业务字段，错误不展示服务端句子。

2026-12-26T07:40:40Z，本机离线临时目录复用平台候选锁定的 TypeScript、Vite Zeus 插件、Zeus UI 和 jsdom。仅拷贝插件源码、测试及同等的严格 tsconfig，未切换应用入口。运行 `tsc --noEmit` 无诊断，`vitest run tests/remoteEntry.test.ts --maxWorkers=1` 使用合成 Gateway 应答，12 项通过。运行 `node tests/ci/check-zeus-routes.mjs` 识别 hello-page，只检查声明。

集成构建、真实签名部署、版本升级回退和实际权限链尚未验证。1440/1024/390 宽度中英明暗截图、键盘和长文本审查待真实宿主联测。不得据此启用新制品。
