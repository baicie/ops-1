# Ops Web 宿主行为 v1

**Proposed · 内部前端契约 · 2026-12-17 · OPS-WEB-ZEUS**

由共享客户端、运维应用和扩展兼容模块共同实现。[ADR-039](../docs/adr/ADR-039-ops-session-and-observation.md) 和 [ADR-040](../docs/adr/ADR-040-ops-extension-compatibility.md) 说明选择理由。只约束进程内调用和可观察行为。本文不增加 HTTP 字段、权限、存储、公开插件 API 或生成的 SDK。网络 DTO、错误码和 Manifest 仍以各自源协议为准。下面的英文状态是内部判别值，不可直接显示给用户。

## H1 · 依赖方向和生命周期

| 所有者 | 输入 | 输出与责任 |
| --- | --- | --- |
| dsh · `platform-client` 的无框架子路径 | 同源路径、现有请求参数、AbortSignal、当前会话票据 | 校验的响应或类型化错误，Cookie/CSRF、过期会话保护、纯语言和访问规则。不得导入 React、Zeus 或 UI 根入口 |
| ds · Ops 宿主 | 认证结果、路由参数、权限、可见性和用户动作 | 唯一会话控制器、唯一主路由器，每个范围一个取消句柄。组件只取授权状态，不接收 CSRF 值 |
| ds · 业务资源 | 已授权的路由身份、查询参数和允许的读取函数 | 一份只读快照、刷新动作、幂等的 dispose。不得把整个业务对象放入 URL、持久化介质或诊断日志 |
| ds · 扩展桥 | 经宿主验证的贡献、资产定位、仅此插件的 host 和专属容器 | 当前展示或局部错误，可撤销的挂载。只允许经 Gateway 调用已绑定的插件 |

`api` 等现有 React 导出保持源兼容。以下为调用双方应满足的最小形状，类型名允许按仓库命名对齐。实现前变更字段含义、生命周期或兼容性须先修订本契约。

```ts
type RequestScope = Readonly<{
  sessionEpoch: number
  grantEpoch: number
  resource: string
  workspaceId?: string
  entityId?: string
  variant?: string
}>

type ReadFailure =
  | { kind: 'http', status: number, code: string, requestId?: string }
  | { kind: 'timeout' | 'offline' | 'invalid' }

type ReadState<T> =
  | { phase: 'idle' | 'loading' | 'empty' | 'disposed' }
  | { phase: 'ready', value: T, receivedAt: string, refreshing: boolean }
  | { phase: 'stale', value: T, receivedAt: string, error: ReadFailure }
  | { phase: 'denied' | 'missing' | 'error', error: ReadFailure }

type ReadPort<T> = {
  current(): ReadState<T>
  subscribe(notify: (state: ReadState<T>) => void): () => void
  refresh(): Promise<void>
  dispose(): void
}
```

`current` 同步返回最新状态，subscribe 订阅后续变更并返回幂等解绑。初始化为 idle，授权后触发首读。refresh 合并同键在途请求，由状态交付失败，完成或被取消后结束等待。dispose 同步停止调度并清空，终态 disposed，无后续通知，refresh 为空操作。每次身份变重新创建实例。empty 只表示确认成功且业务集合为空，快照里的 NO_DATA、PARTIAL、UNKNOWN、DISABLED 仍是有语义的数据。receivedAt 是客户端 UTC ISO 8601 接收时间，仅供断联判断。

## H2 · 身份和导航

1. 启动只探测一次 `GET /api/v1/auth/me`。登录沿用 `POST /api/v1/auth/login`。登录返回的 user、csrfToken、access 归入新会话，应用授权清单若缺失，单飞调用 me 后再放行业务读。旧启动探测不能覆盖登录。`access.allowedSurfaces`、`access.capabilities` 控制导航，`applications.applications[]` 按 `applicationId=opsweave.ops` 找到应用及 permissions，`applications.denied[]` 表示明确拒绝。缺失、格式错误、不可判定或不在授权清单时关闭数据入口，提供重验。既有 React 的 surface 缺失兼容值不能推导应用授权。
2. 开放工作空间需 workspace 表面与对应能力和真实应用 grant。需要额外动词的功能逐项检查。`GET /api/v1/business-workspaces` 的加载中、失败、空集和有成员分开处理。仅需应用授权的节点投影不杜撰 workspaceId。成员身份、业务对象权限、角色和应用授权不能互换。
3. 会话建立、替换、退出或当前 401 先递增 sessionEpoch，再取消读、清除敏感缓存与旧 CSRF，销毁插件和旧订阅，按新会话设置内存凭据。账号变更时清空上个所有者的导航记录。退出使用当前有效 CSRF 发一次 `POST /api/v1/auth/logout`，本地立即封闭访问，失败提示服务端会话未确认结束，禁止直接重开旧页面。
4. 进入受保护路由、重新可见、恢复旧页签以及收到授权拒绝时复验。权限集变化递增 grantEpoch，清除不再可见的内容，后续请求仍由服务端判定。用户未操作时对此前台驻留会话最多每 60s 单飞复验一次，未确认时暂停敏感操作。跨标签页通知仅触发失效与重验，消息不得携带或授予身份。禁止后台静默预取受保护内容。
5. 只接受本应用白名单内的同源返回地址，拒绝绝对外链、双斜线、反斜线、控制字符、路径逃逸与二次解码。非法路径使用合法首页。页面记忆沿用 `opsweave-surface`、`opsweave-surface-owner` 与 `opsweave-surface-path:workspace`，仅保留验证通过的路径。跨表面用整页导航。

