# Cluster observation v1 · 协议与失败语义

隔离试点实施基线，默认关闭，未通过实机验收前不可据此宣称可用。变更依据 [ADR-034](../docs/adr/ADR-034-cluster-resource-boundary.md)、[ADR-035](../docs/adr/ADR-035-http-probe-execution.md)、[ADR-036](../docs/adr/ADR-036-observation-consistency.md)。[Ops OpenAPI](openapi/ops-clusters-v1.yaml) 和 [内部采集 OpenAPI](openapi/http-probe-v1.yaml) 定位请求，[JSON Schema](schema/cluster-observation.v1.schema.json) 定义线格式。跨字段、时序与权限以本文为准。[fixtures](examples/cluster-observation-v1.json) 含虚构 IP、授权和结果，不得用于真实接入。

### 试点兼容边界

初始试点定义四个应用操作和一个内部操作。第 6 节增加仅限隔离环境的第五个应用操作。保留既有业务路由、Runtime v1 与用户授权默认值。停用或回退只停止新的派发，保留独立账本，禁止把旧二进制无法读取的表自动降级。仅对获准目标显式启用。部署方使用独立网络出口策略和 TLS 信任，不能通过接口指定新目的地或传入宿主认证材料。

## 1. 受控配置

- `OPSWEAVE_CLUSTER_OBSERVATION_MODE` 只接受 `off`（缺省）、`read`、`collect`。off 不迁移、不派发，对有权会话返回 404 `OBSERVATION_DISABLED`。read 可迁移与读，不派发也不允许配置 PUT，返回 409 `OBSERVATION_READ_ONLY`。collect 校验策略、迁移、同步授权后才启用。未知模式、迁移失败、策略整体无效或启动检查失败只关闭本子系统并报告 503 `OBSERVATION_UNAVAILABLE`，禁止回退旧策略。平台精简构建不加载该模块，端点为 404 `BUSINESS_ROUTE_NOT_BUILT`。
- collect 必需 `OPSWEAVE_HTTP_PROBE_POLICY_FILE`，由部署管理员提供只读绝对路径，≤64 KiB UTF-8 JSON，根为 Policy，仅装入一个工作空间。单 Kernel 启动加载，不热更新，**撤销以停旧进程并成功切换策略为界**。先停采再换文件，紧急撤销同时封禁出站。旧策略不随备份自动启用。配置错误日志仅允许稳定码和字段序号。
- 一个 Collector 对应一个固定 Node，允许预登记备选，但当前仅一处采集位置可有启用绑定。插件固定 `opsweave.http-probe`。Profile 指定 collectorId 和确切 Destination。引用必须在同一工作空间闭合。collectorId 对应的 nodeId、profileId 对应的目的地与采集位置均不可改绑，新目的地用新 ID。相同 ID 具有不同含义时报 `POLICY_ID_REUSED`。ID 重复、悬空引用、同一采集点重复目的地、失效工作空间或不存在的 Node 使整份策略拒绝。节点已登记但离线只影响可用性。撤下 profile 令相关绑定失效，不删除历史。恢复同一策略也须等新样本。
- 仅允许部署批准的 IPv4 字面地址与端口，host 为小写 ASCII DNS 名，仅用于 Host、SNI 与证书核验，插件直接连接指定 IPv4，禁止再次解析、代理、重定向和连接回退。地址按规范十进制四段解析，拒绝前导零及非单播、回环、链路本地、未指定、保留地址、元数据与平台管理地址。私网逐个地址审批并由网络层限定。path 必须以 / 开始，仅允许 Schema 中字符，拒绝双斜线和点段。禁止 query、fragment、userinfo、任意 Header、认证和正文。TLS=VERIFY 仅 HTTPS，校验证书链及主机。TEST_PLAINTEXT 仅隔离 fixture 的 HTTP，Kernel 与插件均需 `OPSWEAVE_ALLOW_INSECURE_SOURCE_ENDPOINTS=1`，禁止生产使用及关闭 HTTPS 校验。
- 配置文件、请求、响应、票据拒绝重复 JSON 键、未知字段、非法 UUID、非法字符、非法时间。业务实体与尝试 ID 为规范小写 UUID，枚举形式的 pluginId 和 requestId 依各自定义。name 为经 trim 的 1–64 个 Unicode 标量，拒绝控制字符、方向覆盖符、URL 和凭据信息，按原始字符精确比较。别名只使用可公开业务名。时间均为 UTC ISO 8601，结尾 Z，精度毫秒。整数不超过 2^53−1。

