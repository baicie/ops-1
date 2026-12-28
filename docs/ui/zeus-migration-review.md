# Zeus 与 Zeus UI · 浏览器审查

> 以下为分阶段实验记录。当前构建、插件准入和恢复命令见[唯一构建路径](zeus-only.md)。历史包和历史命令不再用于发布。

2026-12-26 · Codex · [总体计划](../roadmap/opsweave-ui-zeus.md) · [行为契约](../../contracts/ui-zeus-host-v1.md)

## 运维观测候选 · 首页接入前

以 `452270de` 的运维业务和 `adf1fa98` 的旧候选为输入，第一阶段集成版本 `08d8c892`。以下结果适用于这一阶段。新增路由、导航、控制台与插件需单独重测。产品默认仍为原构建。

### 交互状态矩阵

| 场景 | 操作及预期 | 已验证的边界 |
| --- | --- | --- |
| 列表加载、空、过滤无匹配 | 等待、查看、清筛选。列表不把零条记录解释为健康 | 模拟接口，三种状态分别截图 |
| 刷新失败、隐藏与恢复 | 失败保留历史与错误，隐藏停轮询，可见后复核 | 模拟接口，恢复后重新读取 |
| 节点、窗口、乱序 | 切节点或 1/6/24 小时后延迟旧回包。新窗口不接受旧数据 | 模拟接口，断线分段，真实时间范围和百分比坐标。单点显示标记，密集连线不逐点叠加 |
| 失联、撤权、局部拒绝 | 失联和过期不冒充健康，应用撤权清除详情，历史与实例分区独立拒绝 | 模拟接口，覆盖 500 条截断。权限复核另跑本机会话集 |
| 操作与焦点 | Web Component 点击、键盘、禁用、卸载后事件解绑 | 共享按钮 4 项。WC 只在 Vite 8 入口注册，两端复用适配器，原 React 工具链不加载 WC 编译器 |
| 静态包回退 | 识别实际脚本，登录、深链刷新、注销后退、撤权和恢复、缺失资源、切换账号 | 实际 Kernel 和一次性 PG，节点为注入样本，不证明采集、外部 TLS、镜像升级或生产切换 |

### 视觉结论

Chromium 分别运行修正前后两次，每次 10 项通过。两页各有英文和简体中文、明暗两种主题、1440×900、1024×768、390×844 的 12 个组合，另有 8 张异常状态。人工对照每组浏览器截图。1440 下 4 项指标并列，1024 下为两列，390 下表格转为逐项记录。明暗两版均保留文字状态和断点空隙。原版的灰色默认按钮、窄屏中文窗口逐字折行和无刻度折线均能从截图复现。

补齐共享按钮令牌、键盘焦点和移动端触控尺寸。恢复时间选择独占行、选中边框、时间范围及纵轴。修正后的 24 张基线没有页面横溢。自动断言同时核对按钮高度、时间选项不折行、选中语义、坐标与时间。长内容仍需要纵向滚动。此处没有独立可用性签收。

本机归档为 `review.cvkUpGzy`，`index.html` 可查看 `z16` 与 `viz3` 两组原图。截图、尺寸和索引共 73 项经 SHA-256 复核，清单摘要为 `76f39b5c2decb79323d6e84fa583d139054a85f304b8c48474063e61bbe2eb29`。归档在仓库外，复测命令会输出新的证据。

### 已执行的命令

```sh
pnpm install --frozen-lockfile --offline
pnpm --fail-if-no-match --filter @opsweave/ops-web-zeus build
pnpm --fail-if-no-match --filter @opsweave/ops-web-zeus test --maxWorkers=2
pnpm --workspace-concurrency=1 --fail-if-no-match --filter @opsweave/platform-console --filter @opsweave/ops-web build
pnpm --workspace-concurrency=1 --fail-if-no-match --filter @opsweave/platform-console --filter @opsweave/ops-web --filter @opsweave/platform-client --filter @opsweave/ui test --maxWorkers=2
node --test tests/ci/zeus-targets.test.mjs
node scripts/check-i18n.mjs
node scripts/check-status-vocabulary.mjs
node scripts/check-ui-tokens.mjs --ratchet docs/design/ui-visual-v3/spec/ui-debt.json
export OPS_ZEUS_VISUAL_OUT="$(mktemp -d)"
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test ops-zeus-fixtures.spec.ts --config=playwright.ops-zeus-fixtures.config.ts
python3 -B tests/acceptance/zeus-local.py --kernel "$KERNEL"
```

