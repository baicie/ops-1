# 02 · 业务表、事务、数据保留与恢复

[目录](README.md) / [ADR-036](../../adr/ADR-036-observation-consistency.md) / [状态契约](../../../contracts/cluster-observation-v1.md)

## 1. 库的边界与迁移

本期只提案，不执行 DDL。首个迁移建议为 `apps/kernel/ops-migrations/0001_cluster_observation.sql`，迁移 ID 为 **ops_observe / 0001**，EXPAND，rollbackCompatible 指保留表且能停用新功能，仍需旧版启动实证。应用版本不与数据库编号绑定。

| 步骤 | 责任与保护 |
| --- | --- |
| 上线前 | Codex 确认 PG 版本、备份、schema 权限、原账本版本与校验和，旧二进制、旧 Web、已知可用插件 digest 能回装。用隔离副本演练 |
| 引导 | 仅 business-ops 且模式 read/collect。复用平台连接配置，用**单独直连**引导，核验 schema owner、CREATE 权限、禁止 PUBLIC 或插件写。由受控迁移身份预建或创建 ops_observe，已有同名且所有权异常要拒绝 |
| 隔离 | 在专用连接将 search_path 限定到 ops_observe，确认 current_schema 和账本实际 namespace。SQLx `migrate!("./ops-migrations")` 在该连接运行，不能让连接回池。平台公共迁移使用原路径和原账本。业务查询一律全限定表名 |
| 校验 | 锁定版本 SQLx 0.8.6 的 PG 迁移实现访问未限定的 `_sqlx_migrations`，默认会校验缺失版本。用 PG 集成测试验证独立账本、并发启动、checksum 不符拒绝和旧版启动。禁止篡改旧 SQL、使用 ignore_missing、手工改账或全局改 search_path |
| 失败 | 停止该子系统、明确诊断、业务端 503。不得启动 worker 或自动降级成空库。超时后先查迁移行与对象实际状态，确认事务已回滚再重试。引导锁上限 5s、迁移语句 30s。平台其余功能不得误报已完成迁移 |

首期只隔离 Ops 的新增数据。它与平台共享数据库和事务授权身份。禁止向采集插件授予任何本 schema 权限。禁止通过增加另一连接字符串宣称跨数据库兼容。后续适配保留 apply、readSnapshot、claimDue、settle、expire、prune 等业务方法，在驱动实现中替换 PG 锁、时间和迁移方案。内置/外接是部署方式，与数据库类型分开。

## 2. 关系与约束

```text
kernel.business_workspaces
  ├─ clusters ──< targets ──< bindings >── profiles >── collectors
  │                  │           │                         │
  │                  └── attempts (target + generation)     └── 路由连续性
  └─ 每条业务外键都带 workspace_id
```

下表是逻辑 DDL 评审稿。UUID 主键由显式 ID 或受信端生成。计数、版本、代次用 bigint，UTC 时间用 timestamptz，名字用 text + 长度约束。除标注可空的情形，业务字段非空。配置实体以 (workspace_id, 实体 ID) 为主键，引用方使用复合外键，删除为 RESTRICT。时间和数值校验与 [Schema](../../../contracts/schema/cluster-observation.v1.schema.json) 同步。

| 表 | 关键列 | 约束及索引 |
| --- | --- | --- |
| collectors | collector_id、name、node_id、approved、route_epoch、route_key 可空、verified_until 可空、updated_at | node_id 指向 kernel.nodes.id，稳定绑定不随实例替换改写。route_key 是当前实例、Node generation、激活 revision ID/generation、package ID 的指纹，不含 token |
| profiles | profile_id、collector_id、destination_digest、approved、updated_at | 复合 FK 到 collector。摘要为经校验固定字段序列 `[host,ipv4,port,path,tls]` 的紧凑 UTF-8 JSON 的 SHA-256，禁止含明文地址。首次登记锁定 profile 身份。原文只在受控文件与瞬时票据 |
| clusters | cluster_id、name、revision、created_at、updated_at | workspace FK 到 kernel.business_workspaces，revision≥1。唯一 (workspace_id,name)，按 workspace_id,cluster_id 列表 |
| targets | target_id、cluster_id、name、enabled、profile_id、binding_generation、effective_since、next_due_at 可空、next_seq、last_attempt_seq 可空、last_http_seq 可空 | 复合 FK 到集群和 profile。唯一 (workspace_id,cluster_id,name)。启用行唯一 (workspace_id,profile_id)。按 enabled 的部分到期索引 (next_due_at,workspace_id,target_id)。停用时 next_due_at 空 |
| bindings | target_id、generation、profile_id、enabled、valid_from、valid_to 可空 | 主键 (workspace_id,target_id,generation)。仅一条 valid_to 为空。使用半开区间。当前代与 targets 一致，事务结尾检查。保留历史，不修改已关闭代次 |
| attempts | target_id、seq、attempt_id、generation、route_epoch、route_key、collector_name、scheduled_at、claimed_at、deadline_at、phase、observed_at、occurred_at、reason、duration_ms、http_status | 主键 (workspace_id,target_id,seq)，attempt_id 全局唯一。绑定复合 FK。UNIQUE (workspace_id,target_id,scheduled_at)。每目标至多一个 IN_FLIGHT。索引 (deadline_at) WHERE IN_FLIGHT、(observed_at,attempt_id) WHERE 终态。查询按目标和 seq 倒序 |