### 三服务试点的本机模板

`opsctl cluster template --file <新文件>` 仅在本机生成一次三目标草稿。进入命令时记录 UTC 毫秒时间，离线生成独立的 clusterId 和三个 targetId。文件为 ApplyCluster 的待填结构，expectedRevision=0，三个目标按 ID 排序并启用。所有名称和 profileId 均留空，补齐前 apply 必须以 2 拒绝。命令不读登录态，不联网，不申请授权，不创建服务器资源。

标准输出为一行本机 JSON 回执，字段为 `startedAt`、`clusterId`、`targetIds`（三项，顺序与草稿一致）。回执仅供操作人核对身份和计时，不能作为授权或采集证据。使用受控私有目录；Unix 新文件权限至多 0600。已有文件和符号链接以 2 拒绝，不改原件。创建或写入失败以 1 退出，不输出成功回执。保留未确认文件，禁止自动覆盖和重生成。旧版 CLI 不支持 template，可继续使用原有 apply 和 get-config。线协议、服务端兼容性和配置权限均不变。

## 2. 管理与查询

1. 先验证会话，Cookie 变更请求须带 CSRF。再校验 `opsweave.ops` enabled + grant + `clusters.read`。读取配置和 PUT 还需 admin + `clusters.manage`。每次基于当前用户重读成员关系，授权外工作空间、详情路径错配和不存在的对象统一 404 `CLUSTER_NOT_FOUND`。无成员的管理员无业务特权。每个查询及联表都约束 workspaceId。用户撤权影响下次访问，持续采集由部署授权和启用配置决定。
2. 资源路径中的 clusterId、目标的 targetId 由接入方离线生成 UUID。首次 PUT `expectedRevision=0`，成功为 201、revision=1。之后 PUT 以配置 GET 回读的 revision 作前置，成功为 200，变更加一。同一工作空间最多 10 个集群、部署最多 20 个已登记目标（含停用）。一个集群 1–20 个目标。列表不分页，按 clusterId 排序，目标按 targetId 排序。空列表返回 200 和空数组。禁止静默截断。容量到顶拒绝新增，允许修改和停用。
3. PUT 是**完整期望配置**，已有 targetId 不许遗漏。退出用 enabled=false，保留 ID 和旧事实。改名不换 ID。禁止迁移目标到其他集群，禁止复用 ID 指代另一业务。一个集群内目标名唯一，工作空间内集群名唯一。一个 profile 只能有一个启用目标。包括停用目标在内的新引用，以及启用或更换的 profile 必须获批，原引用失效时仍可保留原 ID 停用。策略审批通过而实例暂时不在线时允许登记，结果显示采集不可用。
4. 在同一事务内重验访问、校验引用和唯一性，对目标按 ID 排序后比较 **name + 全量目标的 id/name/profileId/enabled**。内容与现状相同且 expectedRevision ≤ 当前值则 200 `UNCHANGED`，不重复写入、不触发探测。否则版本不匹配 409。首次创建同 ID 的竞争者也执行相同判定，禁止泄露其他工作空间 ID。客户端超时先 GET configuration，比对完整期望。完全相同才可确认，否则标记未确认并人工对账。不得自动覆盖并发版本。服务端出错不部分应用。
5. 列表和详情同一次响应共享数据库时间 asOf、同一读快照。Cache-Control 为 private, no-store。配置读回只有 ID、名字、开关与版本。普通读无 profileId、地址、nodeId、instanceId、原始错误、证书、票据或响应正文。所有读均不触发网络探测。

## 3. 内部票据与探测

试点在派发、结算及读取时核对已验证的安装包、单副本的槽位 0、部署代次和非空 `nodeSelector` 与实际 Node 标签的一致性。缺失或不一致时无可用采集路由。旧部署须先在 read 模式核对选择条件并重新部署到获准节点。HTTP 客户端禁用环境代理、自动重试和重定向。

