# ADR-056 · 单目标采样历史的隔离预览

2026-12-27 · OPS-P345-SINGLE / P4 · 负责人 Codex · 隔离研发采用，现场未启用 · [计划](../roadmap/opsweave-p345.md)

## 目标与范围

[上轮服务告警](ADR-054-single-target-health-alert.md)在确认恢复后解除。值班员需要从集群详情回看异常和缺测，不能用最新快照覆盖过去的事实。遵循[资源边界](ADR-034-cluster-resource-boundary.md)、[观测一致性](ADR-036-observation-consistency.md)和[读取契约](../../contracts/cluster-observation-v1.md)，Ops 应用仅从自己的 PostgreSQL 账本读取。平台精简版不增加路由。不触发采集、建单、通知、自动修复或采证。

| 改动 | 输入、输出和权限 | 失败与验收 |
| --- | --- | --- |
| [Ops API](../../contracts/openapi/ops-clusters-v1.yaml) 与 [样本](../../contracts/examples/cluster-observation-v1.json) | 按用户、工作区、集群和目标查询一个固定窗口。复用会话、应用授权和 `clusters.read`，逐页重验成员身份 | 错配和不存在按同一 404，撤权后无权继续翻页。关闭时旧客户端收到原响应 |
| [Ops 读取模块](../../apps/kernel/src/ops_clusters/) | 只读事务内再核验权限，复用 24 小时账本与现有主键。不引入迁移、新索引、上传或独立历史存储 | 只读已结算记录。页间新增不改变窗口，删除影响续页则拒绝。每人每分钟 60 次共享读限额，单次 2 秒上限 |
| [Zeus 详情](../../apps/ops-web/zeus/src/pages/clusters/detail.tsx) | 仅显式协商后展示入口，按需读取 1、6、24 小时。复用双语目录 | 无数据、超时、失联和无权分开。切换目标、账号或工作区后清空旧范围。三种宽度、明暗主题和双语留证 |

## 选择

服务端须同时满足 `OPSWEAVE_CLUSTER_HISTORY_PREVIEW=1`、`OPSWEAVE_ENVIRONMENT=DEVELOPMENT`、Kernel 仅绑定回环地址，且既有观测模式为 read 或 collect。仅限独立本地环境，禁止把该监听地址映射为外部入口。客户端在原详情 GET 带 `x-opsweave-history-preview: 1` 才会在响应中获得 `historyEnabled: true`。该头只协商格式，不授予权限。响应沿用 private, no-store。新旧两端任一未启用时使用原有详情，不增加探测请求。

按目标序号倒序分页。每次多取一条判断与下一页的边界，使用绑定代次、内部路由代次、相邻序号和原调度时段区分断点。窗口按数据库接收时间固定。游标以服务端已有密钥、独立作用域和 HMAC-SHA256 绑定用户、查询对象、窗口参数、后续序号和未读数量，五分钟失效。只需有界读取，不保留长事务或进程内分页会话。若清理影响未读页，要求从头重查。持久化逐秒历史、复制账本和跨目标聚合均超出本轮范围。

## 迁移与退出

先更新读契约和服务端，再在匹配的隔离客户端测试。关闭开关并重启本地 Kernel 后，协商字段消失，历史读取返回停用。旧制品可继续读取原详情。历史记录仍由现有保留策略清理，不执行降级 DDL。独立准入前不启用现场历史功能。

## 隔离验证记录

2026-12-27 在 PostgreSQL 17.10 的临时私有 Unix 套接字实例执行，未启动采集。平台和观测迁移账本分别有 50 条和 1 条记录。复核时将 `OPSWEAVE_TEST_DATABASE_URL` 指向独立空库并设置 `OPSWEAVE_REQUIRE_TEST_DATABASE=1`，防止缺少连接时跳过数据库测试。

| 检查 | 结果与边界 |
| --- | --- |
| `cargo test --locked --offline -j 3 -p opsweave-kernel --bin opsweave-kernel ops_clusters::` | 8 项通过，另有 529 项未选。开启预览后用同一测试二进制复测 8 项通过。路由测试核对 401、403、404、恢复授权和游标失效。固定事务时钟下 119 条有效记录分为 100 与 19 条，顺序与输入一致。未结算、未来和公开毫秒恰好等于下界的记录未返回 |
| `python3 -B tests/contract/check_cluster_observation.py` 与 `node tests/contract/check_cluster_observation.mjs` | 6 个操作、12 个正例、15 个负例，跨语言验票及篡改拒绝通过 |
| `python3 -B tests/contract/test_cluster_observation_check.py` | 8 组通过。将历史接口改为写操作、取消认证、扩大上限或换成详情响应均被拒绝 |
| [查询](../../apps/kernel/src/ops_clusters/history.rs)的单次 `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF)` | 20 个模拟目标，每目标每 30 秒一条，合计 57,600 条。1、6、24 小时分别匹配 120、720、2,880 条，每次读取 101 条以判断下一页。SQL 执行分别耗时 0.989、6.302、6.444 毫秒。计划复用已有目标调度时间索引，1 小时还用到清理索引。事务回滚后模拟记录为零 |

上述耗时仅描述本机单次 SQL 执行。窗口计数随未读数据量增长。每分钟限额、每次两秒和原有 65,000 行或 128 MiB 停采保护保持不变。高并发、浏览器耗时及现场条件须另行核对。
