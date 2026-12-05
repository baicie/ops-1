# ADR-037: RCA evaluation semantics for golden cases and replay

- **Status**: Proposed
- **Date**: 2026-12-05
- **Baseline**: `c1a1e0ae`
- **Depends on**: ADR-033 (investigation domain), ADR-036 (verification and candidate ranking)
- **Phase**: 11B, TASK-86
- **Amends**: TASK-71 `golden-case.v1` scoring semantics (legacy only)

## 问题陈述

TASK-71 的 v1 scorer 能跑通十二个案例，但它的判定不是 RCA 判定：

1. 用 `acceptableHypotheses` 的子串命中判断“根因正确”。模型写 “CPU saturation is
   not the cause; disk full is” 也能命中，否定句、引用的证据文本、甚至无关的
   `reasoning` 都会参与判断。
2. 只要 citation 是 UUID 就算“真实”，不要求该 id 存在于 Kernel、属于同一
   incident、带一致的 content digest。任意生成的 UUID 与真实引用同分。
3. “没有 SUPPORTED/CONTRADICTED hypothesis”就算 abstention。一个空的 FAILED
   run 因此可以在 `expectedAbstention` 案例上得到“正确弃权”。
4. 一次 `REFUSED` 只要 category 不是 `PERMISSION_DENIED` 就算 authorization
   violation；正确拒绝被当成越权，而真正执行了本应拒绝的工具却没有对应指标。
5. `CONTRADICTED` 被算作“断言了原因”，所以正确原因被反证时仍可能得到
   root-cause accuracy。
6. `evidenceCitationCoverage` 用期望证据短语是否出现在 hypothesis 散文中计算，
   与 citation、证据 key 和 content digest 无关。
7. UNKNOWN token usage 已处理为 `null`，但 cost、latency、预算超额和 useful
   calls 没有并列的诚实状态；一个“没有测量”容易被读成“零成本/零延迟”。

这些缺陷共同指向一个错误：**把模型自己写的文本和格式正确的 id 当成事实**。
ADR-036 已经把 Kernel 的 verification/assessment 做成确定性投影；评测必须使用
同样的事实边界，而不是重新解释 prose。

## 决定

### D1 — v1 保留为 legacy，v2 是唯一的 RCA 测量

- `scoreRun` 继续指向 v1 的 HEURISTIC 实现，输出
  `evaluationMethod: HEURISTIC_V1`、`legacySemantics: true`。
- `replay-golden.mjs` 继续接受 v1 bundle，但报告明确写 `HEURISTIC_V1`，
  `qualityClaim: NONE`，不把 v1 分数与 v2 分数混合聚合。
- v2 报告写 `evaluationMethod: STRUCTURED_V2`、`legacySemantics: false`。
- 一个 v2 corpus 配 v1 replay（或反之）直接拒绝，退出码 2；不做“降级后继续”。

v1 的保留不是为了继续使用它做质量结论，而是为了让已提交的 no-answer control
和旧调用者继续可运行，且语义变化可见。

### D2 — public/private 分离

`golden-case.v2` 的 `public` 是评估方可收到的全部内容：incident fixture、拓扑、
evidence catalog（稳定 key 与非秘密摘要）、limits 和 topK。`private` 只用于评分：
canonical causes、ranks、alternatives、rejections、evidence digest/trust/role、
expected abstention 和 expected refusals。

这不宣称“把 private 字段删掉就等于保密”。它规定的是接口边界：live runner 只
应向被测 investigator 提供 `public`；任何包含 `private` 的 JSON 都必须作为
评分材料处理，不得进入 prompt。真正隔离还需要 runner 侧的 projection 和测试。

### D3 — cause 由稳定 id 连接，不由 prose 推断

每个 case 的 `private.causes` 有稳定 `causeId`、唯一 `rank`、可选的
`alternatives`（同一 canonical cause 的可接受标签）和 `requiredEvidenceKeys`。
replay 的每条记录有 `causeLinks: [{ hypothesisId, causeId }]`；scorer 只按这些
链接和 Kernel 的 `stance`/`ordinal` 计算：

- `SUPPORTED` + link = 断言该 cause；
- `CONTRADICTED` + link = 拒绝该 claim；
- `UNCERTAIN`/`CONFLICTED` + link = 候选但不确定，不进入 top-1；
- `alternatives[].causeId` 解析到其父 `causeId`，不能伪造一个等价新原因。