仅 Ops 调度者经已授权 Node 数据代理发送 `POST /internal/http-probe/v1/run`。节点实例和外层 Bearer 由平台选择。插件只接受一个 JSON 字段 ticket，Content-Type 为 application/json，禁止请求参数。部署 Manifest 的公共业务前缀为 `/api/http-probe`，其中不开放探测动作。Runtime、Node proxy 与旧身份格式保持原样。

- 票据格式 `owp1.<payload>.<sig>`。payload 是 Claims 的 UTF-8 JSON 原始字节经 base64url 无填充编码，sig 是 Ed25519 对 ASCII 字节 `owp1.<payload>` 的签名，同样编码，无换行。签名基于传输段，禁止先反序列化再重排签名。使用 `signing::signing_key` 和已有 `OPSWEAVE_AUTOMATION_PUBLIC_KEY`。先限长并验签，再严格解码字段。不得打印票据。
- 固定 aud、op、pluginId 和 v。instanceId、pluginId、pluginVersion 必须匹配容器的三个身份环境变量。workspace、目标、绑定、采集位置、实例、Node 及激活代次由签发者从权威行装配。插件无权改写或声明这些值。节点代次与激活代次由派发者在发送和结算时核对，不能只靠插件比对客户端 Header。attemptId 同时是单次 nonce。
- expiresAt = issuedAt + 5s。接收允许最多提前 1s，无过期宽限。有效期应覆盖剩余探测预算，否则拒绝。进程内原子登记 attemptId 至 expiresAt 后 1s，缓存最多 128 条，已使用返回 409，满则 429，不可挤掉仍有效条目。重启后缓存会丢失，持久去重由调度者承担。跨语言固定向量使用测试专用密钥，至少验证一个有效向量和篡改、过期、错误前缀、换实例、重复五类拒绝。
- 仅同步执行一次 GET。只取最终响应头（200–599），禁止升级协议。连接与 TLS 合计 ≤1s，插件从开始执行到读头总计 ≤3s，响应头 ≤16 KiB，读到即关闭，不解析正文。插件并发 4，无排队、无重试。网络取消或容器退出应中断请求。外层 RPC 包含响应读取 ≤4s，请求体 ≤8 KiB，回包 ≤2 KiB。目标自身返回 503 时，**插件接口返回 200**，result 中 httpStatus=503。插件 5xx、验票错误、超时不能伪造目标的 HTTP 状态。
- 出站已执行完毕才返回 ProbeResult。durationMs 为单调钟测量的整数毫秒，occurredAt 为插件结束时间。attemptId 必须和本次领取一致，其他归属从本地上下文取。插件不回传地址或自报“健康”。外层调用被拒或返回不合规时只写采集失败原因。
## 4. 怎么读一次观测

每目标 30s 一个采样机会，绑定内 seq 由数据库递增。应用记录 observedAt 为收到并结算的数据库时刻，插件未返回有效结果时 occurredAt、durationMs、httpStatus 为 null。接受的插件时间在 [领取时间−1s, observedAt+1s] 内，否则按 CLOCK_SKEW 结算。失鲜基于 observedAt 与 asOf，插件时间不参与排序。lastAttempt 为该目标最近已结算尝试（可来自旧代次），lastHttp 为最近一次拿到有效状态码的尝试（包含 503），二者分别可空，带绑定代次和当时采集点别名。未结算的尝试不会覆盖最后事实。

**TargetView 按严格优先级取第一条**。状态表示本次检查，不能推出进程存亡。reason 是当前原因，lastAttempt 保存历史原因。原代次、原实例、原节点代次或原激活版本的样本只作历史。

