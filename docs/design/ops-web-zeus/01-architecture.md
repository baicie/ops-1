# 01 · 从当前仓库到候选构建

[总览](README.md) · [宿主契约](../../../contracts/ops-web-host-v1.md) · [路由](02-experience.md) · [指派](03-delivery.md)

## 1. 基线与依赖选择

以下为检查过的源码快照和本地已安装包元数据，不能据此推断某个发布组合仍可从仓库安装或已通过本项目验证。

| 对照 | 有用的实现 | 本项目的选择 |
| --- | --- | --- |
| `ops-1@17b2297c` | [Ops 清单](../../../apps/ops-web/package.json)、[入口](../../../apps/ops-web/src/main.tsx)、[路由](../../../apps/ops-web/src/App.tsx)、[Vite](../../../apps/ops-web/vite.config.ts) | 私有包 `@opsweave/ops-web`，React 19、React Router 7、Vite 7、TS 5.9、pnpm 10.34.3。保留现有入口作对照 |
| `zeus-ecosystem@fc5c2d7` | `apps/admin/{package.json,tsconfig.json,vite.config.ts}` 及 `src/{main.tsx,router.tsx,app.tsx,zw-jsx.ts}` | 借鉴分包注册、basename、按页加载和属性绑定。只消费已发布包。禁止移入 Admin 的 server、账号模型、演示数据源或 Pages 404 回写 |
| `zeus@9af3efc5` | `docs/api/{router,query,resource,i18n,vite-plugin,downstream-contract}.md` | Core 源码为 `0.2.0-rc.11`。路由参数是 accessor，参数变化可能保留路由实例。Query 客户端需显式处置。不得导入编译器内部、src 或 dist 私有入口 |
| `zeus-ui@75404a0` | `packages/primitives/{button,dialog}`、`packages/advanced/data-grid`、`packages/registry/templates/react` | Button 源码版本 `0.2.0-rc.12` 声明 Core peer `0.2.0-rc.11`。React 模板依赖 `@zeus-web/*/react`，候选改用 Web Components |

**先验证可重现的组合，再讨论升级。** 初始实验按 Admin 的 Core、Router 和 Button 均为 `0.2.0-rc.8`，`@zeus-js/vite-plugin@0.0.6`，Vite `8.3.8`，TypeScript `5.9.3` 配对。此插件实装清单要求 Vite `^8.2.1`，Node `^22.18.0 || >=24.11.0`。现有 Dockerfile 写 Node 22 大版本，开发、CI 和镜像构建需记录实际补丁和镜像摘要。候选先以 Node `22.23.3` 检查。若需更新构建镜像另审，不把版本大于 22 当作兼容证明。

Z03 必须在干净环境验证冻结安装、peer、浏览器输出和包导出。先锁 Core、Router、Vite 插件和 Button，按页面增补。基线有安全或功能缺口时另测 Core rc.11 与 UI rc.12 的实际发布组合，逐个核对 Router、编译器、WC runtime 等传递依赖、完整性、许可证和单实例。任一包不可取得、同页重复定义元素、需忽略 peer 或退回工作区源码，停止并记录。禁止 `latest`、canary、`link:`、`file:`、兄弟仓库 alias 和未审 override 进入交付锁。

## 2. 依赖关系

```text
完整产品单一来源
  /admin/* ─── platform-console (React) ──────────────┐
  /app/*   ─── 一个 Ops 构建                         │
                ├─ A 现有 React                       │
                └─ B Zeus Native + Router             │
                       ├─ 页面 → 应用内模型           │
                       ├─ 语义控件 → Zeus UI WC       │
                       └─ 仅 /ext/* → React 兼容模块  │
                                                     ↓
  packages/ui (现有样式、纯显示类型、贡献规则)   platform-client (同源请求)
                                                     ↓
                         Kernel → 应用/工作空间检查、Gateway → 已授权插件
```

A 与 B 分开构建，部署只装一种。`packages/ui` 和 `packages/platform-client` 仍是两个应用唯一共享层。Web 不直连数据库、Node、探测器或业务容器。平台不反向依赖运维模型。没有新的后台服务、队列或数据副本。

## 3. 建议文件落点

