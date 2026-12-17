# 01 · 从已有代码走到第一个可观测服务

[总览](README.md) / [接口与判定](../../../contracts/cluster-observation-v1.md) / [存储](02-storage-and-recovery.md) / [任务](04-work-packages.md)

## 一、基线走读和首批改动

以下定位以 `17b2297c` 为准。行号用于快速查找，合入其他分支后以函数及 SQL 复核。所有新增名称为候选。

| 基线入口 | 读到的事实 | 开发动作与禁止扩张 |
| --- | --- | --- |
| [main.rs](../../../apps/kernel/src/main.rs) 30–108、[Cargo.toml](../../../apps/kernel/Cargo.toml) | Ops 模块和 automation worker 已按 feature 条件编译 | 同级新增 `ops_clusters/mod.rs`，在 Ops 初始化后装配服务。不要在 Core Config、AppState 塞业务 DTO，路由用分支局部 Extension 共享句柄 |
| [routes.rs](../../../apps/kernel/src/routes.rs) 454–541、[applications.rs](../../../apps/kernel/src/applications.rs) 158–245、[auth.rs](../../../apps/kernel/src/auth.rs) 120–201 | auth/CSRF 先包裹 protected，ops_application 后合入。后者的应用中间件依赖前者插入的 AuthUser | **H1 已复现 401**。先加真实会话回归，再在加会话层之前把带 grant 层的 Ops router merge 到 protected。最终请求顺序 auth → CSRF → 应用 → 动词 → workspace。不要把 public 的登录、Node 心跳纳入会话层 |
| [0035](../../../apps/kernel/migrations/0035_applications_and_grants.sql)、[0036](../../../apps/kernel/migrations/0036_admin_holds_console_grant.sql)、[scope.rs](../../../apps/kernel/src/scope.rs) | 0035 主要是既有账号的空动词授权，0036 处理 console 管理员。DataScope::resolve 逐次查成员 | 先验证新建账号如何拿到实际应用动词。用 require_application_permission，DataScope::may_enter 与查询内成员谓词。不得通过扩展角色、统一开通或移除应用门禁修复 401 |
| [ops_observability.rs](../../../apps/kernel/src/ops_observability.rs) 80 起、[测试](../../../tests/ui/observability-surface.spec.ts) 256 起 | 目前 Fleet 读 nodes 与 plugin_instances。现有页面测试会拦截部分接口 | 保留旧路由及语义，单独做外部集群读模型，真实验收不用拦截 |
| [telemetry_sources.rs](../../../apps/kernel/src/telemetry_sources.rs) 89–154、[0026](../../../apps/kernel/migrations/0026_g13b0_source_registry_and_event_identity.sql) 41 起 | 管理端列表包含 endpoint 和 secretRef。配置同步会禁用清单外条目 | Ops 模块只解析新批准清单。遵循同样的“部署权威、撤销留痕”。不把全局来源列表下发，不使用假 secret |
| [gateway.rs](../../../apps/kernel/src/gateway.rs) 349 起、[automation_flow.rs](../../../apps/kernel/src/automation_flow.rs) 58–166 | Gateway 当前有多条候选。自动化有按实例代理的先例，函数是私有并带特定身份 | 在 gateway 抽一个通用的“按插件和节点解析内部有效路由”接口，共用候选谓词，不直接调用私有 automation::post。拒绝任意实例和隐式跨节点重试 |
| [signing.rs](../../../apps/kernel/src/signing.rs)、[capabilities.rs](../../../apps/kernel/src/capabilities.rs) 536–580、[docker.rs](../../../apps/node/src/docker.rs) 661 | 已能注入验签公钥和插件、版本、实例标识 | 复用密钥分发，部署核验这四项真实进入容器。Node generation 仅在派发/提交由受信端核对。禁止将已有调用方 HMAC 当成探测签名 |
| [Node api.rs](../../../apps/node/src/api.rs) 70–208、[state.rs](../../../apps/kernel/src/state.rs) | Node 代理鉴权、隔离，转发时允许 Starting 或 Ready，有既有响应上限。Kernel client 已禁重定向 | 新调用只选 READY，单独约束整次 RPC 与响应体。Node 层更大上限仍须实测。Kernel 对插件回包限制不等于 Node 内部也只缓冲 2 KiB |
| [opsctl](../../../apps/opsctl/src/main.rs) 149–242、[Ops Web](../../../apps/ops-web/src/App.tsx) | 已有本机会话、GET/POST 封装，观测下已有机队和节点 | 新 CLI 添加只对同一可信 origin 的 PUT 和配置读回。Ops Web 使用独立子路由，不增加 Console 静态业务路由 |

