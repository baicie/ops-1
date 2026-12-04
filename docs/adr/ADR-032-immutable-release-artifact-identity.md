# ADR-032: immutable release artifact identity

- **Status**: Proposed
- **Date**: 2026-12-04
- **Baseline**: `954430a5`
- **Depends on**: ADR-026 (staging publish transactionality), ADR-029 (build/certify/promote/deploy), `docs/standards/09-oci-supply-chain.md`
- **Phase**: 10 Batch A, TASK-60

## 问题陈述

同一个 commit `ea4bbcd3` 的 SHA Tag 在两次构建中指向不同内容：
`sha256:7596e464…` 与 `sha256:1c6059e0…`。Nightly workflow 重新构建
同一个 commit 并把同名 Tag 覆盖，导致 Source Identity 被当成了 Artifact
Identity。部署脚本、Release Receipt 和 Registry Adapter 都曾以 Tag 为唯一
引用；Adapter 能报告 MISMATCH，却不能阻止上游身份漂移。

## 决定

### D1 — 三种身份分开记录，不能互相代替

- **Source Identity**: `repository`, `commitSha`, `gitTreeSha`
- **Build Identity**: `workflowId`, `runId`, `runAttempt`,
  `buildConfiguration`, `targetPlatform`
- **Artifact Identity**: `imageIndexDigest`, 每个平台的
  `manifestDigest`/`configDigest`, `pluginBundleDigests`

同一 commit 允许有多个合法 Build；已冻结候选只引用一个 exact artifact
集合。Tag 只作为人类查找线索，不作部署或收据中的制品身份。

### D2 — 新契约 `opsweave.release-artifact/v1`

Manifest 记录 `candidateId`, source, build, artifact 与
`verificationEvidence`。`candidateId` 由 source + build + artifact 身份
规范化后 SHA-256 派生，因此不同 Build 必然得到不同 candidate；修改任一
字段都会使校验失败，而不是让旧认证自动适用于新制品。

契约位于 `contracts/schema/release-artifact.v1.schema.json`，实现位于
`scripts/lib/release-artifact.mjs`。

### D3 — 部署只接受 digest 引用

`deploy-staging.sh` 新增 `--digest sha256:…`。提供 digest 时：

- compose 使用 `repository@sha256:…`；
- Registry 校验读取 index、目标平台 manifest 与 config；
- 本地镜像的 `RepoDigests` 必须与声明 digest 一致；
- Tag 不再被 pull、覆盖或作为回滚身份。

保留现有 GHCR HTTPS、Bearer Challenge 与 `registry-auth.sh` 认证链，
不写第二套 OCI Client。

### D4 — 构建与验证拆分

`staging-preview.yml` 的 schedule 不再重新构建 main HEAD。它解析已发布
Tag 的 digest 后按 digest 部署/验证。需要新制品时必须显式
`build_new_artifact=true`，产生新的 Build Identity；旧 Receipt 不允许被
改写来覆盖新制品。

### D5 — Receipt 的 scope 必须明说

`artifactEvidence.reference` 必须是 digest。Receipt 分开记录：

- **PLATFORM_ARTIFACT_VERIFIED**：index/manifest/config 读取一致；
- **PLUGIN_BUNDLE_VERIFIED**：每个 bundle digest 读取一致；
- **FULL_DEPLOYMENT_VERIFIED**：前两者加真实 deployment/business 证据。

平台镜像验证通过不能冒充所有插件制品已验证。`STAGING_ACCEPTED` 需要
FULL_DEPLOYMENT scope；bundle 不匹配时拒绝提升完整发布状态。

## 后果

- 旧 Receipt（`reference` 为 SHA Tag、`bundleDigest: null`）仍可读，但只能
  作为历史 `ARTIFACT_VERIFIED` 的平台范围证据；不能升级到
  `STAGING_ACCEPTED`。
- Nightly 在没有已发布 digest 时会失败而非重建，这是有意的：缺制品是
  `UNAVAILABLE`，不是重新定义候选的理由。
- 多平台索引与平台 manifest 分别校验；单平台构建也保留同一结构。

## 回滚

契约与 Receipt 字段为 additive；旧字段继续可读。部署脚本在没有
`--digest` 时保留 Tag 路径作为过渡，但 TASK-60 的验收要求实际部署使用
digest。若必须回退，回退代码而不删除已记录证据；不得重写已冻结候选。