**尝试约束。** IN_FLIGHT 的结果列全空。SETTLED 的 observed_at、reason 必填，其他列有条件可空。只有 HTTP_OK、HTTP_STATUS 可以有状态码。采集基础设施失败无外部发生时刻。DISCARDED 仅记录终止时间与内部原因，永不进入 last 指针。last 两个指针与 attempts 的 workspace 和 target 强绑定，事务结束校验指向已结算行。collector_name 是当次可公开的别名。配置审计写平台日志，仅存动作、结果、版本、目标变化数量和受限关联 ID。无用户数据的后台操作使用 KERNEL，绝不冒用 USER 或事件 AUTOMATION。平台审计管理员可能跨空间查看，subject_id 用随机操作 ID，禁止写组织名称、目标地址和原始配置。需要还原配置差异时由获准管理员对照私有配置版本。

## 3. 配置提交

- 所有涉及容量、唯一性、启用位置的写操作先在短事务内获取同一部署级配置锁。实现可用固定命名空间的 PG 事务 advisory lock，限定 2s，不能与平台部署锁复用。再依次锁授权行、collector、profile、cluster、按 ID 排序的 targets。启动同步同序。进入事务前完成格式检查，事务内重验用户、grant、membership 和当前策略。任何检查失败回滚。锁超时给 503，客户端读回。
- 策略同步先完整校验再一次提交。撤销的记录保留且 approved=false，遇 ID 改绑整批拒绝。每次 collect 进程启动先使旧路由快照失效，再启用新 worker。不得从 DB 摘要恢复出站目的地。策略清单缺失和明确撤销分开诊断。
- 对照现状计算每个目标的变更。新增 generation=1、seq 从 1 开始。启用目标立即到期，停用的目标不调度。名字变更只改变 revision。启停或者更换 profile 时关闭原 binding，generation+1，写新 binding，重置 effective_since，作废运行中的旧代。**不清空 last_http_seq，不复用 seq**。禁用保留旧 profile。原引用已失效时允许仅停用。
- 版本碰撞的错误按契约，禁止跨空间查全局 ID 返回冲突详情。交换目标名称可用延迟唯一约束，交换启用的 profile 需先在事务中暂时撤下受影响行的启用标记，再按最终集合写入，不能产生对外可见的中间配置。配置变更与 `audit::record_in_tx` 同事务，审计失败整批失败。相同配置 PUT 不重复记成功变更。拒绝在回滚后经独立脱敏审计，失败不得变成授权。
## 4. 调度与结算

**路由连续性。** 同一执行位置由一个刷新循环每秒检查一次。route_key 变化、应用被禁用、失去可用路由或上次 verified_until 已过期时，原 epoch 不得继续用于健康读数。首次恢复有效路由分配新 epoch。verified_until 取节点上次心跳加当前失联阈值和本次刷新时间加 5s 中更早者。查询只接受心跳、路由、应用状态和这个已验证窗口同时成立的快照。窗口过期后不能直接把旧 epoch 续活。短于观察周期且未被系统发现的闪断无法从本期数据推断。看见路由失效的刷新、派发或提交路径均应封存该 epoch，查询本身不得触发探测。首次启动、恢复和切换后等待本 epoch 的新事实。

**领取。** 单进程最多 4 个在途请求。先取许可，再用一个短事务按 next_due_at、target_id 选择一行，锁目标用 FOR UPDATE SKIP LOCKED，遇上配置持锁就让出。route 与绑定按相同锁顺序读取，不能倒序等待。以数据库时钟 T 为准，取该目标最近一个到期时间槽 `slot = next_due_at + floor((T - next_due_at)/30s) × 30s`。无授权或无路由时记不可用区间，恢复后仅考虑最近一个槽。禁止在网络期间保留行锁或 PG 连接。

1. 将已跳过的槽计入 missed。下一次到期时间始终为 slot+30s，避免每次领取的延迟累积。
2. 若距下一槽不足 6s，当前结果来不及在截止时间内结算。再记一次 missed，推进 next_due_at，不派发也不占用 seq。
3. 其余情况写入 (seq, attemptId, generation, epoch, route_key, slot, T, T+6s)，推进 next_seq 与 next_due_at 并提交。测试时让每次调度都晚 1s，连续三次的 scheduled_at 间距仍应各为 30s。