### 基线会话回归与验收门槛

2026-12-16 在 `17b2297c` 上，用全新隔离 PostgreSQL 17.10、未修改的完整 Kernel 和真实 HTTP Cookie 会话检查。没有前端请求拦截，也没有沿用其他环境的身份。以下是基线记录，H1 未修复。

| 顺序 | 同一会话执行的操作 | 实测 |
| --- | --- | --- |
| 1 | 登录后读取 `/api/v1/auth/me` | 200 |
| 2 | 新建测试工作空间、加入该成员，读取应用列表 | 两次写均 201，应用列表只有 Console。成员资格和应用授权独立 |
| 3 | 在隔离测试库为该用户设置显式 Ops grant，重新读取应用和工作空间 | 两项均 200，应用列表含 Ops，工作空间包含当前成员 |
| 4 | 读取 `/api/v1/apps/opsweave.ops/observability/fleet` 与 `/api/v1/apps/opsweave.ops/incidents` | 均为 401 UNAUTHENTICATED，预期 200 |
| 5 | 对照读取 `/api/v1/incidents` 和 `/api/v1/auth/me` | 均为 200，同一会话仍有效 |

[路由组合](../../../apps/kernel/src/routes.rs) 先包装 protected 分支，后面单独合入的 ops_application 没有获得这两个中间件。[应用门禁](../../../apps/kernel/src/applications.rs) 依赖请求扩展中的 AuthUser。原有 [页面测试](../../../tests/ui/observability-surface.spec.ts) 通过路由拦截验证展示，不覆盖这条请求链。

**H1 交付条件**。提交覆盖真实 Router 与登录会话的回归用例，先重现上述失败再修复。无登录 401、合法登录无 grant 403、有效 grant 200、Cookie 写缺 CSRF 403。验证原有公开端点、旧路径和精简构建行为不变。H5 另测新动词与工作空间。不得通过跳过授权或切换到旧路径使新接口测试通过。

**覆盖缺口。** 同一基线在隔离 PG 上执行 Kernel 测试，默认构建 423 项、精简构建 256 项通过。Ops Web 236 项单元测试通过且构建完成。Vite 报告压缩前的主 JS 产物为 947.15 kB。新增页面优先按路由懒加载，记录首屏 JS 前后差值。这些检查未发现上述会话回归，H1 必须保留独立的端到端请求测试。

## 二、模块边界

```text
部署管理员 ──只读批准文件──→ Ops.policy ─────────────────────┐
接入管理员 ──opsctl──┐                                      │
值班人员 ──Ops Web───┴→ Session / CSRF / App Grant / Scope │
                                    │                      ↓
                            Ops HTTP + service → PG repository ← Ops worker
                                                      │            │
                                           ops_observe 表与审计    ↓
                                                   Core Gateway 有效路由
                                                                  │
                                            Node private proxy ────┘
                                                  ↓         ↑ 原路返回
                                   签名 OCI http-probe ──GET──→ 获准服务
```

依赖方向为 Ops → 平台通用能力。Core 不引用 Cluster、Target、Profile、ProbeResult 和状态聚合。插件不读 Ops/Kernel 表，不管理用户。Collector 是逻辑采集位置，同一位置的实例升级不会新建目标。Workspace → Cluster → Target 是业务资源树，Profile → Collector → Node → 当前实例是执行关系。资源树没有 Node 外键。目标既不加入调度，也不接收停止或配置命令。

### 建议代码落点