运维候选 74 项，原双应用 277 和 62 项，共享客户端和 UI 分别 160 和 58 项通过。测试目标校验 4 项通过，实际两个地址分别验证，禁止误用同一来源。修正过程中首次编译分别发现 datetime 属性大小写和 Zeus map 参数解构错误，修正后重跑成功。消息扫描通过，仍报告 19 个未使用键。状态词与令牌检查通过。JS 主包 535.20 kB，gzip 154.14 kB，有构建体积提示。无本轮完整性能对照及资源释放证明。工作流最初未显式点名截图规格，补齐后覆盖扫描零未引用项。两套需授权的真实会话、性能规格仍单列，未触发远程 CI。

**本机会话结果**　2026-12-26T06:15:19.701Z 至 2026-12-26T06:19:20.192Z，PostgreSQL 17.10 使用独立 Unix 套接字。相同 Kernel 与持久化会话库切换原运维包、候选、原运维包，分别 8/8、8/8、8/8，无跳过。首尾页面摘要一致，结束已清理。测试进程不继承现有数据库连接，授权写入校验临时目录、站点来源和数据库实际数据目录。

## 双端和集群、来源、活动 · 集成复核

2026-12-26T06:28:44.758Z 至 2026-12-26T06:48:56.627Z。负责人 Codex。隔离工作区从 `452270de` 建立。按每次实际构建分别记录，不能合并成同一提交的验收。入口未切换。

| 输入和版本 | 实测与输出 | 拒绝、异常和范围 |
| --- | --- | --- |
| 运维壳 `bf24aaa9`，同一临时 Kernel 和 PG | 再次依次装载原运维包、新包、原包，8 + 8 + 8 项会话用例全部通过，首尾 HTML 摘要一致 | 只读节点来自受控样本。仅验证运维静态包切换，未覆盖整套制品 |
| 平台壳、共享登录和拒绝页 `a3a8753b` | 12 组真实登录、概览、角色拒绝。拒绝后 Enter 复验仍不可见，概览增量请求为零 | 第一轮中文界面选项错误，修正为明确选择当前语言。窄列导致恢复说明逐字换行，改为序号与正文分栏。一次重跑最后一组登录后等候超时，保留失败，后续全量跑通 |
| 运维工作台与平台跳转，至 `2f9eec38` | 12 组均通过。登录、工作台、菜单、资源、报表、返回上次位置、跨应用整页导航与注销。390 和 1024 使用抽屉，Escape 还焦，Space 重开，导航后正文获焦 | 登录小屏大段空白修正为共享品牌区按断点收起。等待自定义按钮实际挂载后再截图。资源及报表沿用原有未交付提示 |
| 集群和节点观测 `2f9eec38` | 模拟接口 24 + 10 项通过。核查目标状态、覆盖率、失联、超时、撤权、历史值、工作空间切换、键盘与长名称 | 首轮集群 21 项通过，2 项无障碍失败，1 项未运行。工作空间选择器改为读屏提示和可见名称共存，全量再跑通过 |
| 来源和审计活动 `e34a9dd0` 构建 | 运维 109、平台 64 项单元通过。来源模拟接口 18 项通过。真实本机浏览器分别完成 12 组控制台和 12 组跨端验证 | 来源空清单为真实本机读回，模拟样本检查配置预览、拒绝明文、长错误、部分故障与焦点。活动读取真实审计，Enter 展开、搜索筛空、清除、节点筛选、Escape、刷新保留查询，旧 /activity 地址跳转 |
| 写入口和限流 | 平台节点和插件授权检查、运维事件与调查提交锁均使用合成响应。运维写入与会话 20 项，插件写入口接入后控制台 65 项。限流相关 transport 19 项和集群、读取端口 30 项通过 | 429 等待 90 秒跨后台与手动刷新。首轮测试按钮推进了模拟时钟，改用绝对截止时间重跑。传输测试初版响应对象类型不完整，已换为 Response，两个包类型通过。无实际节点操作或插件变更 |