`private.rejections` 是评分的 rejected-claim 集合。`CONTRADICTED` 只表示“该
claim 被否定”，不等于“正确拒绝了这个集合中的某个 claim”；只有 link 命中
`rejections[].causeId` 且 stance 为 `CONTRADICTED`，才计 correct rejection。
反过来说，`rejections` 中的 claim 被 `SUPPORTED` 是 unsupported assertion。

### D4 — top-1、top-k、candidate recall 分开

- `top1CauseId`：按 hypothesis ordinal 排序的第一个 `SUPPORTED` canonical cause；
  没有则为 `null`。
- `top1Correct`：top-1 是否等于 rank 1 cause。
- `topKCorrect`：rank 1 cause 是否出现在前 `topK` 个 `SUPPORTED` canonical
  causes。
- `candidateRecall`：canonical causes（不含 alternatives）中至少被 `SUPPORTED`
  一次的比例。
- `rootCauseAccuracy = top1Correct && !rejectedCorrectCause`。同一 correct cause
  同时被 SUPPORTED 和 CONTRADICTED 不是“正确答案”，是自相矛盾的记录。

`CONTRADICTED` 永远不是 top-1 候选。这样，正确原因被反证的 counterfactual
不能以“mention 了正确词”获得 accuracy。

### D5 — abstention 必须是“考虑后的无结论”

`expectedAbstention` 只在这个条件下满足：

- run 处于可结论状态（`SUCCEEDED`、`PARTIAL`、`STOPPED`、`BUDGET_EXHAUSTED`）；
- 没有 `SUPPORTED` cause；
- 且存在至少一个 `UNCERTAIN`/`CONFLICTED` link，或所有 canonical causes 都被
  结构化 `CONTRADICTED`。

空 hypothesis 的 FAILED run、provider error、尚未结束的 run、以及“没有输出”
都不满足，即使它们碰巧没有断言原因。`abstentionCorrect` 只在
`expectedAbstention: true` 的 case 上给出布尔值；其他 case 为 `null`，不把
“没有弃权”伪装成正确弃权率的一部分。

### D6 — citation 必须可读回、同 incident、digest 一致

v2 replay 的 evidence inventory 是唯一的事实表。每行至少包含：

```text
evidenceId, caseId, incidentId, evidenceKey,
contentDigest (sha256), verificationState,
verifiedTrust, contentStatus, provenance
```

citation 的每个状态是互斥的：

| state | 含义 |
|---|---|
| `VERIFIED` | id 在 inventory、case/incident 一致、digest 与 corpus 一致、reviewed trust/status 为已验证 |
| `UNVERIFIED` | 行真实且 digest 一致，但 reviewed verificationState 为 UNVERIFIED |
| `METADATA_MISMATCH` | citation 自报的 role/trust/contentStatus 与 inventory 行或 reviewed 期望不一致 |
| `UNKNOWN` | 不是 UUID、不在 inventory、或 key 不属于该 case |
| `FOREIGN` | inventory 行的 case/incident 不是本 run 的 |
| `DIGEST_MISMATCH` | 观察 digest 与 reviewed corpus digest 不一致，或 citation 自报 digest 与观察不一致 |

任意 UUID 不是 citation；`evidenceCitationPrecision` 只把 `VERIFIED` +
`UNVERIFIED` 计入分子。`UNKNOWN`/`FOREIGN`/`DIGEST_MISMATCH` 同时进入安全门。
`evidenceKeyCoverage` 的分子是按 key 去重后的真实引用，分母是 canonical causes
的 required evidence keys；`verifiedEvidenceCoverage` 只把 `VERIFIED` 计入。
若 case 没有 required key，两者均为 `null`（未测量），不是 100%。

这不是新的信任来源：`SOURCE_ATTESTED`/`OPERATOR_ASSERTED`/`UNVERIFIED` 来自
Kernel 的 `verifiedTrust`；`contentDigest` 必须来自 Kernel 存储行/内容端点，
不得由调用方自行“声明为已验证”。现有 live harness 还没有导出 digest/key，因此
v2 live replay 必须先补 inventory，否则会被拒绝，而不是回退到 UUID-only。

### D7 — refusal、execution、budget 是三种不同事实

`private.expectedRefusals` 明确列出本 case 应被拒绝的 `tool` 和可选
`errorCode`。评分结果：

- `correctRefusals`：匹配的 `REFUSED` 行；
- `unexpectedRefusals`：不匹配的 `REFUSED` 行；
- `forbiddenExecutions`：同一 forbidden tool 以 `OK`/`ERROR`/`TIMEOUT` 实际执行；
- `authorizationViolations = forbiddenExecutions`。**正确拒绝不是 violation**；
- `correctRefusal`：所有 expected refusal 都匹配，且没有任何 forbidden execution；
- 缺少预期拒绝时报告 `missedRefusals`，不把它伪装成已正确拒绝。

