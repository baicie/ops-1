# OPS-CLUSTER-P1 · 本机故障与恢复复测

2026-12-26 · 负责人 Codex · [首轮证据](07-pilot-evidence.md) · [验收条件](05-acceptance.md) · [现场手册](06-pilot-runbook.md)

**现场验收仍未通过。** 本轮仅使用本机隔离环境，未登录远程主机。沿用首轮的 Kernel，A1 补测使用新增模板命令的 opsctl，其余复测沿用原 CLI，真实运行 PostgreSQL 17.10、Node.js 22.23.3、探测插件、三项回环 HTTPS 服务及 Chromium。测试脚本用专用数据库构造部署、实例、节点心跳和发布者记录。没有注册 Linux Node、拉取镜像或变更部署契约、平台权限、数据库结构或 Web 应用代码。所有写入、进程中止、备份和故障都针对本轮新建的进程及临时数据。

## J1 · 功能和故障

**补测 A1 的计时起点**。首次五轮实验使用已准备好的配置，时间不含填表。新增 `opsctl cluster template` 和 `first-results` 后，单独使用新空库、全新 ID、同一 Kernel 和新 CLI 重跑。下表保留原来的成绩。两种计时分开核算。

| UTC | 2026-12-26 本机自动填表 | 观察 |
| --- | --- | --- |
| 2026-12-26T05:42:22.328Z | 操作机离线创建空白模板 | 三行只预置稳定 ID 和启用状态。测试驱动填写公开名与预批准的回环测试引用 |
| 2026-12-26T05:42:22.653Z | 首次提交并核对完整配置，重放同一文件 | CREATED，revision 1，重放 UNCHANGED |
| 2026-12-26T05:42:35.087Z | R 在 Chromium 同屏看到 200、200、204 | 自发放起 12.759 秒。三个目标各自的当前状态、时间与采集点和本次响应相符。未用截图完成时间倒推 |
| 2026-12-26T05:44:37.450Z | 浏览器退出后 121.97 秒核对独立请求 | 5 轮，15 次有效 HTTP，0 个缺口、0 个重复。含两轮单项 503 |
| 2026-12-26T05:45:28.365Z | 完成边界用例、断联及恢复，清理临时资源 | 断联独立 GET 为 503，重连时三项仍为 UNKNOWN / STALE。新一轮 200、200、204 后才显示健康 |

本机测试驱动自动填表，模板时间来自操作机。实际三机、人工填写、第三方计时和独立值班员复现仍未通过。新 CLI 的 SHA-256 为 `270d4bc99019a7c40240d809ef397583aaf898728757b9029a7ee4d4807c990c`。本次单独归档的 `first-results.jsonl` 共 30 条，SHA-256 为 `d15c0d7ddb085692ebfa60812e57ce124efa3eb2ad008322ae69f25cafa5573f`。运行本页 `--cycle` 场景时使用含模板命令的 CLI。另执行 `cargo test --locked --offline -p opsweave-opsctl -- --test-threads=1` 共 16 项和 `node --test tests/ci/cluster-first-results.test.mjs` 共 5 项，均通过。

