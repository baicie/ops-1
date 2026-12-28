# U5 三个原生插件的独立构建

> 以下为分阶段实验记录。当前构建、插件准入和恢复命令见[唯一构建路径](zeus-only.md)。历史包和历史命令不再用于发布。

负责人 Codex，任务 OPS-UI-ZEUS-U5-BUILD。采用 ADR-040、050 和[原生宿主契约](../../contracts/ui-zeus-host-v1.md)。仅支持 hello-ops、data-catalog 和 data-integration 的 web/zeus 候选，无默认切换、权限、数据库或旧插件构建变更。

|输入|输出与验收|拒绝与恢复|
|---|---|---|
|单个插件的 src/remoteEntry.tsx、双语目录、内联的作用域 CSS 和锁定工具链|ES2022 经典 IIFE 文件 dist/remoteEntry.zeus-v1.js，仅登记当前插件。宿主预先定义 zw-button|不得借用宿主脚本、外部加载资源或重复注册按钮。缺失源码、类型检查或构建检查失败即阻断|
|相同源码、相同锁文件和工具链|在内存中顺序构建两次，并比较完整字节，记录大小和 SHA-256|出现副产物、额外运行时依赖或字节变化时不接受产物。不得原地更新已签名版本|
|新入口准备激活|清单引用 frontend/remoteEntry.zeus-v1.js，必须先升级兼容宿主，再使用独立签名版本|仅在原生宿主核验版本并授权后执行。保留旧产物，失败时先恢复原插件，再恢复旧宿主|

## 操作方式

工作区清单和冻结锁文件接入后，在对应插件 `web/zeus` 目录依次运行 `pnpm run build`、`pnpm run check:repro`、`pnpm run test`。测试固定单 worker。构建先运行严格类型检查，再从候选包解析 Vite 8.3.8，采用 Zeus 0.2.0-rc.8 和编译插件 0.0.6。按钮依赖仅供类型检查和测试。运行时代码限定为本插件与 Zeus 核心，禁止生成外部导入、导出、独立 CSS 或额外文件。构建脚本在内存中检查经典脚本语法，仅写入候选目录，发现额外文件或链接时中止。复现检查不写 dist，不执行打包后的脚本。

## 本地结果与剩余风险

2026-12-26T07:53:20Z，使用两个独立临时目录和平台候选已有的锁定依赖，未安装新包。构建、复现检查和测试逐项串行运行。首次运行发现共享 Vite 配置的模块格式警告，改用显式 .mts 并再次执行类型检查和双次构建，摘要与初次构建一致。

|插件|字节数|本机 SHA-256|合成测试|
|---|---:|---|---|
|hello-ops|47448|37cb12890ca4f7491af9f45d86daf61cd1fbcced12a82b8b06e6fdaa2d4892aa|12 项通过|
|data-integration|73283|a00bf613cc0bda7642b945d10ec76d6ab4b72c7e866b25ac386e3c68e3f65d62|18 项通过|
|data-catalog|—|—|本次仅提供配置，待合入插件源码后验证|

另用 jsdom 隔离窗口加载前两份本地自有 IIFE，验证登记、挂载、取消与处置，未注册重复按钮或引入 React 全局。普通组件测试使用实际 Zeus UI 按钮和合成 Gateway。以上为当前机型和源码快照，不承诺跨平台字节一致。未发布、访问服务器或改写现有清单。工作区和锁集成、真实浏览器宽度与主题矩阵、签名、安装、激活、撤销、兼容和回退仍需单独验证。

## 集成复查

2026-12-26T07:55:14Z，三个源码与构建配置已进入同一候选工作区。运行 `pnpm install --offline --ignore-scripts --lockfile-only`，仅新增三个导入项。对三个 zeus 子包运行离线冻结安装，按顺序执行下列命令。

```sh
pnpm install --offline --frozen-lockfile --ignore-scripts --filter './plugins/*/web/zeus'
pnpm --workspace-concurrency=1 --fail-if-no-match --filter './plugins/*/web/zeus' run build
pnpm --workspace-concurrency=1 --fail-if-no-match --filter './plugins/*/web/zeus' run check:repro
pnpm --workspace-concurrency=1 --fail-if-no-match --filter './plugins/*/web/zeus' run test
```

三次构建均成功，每份产物另两次编译字节一致。hello-ops 和 data-integration 摘要与上表一致。data-catalog 为 92111 字节，SHA-256 为 `9220138c57169c71e8f70f82029d0bbe6a3eab419bf2b4b2aa2c6795d1938ab5`。三组本地合成测试 12、18、18 项全部通过。默认发布清单保留原入口。跨版本激活、真实 Gateway 和浏览器验收另记。

## 无障碍属性修正后复验

2026-12-26 使用上方命令重新构建、复编译比对，并跑过 48 个本地测试。另见[临时签名与发布者撤销](zeus-signed-plugins.md)。

| 入口 | 字节 | SHA-256 |
| --- | ---: | --- |
| hello-ops | 47461 | `5e139b0c75fb9cc199c3a0067bd860115c42d83c7e7af9c827d3406fa0a54e31` |
| data-catalog | 92126 | `173c91a2625812de52d37eb4d5f32c7edbf0fb10e5e58cb835fb056b7c4a0163` |
| data-integration | 73283 | `a00bf613cc0bda7642b945d10ec76d6ab4b72c7e866b25ac386e3c68e3f65d62` |
