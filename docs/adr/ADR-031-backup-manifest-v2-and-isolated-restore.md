# ADR-031: Backup Manifest v2 and isolated restore identity

- **Status**: Proposed
- **Date**: 2026-12-03
- **Baseline**: `ea4bbcd3`
- **Depends on**: ADR-016 (acceptance layers and code acceptance ownership), ADR-023 (installation identity binding), ADR-030 (failed candidate reclaim)
- **Phase**: 10, TASK-42

## 问题陈述

`scripts/platform_up.sh backup` 的 format 1 manifest 只记录 image、commit、
database checksum 和 package-file count。它不能回答一次恢复所依赖的问题：

- 这份备份来自哪个环境、哪个 schema、哪种一致性边界？
- 需要哪些 Registry 制品；它们是否仍可按 immutable digest 取得？
- 恢复目标需要哪些外部密钥，目标环境是否确实是调用者以为的那个？
- 目标 Kernel 是否比备份中的 schema 更旧，从而不能前滚？

同时，`restore` 的唯一保护是 `OPSWEAVE_RESTORE_FORCE=1`。这只能证明调用者
“愿意覆盖”，不能证明他知道覆盖的是哪个 Compose project、哪个数据库、哪个环境，
也不能证明原环境已经停止。一次误操作会把另一个安装的数据库和 package store
替换掉。

`scripts/restore.sh` 的语义不同且必须保留：它只创建**新数据库**，不覆盖任何
已存在的数据库。本 ADR 不合并两者。

## 决定

### D1 — 扩展 format，不新建备份系统

`platform_up.sh backup` 写出 `format=2`。format 1 的备份仍可读取，但只能以
`REDUCED_EVIDENCE` 恢复；读取方必须显式设置
`OPSWEAVE_RESTORE_ALLOW_LEGACY=1`，且在输出中说明缺失了哪些身份字段。

format 2 的字段定义在 `contracts/backup-manifest-v2.md`。所有新字段都是
manifest 的文本行；`artifact_inventory`、`registry_artifact_references`
和 `package_store_hashes` 指向归档内的独立 JSON/checksum 文件，避免把大对象
塞进一行。

### D2 — 一致性模式是显式选择，默认 quiesced

`backup` 默认先停止 Kernel 和 Node，再执行 `pg_dump` 和 package-store copy，
随后恢复之前运行的服务。manifest 记录 `consistency_mode=QUIESCED`。
`OPSWEAVE_BACKUP_QUIESCE=0` 保留旧的 live 行为，manifest 记录
`consistency_mode=LIVE`，并明确这不是单点快照。

停止写入者是为了让“数据库 + package store”至少处于同一个静止状态，而不是
把两个不同时间点的片段合并后称为一致备份。备份不是零停机操作，这一点写进
manifest 和输出，而不是隐藏。

### D3 — 恢复必须证明目标身份，FORCE 不再是唯一保护

`restore` 必须同时满足：

1. `OPSWEAVE_RESTORE_CONFIRM_PROJECT` 等于当前 `OPSWEAVE_PROJECT`；
2. 当前 Compose project 的 postgres 容器带有对应的
   `com.docker.compose.project` label；
3. 目标数据库的 `current_database()` 是 `opsweave`，且连接来自该容器；
4. `OPSWEAVE_RESTORE_TARGET_KIND=isolated|replace` 明确写出意图；
5. 隔离恢复要求目标 project 与 manifest 的 `source_project` 不同；替换恢复
   要求 `OPSWEAVE_RESTORE_REPLACE_EXISTING=1`；
6. 目标环境已有业务行时，只有 `replace` 且显式确认才允许继续；
7. `OPSWEAVE_RESTORE_REQUIRE_SOURCE_STOPPED=1` 时，manifest 的
   `source_project` 不得仍有运行中的容器；
8. manifest 的 `schema_version` 不得高于目标镜像当前能迁移到的版本；
9. manifest 要求的 Registry 制品必须可按记录的 immutable digest 读取；
10. manifest 要求的 Kernel 环境密钥必须已在目标 `kernel.env` 中以非空值存在。

