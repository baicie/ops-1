# Ops 读取与部署回退 v1

适用 0.0.1。关联 [决策 037](../docs/adr/ADR-037-ops-observation-recovery.md)。所有下述行为受现有角色与资源范围约束。相对路径根为 `/api/v1`。

## 会话与读取

- `/apps/opsweave.ops/*` 在启用 Ops 时按顺序执行认证、Cookie 写入的 CSRF 校验、应用授权、原处理器上的动词和范围检查。未认证 401 UNAUTHENTICATED，缺 CSRF 403 CSRF_FAILED，缺授权 403 APPLICATION_FORBIDDEN。撤权对下一次请求生效。平台精简版无此应用入口，返回 404。公开入口、旧路径、Bearer 的既有语义不变。
- GET `/apps/opsweave.ops/observability/fleet` 与 `…/nodes/{id}` 的 instancesTotal 仅统计 desired_action 为 START 的行，instancesReady 仅计其中 READY 的行。与 `…/nodes/{id}/instances` 口径相同。计数不能替代节点在线性判定。撤销的节点不列出，查询明细返回 404。
- GET `/apps/opsweave.ops/observability/nodes/{id}/history` 返回数组。每行保留 sampleId、sampledAt 和原有可空指标，新增必填 observedAt（平台观测时刻）与 generation（节点代次）。时间为 UTC ISO 8601。raw 的 sampledAt 为来源采样时刻。hour 沿用 sampledAt 表示 UTC 小时起点，按小时与代次分别聚合，observedAt 为组内最后观测时刻。CPU 为均值，内存与文件系统各字段取最大值，缺失仍为空。先按 observedAt 过滤，再聚合，最后按 observedAt 和 sampleId 倒序取最近 limit 行。
- 可选 from、to 含端点。resolution 缺省 raw，可选 hour。limit 缺省 100，约束 1–500。逆序、非法时间与未知分辨率返回 400 INVALID_REQUEST。无样本返回 200 空数组。上限仅约束返回量，截断前的区间不能解释为无异常。
- 请求身份按会话与资源区分。切换时清空旧值并立即读取，禁用定时器仍执行首次读取。常规失败可保留同一身份的陈旧数据，401、403、404 清空。旧响应不得覆盖当前值、错误、加载状态或观测时间。前端不补造代次，不将缺测解释为零。

## POST /plugins/{id}/rollback

仅 operator 或 admin。保留 targetVersion、expectedRevision 和可选 desiredReplicas。未指定副本时，重建沿用目标部署副本数。首次创建该版本时采用当前 ACTIVE 部署的副本数和位置约束。无活动版本且无目标记录时沿用首次部署缺省值 2、空选择器和每节点 1。显式副本数只覆盖数量。

- 重建必须恢复已记录的 nodeSelector 与 maxInstancesPerNode。兼容旧记录未设置的每节点上限，取 1。已存在但结构不合法的策略拒绝，409 ROLLBACK_PLACEMENT_INVALID。不能用空策略替代解析失败的选择器。选择器约束节点集合，不承诺同一物理主机。指定唯一节点需要唯一的受控标签。
- 维持既有校验和激活流程。预期代次冲突返回 409。已激活幂等，READY 尝试激活，正在准备或重建返回 202。无合格节点时不扩大选择范围。以有效激活版本及代次回读确认生效，超时须先回读，旧版本在成功切换前继续服务。

## 升级和回退

无需 DDL、权限扩张或数据重写。先升级 Kernel，再升级两个客户端及 CLI。旧客户端显式传入的 2 仍是有效覆盖。旧 Kernel 忽略窗口并可能重置位置，降级前暂停定点回退，通过显式选择器部署并核验后再激活。旧客户端无法从旧响应推断未返回的观测时刻。降级不删除部署、授权或样本。
