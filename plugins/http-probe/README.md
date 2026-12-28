# 内部 HTTP 单次探测插件

OPS-CLUSTER-P1 的 S1–S3 由 Codex 负责。接口、票据和错误码以
[集群观测 v1](../../contracts/cluster-observation-v1.md) 为准。无前端、数据库、Schema 迁移、
发布或消费的能力、业务授权、目标凭据和持久状态。

## 接入

- 仅调度者通过已授权的 Node 数据代理调用 `POST /internal/http-probe/v1/run`。只接受包含
  `ticket` 的 JSON。公共前缀 `/api/http-probe` 下没有探测动作。
- 镜像预置 `OPSWEAVE_PLUGIN_ID`、`OPSWEAVE_PLUGIN_VERSION`、`OPSWEAVE_BUILD_DIGEST`、
  `OPSWEAVE_CAPABILITY_DIGEST` 和 `OPSWEAVE_HTTP_PROBE_CA_SHA256`。Node 注入
  `OPSWEAVE_INSTANCE_ID`、`OPSWEAVE_VERSION` 及 `OPSWEAVE_AUTOMATION_PUBLIC_KEY`
  （Ed25519 公钥的小写十六进制）。两个版本必须相等。配置不合规时 live 可用，startup、
  ready 和私有动作返回 503。目标自身返回 503 时动作返回 200 并保留真实的 HTTP 状态。
- Node 可能挂载一个受限的只读通用令牌文件，内容为空映射。插件不读取该文件、不需要宿主目录。
  `OPSWEAVE_CAPABILITY_TOKENS` 只允许缺省或 `{}`。非空能力令牌、插件业务凭据和数据库配置
  会使启动检查失败。运行环境须隔离 Docker Socket、平台管理网络和未经批准的出站目的地。
- 票据有效期 5 秒，剩余不足 3 秒即拒绝。进程内最多缓存 128 个已用 attemptId，重启后由调度者
  持久去重。每实例最多 4 个并发动作，不排队。一次 GET 直连签名指定的 IPv4 地址，
  连接与 TLS 合计最多 1 秒，总计最多 3 秒，响应头合计最多 16 KiB。只读响应头，
  不跟随重定向、不重试。断连和下线会取消请求。
- 默认验证 TLS 证书链与主机名。仅隔离测试可对 `TEST_PLAINTEXT` 同时在 Kernel 和插件设置
  `OPSWEAVE_ALLOW_INSECURE_SOURCE_ENDPOINTS=1`。发布前须在网络层逐项限制批准的 IP 与端口。

## 构建与签名

在仓库根目录使用 Bash、Node 22 和 Python 3。运行时无 npm 依赖。为 `OPSWEAVE_REGISTRY`
设置获准的显式仓库域名或主机与端口，可带命名空间。默认版本为 0.0.1，平台为 linux/amd64，
可设置 `OPSWEAVE_HTTP_PROBE_VERSION` 和 `OPSWEAVE_IMAGE_PLATFORM`（也支持 linux/arm64）。
输出写入新建的临时目录，或显式指定仓库外已建的私有目录 `OPSWEAVE_HTTP_PROBE_OUT`。

| 命令 | 行为 |
| --- | --- |
| `bash scripts/build-http-probe-plugin.sh prepare` | 离线生成构建目录、能力摘要和构建输入摘要。 |
| `bash scripts/build-http-probe-plugin.sh build` | 默认模式。通过 Docker Buildx 构建并载入本地镜像，核对平台和用户 65532。 |
| `bash scripts/build-http-probe-plugin.sh bundle` | 离线将已独立核验的 `OPSWEAVE_HTTP_PROBE_IMAGE_DIGEST` 写入镜像引用，以 opsctl 签名并自验 ZIP。 |
| `bash scripts/build-http-probe-plugin.sh publish` | 需要发布授权。构建并推送镜像，核对推送摘要和本地 RepoDigests 后签出 ZIP。 |

Dockerfile 固定 Node 22 基础镜像摘要。离线构建须预置该镜像或用
`OPSWEAVE_HTTP_PROBE_BASE_IMAGE` 指定预置的等价摘要引用。构建步骤禁网，基础镜像解析
仍受构建器配置影响。若需隔离信任，可通过 `OPSWEAVE_HTTP_PROBE_CA_FILE` 指定单张公开
PEM CA 证书。它替换此插件请求的默认信任根，变更证书需重建镜像并重新核验摘要。

签出 ZIP 需设置仓库外的 `OPSWEAVE_PUBLISHER_KEY` 文件路径，`OPSWEAVE_OPSCTL` 默认指向
`target/debug/opsctl`。如果设置 `OPSWEAVE_MANIFEST_PREFIX`，须先确认节点端仓库前缀能
按相同摘要取得已核验的镜像。ZIP 不含镜像或私钥。发布者签名覆盖清单摘要和载荷摘要。
镜像签名及核验、镜像扫描、SBOM 和仓库 ZIP 摘要需另行提供。

## 验收与回退

- 本地测试命令为 `node --test --test-concurrency=1 plugins/http-probe/backend/*.test.mjs`，
  需要 Bash 和 OpenSSL。覆盖契约向量、越权拒绝、重复调用、地址限制、TLS、超时、失联、
  并发、下线和构建输入。传输测试只在本地回环上使用临时端口。
- 离线验证已通过上述 20 项测试及 `bash -n scripts/build-http-probe-plugin.sh`。本地
  `opsctl bundle` 用临时测试密钥与合成镜像摘要两次打包，字节一致。已校验 Manifest
  Schema、载荷摘要、拒绝零摘要和拒绝覆盖。以上证据仅适用于本地构建与测试。
- 此阶段未运行实际 OCI 发布、镜像签名验证、资源与网络隔离实测、Node 激活及真实服务试点。
  发布前须按 [OCI 审查模板](../../docs/blueprint/templates/OCI_RELEASE_ATTESTATION.md)
  记录独立证据。
- 候选启动或就绪失败时禁止切流，保留已知健康版本。已激活的异常版本应先停采并撤销出站，
  排空后切回已核验的兼容版本，复查运行时身份、健康检查与策略后再恢复采集。保留历史观测。
