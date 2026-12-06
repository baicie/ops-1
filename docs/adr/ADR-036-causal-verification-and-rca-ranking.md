# ADR-036: causal verification and RCA candidate ranking

- **Status**: Proposed
- **Date**: 2026-12-05
- **Baseline**: `3b2f49b0`
- **Depends on**: ADR-033 (investigation domain contract), ADR-G12-004 (bounded investigation)
- **Phase**: 11 Batch C, TASK-68

## 问题陈述

`Hypothesis` 已经能表达模型提出的候选结论，但“有支持证据”不等于“根因成立”。
时间上的共同变化尤其危险：CPU 和延迟同时升高，不能证明 CPU 是原因。报告需要把
“记录中可验证的事实”“模型提出的候选”“仍未取得的能力”分开，不能把模型自报的
`confidence` 当作概率。

## 决定

### D1 — Verification 必须绑定真实调用

每条 verification 仍然指向同一 run 的真实 `invocation_id`，并引用该调用返回且属于
同一 incident 的 Evidence。`Verification` 新增 `actualObservation`，保存本次调用实际
观察到的内容；没有实际观察，就不能写出一条看似完成的验证。

### D2 — 两种验证，两个不同的结论上限

对一个带有引用的 hypothesis，引擎写入两条验证：

1. `Correlation check:` 引用确实由该 invocation 返回，且与 hypothesis 相关；
   结果最多为 `SUPPORTS`，并明确写出“关联不是因果”。
2. `Direct observation:` 要求一个能区分 hypothesis 与其他候选的直接观察。
   当前只读 Investigation 没有反事实、干预或机制级观测，因此确定为
   `INCONCLUSIVE`。未来有专门的验证工具可以写入更强的直接结果，但不能由
   现有遥测读取自动升级。

这不是“模型说已支持”的替代品。数据库的 run/incident 触发器仍然拒绝跨 run 调用和
跨 incident Evidence。

### D3 — Assessment 是确定性规则，不是另一个模型

报告对每个 hypothesis 计算一个 `HypothesisAssessment`：

```text
UNVERIFIED
UNSUPPORTED
CORRELATED
VERIFIED
```

- 没有引用：`UNVERIFIED`；
- 直接验证否定：`UNSUPPORTED`；
- 只有时间/引用关联：`CORRELATED`；
- 同一 run 的直接 `SUPPORTS` 且证据 trust 由 Kernel 建立：`VERIFIED`。

模型自报的 `confidence` 保留为模型声明，不参与这个状态升级。

### D4 — Most plausible cause 是候选，不是 Human Verdict

只有当恰好一个 hypothesis 是所有候选中最强的（`VERIFIED` 优先于 `CORRELATED`），
且没有反证时，报告才给出 `mostPlausibleHypothesisId`。并列、冲突、无支持或只有
correlation 时，该字段为 `null`，`rankingBasis` 说明原因。

该字段不签署 verdict、不关闭 incident、不代表生产根因已确认。

### D5 — ReportSnapshot 记录 assessment

`build_report_snapshot` 的确定性 JSON 增加 `assessments`、
`mostPlausibleHypothesisId` 和 `rankingBasis`。相同输入仍产生相同字节和 digest；
snapshot 仍是一个 run 最多一份。

## 后果

- UI 可以显示“关系已确认但因果未确认”，而不是把两条验证都渲染成成功。
- 报告可以稳定地拒绝把 correlation 当作 causal proof。
- `TASK-70` 的真实 Zabbix Golden Path 仍必须单独提供真实 telemetry；本 ADR 不改变
  `REAL_MODEL_READINESS` 或 `REAL_TELEMETRY_VERIFIED` 的判定。

## 回滚

`actual_observation` 是 add-only nullable column。回滚代码可以停止写入，旧行保留 NULL；
读取端仍能返回旧 verification。删除 assessment 字段只影响新代码生成的 snapshot，
不能重写已经生成的 snapshot；删除 snapshot 会丢失人工审核对象，因此不自动回滚。
