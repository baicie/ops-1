# ADR-034: bounded telemetry query gateway

- **Status**: Proposed
- **Date**: 2026-12-04
- **Baseline**: `954430a5`
- **Depends on**: ADR-018 (automation principal), ADR-033 (investigation domain contract), `docs/standards/05-data.md`
- **Phase**: 11 Batch B, TASK-63

## 问题陈述

Investigation Agent 已有五个只读工具，但没有动态遥测查询。现有 Zabbix Plugin 已具备
source probe、host/item listing、metric collection 和 attestation。若在 Kernel 再写一个
Zabbix Collector，会产生第二套凭据、SSRF 策略、预算和证据格式。

本任务要补的是 **受限查询网关**，不是遥测数据库，也不是第二套采集器。

## 决定

### D1 — QuerySpec 是封闭的，不接受任意 URL/SQL/Secret/RPC

`QuerySpec` 只允许：

- `sourceRef`：Kernel 已注册的 `telemetry_sources.source_id`；
- `signalKind`：`METRIC` 本阶段实现；`LOG/TRACE/EVENT/TOPOLOGY` 返回
  `UNSUPPORTED`，不降级成 METRIC；
- `entityRefs`：当前只接受 schema 形状，TASK-64 之前不能据此扩大权限；
- `metricRefs`：受信 source policy 中的 item id；
- 有界时间窗（30–3600 s）、聚合、分辨率、series/points/bytes/deadline/purpose。

模型不能指定 endpoint、凭据引用、workspace、SQL、shell 或 Zabbix method。

### D1a — Run identity 来自 Kernel，不来自模型参数

`investigationRunId`、`queryId` 和 invocation/effect identity 是内部可信执行上下文的一部分，
不是模型的授权凭据。模型只能声明 QueryIntent；Kernel 从当前 Run 的 `RunContext`
（run、incident、scope principal、workspace）构造 QuerySpec。若公开契约要求模型重复
`investigationRunId` / `incidentId`，这些值只用于 consistency assertion：与可信上下文不一致
必须在预算预留、Plugin 调用或 Evidence 写入之前拒绝。

同一 Query 参数的重试可以复用 effect identity；不同真实采集不能因为 Query 内容相同而永久
去重。Query fingerprint 是幂等辅助，不是永久 dedup key。

### D2 — 预算在 run 行上原子预留

`0039_telemetry_query_budget.sql` 在 `investigation_runs` 上增加固定上限和 used 计数：

```
max_queries / queries_used
max_outbound_calls / outbound_calls_used
max_query_series / query_series_used
max_query_points / query_points_used
max_response_bytes / query_bytes_used
max_evidence_bytes / query_evidence_bytes_used
```

`reserve_query_budget` 用一条 `UPDATE ... WHERE used + requested <= max RETURNING`
预留查询、外呼、series、points、bytes。多轮查询共享同一行，不能每次 Tool Call
重置预算。数据库 CHECK 保证 used 不会超过 max。

### D3 — 结果词汇不合并

`VERIFIED / EMPTY / NO_DATA / PARTIAL / UNKNOWN / UNAVAILABLE / TIMEOUT` 各自保留；
另有 `UNSUPPORTED / REFUSED / BUDGET_EXHAUSTED / TRANSPORT_NOT_WIRED`。
真实 0 是 `value: 0`；未观测到是 `value: null` 且 series outcome 是
`NO_DATA/UNAVAILABLE/TIMEOUT`，不是空数组。

### D4 — Evidence 只能由 Kernel 写入

查询结果只有在通过现有 Source Attestation 和 Kernel Content Verification 后才成为
Evidence。模型不能持有 attestation secret，不能指定 trust level。`evidenceRef` 与
`payloadDigest` 在结果中明确可空；没有验证过的结果不能伪造。

### D5 — 幂等身份，不是永久去重

`queryFingerprint` 是 QuerySpec 的 sha256，用于重试追踪。相同查询再次执行仍可能观察到
新事实，因此不能永久去重；只有同一次 Tool Effect 的重试共享 effect identity。

## 当前实现边界

已实现：schema、QuerySpec 验证、封闭 signal vocabulary、fingerprint、run 级原子预算预留、
数据库上限约束、纯单元测试与真实 PostgreSQL 预算测试。

未实现：调用现有 Zabbix Plugin 的 transport、QueryResult 归一化、Evidence 写入与
`query_metrics` Tool 注册。这些需要把 `AppState` 传入 investigation tool executor，并
复用 `automation_flow` 的 Node data proxy/attestation 路径；本 ADR 不把它们伪装成已完成。

## 回滚

迁移只新增列和 CHECK，旧行使用默认值。回滚代码可以停止读取新列；删除列会丢失预算
审计，不自动执行。