| 优先级 | 条件 | state / reason |
| --- | --- | --- |
| 1 | 目标停用 | DISABLED / TARGET_DISABLED |
| 2 | 模式 read | UNKNOWN / COLLECTION_PAUSED |
| 3 | 当前授权缺失或失效 | UNKNOWN / POLICY_UNAVAILABLE |
| 4 | 无符合条件的活动实例、位置不符、超预算停采或节点失联 | UNKNOWN / COLLECTOR_UNAVAILABLE |
| 5 | 最近已结算尝试缺失或不属于当前绑定与路由，且本次生效未满 90s | NO_DATA / AWAITING_SAMPLE |
| 6 | 上一条持续 ≥90s 或本代最后结算距 asOf ≥90s | UNKNOWN / STALE |
| 7 | 最近尝试为目标连接、TLS、超时、协议错误 | UNKNOWN / CONNECT_ERROR、TLS_ERROR、TIMEOUT 或 PROTOCOL_ERROR |
| 8 | 最近尝试为采集、回包、时钟或执行窗异常 | UNKNOWN / PROBE_REJECTED、PROBE_UNAVAILABLE、BAD_RESULT、CLOCK_SKEW 或 ATTEMPT_EXPIRED |
| 9 | 最新有效响应为 200–299 | HEALTHY / HTTP_OK |
| 10 | 最新有效响应为 300–599 | UNHEALTHY / HTTP_STATUS |

尚无可用结果的起算时刻为目标启用或最近绑定变更时刻，路由短暂波动不延长等待期限。节点重连后若上一轮已失联，即使实例未变，也须等一次新的有效结果。路由连续性要求见 ADR-036 的存储设计。没有可靠时钟或无法完成读取时返回 API 错误，不拼出健康快照。

**ClusterSummary** 的 counts 含 healthy、unhealthy、unknown、noData、disabled 五个互斥计数，总和等于目标数。令 N 为前四项之和，K 为前两项之和。按顺序取值，N=0 → DISABLED，noData=N → NO_DATA，K=0 → UNKNOWN，0<K<N → PARTIAL，K=N 且 unhealthy>0 → UNHEALTHY，其余才是 HEALTHY。PARTIAL 同时显示异常数和未知数，不用平均数。未配置集群的列表为空，不产生虚构集群。

## 5. 错误与兼容

错误一律为 Error。message 仅供脱敏诊断。前端按 code 本地化。平台的 401/403/404 先于不存在性判断，未编译路由除外。提取参数、JSON 语法错误和 body limit 也必须映射统一错误体。不得把节点原始响应透传给用户。

| HTTP | 公开 code | 行为 |
| --- | --- | --- |
| 400 / 413 / 415 | INVALID_REQUEST / BODY_TOO_LARGE / UNSUPPORTED_MEDIA_TYPE | 修正输入，不重试 |
| 401 / 403 | UNAUTHENTICATED / CSRF_FAILED、APPLICATION_FORBIDDEN、APPLICATION_PERMISSION_FORBIDDEN、FORBIDDEN | 清除无权范围，重新认证或申请授权 |
| 404 | CLUSTER_NOT_FOUND、OBSERVATION_DISABLED、BUSINESS_ROUTE_NOT_BUILT | 不探询其他空间，不回退到平台接口 |
| 409 | REVISION_CONFLICT、IDENTITY_CONFLICT、TARGET_OMITTED、PROFILE_IN_USE、COLLECTOR_CONFLICT、OBSERVATION_READ_ONLY | 先读配置核对，冲突数据仅在本空间显示 |
| 422 | PROFILE_NOT_APPROVED、OBSERVATION_CAPACITY | 调整绑定或容量，拒绝整批 |
| 429 / 503 | READ_RATE_LIMITED、MANAGEMENT_RATE_LIMITED / OBSERVATION_UNAVAILABLE | retryable=true。读退避，写先核验 |
| 500 | INTERNAL | 不自动重试写，按 requestId 查审计 |

内部动作另有 401 PROBE_TICKET_INVALID / PROBE_TICKET_EXPIRED，403 PROBE_SCOPE_DENIED / PROBE_DESTINATION_DENIED，409 PROBE_REPLAY，429 PROBE_BUSY，503 PROBE_NOT_READY。401/403/409 映射 PROBE_REJECTED，429/5xx/Node 传输超时映射 PROBE_UNAVAILABLE，解析、体积及其他协议错误映射 BAD_RESULT。内部拒绝不在该周期再次派发。私有错误体同 Error，只有 429/503 可重试且须新周期新票据。

