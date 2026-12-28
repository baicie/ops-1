# 插件包与 OCI 镜像目录 — Manifest v1.1

```text
hello-ops.plugin.zip
  manifest.json                  # Canonical JSON; id/version/compatibility/artifactDigest
  frontend/remoteEntry.zeus-v1.js  # Zeus Native 受信入口，允许 frontend:null
  frontend/assets/*
  frontend/asset-index.json      # asset path/size/sha256；本体 digest 由 Manifest 引用
  payload-index.json            # 已定义规范化 payload 哈希树（算法待 Fixture 冻结）
  signatures/publisher.sig      # detached publisher signature；不能把签名字节加进自身 digest
```

**后端 OCI Image 不存入 ZIP**：Manifest `backend.imageRef=registry/repo@sha256:...` 直接引用镜像仓库中的 Digest；Node 按下述策略获取并核验后再启动。每种语言都使用相同镜像契约。

**三个不同的哈希：**
- `manifest.artifactDigest`: 与既有设计一致，指 payload 集合的规范化摘要（不是 ZIP hash，也不是 image digest）；签名协议需要明确覆盖范围与 fixture。
- `backend.imageRef`: 指 OCI Image Manifest 或 Index 的 digest；Registry 与 Node 都要校验供应链签名和拉取物摘要。
- `frontend.assetIndexDigest`: 静态资源索引 digest；索引内逐资产 digest；远程脚本单独有 `remoteEntryDigest`。
- Registry 自行计算**上传 ZIP 原始字节 `bundleDigest`**，不要嵌入 ZIP 自身避免自引用。

**路径与解包安全：** 限制压缩比、数量、最大字节、解包深度；拒绝绝对路径、`..`、Symlink Escape、重复名称/大小写冲突、超限与 ZIP Bomb；不允许运行上传时自带的任意 shell。

**兼容性与签名：** Manifest 1.1 是本轮冻结设计草案，替代 1.0 字段 `backend.imageDigest` 与 `healthPath`；真实升级前需要实现 1.0→1.1 拒绝或显式适配策略。Publisher 签名验证、镜像签名和 Payload Hash Fixture 独立于“JSON Schema 通过”；这份设计包内的 `sha256:aaaa...` 等仅为**语法示例，不是真实镜像/可信制品**。

**v0.0.1 接受策略**：仅受信 Publisher 签名包，禁止任意第三方运行；不支持下载无信任验证的远程 ZIP/JS。详见 [OCI 发布链](../docs/blueprint/21-oci-artifacts-and-signing.md)。

## Node 镜像获取策略

对应 [ADR-055](../docs/adr/ADR-055-node-cache-only.md)。启动参数 `--image-policy` 或 `OPSWEAVE_NODE_IMAGE_POLICY` 只接受以下两个值，其他值拒绝启动。适用于所有语言的后端。既有 HTTP/JSON v1、Manifest、包签名与独立镜像验签要求不变。

- `pull` 为默认值。创建前显式按摘要拉取，再按已有策略核验。已有同版本实例仍按原所有权规则接管。
- `cache-only` 禁止拉取。只接受本机绝对路径 Unix 套接字，忽略环境中的 Docker 上下文覆盖。注册前与缓存准入时须确认无根、cgroup v2 和 systemd 驱动，缺项或检查失败即拒绝。专属运行环境须已独立核验镜像签名与发布者，并实测资源和出站限制。

缓存准入要求 `backend.imageRef` 为显式小写仓库主机名（含点、端口或 localhost）、可选十进制端口（1–65535，无前导零）、仓库路径和 `@sha256:` 后 64 位小写十六进制。仓库与路径合计最多 255 个 ASCII 字符。主机标签和路径分段使用小写字母、数字及内部连字符，路径分隔符允许单个点、下划线和斜线。拒绝标签、凭据、协议、空段与相对路径。Docker 本地 `RepoDigests` 须含逐字相同的完整引用，拒绝仅有镜像 ID、同摘要异仓、查询超时和空结果。接管和新建均须通过，拒绝时不上报 READY。失败沿用现有重试上限，拒绝本身不删除既有实例。