### 人工审查和原图

每个整页组合使用 Chromium，1440×900、1024×768 和 390×844，各有简体中文和英文、明暗两色。按页面检查截图。桌面工作台常驻侧栏，小屏导航显示模态抽屉。小屏长页需要纵向滚动。平台拒绝页和活动详情长标识均可换行，活动在窄屏下逐条显示。集群 390 转为纵向记录，1024 目标侧栏覆盖正文，1440 目标并排。来源详情和配置采用侧栏，原规格使用整页截图，固定抽屉下方可见文档余段，实际焦点和边界由浏览器单独检查。控制台和工作台真实会话整页无横向溢出。检查范围只含本表列出的状态。

本机私有目录 `review.cvkUpGzy` 内以下清单已逐文件校验。与先前节点样本分开，截图轮次有重复页面。保留外部目录以便审查，原仓库证据库未被改写。

| 入口 | 内容 | 文件数 | SHA256SUMS 摘要 |
| --- | --- | ---: | --- |
| scope/index.html | 36 张平台、56 张工作台、28 张集群、41 张来源。含运维包回切记录 | 167 | `e6a54631479caa1b89c9f5dd08187305017b1310c7e49b20f453222c37db06e4` |
| linked/index.html | 60 张平台和 68 张工作台。真实本机会话，含来源空状态和活动详情 | 133 | `68b802a5c9b9a696859cf6d3cddf72462ee294a9bb5abb4c71663e8fc6a4f646` |

### 集成命令

以下是本机分步执行的命令。传入已构建的本地 Kernel，PostgreSQL 工具所在目录在 PATH 中。每轮使用新目录，避免测试框架清理旧截图。

```sh
pnpm --workspace-concurrency=1 --fail-if-no-match --filter @opsweave/ops-web-zeus --filter @opsweave/platform-console-zeus build
pnpm --fail-if-no-match --filter @opsweave/ops-web-zeus test --maxWorkers=1
pnpm --fail-if-no-match --filter @opsweave/platform-console-zeus test
export OPS_ZEUS_VISUAL_OUT="$(mktemp -d)" OPS_ZEUS_VISUAL_PORT=48161
export OPS_CLUSTER_VISUAL_OUT="$OPS_ZEUS_VISUAL_OUT"
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test cluster-observation.spec.ts ops-zeus-fixtures.spec.ts --config=playwright.ops-zeus-fixtures.config.ts --max-failures 2
export OPS_ZEUS_VISUAL_OUT="$(mktemp -d)"
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test sources-audit.spec.ts --config=playwright.ops-zeus-fixtures.config.ts --max-failures 2
python3 -B tests/acceptance/zeus-local.py --kernel "$KERNEL" --console-shots "$OUT/console"
python3 -B tests/acceptance/zeus-local.py --kernel "$KERNEL" --workspace-shots "$OUT/workspace"
pnpm --dir apps/ops-web/zeus exec vitest run --maxWorkers=1 tests/ops-write.test.ts tests/session.test.ts
pnpm --dir apps/ops-web/zeus exec vitest run --maxWorkers=1 tests/clusters.test.tsx tests/read-port.test.ts
pnpm --workspace-concurrency=1 --filter @opsweave/ops-web-zeus --filter @opsweave/platform-client typecheck
pnpm --dir packages/platform-client exec vitest run --maxWorkers=1 src/core/transport.test.ts
```

风险仍包括部分页面与深链未迁移、静态主包超过 500 kB、缺正式性能与反复挂载回收数据、未验证整包升级失败与回退。保持原版默认入口。未运行外部 CI，未发布，未连接试点或其他服务器。

## 管理与作业 · 2026-12-26T07:41:26Z

在独立候选构建中将插件列表、详情、安装、治理、实例日志、设置、诊断、运维中心、授权、作业列表和详情接入控制台。各页面的交互矩阵见[清单中的实现文档](../design/ops-web-zeus/migration-inventory.json)。本批采用本地 Chromium 和模拟 API/SSE。没有运行远程安装、真实撤权或任务取消。

