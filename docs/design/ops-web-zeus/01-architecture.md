# 01 · 双应用与扩展的编译边界

[总览](README.md) · [ADR-051](../../adr/ADR-051-zeus-only.md) · [宿主契约](../../../contracts/ui-zeus-host-v1.md) · [工作区](../../../pnpm-workspace.yaml)

## 1. 入口和输出

| 包 | 源码 | 交付 |
| --- | --- | --- |
| `@opsweave/platform-console` | [控制台](../../../apps/platform-console/zeus/src/main.tsx)，含流程画布 | `apps/platform-console/dist`，平台和完整镜像均挂载至 `/admin` |
| `@opsweave/ops-web` | [运维端](../../../apps/ops-web/zeus/src/main.tsx)，含观测、事件与调查 | `apps/ops-web/dist`，仅完整镜像挂载至 `/app` |
| 自有插件 | `plugins/{hello-ops,data-catalog,data-integration}/web` | 独立原生脚本，按[包格式](../../../contracts/package-layout.md)签名、校验、激活 |

各应用在包根配置 Vite、TypeScript 与 Tailwind。应用内 `zeus/src`、`zeus/tests` 分别放渲染代码和测试，`src` 保留可复用模型。不存在嵌套构建包。两端各自持有路由、鉴权状态、资源生命周期和样式入口，跨端导航重新请求目标文档。

## 2. 依赖与权限

- [共享客户端](../../../packages/platform-client/src/core)负责同源请求、授权语义和消息格式。客户端校验不替代 Gateway。清理旧身份、迟到数据和未决请求，写入结果不明先查证。
- [共享组件](../../../packages/ui/src/zeus)提供原生控件和扩展宿主。只接受受信、匹配应用和激活版本的 `frontend/remoteEntry.zeus-v1.js`。拒绝不支持的入口时不下载脚本。禁止共享令牌、跨应用源码引用和绕开 Gateway。
- 共享层不能反向依赖应用。UI 仅消费既有服务，协议、权限、数据库和部署角色保持不变。

## 3. 编译与验证

使用根锁文件和冻结安装，组件使用 Zeus 的 JSX 类型与 Vite 插件。工作区排除未使用的第三方框架适配器。检查安装树、入口图和所有异步块，失败时中止。精简构建不依赖运维应用。构建和浏览器命令见[验证记录](../../ui/zeus-only.md)，部署操作见[手册](05-rollout.md)。

## 4. Zeus 适配约定

以下示意只描述资源交接。`openNode` 是按 [H1](../../../contracts/ops-web-host-v1.md) 表示的示例函数。类型和编译结果由 Z03/Z09 验证。组件还要处理缺失参数、未授权和空态。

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
- 控件包装统一处理受控值、CustomEvent.detail、监听解绑、Shadow DOM 焦点与标签、Esc 与弹窗焦点恢复。`--ow-*` 为唯一语义来源，只将已验证的组件样式变量映射到它。图标采用审核过的静态 SVG 和现有无障碍规则。图标不引入额外渲染器。