缓存检查的每次命令上限为 10 秒，错误原因进入 Node 状态或启动日志，禁止附带凭据或镜像仓库返回的原始数据。

| 拒绝原因 | 含义 |
| --- | --- |
| `CACHE_LOCAL_SOCKET_REQUIRED` | 离线节点未指定本地 Unix 端点 |
| `CACHE_ENGINE_UNAVAILABLE` / `CACHE_ROOTLESS_CGROUP_REQUIRED` | 守护进程不可查或无根与资源配置不满足 |
| `CACHE_QUALIFIED_DIGEST_REQUIRED` / `CACHE_REFERENCE_MISMATCH` | 引用不规范或与工作负载不一致 |
| `CACHE_IMAGE_UNAVAILABLE` / `CACHE_DIGEST_MISMATCH` | 镜像不可查或找不到完整匹配 |
| `CACHE_GENERATION_MISMATCH` | 已有容器的代次缺失、不可查或不一致 |
| `CACHE_PULL_FORBIDDEN` | 仅缓存模式拒绝拉取 |

仅缓存模式的 Node 写入 `opsweave.cache-generation` 容器标签，只有与期望部署代次一致的运行实例可接管。令牌目录按实例和代次隔离，容器内路径不变。默认模式保留原目录和接管规则。需要迁移时先排空原实例。

全部模式的 Docker 创建禁止隐式拉取。最终核验完成前不得发布工作负载令牌。若二次检查、容器所有权处理或创建期间收到撤销或隔离，下一项写入、创建或启动操作须被拒绝，已取消的刷新任务不得再发布令牌。缓存消失、启动失败、运行时版本或能力不匹配均不可激活。准入不授予额外权限，不替代工作负载租约与撤权。切换策略需按 ADR 排空并重启。

## 仅缓存节点的专网绑定

对应 [ADR-058](../docs/adr/ADR-058-node-cache-network.md)。部署方可在 `--image-policy cache-only` 下追加一次 `--cache-network-id`，仅接受一个完整的 64 位小写十六进制 Docker 网络 ID。缺省保持原行为。单机试点须显式绑定。禁止通过插件、标签、环境变量或期望状态选择网络。不创建、删除、连接或断开现有网络，不改宿主配置。

注册前和每次缓存准入时只读核验网络。只允许指定 ID 的单个本地内部 bridge，IPv4 单一 RFC 1918 子网，无 IPv6、Ingress、Attachable 或 ConfigOnly。创建只传入该网络 ID，并保持原有回环端口发布。启动前按容器 ID 验证唯一连接配置。仅在未启动且模式精确等于指定 ID 时允许引擎暂未填入连接 ID。启动后、接管、就绪和后续健康检查均须确认唯一连接的实际网络 ID。多网、非指定网络、歧义或证据不全均拒绝。每次新增的查询上限 10 秒。只输出稳定原因，不包含网络检查原文。

| 拒绝原因 | 含义 |
| --- | --- |
| `CACHE_NETWORK_POLICY_REQUIRED` / `CACHE_NETWORK_ID_INVALID` | 策略不符或输入非完整 ID |
| `CACHE_NETWORK_LABEL_CONFLICT` | 绑定专网时附加标签格式无效，或覆盖 Node 管理的归属、实例或代次标签 |
| `CACHE_NETWORK_UNAVAILABLE` / `CACHE_NETWORK_REJECTED` | 查询失败、超时或网络属性不符 |
| `CACHE_NETWORK_MISMATCH` | 容器连接不可查、错配、不唯一或回环端口不符 |
| `CONTAINER_CLEANUP_UNCONFIRMED` | 专网创建后未能确认本次容器已清理，须保留现场证据并核对归属 |

专网模式只允许接管满足全部检查的同名运行实例。创建不得自动替换同名实例。创建前、接管前的拒绝不发布新令牌、不删除旧实例。已创建或已接管的实例若检查失败，不再报告就绪，走既有归属清理与有界重试。只允许容器声明端口在 IPv4 回环单独发布，不接受特权或自动发布全部端口。主机端口从该次连接快照中取得，后续核对端口一致性。刷新时连接不符须停止本次运行，不能发布新令牌。清理只按本次已取得的容器 ID 和安装归属执行，不能依据同名容器推定本次归属。无根、签名、运行时声明和资源限制仍须满足。网络检查不授予端口权限，不替代真实出口隔离、网络变更控制或撤权。