- 1440、1024、390 各以中英文、亮暗主题查看 11 页。手工复核 132 张截图，页面没有横向溢出，窄屏多列转为纵向，权限和诊断页较长。1024 英文两种主题同时验证旧地址转向、过滤无关参数和保留插件页 tab。索引为本地证据库 management/index.html，133 项文件逐一校验通过，SHA256SUMS 摘要为 `bddadb4ec955c67078a1eb2fc6a862ac8e6b2798bd058f6d4b553f49034c0444`。
- 首轮 8 页抽测 4 项通过。单独无障碍复查 2/3，日志通道文字对比度仅 3.51，改用代码区弱化文字令牌。加入三个页面后复查 2/4，两次扫描通过，导航断言与折叠详情断言失败。调整为通过导航进入运维中心并展开作业详情再读标识。最后全套 17/17 通过，覆盖查看者权限、拒绝无效安装包、键盘切换和响应丢失后只读核对。
- `pnpm --filter @opsweave/platform-console-zeus build` 成功，有大于 500 kB 的分块警告。后续接入流程列表源码但未路由，typecheck 成功，test 为 232/232。路由及目标检查 11/11。国际化检查覆盖两种语言的 2278 键，25 条未使用警告。控制台 21/26 已声明，17 项有测试记录。旧地址 14/19 有测试记录。产品验收未放行。

```sh
export OPS_ZEUS_VISUAL_OUT="$(mktemp -d)"
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test console-zeus-management.spec.ts --config=playwright.console-zeus-fixtures.config.ts --max-failures 2
node --test tests/ci/zeus-routes.test.mjs tests/ci/zeus-targets.test.mjs
```

## 流程和书签补测 · 2026-12-26T08:00:32Z

[流程和画布审查](zeus-studio.md) 记录 48 张图和 23 项浏览器测试。两个应用各有一项书签补测通过，均使用本机静态候选与模拟 API。控制台检查根、索引、概览和任意外部路径。运维端在 /app/unknown-bookmark 通过唯一链接返回观测，未发送写请求。命令为 `pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test ops-zeus-fixtures.spec.ts --config=playwright.ops-zeus-fixtures.config.ts --max-failures 2 -g 'an unknown workspace'`，复用前述外部截图目录环境变量。运维外层兜底与插件宿主未纳入这批结果。

## 双端导航、成员及活动复测 · 2026-12-26T08:53:52.066Z

| 输入与交互 | 正常情况 | 拒绝、失联与恢复 |
| --- | --- | --- |
| 授权页面的命令面板 | 搜索可达页面，方向键移动，Enter 导航。1440 居中，1024 和 390 使用侧栏 | 权限、路由或页面可见性变化时关闭。Escape 还原焦点。不把未知深链参数写入面包屑 |
| 移动导航 | 390 默认收起。按钮同步 aria-expanded，展开保留当前页指示，Escape 收起 | 未授权的路由不进入菜单。切页后清理，身份失效时不再读取原业务 |
| 健康摘要 | 概览和运维中心复用当前页面判定。其他有效授权页按 15 秒刷新 | 缺数据、部分可用、过期、拒绝和诊断失败不能给出健康。恢复后重新计算。无效深链不额外请求 |
| 事件与调查 | [真实会话和合成调查](zeus-incidents-live.md)，审核、判定、关闭、重载和审计 | 成员移除后四种读取被拒绝，恢复后数据仍在。此轮移除在浏览器关闭后完成 |
| 账号与授权 | [管理员及查看者](zeus-access.md)，同一浏览器切换身份 | 停用使既有会话失效。查看者无法读取用户表，恢复后重新登录 |
| 插件 | [合成宿主装卸](zeus-extension-host.md)及[真实暂存验证](zeus-signed-plugins.md)分别记录 | 未确认写入不重发。撤销信任后新上下文不能读取暂存资源 |

```sh
export OPS_ZEUS_VISUAL_OUT="$(mktemp -d)"
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test \
  console-zeus-management.spec.ts console-zeus-nodes.spec.ts console-zeus-studio.spec.ts console-zeus-plugins.spec.ts \
  --config=playwright.console-zeus-fixtures.config.ts --max-failures 6 --timeout 60000
python3 -B tests/acceptance/zeus-local.py --kernel "$KERNEL" --console-shots "$OUT/console"
python3 -B tests/acceptance/zeus-local.py --kernel "$KERNEL" --workspace-shots "$OUT/workspace"
```