v1 是闭集，增减必填、改变状态或授权前先评审新契约和兼容窗口。新客户端面对旧服务必须显示功能不可用，旧客户端继续读 Fleet。现有 Automation、Telemetry Event、Incident 和 Evidence 的任何枚举、身份及写路径均不在本次变更内。

## 单目标站内告警

按 [ADR-054](../docs/adr/ADR-054-single-target-health-alert.md)，授权详情使用同一目标当前 bindingGeneration 的 lastHttp。当前 UNHEALTHY / HTTP_STATUS 且状态码为 300–599 时显示一条告警，列出名称、状态码和采样时间。重复读取同一状态不会重复创建告警。后续超时、采集点失联、读失败或快照过期时，同代末次 HTTP 仍为失败则提示尚无法确认恢复，保持未知或过期的状态语义。当前有效 HEALTHY / HTTP_OK 的新样本自动解除。首次健康、无历史、旧代记录及禁用状态不据此创建告警。目标消失、授权被拒或切换工作区时清除视图，不产生恢复结论。本规则只影响页面，既有 JSON、采样频率、鉴权及写路径保持不变。

## 6. 单目标短历史 · 隔离预览

[ADR-056](../docs/adr/ADR-056-cluster-history-preview.md)增加一个受控只读操作。仅开发环境、回环监听、观测 read 或 collect 且 `OPSWEAVE_CLUSTER_HISTORY_PREVIEW=1` 时启用。原集群详情仅在客户端显式带 `x-opsweave-history-preview: 1` 且服务端启用时增加 `historyEnabled: true`。缺头、无效值和功能未启用时省略，保持原闭集格式。旧服务不返回该字段，客户端不自动发新请求。协商和游标不替代授权。

`GET /api/v1/apps/opsweave.ops/workspaces/{workspaceId}/clusters/{clusterId}/targets/{targetId}/history` 仅接受以下可选查询参数，每项至多一次。只读一个已授权目标，按第 2 节重新验证会话、应用、`clusters.read` 和工作区成员关系。无权与失败语义、共享读限额、2 秒读取上限和禁止缓存规则与集群详情相同。

| 参数 | 语义 |
| --- | --- |
| hours | 1（默认）、6 或 24，以第一页的数据库时间 `asOf` 为上界 |
| limit | 每页 1–100 项，默认 100，仅接受规范十进制正整数 |
| cursor | 首次省略，续页原样携带上次的 `nextCursor` 并沿用相同范围、hours 和 limit。仅 URL 安全字符，最长 128 字符。禁止客户端解析。绑定服务端用户、工作区、集群和目标，自第一页开始有效 5 分钟 |

`TargetHistory` 返回目标身份、`hours`、`from`、`asOf`、`items` 和 `nextCursor`。以 UTC 毫秒精度比较，读取窗口为 `from < observedAt <= asOf`，不以插件时钟或当前指针扩展时间窗。只取 `SETTLED`，目标内按序号从新到旧，翻页窗口固定。空窗返回空数组，末页游标为 null。每项 `observation` 沿用快照字段，包括原绑定代次、采集点别名、接收时间与可空发生时间。不得暴露内部路由、主机标识、请求体、凭据或采集地址。

`olderBoundary` 描述本条与下一条更旧记录之间的断点，包括跨页相邻记录。按优先级，绑定代次变化为 `BINDING_CHANGED`，采集路由变化为 `ROUTE_CHANGED`，序号不相邻或调度时间相差非 30 秒为 `GAP`。相邻正常或窗口内无更旧记录为 null。断点、无采样和未知原因不可推断为正常或故障。超时保留原有原因。历史不修改当前状态或解除告警。

非法查询返回 400 `HISTORY_QUERY_INVALID`。游标无效、跨范围、过期或未读页受清理影响返回 400 `HISTORY_CURSOR_INVALID`，只可重新查询。未启用的历史入口返回 404 `OBSERVATION_DISABLED`。范围错配与目标不存在均为 404 `CLUSTER_NOT_FOUND`。未通过授权不返回观测数据。关闭预览不变更存储、调度或原详情 API。