| 目录或文件 | 一个职责 | 交接给下一层的值 |
| --- | --- | --- |
| `apps/kernel/src/ops_clusters/{mod,policy}.rs` | 解析运行模式、只读策略，启动和关闭，配置失败隔离 | Disabled、Unavailable 或持有不可变策略快照与服务句柄 |
| `ops_clusters/{http,service}.rs` | 分离请求错误、权限、期望配置、查询投影 | 已授权作用域、强类型请求、稳定 AppError |
| `ops_clusters/{repository,pg}.rs` | 领取、结算、保留、查询、审计同事务 | 只接收有界对象，返回快照或版本冲突。SQLx 类型不出 PG 实现边界 |
| `ops_clusters/{worker,dispatch}.rs` | 周期调度、路由检查、签发、限流与过期处理 | 一次原始事实或采集失败码 |
| `ops_clusters/projection.rs` | 纯函数计算当前状态、覆盖与原因 | 输入 asOf、模式、绑定、路由和事实，输出只读 DTO |
| `apps/kernel/src/gateway.rs` | 提取与复用有效路由和节点端点校验 | 受限内部快照，敏感令牌不序列化、不 Debug |
| `plugins/http-probe/backend/` | Runtime、票据验证、单次读头。建议沿用仓库 Node.js 22 ESM 和内建 crypto/https | 序列化 ProbeResult，无 Raw error |
| `apps/opsctl/src/clusters.rs` | 校验本地配置文件、应用与核对、非零退出码 | 一条脱敏回执，超时先核对 |
| `apps/ops-web/src/clusters/` | 查询、导航、展示、测试 | 不 import Console 或把业务类型放入共享客户端 |

Rust 的 DTO 遵循现有写法，例如 `#[derive(Deserialize)] #[serde(rename_all = "camelCase", deny_unknown_fields)]`。入参先过有界字节与重复键检查，再转强类型。SQL 使用绑定参数与显式列。Rust 错误稳定码复用 `AppError::new`。TS 由源协议生成或以契约样例校验边界，状态映射用穷尽分支。新增依赖需单独说明锁文件、理由和成本，首版优先用现有依赖。
## 三、运行顺序和关键不变量

### 1. 提交三个目标

1. 平台预先登记采集 Node，安装插件，验证发布者与实际实例。部署管理员批准明确目的地。策略加载时核验文件为只读普通文件、大小、权限、来源目录、结构、引用和唯一性。拆分策略目录和 CLI 输入目录。浏览器无任意地址录入。配置原文不入日志。
2. 接入管理员拿到 workspaceId、profileId 和公开别名。生成一次 clusterId 与三个 targetId，写入受版本控制的**私有现场配置**。opsctl 仅向已有会话所指的可信 origin 发送数据，拒绝跳转或 CLI URL 与 session.url 不同。先验证模板，不把 token 和端点打印到命令行。
3. PUT 到工作空间下的资源。核验应用动词、成员、admin、策略、版本和数量。同一 PG 事务写配置、绑定与审计。只有所有目标均通过才提交。失败不会让 A 已在采、B 和 C 未登记。提交成功返回配置回执，此时还没有健康结论。
4. CLI 成功后 GET configuration 比对。断网时先读取，若无法确认则以“结果未知”退出，保留原文件和 ID。二次执行不会重复注册。首个目标在下一次调度机会可领取，无需 UI 刷新触发。

### 2. 到期执行一次

| 顺序 | 操作与校验 | 失败后怎么走 |
| --- | --- | --- |
| ① | 每秒刷新指定 Node 上该插件的有效路由。必须 ACTIVE、可信 publisher、当前 deployment、实例 START + READY、节点 READY 未撤销、心跳在配置窗内、endpoint 合法。插件/包/部署标识相符，且在指定节点恰好一条 | 无路由则屏蔽旧健康，不改为其他节点。多条视作歧义，给部署诊断，不随机挑选 |
| ② | 按到期顺序先拿并发许可，再做 [短事务领取](02-storage-and-recovery.md)。绑定、策略、路由和代次一同快照 | 无容量不堆任务，下一 tick 再从到期队列选。超出窗口计缺口 |
| ③ | 提交领取后再查当前授权和路由，签发单次票据。经 Node `/internal/v1/proxy/{instanceId}/internal/http-probe/v1/run` 发送。沿用 Node data token、requestId 和激活代次头，禁用 HTTP 自动重试与重定向 | 不匹配则取消，禁止把授权交给另一个实例。超时只记采集错误 |
| ④ | 插件校验票据、接收时限、实例、地址、重放、并发。按批准主机和固定 IPv4 发出 GET。结果经同一响应返回 | 目标响应和代理响应分两层解析。TLS、连接、协议和超时保留分类。目标响应头、正文和异常原文一律不出插件 |
| ⑤ | Kernel 统一 4 秒 deadline 包裹 send + 有界流读取，使用 `opsweave_http_body_guard::read_bounded`，校验体积、类型、枚举、attemptId 和时间。对账后以短事务结算 | 解析错误转 BAD_RESULT，迟到与失效结果丢弃并计数。无持久回执时由过期扫描收口。禁写 Incident/Evidence |
| ⑥ | 页面单次查询读取同一快照，按契约计算状态。详情页和列表按各自 asOf 显示 | 查询失败显示读取失败，缓存只能作为历史，禁止 fallback 到 Fleet、插件列表或 mock |