早期检查发现错误地址仍轮询概览、手机展开状态属性为空、命令按钮读屏名称没有完整包含可见文字与快捷键。修正权限及路由条件，显式输出 ARIA 字符串。第一次修正后完整套件仍有 3 处桌面按钮报错，112 项通过。补全快捷键后四项桌面无障碍测试通过，完整套件 115/115。该套件在 Chromium 使用模拟 API。两次真实会话分别得到 60 和 68 张图片。全部使用回环地址和私有数据，未连接真实节点。

按 1440、1024、390、中英文、明暗查看截图，重点核对命令面板、活动筛选、概览、空态、权限拒绝和手机菜单。首版手机导航占用约 420 像素，改为默认收起。复核后状态仍可见，指标和活动筛选进入首屏。菜单展开仍占用较大面积。命令面板可滚动。红色状态保留文字与指示点，空态用中性提示。证据库 navigation/index.html 40 张图与索引，SHA256SUMS 摘要 `f1094279404223647cc9506e1e60d487f2359c6dd6aa69e80d813d0202d46c6b`。shells/index.html 的 128 张图、指标、会话记录与索引共 133 项校验通过，摘要 `c76da7d43adf0a5f71ae0c0f6bb3ac6dc22fc3d2769f58921ed4971813d2fbf3`。

## 运维端集成回归 · 2026-12-26T09:15:49Z 前结束

```sh
export OPS_ZEUS_VISUAL_OUT="$(mktemp -d)" OPS_ZEUS_VISUAL_PORT=48161
export OPS_CLUSTER_VISUAL_OUT="$OPS_ZEUS_VISUAL_OUT"
pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test \
  cluster-observation.spec.ts ops-zeus-fixtures.spec.ts sources-audit.spec.ts \
  ops-zeus-incidents.spec.ts ops-zeus-extensions.spec.ts \
  --config=playwright.ops-zeus-fixtures.config.ts --max-failures 5
```

使用运维候选 HTML 摘要 `3e9ec2e3ad6623b0c193bace8f5bdbfb3fcf4e7167eec94fd627da297214e973`。Chromium 单 worker 93 项通过。覆盖集群成员、节点与历史、工作台、原生与旧扩展、事件调查、来源配置、权限恢复、无障碍与合成异常。此处使用模拟 API，包含短时资源回收，不等于 30 分钟观测。另见[真实成员变更](zeus-incidents-live.md)、[写入中断](zeus-access.md)、[双标签冲突](zeus-studio.md)。

首批 15 组原始证据索引汇总了 945 张分期截图，含早期版本和重复场景。外部私有目录 review.html 与各组 SHA256SUMS 二级校验表 review.sha256 的摘要为 `a4d146b47b5d63af0e4c0f8ca48100f757ce974cfac3e606952e7f9050e8bb14`。文件保留在本机，不随仓库分发。所有分组均重新逐项校验，无原始会话凭据。

## 变更后复测

运行 `pnpm --fail-if-no-match --filter @opsweave/ops-web-zeus test --maxWorkers=1` 通过 164 项，`pnpm --fail-if-no-match --filter @opsweave/platform-console-zeus test` 通过 311 项。运行 `node --test --test-concurrency=1 tests/ci/zeus-{routes,targets,bundle,image}.test.mjs`，24 项通过。另跑 actionlint、check-spec-coverage、check-unwired-tests、check-repository-privacy、check-ui-tokens、check-status-vocabulary、check-i18n、zeus-bundle 和 check-retired-paths。均返回 0。两语言 2287 个键，17 个未使用警告。CI 登记与静态体积检查不代替[实际浏览器测量](zeus-benchmark.md)或[逐项验收](zeus-route-review.md)。

## 流程修订后的集成回归 · 2026-12-26T09:45:40Z