下方 `+` 均为拟新增，现有目录保持接口稳定。目录与脚本须通过 Z02 规则变更后创建。

```text
apps/ops-web/
  package.json / index.html / src/main.tsx       A，保持默认构建到 G4
  src/*-model.ts, types.ops.ts                    复用业务模型，剥离运行时根导入
  + zeus/                                         B，同一个应用的隔离工具链
      package.json / index.html / vite.config.ts / tsconfig.json
      src/main.tsx / router.tsx / shell/          首屏、导航、登录、错误边界
      src/session/ / resources/                   会话绑定、请求控制器
      src/ui/                                     WC 包装、主题、表格与可访问性
      src/pages/                                  节点、事件、来源、可选集群
      src/extensions/                             贡献筛选、延迟 React 桥
packages/platform-client/src/
  + core/                                         纯传输、授权解析、文本和目录
  api.ts / auth.tsx / surface.tsx / i18n/         留存 React 兼容导出
packages/ui/src/
  + extension-policy.ts / display-types.ts        共享纯规则与类型
  styles.css / tailwind.css                        唯一设计变量和工具类来源
tests/ui/                                         复用现有用例，添加实机与故障用例
```

### 编译边界

- 在 `pnpm-workspace.yaml` 显式列 `apps/ops-web/zeus`，私有工具包名 `@opsweave/ops-web-zeus`。使用根 pnpm 锁。独立声明 Vite 8、TypeScript、Zeus 插件与直接使用的 PostCSS、Tailwind、autoprefixer、测试依赖。不得指望控制台的依赖提升。根和 React 项不统一升级 Vite。保持旧 `build:web` 默认行为至候选完整。
- B 的 `tsconfig` 仅包含本地 `src`、构建配置与显式引用的纯 TS 模型。`jsx: preserve`、`jsxImportSource: @zeus-js/zeus`、`types: ["@zeus-js/zeus/jsx", "vite/client"]`、严格模式、bundler 解析。A 保持 `react-jsx`。区分类型和运行时依赖，TS type-only 引入 React TSX 仍可能触发另一套 JSX 的检查，应改用纯类型子路径。两边不能互引渲染入口。
- B 使用 `zeus()`，仅编译本地 Zeus TSX。兼容模块为单独懒加载的普通 `.ts`，通过 React.createElement 生成旧插件树，不能使用由 Zeus 转换的 React JSX。若需引入 React 类型，把桥的声明和编译独立隔开，只向应用暴露纯 TS 句柄。使用打包模块图和浏览器请求双重验证，禁止靠字符串搜索包名证明隔离。
- 生产和开发 base 均为 `/app/`。路由 `basename` 由 `import.meta.env.BASE_URL` 去尾斜线得到 `/app`。配置子路由用 `observability/nodes/:nodeId`，链接交给路由器生成，避免双重 `/app/app`。跨控制台路径使用整页导航。保留 `<div id="root">`、CSP 和现有同源 API/资源代理。Vite 开发代理不能代替真实 Kernel 深链验证。
- A 继续写 `apps/ops-web/dist`。B 的 `build` 写 `apps/ops-web/zeus/dist`，不覆盖 A，缓存和浏览器结果分目录。G4 切换见 [切换手册](05-rollout.md)。不在运行时探测哪套资源可用。
- 更新 `scripts/check-i18n.mjs`、`scripts/check-status-vocabulary.mjs`、`scripts/check-ui-tokens.mjs`、CSS 可达性检查和候选 Tailwind content。覆盖候选 src、两个共享包及实际复用模型。延用 `preflight: false` 和 `data-theme`。检查扫描根存在且文件数大于零，实际生成候选独有的一条工具类。不得为候选新增整目录豁免。

### 可复用和需拆分的文件

