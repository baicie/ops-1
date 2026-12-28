# OpsWeave 双应用与原生扩展

2026-12-27 · Codex · [ADR-051](../../adr/ADR-051-zeus-only.md) · [实施路线](../../roadmap/opsweave-ui-zeus.md) · [首版研发验收](../../ui/zeus-initial.md) · [唯一构建路径](../../ui/zeus-only.md)

运维端、平台控制台、流程画布、共享界面和三个自有插件只构建 Zeus Native 与 Zeus UI。早期单独迁移运维端的估算和对照方案已失效。保留 Z01–Z36 编号以便核对既有验收记录。首版研发记录见[逐项证据](initial-acceptance.json)。独立产品签收以[路由清单](migration-inventory.json)为准。

| 任务 | 查阅 | 确认事项 |
| --- | --- | --- |
| 开发与审查 | [编译边界](01-architecture.md)、[宿主契约](../../../contracts/ui-zeus-host-v1.md)、[路由与交互](02-experience.md) | 各端独立，沿用权限与应用边界。拒绝未授权或不支持的扩展 |
| 回归 | [任务索引](03-delivery.md)、[验证组](04-verification.md)、[逐项记录](../../ui/zeus-route-review.md) | 真实读写和模拟故障分列。核对失联、撤权、旧页签、升级失败和清理 |
| 发布评审 | [整包恢复手册](05-rollout.md) | 仅允许同产品的兼容 Zeus 版本。缺少受信制品、可恢复版本或独立签收时停止发布 |

[集群观测](03-delivery.md#cluster)仍需单独验证真实数据来源。UI 构建与浏览器测试均不能替代采集试点或生产放行。