在 `129b8326` 的控制台候选重复上方四文件命令，`--max-failures 6 --timeout 90000`。单 worker，模拟接口。之前 117 项均通过，新增三项在旧候选复现失败，重建后 120/120 通过。运维仍为 93 项集中回归。另跑扩展 21 项，其中 19 项和运维集中回归重叠，新增两项为[旧版分块失效与撤权](zeus-extension-host.md)。不能把重叠测试累加。全部只涉及回环地址和合成业务响应。两份增量规格另运行如下命令，返回 0。

```sh
pnpm exec tsc --module esnext --moduleResolution bundler --target es2022 --allowJs --skipLibCheck \
  --strict --noEmit --resolveJsonModule --lib ES2022,DOM,DOM.Iterable \
  tests/ui/console-zeus-studio.spec.ts tests/ui/ops-zeus-extensions.spec.ts
```

复核 editor 与 order 两组 24 张图。1440 三栏，1024 两栏，390 顺序为操作区、节点列表或画布、检查器。两种语言和明暗主题下，执行顺序和选中节点均可辨，断链后不显示伪造序号。长图需滚动，窄屏原生选择框会裁掉草稿标识的末尾。列表与画布均通过页面宽度断言。状态与局限见[流程审查](zeus-studio.md)。

补充索引 refresh/index.html 为早前的 60 张事件及 13 张本地流程发布截图。editor/index.html 为修订后的节点顺序、画布和[本机发布](zeus-studio-live.md)，共 37 张图。图片与附属证据 40 项校验通过，editor/SHA256SUMS 摘要为 `b5c87e5d5e36416e510feb207182d11ed0fca2cc5abcfc1de71d0fbf61abfd13`。分期索引保留原件，不用截图张数推算功能覆盖或通过率。

## 本机总览 · 2026-12-26T09:49:18Z

本机私有证据根目录的 results.html 链接三组索引、对照样本和脱敏记录。records/SHA256SUMS 覆盖 33 个 JSON、总览和 3 个分组校验清单，合计 37 项校验通过，校验清单自身 SHA-256 为 `2963ac450944c667bd478b66546de28eab20f5b48b25ba78ea162b0abd49ee12`。总览在 Chromium 的三宽度与明暗主题下均无横向溢出，37 个本地链接全部存在。保留先前超标、样本不全和权限清理修复前的失败记录。完整截图和私有环境路径不写入 Git。

复编译后重复执行上方控制台单测和 CI，分别通过 311、24 项。第一次重复传入了脚本已经指定的 maxWorkers，Vitest 拒绝启动。使用原脚本参数重跑成功。令牌扫描首次未指定基线，退出码 2。按仓库 CI 命令 `node scripts/check-ui-tokens.mjs --ratchet docs/design/ui-visual-v3/spec/ui-debt.json` 复跑通过。路由清单、测试登记、静态体积、状态词、国际化、隐私及退役引用检查通过。仍有 17 个未用翻译键及大分块警告。

`node tests/ci/check-zeus-routes.mjs --require-complete` 退出码 1，65 项均尚未签收，保持原默认构建。`node tests/ci/check-path-integrity.mjs` 也返回 1。原有 HTTP 探针 Dockerfile 的 probe-ca.pem 在独立插件构建时才生成。扫描另有 1 个构建上下文未知。未修改探针、忽略规则或放宽检查。当前本机缺所需基础镜像和已签收的插件后端及完整回退镜像。禁止将静态演练、暂存或模拟接口结果解释为实际部署、升级或发布通过。

## 精简产品和完整产品 · 2026-12-26T10:12:23Z

[构建隔离](zeus-image.md)、[本机切换与故障](zeus-rollback.md)、[对照计时](zeus-benchmark.md)对应产品提交 18427543。本机补充索引 platform/index.html 含 24 张新遮罩图、15 项脱敏记录及原始指标。40 个文件经 SHA-256 逐一核对。platform/SHA256SUMS 自身摘要为 `0f12fcd2944f00350d75a7eef1f7812f40e0daab457861279f4fdeb11364cb83`。真实 Chromium 核查三宽度和明暗主题，41 个本地链接均有目标，图片解码完成，无页面横向溢出。原有总览保持原样。

