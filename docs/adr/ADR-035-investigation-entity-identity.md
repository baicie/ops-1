# ADR-035: investigation entity identity and temporal topology

- **Status**: Proposed
- **Date**: 2026-12-04
- **Baseline**: `954430a5`
- **Depends on**: ADR-019 (event identity), ADR-033 (investigation domain contract)
- **Phase**: 11 Batch B, TASK-64

## 问题陈述

调查目前只围绕一个 Incident 和它的 Evidence。要定位 Host、Service、Application、
Instance，需要稳定的来源身份和有时间语义的关系；但完整 CMDB 不在范围内。按显示名
相似度自动合并会把两个真实对象合成一个，并把推断关系伪装成观测事实。

## 决定

### D1 — 身份是 workspace + source + nativeId + entityType

`investigation_entities` 的唯一键是
`(workspace_id, source_ref, native_id, entity_type)`。同名 Host 在不同 workspace 或不同
source 是不同 Entity。`display_name` 可更新，不参与身份。

实体类型固定为 `HOST | SERVICE | APPLICATION | INSTANCE`。

### D2 — 解析必须显式

`resolve_entity` 只接受明确的 `source_ref + native_id + entity_type`。Zabbix hostid
映射到 HOST 由调用方显式提供；没有名称相似度、向量或 LLM 触发的自动合并。

### D3 — 关系有时间与断言类型

关系固定为 `RUNS_ON | CALLS | DEPENDS_ON | BELONGS_TO`，并有：

- `valid_from` / `valid_to`：关系的有效区间；
- `observed_at`：什么时候观察到；
- `assertion_kind`：`OBSERVED | DECLARED | INFERRED`；
- `evidence_ref` / `source_ref`。

`OBSERVED` 必须有 `evidence_ref`；`INFERRED`/`DECLARED` 不得被查询层当成已观察拓扑。
数据库触发器拒绝跨 workspace 的端点和 Evidence。

### D4 — 查询有硬上限

`bounded_subgraph` 默认 `maxDepth=2`、`maxNodes=50`、`maxEdges=100`，请求只能收紧，
不能提高。递归 CTE 在深度处停止；节点/边超限时返回 `truncated=true`。

TASK-79 起 `bounded_subgraph` 必须显式接收 `asOf`，并在递归项与边投影中同时应用
`valid_from <= asOf AND (valid_to IS NULL OR valid_to > asOf)`。这样，故障发生之后才
建立的依赖不会把节点带入故障时刻的子图；`observed_at` 只作为来源时间，不替代有效期。

### D5 — 第一阶段只做显式关联

本阶段实现：

- Zabbix Host/Item 的显式 `source_ref + native_id` 身份形状；
- Incident 的 `related_entity` 可人工映射到 Entity；
- 人工声明的 `Service → Host` `DECLARED` 关系；
- 有界子图读取。

不做自动发现完整调用链、不做 Nebula 自动解析、不做 LLM 修改实体关系。

## 当前边界

TASK-79 已挂载最小只读 HTTP 路由（列表、详情、关系、有界子图）和显式 Zabbix
hosts/items 元数据同步。所有路由必须先给出 `workspaceId` 或 `incidentId`；仅凭
Entity ID 不能读取。同步只写入来源原生 HOST 与指标绑定，不做同名自动合并。

仍然没有 CMDB 编辑器、完整拓扑画布、自动周期同步或 LLM 驱动的 Entity 合并；
这些都不在本 ADR 的范围内。

## 回滚

两张表是 additive 的；删除代码可以停止读取。删除表会丢失身份和关系审计，不自动执行。