| 当前文件 | 复用 | 迁移动作与回归风险 |
| --- | --- | --- |
| [api.ts](../../../packages/platform-client/src/api.ts)、[auth-generation.ts](../../../packages/platform-client/src/auth-generation.ts) | ApiError、请求头、幂等键、票据 | 纯传输层注入翻译与未授权回调，保留旧 api 导出。尤其检查 `api.text` 在发请求前捕获票据，旧文本 401 不能退出新账号 |
| [auth.tsx](../../../packages/platform-client/src/auth.tsx)、[surface.tsx](../../../packages/platform-client/src/surface.tsx)、[workspaces.ts](../../../packages/platform-client/src/workspaces.ts) | 会话规范化、合法跳转、成员列表 DTO | 分离 Hooks、纯规则与存储。登录后补齐应用清单再放行，实时变更按 H2。控制台原调用方无需改成 Zeus |
| [消息目录入口](../../../packages/platform-client/src/i18n/index.tsx)、[主题](../../../packages/ui/src/surface-chrome.tsx) | `en.json`、`zh-CN.json`、插值和主题偏好 | 抽出纯目录、Intl 和初始化规则。候选首屏与切换都走同一套规则。禁用访问根 barrel 引入 React |
| [观测模型](../../../apps/ops-web/src/observability-model.ts)、[来源模型](../../../apps/ops-web/src/sources-model.ts)、[事件模型](../../../apps/ops-web/src/incident-model.ts) | 排序、断点、判态、动作可用性、脱敏 | 复用同一文件和单测。迁出 MessageKey、IndicatorState 等 type-only TSX 耦合。不能把业务 DTO 搬进平台共享包 |
| [调查模型](../../../apps/ops-web/src/investigation-model.ts) 和 `incident-collect.tsx` | 运行、取消、审核参数及采集阶段语义 | 前者有 api 根导入，需传入纯客户端或拆分请求函数。后者分离 Gateway 调用和表单。不得把多阶段采集压成一次可盲重试的操作 |
| [extensions.tsx](../../../packages/ui/src/extensions.tsx) | 贡献校验、拒绝优先级、能力判定、路径匹配 | 提取纯规则，两种宿主跑同一套向量。注册、组件树与脚本加载按 H5 实现 |

## 4. Zeus 适配约定

以下示意只描述资源交接。`openNode` 是按 [H1](../../../contracts/ops-web-host-v1.md) 拟实现的应用函数。类型和编译结果由 Z03/Z09 验证。组件还要处理缺失参数、未授权和空态。

```tsx
const params = useParams()
const [state, setState] = createSignal<ReadState<NodeDetail>>({ phase: 'idle' })

createEffect(() => {
  const scope = activeScope()
  const id = params().nodeId
  setState({ phase: 'idle' })
  if (!scope || !id) return

  const port = openNode(scope, id)
  const stop = port.subscribe(next => setState(next))
  onCleanup(() => {
    stop()
    port.dispose()
  })
  void port.refresh()
})
```

- 关键是 effect 内读取范围和参数。仅在组件初建时解构参数会漏掉 A→B。当 scope 失效先同步遮住旧值，禁止让不匹配的状态参与渲染。查询值、定时器或时间戳不得成为本 effect 的自触发依赖。路由层若有预加载，只预载代码，敏感数据由通过授权的页面加载。
- `@zeus-js/resource` 可试于单次读取，`@zeus-js/query` 仅在确需共享缓存且已验证取消、隔离和清空时引入。试点轮询默认不用二者。若采用 Query，每会话独立 client，注销时依次取消、清空、dispose，不能依靠 Provider 自动回收。`@zeus-js/i18n` 需先验证已有扁平键、命名插值、fallback 和 Intl 一致。验证前保留纯翻译函数与 Zeus locale signal。
- Zeus UI 采用按需 `@zeus-web/button/wc/auto` 加类型入口 `@zeus-web/button/wc` 模式。先 Button、Input 和 Dialog，按实际页面增加 Select、Tabs 等。表格首选语义表格与响应式卡片，Data Grid 为可选对比。行列数组用属性传递，参考 Admin 的 `prop:columns` 和 `ref` 类型辅助。检查真实单元格、列数、键盘、可访问名称和回调次数，不能只检查自定义元素存在。
- 控件包装统一处理受控值、CustomEvent.detail、监听解绑、Shadow DOM 焦点与标签、Esc 与弹窗焦点恢复。`--ow-*` 为唯一语义来源，只将已验证的组件样式变量映射到它。图标采用审核过的静态 SVG 和现有无障碍规则。不能为图标导入整套 React 运行时。