## H3 · 读取、撤销和资源上限

- 请求前获取会话票据，包含文本证据读取的成功、异常和 401 分支。请求键用结构化元组构造，含 H1 的各字段。variant 为规范化筛选、窗口或子资源。另维护实例代次和单调请求序号，A→B→A 也不能复用旧 A。时间窗口在发出时固定，图表与本批响应一起提交。
- 切键或销毁的顺序为失效、撤销计时与请求、清快照及选中项、按新键发起。所有异步分支，包括解析、错误、finally、重试回调和脚本加载，回写前核对会话、授权、实例和请求序号。旧票据的 401 不得登出新用户。当前身份确认失效由会话控制器统一处理。
- 读取受保护同源资源使用 `credentials: same-origin`，不进持久缓存。单键最多一个在途。页面业务读最多并发 4 个，最多等候 8 个已合并的当前键，取消时清队列，满额提示稍后重试。身份复验独立单飞。默认只读超时 5s，证据文本与一次插件脚本加载上限 10s。页面隐藏暂停轮询、撤销在途读，恢复时先重验再立即刷新。对每个活动键最多保留一份响应，离开即清理，历史样本每次最多 500 行，不无限增长。
- 一次性读取没有自动重试。周期读取非授权类临时失败，按正常间隔的 2、4、8 倍逐步退避，上限 60s，成功后复位。429 尊重更长的 Retry-After，暂停期间不发送请求。独立领域已有更严规则时从其规则。不得叠加 Query 自动重取、路由 loader 与页面定时任务。

| 输入 | 处置 | 禁止结果 |
| --- | --- | --- |
| 2xx 且结构有效 | 提交当前范围的新快照。空集合单独处理，保留字段中的空值与来源时间 | 把 HTTP 200 等同健康、用当前时间补采样 |
| 401 且会话有效票据匹配 | 结束当前会话，清所有受保护内容，去登录。登录请求本身的凭据拒绝留在表单 | 让旧会话响应清掉新账号 |
| 403 或范围外 404 | 同步清相关资源、复制源、选中和计时器，明确应用被拒时清所有 Ops 内容。对象 404 不泄漏存在性。独立审计拒绝仅关闭审计面板 | 继续展示旧值、换用平台 API、把拒绝算空 |
| 断网、超时、429、5xx、无效响应 | 首次错误明确展示。只允许同范围曾成功的数据带 stale 和时间展示，当前健康标识失效。验证失败不猜测会话已注销 | 伪造成功、fallback 到 fixture、显示服务器原文 |
| 主动切换、取消、旧序号 | 无用户错误，无成功回写，不重置新请求 loading | 把主动 abort 当超时重试 |

## H4 · 写入与结果不确定

沿用当前接口的方法、CSRF、Idempotency-Key、revision 和业务输入。跨资源写由受信服务端验证，禁止增加角色、租户、密钥或自报权限字段。一个用户动作一个提交锁和逻辑键，仅对支持该键的路径复用。同一提交期间禁用重复入口。默认前台等待 15s，长任务沿用已约定预算，超时或离页不等于服务端取消。

| 情形 | 后续行为 |
| --- | --- |
| 成功 | 按返回的对象和当前范围读回新版本，异步任务按任务状态判定，202 不代表完成 |
| 409 | 提示版本冲突，重新读取并要求用户基于新版本确认，不强制覆盖 |
| 401/403/404 | 执行 H3 清理，禁止旧会话继续写。CSRF_FAILED 要求重验，禁止自动重放 |
| 连接丢失、超时、服务端结果不明 | 标为结果待核实，先查对象、时间线或运行记录。不能确定则保留未知并交人工核实。刷新、重登录、回滚和插件重载均不得自动重发 |

## H5 · 存量扩展边界

`GET /api/v1/extensions` 的服务端拒绝优先。仅允许符合 workspace v2 命名空间、surface/capabilities、可达路径和资产信任校验的贡献。v1 `/ext/…` 仍归 admin。匹配最长完整路径段，歧义拒绝。当前作用域额外绑定 pluginId、version、activationRevision、贡献 id 和资产身份。

`metadata → denied | loading → mounted | failed → disposed`。宿主最多一个可见根。准入前禁止下载脚本。加载结束再次核验当前范围与注册归属。沿用原有全局注册和 host 形状，只交付 pluginId、version、activationRevision 和限定的 api.get/post。旧 host 在销毁后立即拒绝新调用，迟到的结果不得更新界面。不得将路径拼接成外站、跨插件或管理接口。

换路由或禁用时卸载根、撤销订阅、监听和待执行任务。已经执行的脚本无法被可靠移除，主体或修订变化、超时脚本可能迟到、全局注册冲突时先关闭交互，再要求重新加载文档并重验。禁止沿用内存中的旧实现。错误只影响该扩展，未知身份和不可信代码必须拒绝。此契约未新增公开的 `mount` 或 `unmount` 方法。

## 兼容与验收

React 客户端原路径和行为作为兼容测试输入。Zeus 候选需要具备完整应用授权和观测窗口语义的后端。缺少时拒绝推广，恢复已验证的 React 完整制品。不得以静默放宽权限兼容旧内核。对应 [验证矩阵](../docs/design/ops-web-zeus/04-verification.md)，版本或行为变更需先更新契约和 ADR。
