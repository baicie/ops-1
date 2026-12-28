# HTTP 故障单离线回放 v1

2026-12-27 · P5 · 评审草案 · [ADR-057](../docs/adr/ADR-057-http-incident-replay.md)

这是验收工具输入与输出的离线约定。没有对外端点、请求身份或数据迁移。所有标识仅是单次内存回放中的代号。

## 两类输入

- **上轮采样**。默认读取 [P0–P2 记录](../docs/design/ops-web-zeus/p012-acceptance.json) 的 `service.settled` 和 `service.ui`。提供 `--receipt` 时只接受与 `runs.single-service` 所载 SHA-256 完全一致的常规 JSON 文件，再逐行核对四条结算与四条界面记录。保留 `observedAt` 与 `occurredAt`，按结算序号重放。序号仅表示本次四个相邻窗口。上轮实测只覆盖一次 503，不能声称现场生成或关闭过事件。
- **模拟场景**。固定读取 [JSON fixture](../tests/acceptance/http-incident-replay.json)。每个场景含独立 `steps` 和 `incidents` 预期列表。各场景重新初始化，最多 32 组、每组 64 步。单个输入限 128 KiB，拒绝未知字段、非法值和重复键。禁止输入 URL、令牌、主机或账号信息。

## 步骤与预期

每步都要有预期结果 `expect`。两个测试工作区 `w1/w2`，两个目标 `t1/t2`，规则 `r1/r2`。省略时均取第一项。规则各自回放同一目标观测，互不合并。时间窗、序号、绑定、路由和修订从 1 开始。绑定与路由初始为 1。

| 操作 | 输入 | 行为 |
| --- | --- | --- |
| `sample`，默认 | `seq`、`result`，可选 `workspace`、`target`、`rule`、`generation`、`route`、`slot`、`age` | `result` 为 200–599 或 TIMEOUT、TLS_ERROR。slot 默认为 seq，表示 30 秒调度窗口。age 默认为 0，按接收后秒数判断 90 秒失鲜。相同范围、相同 seq 的重复输入忽略，内容冲突拒绝。旧代、旧路由及迟到输入不推进状态 |
| `gap` | 可选 `workspace`、`target` | 采集不可用，没有虚构的 HTTP 结果。中断本目标所有规则的连续计数，未确认恢复时保留异常 |
| `rebind`、`reroute` | 可选 `workspace`、`target` | 分别推进绑定或采集路由，旧尝试不得改变当前结果。切绑定后不会跨代解除旧单 |
| `revoke`、`restore` | `actor` 与可选 `workspace` | 模拟成员关系变化，下一次操作重查。成员关系不由采样指定 |
| `read`、`claim`、`verdict`、`close` | `actor`、`incident`。领取、关闭需要 `revision`，关闭另需 `key` | 模拟操作员 a、b，查看者 viewer，未登录 guest。操作员起初仅属于 w1，只有领取者可读详情和模拟无证据的 INCONCLUSIVE 结论。提交结论后才能人工关闭。关闭键限 k1、k2。同人重复领取和同键重复关闭不重复变更。人工关闭后保留即时告警，重置连续计数，已关记录不再变化 |

`incidents` 按创建顺序从 1 编号。每项记录创建序号 opened、恢复序号列表 recoveries、所属者 owner、前次引用 recurrenceOf、修订 revision 和状态 status。每步的 incident 表示此次关联的待办号。权限拒绝和采样重复不会返回待办号。采集异常与故障单生命周期分开，HTTP 恢复不替代人工判断。角色、代次、时间窗与修订均为受控测试输入，不能据此操作真实资源。

## 结果

输出单份可重复比较的 JSON，分开上轮采样与模拟结果。逐步列出预期、实得、检查结论及可见的告警与关联，拒绝时不返回单据详情。报告只含代号、时间、计数、稳定结果码与来源摘要，不回显私有路径或原始输入。退出 0 表示逐项一致，1 表示预期不符，2 表示输入、摘要或参数错误。报告不含当前时钟，运行时间由外层验收记录归档。