- 依次执行 `pnpm --fail-if-no-match --filter @opsweave/ops-web test --maxWorkers=1` 并改用 platform-console、ui 包，分别通过 277、62、94 项。共享客户端另有 170 项通过。
- `node --test --test-concurrency=1 tests/ci/zeus-{routes,targets,bundle,image}.test.mjs` 通过 24 项。回退脚本语法及三项清理回归通过。无参单独执行 check-zeus-image.mjs 被拒绝，缺应用及版本选择。实际静态包校验由上方两轮离线构建传入应用名与 OPSWEAVE_UI_VARIANT，另核对输出清单。该脚本不检验 OCI 层。
- 执行 tests/ci 下 check-zeus-routes、check-spec-coverage、check-repository-privacy、check-unwired-tests、check-retired-paths，以及 scripts 下令牌基线、国际化、状态词检查，均通过。2287 个键，17 个未用。完整签收门槛及路径完整性检查仍退出 1，原因同上。

## 作业、安装向导和旧书签 · 2026-12-26T10:34:19Z

补充私有索引 workflows/index.html，覆盖[作业读写及回包丢失](zeus-studio-live.md)、[签名包重传](zeus-signed-plugins.md)、[书签回跳](zeus-console.md)、[双模式回退](zeus-rollback.md)、[离线构建](zeus-image.md)及[计时](zeus-benchmark.md)。输入产品提交 cbe8a5d7。包含 61 张普通流程截图、2 张丢失回包后的状态、1 张窄屏修正前对照和 24 张精简版图，合计 88 张。输出仅保留经过检查的图片及聚合记录，未打包凭据、诊断响应、数据库、签名材料或工作目录。

三宽度与双主题下用 Chromium 检查九种场景、双语切换和全部本地链接。固定对照场景隐藏无效选择器。88 张图均解码，页面未横向溢出。全部 109 个文件通过逐一校验。workflows/SHA256SUMS 摘要为 `1d1925aae9c0c341d1cefe3c8703db0bc97d342f36b94485b28e285bff3502b2`。

按前一节命令重跑 CI 的 24 项 Zeus 检查、三项回退异常回归、状态词、样式令牌、国际化、测试登记、隐私及退役检查。均通过，仍有 17 个未用键。路由完整签收和路径完整性仍退出 1，分别为 0/65 项产品签收和已有探针构建输入问题。未改默认值、旧入口和部署环境。

2026-12-26T10:35:42Z，再次只读检查本机 Docker Unix Socket，`docker image inspect` 对 node:22-bookworm-slim、rust:1.99.1-bookworm、docker:29.6.1-cli、debian:bookworm-slim 均返回 No such image。未拉取镜像、连接外部节点或部署。当前缺可信后端与镜像级激活、升级、整包恢复，以及独立发布评审。相关契约和文档的 249 个本地相对链接均可解析。

## 工作区、交接与失联恢复 · 2026-12-26

本轮以 `8b7fc67c` 的双版本冻结输入为准。至 `6fbb1a1e` 为止，两应用、共享包、插件、镜像源文件和锁文件没有进一步修改。以下只列实跑结果，未将不同证据来源合并为产品签收。