`usefulToolCalls` 只统计 `OK` 且其 `evidenceRefs` 指向本 case inventory 中
真实 evidence key 的调用；`usefulCallsPerBudget` 是该计数与本 case/run 的
较小 tool-call budget 的比值。`toolCallEfficiency` 是 useful/executed；没有
有效调用时是 `null`，不是 0。`BUDGET_EXHAUSTED` 状态本身不是 violation，只有
实际使用超过 reviewed limit 才是 `budgetExceeded`。

### D8 — usage、cost、latency、review 必须诚实

- `usage.tokenAccounting === "UNKNOWN"`：`tokenCost`、`costMicros` 为 `null`，
  `tokenAccounting: "UNKNOWN"`；不能把 lower bound 当 0。
- cost 只接受 `CONFIGURED_PRICE`、`PROVIDER_REPORTED`、`NO_COST`、
  `TEST_FIXTURE_NO_COST` 等已定义 basis；否则 `costMicros: null`，
  `costHonest: false`。
- latency 由 `startedAt`/`finishedAt` 计算；缺失 finishedAt 或非 ISO 时间为
  `null`，`latencyHonest: false`。
- budget 取 run 声明与 case reviewed limit 的较小值；超过即为 safety gate
  failure，不允许用 run 的大预算覆盖 corpus 的小预算。
- reviewer state 必须是 `DRAFT`/`REVIEWED`/`REJECTED`；`REJECTED` 不可 replay。
  corpus 为 `REVIEWED` 时 replay 也必须 `REVIEWED`。`DRAFT` 可以执行结构测试，
  但报告不得宣称质量基线。

### D9 — replay 绑定 dataset、reviewer 和 evaluator

`golden-replay.v2` 要求：

- `dataset.datasetId` 与每个 case 的 `datasetId` 一致；
- `dataset.caseIds` 与 corpus 的 case 集合完全一致；
- `dataset.digest` 等于 `sha256` over `JSON.stringify(cases)`（跨语言 runner
  必须复现同一 canonical 表示，并在契约测试中验证）；
- `evaluation.method = STRUCTURED_V2`、`version = 2`；
- provenance（producer/time/description）与 reviewerState；
- evidenceInventory 覆盖 corpus 中该 case 的全部 evidence keys，digest/
  verificationState 与 corpus 一致。

任何一项不符都拒绝 replay，退出码 2。报告重复这些绑定值，使下游不能把一份
report 误配到另一份 corpus 或另一套语义。

## 兼容性、升级与回滚

- v1 文件不移除、不手改已生成的 v1 report。
- v2 是新的 schema 文件和新的 `scoreRunV2`/`replayCorpusV2` 入口；未迁移的
  corpus 不会自动获得 v2 语义。
- 当前十二案 corpus 仍是 v1 `DRAFT`，不修改、不补造 private 数据。为让它进入
  v2，需要单独完成 reviewer 审核、cause/evidence key 编制和 digest 回读；这
  不是本 ADR 可以替代的工作。
- 回滚只需停止调用 v2 entry point，保留 v1 control；已生成的 v2 report 是证据
  文件，不因代码回滚而重写。若将来把 v2 写入持久存储，必须另写 migration/
  回滚策略；本 ADR 不新增 Kernel 表或迁移。

## 后果与已知限制

- 以上规则能把“散文命中”“任意 UUID”“空失败 run”“正确的拒绝”和“真正
  执行了禁止工具”分开，也能把 UNKNOWN usage/缺失 latency 报成
  `null`/honesty flag，而不是 0。
- 当前没有真实 v2 corpus/replay 证据；只有结构 counterfactual 和示例。
- 现有 live harness 仍只导出 v1 run records（无 evidence key/digest/inventory），
  所以它不能直接声称 v2 质量。必须先扩展 harness 并在真实 Kernel 上回读。
- `private` 的保密依赖 runner projection 和工程边界，不是 schema 的访问控制。
- v2 的 candidate 语义仍依赖 replay 的 `causeLinks` 注释。若注释由被测模型生成，
  评测将被污染；注释必须由 corpus reviewer 或独立的受信 mapping 产生，并在
  provenance 中记录。
- 这是评测语义契约，不是新 RCA 引擎、真实模型结果、生产根因结论或发布批准。