## 单目标无发布端口模式

[ADR-059](../docs/adr/ADR-059-private-probe-link.md) 仅用于隔离试点。部署方可以在固定专网的仅缓存节点上，同时指定 `--cache-probe-ip`（唯一探测器容器的 RFC 1918 IPv4）及 `--cache-apparmor-profile`（`opsweave-p3-` 后接 24 位小写十六进制，独立强制策略），并要求 `--max-instances 1`。参数不全、错配、无固定专网、非 HTTP Probe 工作负载或非 8080 容器端口一律拒绝。只允许 `opsweave.http-probe`。不从插件或期望状态取得地址或策略名。

仅此模式下，Node 与本次无根引擎处于同一隔离网络命名空间。创建用固定容器 IP 和指定 AppArmor 配置，不发布任何端口。唯一网络 ID、容器 ID、配置及实际私网地址、无端口发布和安全策略必须吻合。启动前允许引擎尚未分配实际 IP，但请求地址必须固定。启动后、接管、探测、代理交付和凭据刷新均拒绝不一致或缺失的绑定。向 Kernel 观察上报的 `hostPort` 为空。数据代理、就绪检查使用固定的容器地址和端口。保持其他准入、所有权、超时及回收规则。原模式不自动切换，部署变更须停采、排空、重新预检。旧版本拒绝未知选项。无数据库或 HTTP/JSON v1 协议变更。

专网直连模式下，调用参数错误只拒绝当前请求。在用实例的身份、连接或强制策略复核失败或超时，必须撤出该实例的就绪状态，并按所有权清理和有界重试。过期检查结果不得影响替换实例。期望状态歧义、排空或撤销时，回收确认前不得将仍有容器的实例报告为已停止。清理无法确认时保留容器 ID 和失败原因。

## 单业务插件隔离研发节点

对应 [ADR-060](../docs/adr/ADR-060-isolated-plugin-node.md)。部署者显式传入 `--cache-service-id`、`--cache-service-ip`、`--cache-service-image` 与 `--cache-apparmor-profile`。前三项必须同时给出，禁止与 `--cache-probe-ip` 共用。沿用仅缓存、完整内部网络 ID、单实例、精确仓库摘要及唯一固定私网地址的准入和回收要求。策略名为 `opsweave-p6-` 加 24 位小写十六进制。每个 Node 独占一个身份、状态目录和地址，仅允许以下三个 ID 之一的单个实例。固定容器端口 8080，不发布端口。插件 ID、镜像全名及 API 前缀须与期望状态逐字一致。运行中使用安装 ID、节点、部署、实例、代次、版本、实际进程策略和网络连接复核归属。

| 插件 ID | 请求路径边界 | 额外准入 |
| --- | --- | --- |
| `dev.opsweave.hello` | `/api/hello` | 仅网关用户调用 |
| `opsweave.data-catalog` | `/api/data-catalog` | 允许数据集成提供的 `data.catalog.v1:1` 能力写请求 |
| `opsweave.data-integration` | `/api/data-integration` | 仅网关用户调用 |

代理仅接受已认证的 Node 数据请求，限制为精确前缀或其子路径。网关用户请求必须携带唯一的插件 ID、版本、用户 ID 和签名用户上下文。能力请求使用内核现有的调用方工作负载 ID、插件 ID、能力与签名上下文，限集成插件对目录记录集合的 POST。两种身份不混用。Node 不替代 Gateway 或后端验证签名、权限和资源范围。平台令牌、Cookie 禁止转发。

选项或工作负载不符时以 `CACHE_SERVICE_CONFIG_INVALID` 或 `CACHE_SERVICE_WORKLOAD_REJECTED` 拒绝。路径、身份、版本不符拒绝请求，无出站。绑定复核失败和清理未确认沿用单目标直连的拒绝、撤下就绪与保留 ID 语义。镜像更新或退出需先停用、排空和确认本轮资源已回收，旧节点拒绝未知 CLI。无数据库变更或运行时 HTTP/JSON v1 协议改变。
