# 公开协议与示例（设计基线，不是运行中的 API）

- [预览环境配置契约 v1](staging-preview.md) 约束预览地址、登录凭据和公开链接。

## 原则
- Protocol / Schema 是前后端和不同语言插件唯一的交互真相；后续使用版本锁定的代码生成。
- JSON Schema 采用 Draft 2020-12，正式 SDK 发布必须进行双向兼容性检查。
- `examples` 中的签名、摘要、地址、身份是**语法演示用假值**，不能用于实际安装或模拟信任验证成功。
- `openapi/` 是候选接口清单，覆盖 0.0.1 关键 UI 请求/状态；实现可扩展字段前必须修改 Schema。
- 0.0.1 生产 readiness、安全授权、响应时间、mTLS 通道需真实 E2E 验收。

## 第一阶段集群接入与观测（拟议）

[协议语义](cluster-observation-v1.md) · [工作空间 API](openapi/ops-clusters-v1.yaml) · [私有单次探测](openapi/http-probe-v1.yaml) · [JSON Schema](schema/cluster-observation.v1.schema.json) · [合成样例](examples/cluster-observation-v1.json) · [离线核对](../docs/design/cluster-observation-p1/contract-check.md)

本期协议供两端评审和开发。现有平台、Runtime 和 G13 自动化接口保持原有语义。实施与发布需独立验证。

## 错误模型
所有错误含稳定 `code`、`message`、`requestId`（必需）、`retryable`，可选 `details`；对外不暴露敏感堆栈、Node 私网地址和凭据。标准错误：`FORBIDDEN`、`UNAUTHENTICATED`、`SIGNATURE_INVALID`、`INCOMPATIBLE_VERSION`、`CAPABILITY_UNAVAILABLE`、`DEPENDENCY_BLOCKED`、`RESOURCE_EXHAUSTED`、`CONFLICT`、`UNKNOWN_OUTCOME`、`CURSOR_EXPIRED`、`NODE_UNREACHABLE`。

## 2026-10-22 / Final OCI & Multi-language amendments
- Plugin Manifest 1.1 now requires `backend.runtime=oci`, digest-pinned `imageRef`, versioned `http-json` protocol/port, distinct readiness/liveness; Web Remote requires asset-index and digest. Both `frontend` and `backend` can be null individually but never both null (semantic verifier).
- `contracts/openapi/plugin-runtime-v1.yaml` plus `plugin-runtime-info` fixtures define language-neutral plugin host endpoints.
- `frontend-asset-index.v1.schema.json` validates static asset listings; example byte lengths/digests are **fictional syntax samples**, not working executable release assets.
- Runtime IDs, image digests and signing are attested by trusted Kernel + Node, not accepted from plugin self-report. See [full design](../docs/blueprint/20-language-agnostic-plugin-runtime.md).

## 0.0.2 Data Foundation contracts (draft)

- `openapi/capability-v1.yaml` — Capability resolution, workload identity, grants and plugin storage status.
- `openapi/data-catalog-v1.yaml` — `data.catalog.v1` Dataset/Schema/Write/Lineage contract.
- `openapi/data-integration-v1.yaml` — `data.source.v1` HTTP/JSON source, preview, mapping and ingestion-run contract.
- `schema/capability-fabric.v1.schema.json` — Capability descriptor, grant and signed caller context.
- `schema/plugin-storage.v1.schema.json` — Plugin-owned schema, migration plan and retention declaration.
- `schema/data-catalog.v1.schema.json` — Catalog domain objects and write receipts.
- `schema/data-integration.v1.schema.json` — Integration domain objects and run/quality/lineage objects.

## 0.1.0 G11 business slice contract (draft)

- `openapi/incident-v1.yaml` — Incident → Evidence → Human Verdict: the operations the Kernel exposes under `/api/v1/incidents`, the closed value sets for severity/status/source/kind/trust/verdict, and the role-scoped visibility rule (admin and viewer read all; operator reads only what it owns, mirroring the job list predicate).
- Field minimality, the incident state machine, the permission matrix and the concurrency/idempotency rules are argued in [docs/design/g11-incident/incident-adr.md](../docs/design/g11-incident/incident-adr.md); that ADR must be edited before this schema gains a field.
- `evidenceRefs` and `humanVerdict` on an incident are **derived at read time** from `kernel.incident_evidence` / `kernel.incident_verdicts` and are never stored columns, so a client must not treat them as writable inputs.

These are design contracts. The Kernel/API implementation must be verified separately; schema presence is not evidence that an endpoint or authorization rule exists.

## Phase 10 release artifact identity

- `schema/release-artifact.v1.schema.json` — immutable release artifact manifest:
  source identity (`repository`, `commitSha`, `gitTreeSha`), build identity
  (`workflowId`, `runId`, `runAttempt`, `buildConfiguration`, `targetPlatform`,
  `buildInputsFingerprint`) and artifact identity (`imageIndexDigest`, platform
  manifest/config digests, plugin bundle digests). `candidateId` is derived
  from those fields; a tag is never the artifact identity.
- Decision record: [ADR-032](../docs/adr/ADR-032-immutable-release-artifact-identity.md).
- The example's digests are syntax samples. They are not evidence that any
  registry object exists.
- `release-receipt-v1.md` — receipt state ladder and the required independent
  binding between image index, target platform manifest, config digest and
  observed platform, plus trusted staging business acceptance criteria.
- `schema/staging-business-acceptance.v1.schema.json` — trusted business
  acceptance case schema (`expectedStatusCode`, `matchMode`, `requiredFields`)
  that prevents a receipt writer from grading a consistent failure as passing.
- Decision record: [ADR-033](../docs/adr/ADR-033-receipt-evidence-binding-and-historical-compatibility.md).

## Ops Web 候选宿主

[宿主行为 v1](ops-web-host-v1.md) 为 Proposed 内部前端契约，限定会话、请求、写入和已有工作空间扩展的行为。未增加 API、Manifest 或 SDK 版本。