任何一条不成立都在**停止目标写入者之前**拒绝。`FORCE` 仍然必须设置，但它只
表示“允许覆盖”，不再表示“已经确认覆盖谁”。

### D4 — Registry 不属于数据库备份，但必须可恢复地记录

备份不复制 Registry blob。manifest 记录每个已安装插件的
`imageRef`（含 `@sha256:`）、bundle/artifact digest 和可恢复来源。恢复前验证
这些引用仍可用；不可用时以 `REGISTRY_ARTIFACT_MISSING` 拒绝，而不是先替换
数据库再发现插件起不来。

合法的恢复策略有两种：复用仍然可验证的远端/外部 Registry，或从运维自己的
Registry 备份恢复同一 digest。无论哪种，manifest 的引用是恢复的输入，不是
推测。

### D5 — Node identity 默认新建，不复制

package store 与数据库恢复后，目标环境默认用新的 Node identity 重新注册。
manifest 记录 `node_identity_requirement=NEW_NODE_IDENTITY`。不在恢复中复制
`node/` state directory，因为同一 identity 同时出现在两个运行环境会触发
ADR-023 的容器所有权冲突。

恢复后的 Active Revision 可以指向新 Deployment ID / Instance ID；Workspace、
Dataset、Source、Job、Secret binding 和权限不得丢失。身份字段按语义比较，
不要求运行时 UUID 永远不变。

### D6 — PostgreSQL 集群角色属于恢复范围

`pg_dump` 恢复 schema 与数据，不恢复 cluster role。插件存储绑定在数据库里保存
`role_name` 与 `credential_ref`，这些 role 是原集群创建的；只恢复数据库会让
Kernel 启动、插件容器启动、然后每个插件连接都因角色不存在而失败。

恢复在 Kernel 启动前读取 `kernel.plugin_storage_bindings`，用绑定中的 role
重建 role、schema 所有权和最小权限。它不修改业务行，只恢复数据库的登录主体；
失败进入 `INCOMPLETE`，不以 “kernel ready” 冒充产品已恢复。

### D6 — 失败必须留下 INCOMPLETE

恢复在 `RESTORE_DATABASE` 之后失败时，目标可能已经失去原来的数据库。此时：

- 不删除目标卷；
- 在 `$OPSWEAVE_PLATFORM_DIR/RESTORE_INCOMPLETE` 写入阶段、时间、manifest
  checksum 和失败原因；
- 输出 `restore: INCOMPLETE`，退出码非 0；
- 不输出 `restore complete`。

调用者可以把该目标作为失败证据保留，也可以显式丢弃；产品不替调用者做这个
决定。

## 结果与代价

**得到**：一次恢复可以在接触目标数据之前回答“这是谁的备份、要恢复到哪里、
需要什么外部制品和密钥、目标是否兼容”。隔离恢复与替换恢复的语义分开。

**付出**：默认备份会短暂停止 Kernel/Node；manifest 变长；调用者必须提供
目标 project 确认。旧脚本调用方需要增加一个环境变量，这是有意的破坏性变更，
并由明确的拒绝消息指出。

## 被否决的方案

| 方案 | 否决理由 |
|---|---|
| 只把 `FORCE=1` 改成 `FORCE=2` | 仍然没有目标身份，只是把误操作的门槛换了个数字 |
| 把 Registry blob 塞进数据库备份 | 备份体积与恢复时间不可控，且 Registry 有自己的生命周期 |
| 复用 `scripts/restore.sh` 做替换恢复 | 该脚本的核心保证是目标必须不存在；合并会破坏 TASK-43A |
| 恢复时复制 Node state directory | 两个环境共享 identity，容器所有权守卫会拒绝，或更糟：静默接管 |
| 用 `schema_version` 字符串比较决定兼容性 | 版本号不是单调内容指纹；必须比较实际迁移集合 |

## 未决

- 备份加密（passphrase/KMS）不在本 ADR 落地；当前只记录外部密钥要求，并以
  0600 的 `kernel.env` 作为测试密钥交付通道。加密需要独立的密钥管理 ADR。
- Registry 的本地备份格式尚未定义；本 ADR 只规定 manifest 引用与恢复前校验。
