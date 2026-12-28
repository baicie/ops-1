# P3 单机真实采集与故障恢复

2026-12-27 · OPS-P3-ISOLATED-SINGLE · 负责人 Codex · [研发计划](../roadmap/opsweave-p345.md) · [专网决策](../adr/ADR-059-private-probe-link.md) · [复验清单](../design/ops-web-zeus/p3-site-acceptance.json)

## 范围与证据

仅使用上轮选定的第三台主机。每轮只启动一个临时 HTTPS 目标。原有业务没有加入探测名单。开发机用私有 Unix 套接字运行 PostgreSQL，用本地 Kernel、opsctl 和 Zeus 运维端完成授权、安装、调度、展示和撤权。现场由真实 Linux Node 创建 OCI HTTP Probe，探测器直接访问同机隔离网络内的目标。SSH 仅承载开发机与隔离环境两端的回环控制和 Node 数据连接，按字节传送，未模拟请求或应答。浏览器只访问 Kernel。

[上轮 C5](opsweave-p345-c5.md) 的现场状态保留原判。两轮均复用该轮 Kernel 和静态页面。首轮从 2026-12-27T13:37:56.290Z 起每 30 秒调度，服务收到 4 次请求，按顺序返回 200、503、静默、200。最慢一次从观察到展示为 3045 ms。停采后无额外命中。现场回收于 2026-12-27T13:40:21Z 复核，临时签名与证书私钥已清除。首轮本地清单 SHA-256 为 `52d605d2941a7d87cc5318a07cee9d476664092810ba2c080f4a8a56daee60ca`。

随后静态复查发现，代理拒绝时旧状态可能仍为就绪，歧义期望下取消任务时可能提前报告已停止。修订版按实例和容器身份撤销就绪，回收未确认时保留 ID 与失败原因。此类破坏性负例在本地运行。现场复验重建了临时环境、密钥及签名，独立计数。

## 修订版实测与交互矩阵

2026-12-27 UTC。每个窗口独立启动 Chromium，登录只读用户并取得一次集群详情。页面关闭后下一次采样仍按时发生。四轮的浏览器可见延迟均低于 45 秒。

| 轮次 | 服务收到请求 | Kernel 观察 | 探测器完成 | 结果 | 页面与告警 | 观察到可见 | 关闭浏览器 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 13:46:59.764Z | 13:46:59.709Z | 13:46:59.767Z | 200 | 健康，无告警 | 3921 ms | 13:47:04.563Z |
| 2 | 13:47:29.656Z | 13:47:29.595Z | 13:47:29.657Z | 503 | 异常，1 条告警 | 5461 ms | 13:47:36.210Z |
| 3 | 13:47:59.644Z | 13:48:02.579Z | 13:48:02.642Z | 3000 ms 超时 | 未知，保留上次 503 并标记未确认 | 4322 ms | 13:48:07.981Z |
| 4 | 13:48:29.654Z | 13:48:29.589Z | 13:48:29.654Z | 200 | 健康，告警解除 | 4568 ms | 13:48:35.503Z |

每窗 1 个尝试、1 个命中。调度账本记录 4 个不同尝试 ID，同一绑定代次和路由代次。Node 交付和探测器应答按尝试 ID 校验，临时服务不接收内部标识，独立按同一专网的唯一调用来源、序号和时间对照。观察时刻和探测完成时刻来自两台机器的时钟，不能用两者相减估算网络耗时。服务端退出记录与停采时逐项一致。

未认证得到 401。无授权、只读账号取配置或写入、缺少 CSRF 凭据均得到 403，拒绝后目标和尝试计数均为 0。写入同一配置返回 UNCHANGED。撤回读取权限后为 403。本轮执行 50 次 API 检查、5 次集群命令检查。停采后等到 2026-12-27T13:49:01.075Z，确认跨过下一计划窗口，4 次均已结算，漏采 0，额外请求 0。

核验停采、卸载、节点撤销、临时发布者与授权回收、临时数据库和控制面退出。Node 返回 0，探测器已消失，临时目标和网桥回收，引擎返回 0。2026-12-27T13:49:16Z 确认 4 个容器作用域（含预检）、瞬态单元、私有目录和独立策略消失。相对 2026-12-27T13:19:59Z 的只读盘点，原有 17 个运行容器和系统服务清单相同。2026-12-27T13:49:18.457Z 确认 SSH 控制通道关闭、测试签名私钥及服务端私钥已删除。清单中的本地控制器先退出，现场复查另有记录。

每个窗口均人工审查中文浏览器截图，宽度为 1440、1024 和 390，含明暗主题，合计 24 张。390 宽度下超时告警中的 503 独立换行，内容完整可读。截图只保留集群内容区，已遮挡工作区。其他页面、英文和通用交互沿用 C5 结果。

## 部署与准入