### 3. 生命周期和权限变化

- **改名**仅提升配置 revision。**迁移采集点**先批准新位置和新 profile，核验部署，在同一批次切换全部启用目标。原位置的历史保留。启用目标横跨两处时拒绝整批。新位置尚无路由显示 UNKNOWN。因当前只支持一个活动位置，涉及多个集群时先停各集群，再按新位置逐个启用，记录观测空窗。
- **单用户撤权**清除该用户的读/管理权限，不影响被授权的定时任务。**停用目标/撤销策略/禁用应用或插件**阻止相应任务和新结果生效。应用 disabled 由平台 grant 查询和 worker 路由刷新分别检查，重新 enabled 要求重新采样。
- **Node 失联**触发路由摘除或过期。现有心跳窗口以服务配置为准，默认约 25 秒，Node 控制租约约 30 秒。两者与业务样本 90 秒失鲜窗口分开。恢复按 [ADR-011](../../adr/ADR-011-node-lease-and-data-endpoint-policy.md) 处理隔离。不能承诺隔离后自动恢复。测试中同时从独立位置确认外部服务继续存活。

## 四、插件交付和威胁评审

[Manifest 样例](../../../contracts/examples/cluster-observation-v1.json) 仅作结构验证。业务动作不作为公共 Capability，provides、requires、permissions 均为空，frontend=null。Runtime v1 的 startup 校验环境与密钥，live 检查进程，ready 检查能否验证请求、是否正在排空。**就绪不能取决于被观测服务 200**。环境检查拒绝注入插件数据库、业务密钥或私有适配器密钥。容器可能仍有通用 caller context 配置，插件不得据此接受请求。打包沿用 [已有插件脚本](../../../scripts/build-zabbix-plugin.sh) 的组装流程，独立镜像、真实 digest 与签名，锁定基础镜像，提供 SBOM、架构、扫描与回退包。运行时非 root、无 host network、无宿主 socket 或任意挂载。部署与激活分离。

| 风险 | 防线 | 必须留存的证据 |
| --- | --- | --- |
| 把系统用作任意网络请求入口 | 只有部署策略含目的地，票据完整绑定，固定连接 IP，禁重定向，隔离网段精确放行 | 未批准目的地的受控监听器收到 0 次，批准者收到一次。容器出站限制的独立核验 |
| 伪造实例或跨租户 | 无用户会话代理探测，验签、作用域、Node generation、activation、绑定和提交前复核 | 篡改／换代均拒绝，本目标无错误写入。无权用户响应无名称、计数、地址 |
| 滥用密钥或泄漏 | 公钥下发和最小字段，Node 数据令牌止于代理。签名票据是敏感信息。AdminOnly 审计可能全局可见，只保留不可反查的关联标识 | 用合成标记核对日志、错误、审计、HAR、截图和容器环境，禁止记录生产明文 |
| 插件异常或不诚实 | 已审核受信发布者、真实容器限额、严格回包、预期目标对照 | 不把 ProbeResult 标为 SOURCE_ATTESTED。发现不符立即停采，保留版本和请求关联 |
| 控制端不可用 | 单节点预算、短时授权、无持久离线任务 | 进程断开后除已在途请求无后续采样，服务自身持续响应 |

**第二阶段接口边界。** 将来用 workspaceId + targetId + 绑定代次 + seq 消费已结算的探测事实。先明确 HTTP_PROBE 的真实来源注册、事件签名和幂等，统一修改 0026 后续约束、incident OpenAPI 和 telemetry_events 的来源赋值。不得把一次 503 写成 Zabbix 事件或自动关闭工单。