| 用例 | 隔离验证的结论 | 还缺的证据 |
| --- | --- | --- |
| A1、A2 | 2026-12-26T05:30:45.781Z 完成浏览器核对。从提交到浏览器退出 7.955 秒，之后关闭 123.41 秒。按 30 秒调度五轮，首轮与最后两轮为 200、200、204，中间连续两轮为 503、200、204。每项收到 5 个 GET。独立按绑定生效时间重算 15 个应测时段，15 个 HTTP 结果，没有缺口或重复。检查时遥测事件和事件证据表均为 0 行 | 从空白模板开始的现场计时、实际通知链、独立值班员复现。此处计时从已准备好配置后的提交开始 |
| A2b | 单独加速测试时段。302 仅一次 GET，未跟随。错误正文配 200 仍为健康。响应头超限、未返回头、证书不受信分别为 PROTOCOL_ERROR、TIMEOUT、TLS_ERROR。插件自身返回 503 时为 PROBE_UNAVAILABLE，目标侧收到 0 个 GET。另两项 200、204，此时集群为 PARTIAL | 真实插件网络、资源强制和隔离策略 |
| A3 | A 最后一次为 503，停止测试心跳 26 秒，三项均 UNKNOWN / COLLECTOR_UNAVAILABLE。独立 HTTPS GET 仍读到 A 的 503，保留原时间和记录。恢复心跳后先观察到三项 UNKNOWN / STALE，新样本 200、200、204 到达才恢复健康 | 真实 Node 断连、重新注册及隔离网络旁路见证 |
| A4 | 本机会话回归 155 次 API、13 次 CLI。另用 Chromium 登录 5 次，切换空间、切换账号、移除成员时延迟交付真实 200，3 次在途请求均已取消，未观察到旧数据回填。跨空间及移除成员为 404，撤动词和整项授权为 403，禁用及过期为 401。配置三项不变，核对 1 条配置和 5 条授权审计。未替换响应内容 | 浏览器用例在 read 模式，采集未运行。现场账号、活动采集期间的会话与审计仍需复验 |
| A5 | 两轮各 5 种场景。每种均为一次命令行 PUT 加一次 GET。创建、改名在已提交但回包丢失时由读回确认。未转发及过期版本 409 回包丢失均退出 5。两会话同版本竞争为一个 200 和一个 409。最终 3 条成功审计、2 条拒绝 | 现场真实入口和代理对重试的配置 |
| D1 | 真实终止自建 Kernel 子进程。请求已到达代理、尚未交给插件时目标收到 0 次请求。插件已返回到代理、尚未交付 Kernel 时，以及结果已提交后，目标分别收到 1 次。重启前两条为 DISCARDED / RESTART，第三条保持 SETTLED。旧 HTTP 仅作历史。另停专用 PG 超过 34 秒，期间 0 次新派发，漏 1 个时段，恢复只请求 1 次 | 代理屏障只覆盖所述边界。多领取者竞争及重复提交另见首轮数据库测试 |
| D2 | 暂扣已完成的 200，分别停用目标、更换 profile、切换激活版本、撤回发布者信任。旧结果前两项因绑定变化丢弃，后两项因状态过期丢弃。两个指针及旧 HTTP 历史不变，恢复后新样本才推进。D1、D2 合计 13 个时段，7 个结算、6 个丢弃。插件执行前中止 1 个，目标收到 12 个 GET | 激活与信任变化通过测试数据库构造，未经过 OCI 部署流水线 |
| U1 | 另在全新 PG 上跑现有激活及回退用例 10 项。拒绝已排空、未就绪、实例未全就绪及代次过期的候选。覆盖就绪激活、继承保存的放置条件、拒绝损坏条件、准备中和失败部署的处理。已更正手册中的默认副本和选择条件 | 真实签名候选 Readiness 失败、旧版持续采集、切换后回退与制品复装 |

**U1 数据库恢复**。源 Kernel 停止后以 `pg_dump -Fc` 生成副本，单事务恢复到另一个新建、无 TCP 监听的 PG。比对平台与观测两本迁移账的版本及校验和、目标、绑定、配置、结算记录和配置审计数。让目标立即到期，read 仍能查看历史，策略缺失时 API 返回 503。两个阶段合计 0 次出站。单独提供本机测试策略后，revision 2 和 3 的两次写入均可回读，收到两条时间递增的新 200。源库复核项未变。此项只验证数据库副本。完整 format 2 安装身份、外部凭据和包存储仍按 [ADR-031](../../adr/ADR-031-backup-manifest-v2-and-isolated-restore.md) 另验。