- 只读核验 Ubuntu 24.04 的已签署索引。两个 InRelease 的签名指纹均为 `F6ECB3762474EDA9D21B7022871920D1991BC93C`。开发机从官方源取得 uidmap、libsubid4 的 amd64 包，版本均为 `4.13+dfsg1-4ubuntu3.4`，SHA-256 分别为 `4e3f798ae6e207380e303356525869afaba1ccdb664e4cefa74e34c9478f610f`、`0267c6c94403720a451c5f568857f375b4cd3dba09b358e36d5fd879aa28f2df`。只在瞬态单元的私有目录提取，未升级登录组件或安装系统包。
- 独立 Docker 29.6.1 无根引擎使用私有套接字、存储及网络命名空间。单元限 1050 秒、75% CPU、704 MiB、320 项任务。每个容器单独实测 cgroup v2 的 CPU 为 25000/100000，内存 128 MiB，进程数 256。容器用户 65532，根文件系统只读，有效能力为零，禁止获取新权限，Seccomp 为 2。专用 AppArmor 配置按进程强制，系统默认策略保持强制。
- 引擎不能自行加载默认策略，两种内部 bridge 都未发布所请求的回环端口。预检还遇到容器内追加执行命令被拒绝，改由一次性预检容器在启动时执行固定测试。实际部署按[部署契约](../../contracts/package-layout.md#单目标无发布端口模式)显式启用无发布端口路径。独占内部网络，只有回环和本轮网桥，无默认路由。出站过滤仅加在本轮的私有网络命名空间，预检两个端口均在监听，8443 连接成功，8444 超时且丢弃计数增长。预检容器退出后才登记 Node。
- 基础层由原机的 Node.js 22.23.5 和 8 个运行库构建，固定文件和归档摘要。开发侧先核验文件和归档，复验按首轮锁定的基础层描述重新签包，原机每轮均重新生成基础层并对照摘要。签名材料包括两份 OCI Manifest 与独立发布清单。加载前以固定公钥独立执行 Ed25519 验签，另测篡改拒绝。离线导入后逐字匹配仓库全名和摘要，禁止拉取。插件 ZIP 另由临时发布者签名，通过 Kernel 校验。探测器固定测试 CA，目标仅接受对应来源、SNI、Host、端口和路径。
- Docker 的内置签名解析要求镜像索引，对单架构 Manifest 记录了错误。实际通过的是 ADR-055 要求的部署方独立验签。这些密钥及基础层仅用于研发。未验证生产信任链、生产仓库、多主机调度、升级或持续运行。

## 如何复核

在独立工作树中，先核对当前源码与部署回执。私有证据目录只包含本轮运行材料，仓库保留脱敏回执及签名。第二条命令还对照隔离执行日志、二进制、签包输入、截图原始字节和回收记录。

```sh
node tests/ci/check-p3-site.mjs
node tests/ci/check-p3-site.mjs --evidence-dir "$P3_PRIVATE"
node tests/ci/check-zeus-p345.mjs --historical-c5 --evidence-dir "$C5_PRIVATE/runs"
node --test tests/ci/zeus-p345.test.mjs tests/ci/p3-site.test.mjs
node --test --test-concurrency=1 tests/acceptance/p3-single-target.test.mjs plugins/http-probe/backend/*.test.mjs
python3 -B tests/contract/check_cluster_observation.py
node tests/contract/check_cluster_observation.mjs
```

原 C5 的默认检查仍比较当下源码，Node 和部署契约已变化，直接套用会失败。历史模式固定原清单摘要并独立复核 32 组私有记录。原版性能超限保留。P4 仍是隔离回查，P5 仍是离线回放，本次无正式发布、长期采集、自动建单或对外通知。

### 运行命令和限制

- `cargo rustc --locked --offline --target x86_64-unknown-linux-gnu -p opsweave-node --bin opsweave-node` 使用本机交叉链接配置与目标平台开发文件。现场执行文件及变更的 8 个运行时源文件复核一致。临时环境编排脚本保存在本机私有目录，控制器哈希与传输文件哈希见清单。复验命令只核对证据，不会重新登录主机。
- `cargo test -p opsweave-node --lib --bin opsweave-node --test identity_persistence_faults --test migration_durability --test migration_identity --test state_dir_clone --locked --offline -j 2 -- --skip a_clone_that_finishes_migration_cannot_reach_the_originals_container --skip a_full_state_dir_clone_cannot_claim_the_original_installation` 通过 118 项。过滤两个真实 Docker 克隆场景，未运行需要额外容器或监听端口的归属、状态目录锁集成场景。另有 8 项 CLI 检查通过。代理校验超时、旧请求迟到、歧义期望、撤销、清理失败及创建失败保留 ID 均在本地覆盖。
- `cargo clippy -p opsweave-node --all-targets --locked --offline -j 2 -- -D warnings`、`cargo fmt --package opsweave-node -- --check`、`git diff --check` 均通过。验收清单测试 71 项，临时目标与探测器 25 项、`single-oci-service.test.py` 7 项、`http-incident-replay.test.py` 19 项通过。集群契约双语言检查通过，含 6 个操作、12 个有效样例和 15 个拒绝样例。首轮及复验均未改动现有系统 Docker。只读盘点仅能确认两次观察时的运行集合。

## 配置与退出

只在满足上述条件时使用 `--image-policy cache-only --cache-network-id <完整网络ID> --max-instances 1 --cache-probe-ip <固定私网地址> --cache-apparmor-profile <单独强制策略名>`。必须由部署者配置，绑定单实例 8080 端口的 HTTP Probe。先停采并确认下一时段没有新请求，再卸载本轮插件、核对容器消失、撤销节点与发布者及用户权限，退出专用环境。禁止按名称清理其他实例。旧节点不识别新增参数，切换前先排空。无数据库迁移、权限扩张或 UI 产品改动。
