# ADR-033: investigation domain contract

- **Status**: Proposed
- **Date**: 2026-12-04
- **Baseline**: `954430a5`
- **Depends on**: ADR-019 (event identity and dedup), ADR-024 (failed-instance convergence), ADR-G12-004 (bounded investigation)
- **Phase**: 11 Batch B, TASK-62

## 问题陈述

现有 InvestigationRun / Hypothesis 已经能表达“AI 认为什么”，但不能表达三件事：

1. 调查**缺少什么观测**。把缺失写成 Evidence 会把“未观测到”伪装成“已观测事实”。
2. 一次**验证行为**。模型可以在文字里说“已支持”，但没有对象把结论绑定到真实
   Tool Invocation 和 Kernel 已验证的 Evidence。
3. 人工审核时看到的**报告原文**。run 是数据权威，但报告渲染会变化；没有快照就无法
   说明“人审核的是哪一版”。

同时，TASK-64 才引入最小 Entity Identity；本任务只要求引用形状，不建立完整 CMDB。

## 决定

### D1 — 复用现有权威，不建第二套 Incident / Evidence / Verdict

`investigation_evidence_gaps`、`investigation_verifications`、
`investigation_report_snapshots` 全部外键指向 `investigation_runs`、
`investigation_hypotheses`、`investigation_tool_invocations`、
`incident_evidence`。没有新的 incident、evidence、verdict 或 workspace 表。

### D2 — EvidenceGap 不是 Evidence

Gap 记录 `required_signal`、`entity_refs`、时间范围、`reason_code`、优先级和状态。
状态：

```
OPEN → QUERYING → RESOLVED
                 ↘ UNAVAILABLE / REFUSED / BUDGET_EXHAUSTED
```

数据库约束保证：

- `RESOLVED` 必须有至少一个 `resolved_by_evidence_ids`；
- 非 `RESOLVED` 必须为空；
- 每个 resolution evidence 必须属于该 run 的 incident；
- `hypothesis_id` 若存在，必须属于同一个 run。

Gap 的 `entity_refs` 是引用，不是观测事实。TASK-64 会把它升级为可追溯 Entity。

### D3 — Verification 必须绑定真实调用

每一行 Verification 必须同时给出：

- `hypothesis_id`（同一 run）；
- `invocation_id`（同一 run 的真实 Tool Invocation）；
- `actual_evidence_refs`（该 invocation 返回且属于同一 incident 的 Evidence）。

`SUPPORTS` / `CONTRADICTS` 必须有至少一个 Evidence ref；`INCONCLUSIVE` /
`UNAVAILABLE` 可以为零。数据库触发器拒绝跨 run 的 invocation 和跨 incident 的
Evidence。模型不能只写一个 `result` 就获得“已验证”。

### D4 — ReportSnapshot 是审核对象，不是第二份 run

每次人工 review 看到的报告，以 JSON + `sha256:<hex>` 内容摘要保存，一个 run 最多一份。
run、hypothesis、evidence 仍是权威；snapshot 只是当时渲染的不可变副本。

### D5 — EntityReference 先以 JSON 形状进入契约

本任务只增加 `EntityReference` schema，包含 `entityId`、`entityType`
（HOST/SERVICE/APPLICATION/INSTANCE）、`displayName`、`sourceRef`、`nativeId`、
`attributes`。不做自动合并、不做完整拓扑；TASK-64 决定持久化与解析规则。

### D6 — Migration additive

`0038_investigation_domain_contract.sql` 只新建表和触发器，不修改已有列，不重写旧行。
旧 run 在读取时得到空 gaps/verifications 和 `reportSnapshot: null`。

### D7 — Provider discovery is an identity contract, not a health probe

`GET /api/v1/investigation-providers` 只返回调用者可以选择的 provider identity：
`providerId`、`kind`、`displayName`、`enabled`、`isDefault`，以及部署默认值是否
可用。它要求与启动调查相同的 operator/admin 权限，并刻意不返回 `base_url`、
`model_id` 或 `credential_env_var`。浏览器不得内置 provider 列表，也不得用
“列表里有这一项”推断提供方健康：`enabled` 只表示启动路由可以解析该 provider，
真实可达性仍由启动请求及其稳定错误码回答。

该路由读取既有 `investigation_model_providers` 表和部署配置，不新增表，也不在
GET 中隐式创建 provider 行。

## 后果

- GET investigation run 现在返回 `evidenceGaps`、`verifications`、`reportSnapshot`；
  旧客户端忽略新字段即可继续工作。
- 还没有模型工具写入 gap 或 verification，也没有自动生成 report snapshot。这些是
  TASK-65/66 的写入路径；当前契约和数据库已经能拒绝不合法写入。
- `EntityReference` 只是引用形状，不是 Entity Identity 权威；TASK-64 之前不能据此
  合并同名 Host/Service。

## 回滚

表是 additive 的；回滚代码可以停止读取新字段，旧行不受影响。删除表会丢失 gap /
verification / snapshot 证据，因此不提供自动回滚；若必须回退，保留表并停止写入。