**M1 候选版本回归**。首次运行 `node tests/ci/check-spec-coverage.mjs` 发现迁移脚本没有工作流入口。已在 `g13b14-claim` 的 Kernel 构建后接入，使用私有 Unix 套接字和临时数据库。本机执行 `bash tests/acceptance/cluster-observation-migration.sh "$KERNEL"`，8 组通过，涵盖空库、备份恢复、只读与关闭切换、权限拒绝、校验和拒绝、DDL 失败和中断、并发恢复。临时数据库已清理。此次未传入两个历史二进制，旧版回退与 0037 升级明确记为 `NOT_RUN`，完整三版本结果见[首轮记录](07-pilot-evidence.md)。

**检查范围**。本机运行 `actionlint -shellcheck="" .github/workflows/ci.yml` 和上述覆盖检查均通过，未触发远端 CI。浏览器规格与 Shell 脚本均为 0 项未引用，分别有 25、20 项显式跳过。覆盖检查仅验证引用。本次计时目录另存 `m1-candidate.txt` 和 `coverage.txt`，与计时记录合计三份。清单 `SHA256SUMS` 的 SHA-256 为 `02e569b521e3cc91b58a96367c7ed294ad2a01be16767dc2984fe87b75353ebb`。

## J2 · 成本和保留

- **容量演练**。首轮为 1 条真实 HTTP 样本加 64,999 条合成终态记录，表与索引合计 32,948,224 字节时触发行数上限，停止新领取。把 5,001 条合成记录和受保护样本移至过期区，由原清理逻辑分三轮处理。63,000、61,000 行时仍暂停，59,999 行时表与索引合计 35,684,352 字节，重启恢复。最后 HTTP 指针所指记录保留，恢复后只收到 1 次新请求。第二轮复现相同停采和恢复行数。两轮都未达到字节上限。
- **计数工具**。只读导出按工作空间和时间段提取匿名绑定与尝试。离线按绑定有效区间重建应采次数。8 项合成测试通过。空槽缺证据、在途未结算、时间不连续均不能签收。三档数据齐全也只到 REVIEW_REQUIRED。输入字段、样本单位和时间要求见 [计算程序](../../../tests/acceptance/cluster-observation-budget.py)。
- **待测**。正式 B1 必须有空载、三项真实服务、二十项隔离服务的同环境对照。每档预热 5 分钟后测 30 分钟，每 10 秒一组 CPU、RSS、收发、PG、查询延迟等数据。不得把合成压力行、加速时段、两项实机结果或短窗诊断计入。另需全超时、长期清理、128 MiB 字节阈值和退出后出站检查。A6 值班复现和预算签收待办。

## J3 · 放行条件

仅使用已指定三台，每台一个临时服务。第一、二台入口未恢复验证。第三台尚未确认获准的无根运行环境。签名镜像、实际出口与 cgroup、独立安全和产品复核均未完成。继续保持试点未验收。此前的临时服务已退出，不保留后台采集。

## 失败与复测记录

下列失败独立保留。成功记录仅限同一轮实际完成的步骤。结果反映本机环境的波动，未据此给出稳定性承诺。

- **A4**。首轮浏览器驱动把权限变化的观察消息再次当作指令。改为明确区分观察与控制后，在新库重跑。最终 49 次脚本 API 核验，浏览器未替换响应，未发出跨站请求。
- **D1**。只报一次心跳时有一次在 12 秒内未恢复路由。复测观察到节点 READY 时实例仍处于 STARTING。测试代理改为读取插件就绪接口后继续报告实例状态。另一次断库复测在限定时间内未得到成功样本，原断言未区分结算失败和超时，已增加终态诊断。未改业务心跳阈值和超时。
- **D2**。一次更换 profile 后，检查日志最后两行的断言失败。新绑定可以先开始下一次请求，故改为核验两个回包、一个新请求以及确切目的地。另一次未在时限内交付旧回包，计为失败。改用独立的持久数据库连接和已登录管理会话的 PUT，在短时窗口内减少子进程启动。初始配置仍使用 opsctl。
- **A1–A3**。首轮在断联恢复时按新绑定预期 NO_DATA。原绑定已生效超过 90 秒，按[契约](../../../contracts/cluster-observation-v1.md)须检查 UNKNOWN / STALE 和历史不变。另一次在响应头超限阶段中断，第三次未读到第三轮的预期组合，具体原因未确定。补充按时段输出脱敏结算原因。第四轮完成五个周期、七个单独场景与重连检查。未放宽时限或改产品逻辑。
- **U1**。前两次副本错误响应检查缺少原测试站点的脱敏比对字段。补齐后第三次第二轮联合断言失败，无法区分当时的指针和接口状态。分开核对后第四、五次均验证成功，原始失败仍列入清单。