**执行。** 每次出站限一个具体实例，签发时间距领取不得超过 1s，RPC≤4s，预留结算时间。失效的授权、过期和容量不足不追加第二次领取。循环每秒最多补 4 个空闲许可，20 目标均慢时最后一组约在 20s 内完成是待实测预算，不能用于 SLA。关闭流程先停止新领取，最多 6s 等在途回包，未结算交给过期扫描。

**结算。** 短事务在同一顺序下重验应用 enabled、profile、binding、target、路由指纹、可用窗口，以及 attempt 的 IN_FLIGHT、seq 与 deadline。关键路由行需在提交前以统一锁序锁定复核，不能只用 worker 内存值。与原平台变更用短 lock_timeout 协调，争用时不写成功。以数据库实时时钟比较截止，不使用等待行锁之前截取的事务起始时间。

| 结算分支 | 写入与可见效果 |
| --- | --- |
| 完整可信回包且当前 | SETTLED，将 last_attempt_seq 以单调 CAS 推进，HTTP 响应同时推进 last_http_seq。一个事务提交 |
| 合法时间窗内超时、错误或坏包 | SETTLED，记录稳定原因，仅推进 last_attempt_seq，保留旧 HTTP |
| 停用、旧代、旧实例、过期授权、路由撤销 | DISCARDED，不更新指针，不刷新新鲜度 |
| 未回包、进程崩溃 | 每秒扫描到期 IN_FLIGHT，每批 ≤20，锁定后二次判断。当前绑定和 epoch 仍有效则 SETTLED 为 ATTEMPT_EXPIRED。其他为 DISCARDED。重启后的旧 epoch 一律作废 |
| 重复提交、落库超时、旧 seq | 已终态直接返回原事实，不二次写。提交结果不明先按 attemptId 读回，禁止重新出站。指针只能增大，迟到回包计入丢弃计数 |

请用屏障控制两个并发事务验证，不能仅用 sleep 推测先后。读快照要么单 SQL 聚合要么同一只读一致性事务，禁止每目标查一遍节点。按当前绑定、epoch 与 [状态优先级](../../../contracts/cluster-observation-v1.md) 计算。lastHttp 与 lastAttempt 的旧值显式标历史，防止新插件激活后仍显示绿色。

## 5. 数量、成本与退出

| 资源 | 设计上限和观测方式 | 超限动作 |
| --- | --- | --- |
| HTTP | 每目标约 2,880 次/日，3 个 8,640，20 个 57,600。单次头 16 KiB，20 个约 900 MiB/日响应头理论上限，另计 TLS、请求、代理及正文在途流量 | 并发 4、周期 30s、拒绝更多目标。容器出口计量，试点建议 2 GiB/日告停线，超线暂停检查并复核现场带宽。读头上限不等于链路总字节上限 |
| 插件 | 250m CPU、128 MiB 内存，沿用 [现有 Node](../../../apps/node/src/docker.rs) 固定 PID 上限 256，另测正常用量。以真实容器 cgroup 证据为准，PID 上限不向 Manifest 1.1 增加未定义字段 | 无法强制的限制明示未通过。对照实际 Node 适配器能力和平台保留量，不承诺无开销 |
| 短历史 | 每分钟删已过 24h 的终态，每批 500，最多 4 批，跳过在途及 last 指针。指针所指最后事实保留至被替代。元数据和绑定不随停用清理 | 60,000 行预警，65,000 行或 schema 表与索引合计 ≥128 MiB 暂停新领取，读显示采集不可用，保留清理。降至 60,000 行以下且 <112 MiB 后由管理员核验并恢复。按实际表大小和索引记录，不能用行数推断字节 |
| 配置与审计 | 每工作空间 10 个集群、安装总计 20 个目标，配置 32 KiB。每分钟每用户 10 次配置写、60 次读（含配置回读），表中记录的审核日志按平台保留策略管理 | 入库前失败，429。无逐样本审计。策略身份历史及绑定增长也纳入空间预算。运行指标按原因聚合，禁用 targetId、URL 作指标标签 |
| 请求与日志 | 查询目标 p95≤500ms，超时 2s。按进程聚合失败，单类每分钟至多一条摘要，日志每服务建议 10 MiB × 3 | 查询失败无健康结论。重复告警式日志不放大。429 退避。容量指标不能读时停止新领取，诊断为不可用 |

停采与恢复顺序见 [操作手册](06-pilot-runbook.md)。部署方验证备份含独立 schema 和迁移账本。校验废弃策略不会被备份恢复，旧二进制可以忽略新表。若旧版拒绝启动，停于只读兼容版本，禁止删表或伪造旧账本。