| 验收项 | 本机命令或入口 | 实际结果与边界 |
| --- | --- | --- |
| 两个 Zeus 应用 | `pnpm --fail-if-no-match --filter @opsweave/ops-web-zeus test --maxWorkers=1`、`pnpm --fail-if-no-match --filter @opsweave/platform-console-zeus test`，两包分别执行 typecheck | 运维 165、平台 327 项全部通过，类型检查通过。见[工作区](zeus-ops-shell.md)、[日志](zeus-governance.md)、[安装向导](zeus-install.md) |
| 空库导航与恢复 | `tests/acceptance/zeus-local.py` 的 `--workspace-shots`、`--legacy-check` | 两端导航 12 个组合、68 张图。19 个书签均检查匿名、登录与刷新，另测诊断和运维中心各一次丢失读取响应与恢复，零业务写入 |
| 应用权限 | `cluster-observation-session.py --zeus`、`zeus-admin-actions.py` | 集群权限 API 校验 49 项，三条已产生的 200 响应被取消且未回显。账号变更 5 条已确认审计，2 次已写丢回包、1 次发送前中断，未自动重发。未访问真实探针 |
| 处置与移交 | `zeus-incidents.py --shots` 和 `--handover` | [事件处置及恢复](zeus-incidents-live.md) 8 次写入、9 条审计。独立移交两次写入，核对原操作者 404、旧版本 409 和两条审计 |
| 设计与作业 | `zeus-local.py --studio-shots` 与 `--studio-job-shots` | [同账号双页签冲突及发布](zeus-studio-live.md)使用真实数据库，另跑排队、取消、两种丢回包。无工作进程 |
| 三个插件 | `zeus-signed-plugins.py` 无附加选项及加 `--console-review` 各一轮 | 向导分别拒绝三份坏签名和三份损坏资产并恢复，三个原包 ID 未变，撤销信任后三次上传 403、三次资产 404。未启动任何插件后端 |
| 静态制品 | [构建](zeus-image.md)、[提取目录](zeus-extracted.md)、[回退](zeus-rollback.md)与[耗时](zeus-benchmark.md)所列命令 | 两轮离线构建 17 个文件一致。四种模拟目录一致，混版按两个预期版本校验均被拒绝。两个旧版入口可恢复，确认禁用的账号仍禁用。无 OCI 演练 |

`node --test tests/ci/candidate-gates.test.mjs tests/ci/zeus-{targets,routes,bundle,image,extracted}.test.mjs` 通过 37 项，回退脚本异常回归 8 项通过。CI 的 zeus-routes、spec-coverage、repository-privacy、unwired-tests、retired-paths 和 path-integrity 均通过。此前探测证书路径的拒绝见[构建输入复核](zeus-image.md)，剩余 1 个变量构建目录为 UNKNOWN。样式令牌、状态词与 i18n 通过，共 2298 个键，17 个未用。签收检查 `node tests/ci/check-zeus-routes.mjs --require-complete` 仍退出 1，0/65 项完成产品签收。默认构建仍为 React。发布条件及清理顺序见[双应用切换手册](../design/ops-web-zeus/05-rollout.md)。

### 私有复核索引 · 2026-12-26T11:16:18Z

`recovery/index.html` 收录 97 张浏览器截图。工作区目录、三种事件提示、日志与安装共 72 张可控响应截图。另有 24 张真实会话下调查与关闭状态截图，临时身份已遮挡。以上八组场景分别覆盖三宽度、明暗及双语。额外一张为双页签真实冲突的 1440 浅色英文对照。实测浏览器核对全部筛选组合的可读性、图片解码、本地链接与横向溢出。手机端长事件需纵向滚动。人工复核状态矩阵见上述各页。

归档保留脱敏断言、性能数字和[30 分钟资源采样](zeus-benchmark.md)，未包含数据库、临时身份、原始响应体、密钥或真实站点。堆增长 9.29%，接近 10% 上限。新目录 123 个文件逐项核验通过，`recovery/SHA256SUMS` 摘要为 `cf930c6c9c6e8de65191d6985cd8e61ae7f2754f77ef287b8bf1b64c8621cb2b`。另复查原总览、platform、workflows 的校验清单，分别通过 73、40、109 个文件。证据保存在工作树外，未发布。

### 单机隔离复核 · 2026-12-27T03:44:15Z

[单机记录与失败对照](zeus-single-host.md)覆盖真实 Linux Kernel、临时 PostgreSQL 和双应用。旧后端的已登录运维总览在切换前后和回退后均返回 401。当前后端下三阶段均为 200，原 HTTP 会话保留。独立账号演练在三次通信中断后确认五次变更，旧会话未恢复权限。首次当前版运维截图中断，另起空库重跑后完成 68 张运维和 60 张平台截图。两端共 24 种组合，未检测到页面横向溢出。

私有索引 `single-host/index.html` 包含 24 张登录图、9 张三阶段对照图以及布局和结果记录。40 个文件校验通过，`single-host/SHA256SUMS` 摘要为 `197ea0c923ecee866950a8b1a63d774b5e03c1b5ef1de5947afccf122ada1e22`。已复查所有临时容器和网络均回收。未接入真实节点、执行器或业务插件后端。签名镜像整包回退及产品签收仍待完成。