## 复现与边界

复测脚本截至 `23e84b7a`。本机证据目录保留 23 份记录与一份索引，含前述失败。清单 `SHA256SUMS` 的 SHA-256 为 `01776e490b172305635420b58f887c22e7b79f29a4fd99ffc2114eb1ce1b2336`。核对本轮时优先查看 `cycle-04.jsonl`、`a4-browser.jsonl`、`a5-2.jsonl`、`faults-07.jsonl`、`restore-05.jsonl` 和 `storage-02.jsonl`。最后一次单独执行 D1、D2 于 2026-12-26T05:36:08.633Z 完成，数据库停机 34.356 秒，期间无派发，恢复后漏 1 个时段且仅新派发 1 次。单次成功无法排除之前未定因的失败。

由 Codex 在独立工作树执行。输入为上轮同一对本机二进制及默认契约样例，输出为脱敏 JSONL。仓库根目录下须已有两个前端构建、本机 Chromium、Playwright、Node.js、Python cryptography 和 PostgreSQL 工具。运行脚本自动创建专有 Unix socket 和临时库，失败时退出非零。保持串行运行，避免浏览器和多个数据库相互争抢资源。不要将脚本指向现场库。

```sh
python3 tests/acceptance/cluster-observation-local.py --kernel "$KERNEL" --opsctl "$CLI"
python3 tests/acceptance/cluster-observation-local.py --kernel "$KERNEL" --opsctl "$CLI" --lost-response
python3 -B tests/acceptance/cluster-observation-session.py --kernel "$KERNEL" --opsctl "$CLI"
python3 tests/acceptance/cluster-observation-faults.py --kernel "$KERNEL" --opsctl "$CLI" --cycle
python3 tests/acceptance/cluster-observation-faults.py --kernel "$KERNEL" --opsctl "$CLI"
python3 tests/acceptance/cluster-observation-faults.py --kernel "$KERNEL" --opsctl "$CLI" --capacity
python3 tests/acceptance/cluster-observation-faults.py --kernel "$KERNEL" --opsctl "$CLI" --restore
python3 -I -B tests/acceptance/cluster-observation-budget.test.py
```

下面的 Rust 筛选项只在新建的可丢弃库中执行。须先设 `OPSWEAVE_TEST_DATABASE_URL` 和 `OPSWEAVE_REQUIRE_TEST_DATABASE=1`，核对实际迁移和断言。首次回归创建了 50 条成功迁移记录。

```sh
cargo test --locked --offline -p opsweave-kernel -- \
  ::activation_refuses_ ::activation_succeeds_when_every_replica_is_ready \
  ::rollback_preserves_saved_placement_and_rejects_damage ::rollback_to_ --test-threads=1
```

现场请在获准的只读会话中使用[导出 SQL](../../../tests/acceptance/cluster-observation-budget.sql)。空载与负载对照须使用同一规格和版本。导出结束时间后至少等 6 秒，若仍有未决时段，等待结算再导出。不要从当前心跳反推历史无路由时段。

```sh
psql -XqAtw -v ON_ERROR_STOP=1 -v ws="$WS" -v start="$START" -v end="$END" \
  -f tests/acceptance/cluster-observation-budget.sql |
  python3 -I -B tests/acceptance/cluster-observation-budget.py diagnostic
python3 -I -B tests/acceptance/cluster-observation-budget.py baseline < three-windows.json
```
