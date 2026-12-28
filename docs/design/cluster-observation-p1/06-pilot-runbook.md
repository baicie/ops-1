# 06 · 首次接入与退出手册

[目标](README.md) / [验收记录](05-acceptance.md) / [配置协议](../../../contracts/cluster-observation-v1.md)

**本地候选已具备 CLI、授权、采集和页面代码，三机验收未通过。** 执行证据与缺口见[试点记录](07-pilot-evidence.md)。默认 off。只在现场准入条件满足后切换 collect。所有实际账号、主机和证书由获批的隔离现场提供，禁止复制示例网段到真实策略。

## 0. 谁来准备什么

| 角色 | 准备 | 开始计时前的检查 |
| --- | --- | --- |
| 现场服务负责人 | 三个无认证只读健康检查、允许 GET 的地址和端口、返回判据、TLS 信任链、独立探测方法 | 明确服务对 2xx 的定义，确认 503 演练安全。不能注入故障时用独立受控服务演练，分开记录真实接入 |
| 平台管理员 | 已运行平台、业务入口、已登记 Node 及唯一放置标签、受信插件版本、回退包、策略挂载和备份 | 可用容量至少 1，升级并行新旧版另须空闲资源。确认实际节点、出口、时钟、信任链和当前模式 |
| 授权管理员 | 创建 W1/W2、授予工作空间成员资格，按审批分别授权管理员和值班账户 | 用户会话验证 `/api/v1/auth/me`、`/api/v1/applications`、`/api/v1/business-workspaces`。W1 可进入，W2 无权。对照账号反向验证 |
| 接入管理员 M | 已安全登录 opsctl，拿到三个 profileId，具备 W1、admin 和两动词 | 确认 CLI 会话绑定本次隔离站点，严禁共享 session.json 或在报告贴登录命令及密钥 |
| 值班人员 R | 独立只读账号、浏览器、计时及记录表 | 能打开 Ops 应用，W1 列表显示未登记，不能读取管理配置 |

### 新账户授权与撤回

现有 0035 迁移对历史账号设置的是空 permissions，0036 主要解决 Console 管理员授予。不能靠重跑迁移开通新权限。H5 使用限定用途的[授权脚本](../../../scripts/ops-cluster-grant.sh)和受控 PG 维护身份。它只用于隔离试点初始化和撤销，**不向 Web 或插件开放**。若现场有等价的授权管理工具，用以下用例核对其行为。

1. 从受控连接读取目标安装身份、审批号、受权用户 ID、授予人 ID 与 W1。缺审批或不能验证授权管理员时拒绝。默认只预览。预览必须列出该用户全部现有成员范围。动词属于应用，生效于该账号所有可进入的工作空间，不能把 W1 当成动词的唯一作用域。试点优先单空间账号。新建 Ops grant 还可能使原有仅按应用授权的 Fleet 可读，部署前须明确审核这个增量。若隔离要求不允许访问该 Fleet，须先补其专用门禁，再给此前无 Ops 入口的用户授权。
2. 在事务中锁定并比对应用、账号、已有 grant 与成员资格。仅对 `opsweave.ops` 合并指定动词，保留已有权限。无 grant 时须显式批准建立应用入口，不能通过给用户增加角色替代。管理授权只给业务接入所需的 admin。撤销仅移除这次增量，不删已有成员或历史 grant。停用状态下仍可撤销。
3. 同事务记录变更前后增量、授予者、审批号和操作 ID，不用自报身份冒充在线用户。维护身份不可可靠映射用户时用受信系统主体及独立审批关联。二次运行幂等，缺审计或版本变化回滚。变更后用目标用户独立会话读回，再跑 [权限矩阵](05-acceptance.md)。常态化权限管理需另行评审。

先用 `bash scripts/ops-cluster-grant.sh --help` 核对部署身份、数据库及确认参数。在专用维护会话中先预览，核对授权范围与审批号，再使用对应预览确认值。回收时引用原授权操作，禁止手工清空整个权限集。审批号格式检查无法替代部署审批记录。

## 1. 部署与策略（不计入 15 分钟，另记耗时）

以 [样例集](../../../contracts/examples/cluster-observation-v1.json) 中 `valid.Policy` 为形状，部署人员在受控目录准备一份 JSON。给 W1 登记一个 collectorId、准确 nodeId 和不含主机信息的别名。三个 profile 分别用不可变 UUID，指向同一采集点，填写经审批的 host、ipv4、port、path、tls。不得自行扫描。示例的文档地址与签名不得执行。保留策略版本和回退版本。接入人员只拿 profileId 和公开别名。

检查原平台备份和身份，先用 read 模式验证迁移与空列表，配置受控文件只读挂载。对插件验证签名、镜像 digest、版本唯一性、容器限额和出口。以下是**现有** opsctl 的部署命令形状，变量由受控环境提供，先检查 selector 是唯一匹配的已批准节点标签。容量不足不移除无关部署。

```sh
: "${PROBE_BUNDLE:?verified bundle}" "${PROBE_VERSION:?pinned version}" "${PROBE_SELECTOR:?approved key=value}"
opsctl doctor --json
opsctl nodes
opsctl capacity --replicas 1 --json
opsctl install "$PROBE_BUNDLE"
opsctl deploy opsweave.http-probe "$PROBE_VERSION" --replicas 1 --selector "$PROBE_SELECTOR" --wait --activate
opsctl plugins
```

确认实际实例位置和激活版本。单副本必须在槽位 0、与部署代次一致，且实际节点必须具备非空 `nodeSelector` 指定的全部标签。回滚时按同一条件复核。把 Kernel 的运行模式设为 `OPSWEAVE_CLUSTER_OBSERVATION_MODE=collect`，`OPSWEAVE_HTTP_PROBE_POLICY_FILE` 为只读文件在容器内的绝对路径。确保只运行一个调度者，按部署流程重启。验证策略加载数 1 个空间、1 个位置、3 个 profile，无目标时不出站。不得给试点开启 TEST_PLAINTEXT。私有 CA 未获容器信任时保持停止，不能临时关闭证书校验。

## 2. 当班接入（从空白模板开始计时）

接入前由 M 确认 W1 为空，W2 无权访问。记录候选版本、部署耗时及操作机、采集点、平台的时钟偏差。由现场人员提供已批准的三个 profileId。操作人只填写可公开的名称和对应引用。不得使用契约样例的 ID 或测试地址。

**首次发放**。在专用终端确认已登录获批站点，运行一次下列命令。计时从生成模板开始。保留同一份回执，重试沿用原 ID 和原起点，禁止覆盖回执。受控目录保存至核对完毕，不提交仓库。

```sh
: "${WORKSPACE_ID:?approved workspace}"
umask 077
export PILOT_RUN="$(mktemp -d)"
: "${PILOT_RUN:?private directory}"
export CLUSTER_FILE="$PILOT_RUN/desired.json"
(set -C && opsctl cluster template --file "$CLUSTER_FILE" > "$PILOT_RUN/template.json")
export CLUSTER_ID="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["clusterId"])' "$PILOT_RUN/template.json")"
: "${CLUSTER_ID:?template receipt}"
```

第一步失败立即停止。填写 `desired.json` 的集群名、三项目标名与 profileId，保留所有 targetId、enabled 和 expectedRevision。草稿未填完整时 apply 会拒绝。生成器仅创建本机文件，写入服务端仍要通过下面的授权校验。

| 时间目标 | 动作 | 看什么 |
| --- | --- | --- |
| 0–5 分钟 | M 选 W1，确定集群名、clusterId、三组 targetId/name/profileId，enabled 为 true，expectedRevision 为 0 | 核对三行授权表和集群位置，文件不含 URL、host、secret 或 workspace 自报 |
| 5–8 分钟 | M 运行 apply 并回读 | 第一次 CREATED / revision 1，下次原样重放 UNCHANGED。对照三项 ID 无多余记录 |
| 8–12 分钟 | R 打开「观测 → 业务集群 → W1 → 集群」 | 先等待，再看到三项实测、状态码、采集点和实际时间。任一 UNKNOWN 或 NO_DATA 不算完成 |
| 12–15 分钟 | R 打开任一目标，核对三端时间并复制定位链接，X 验证不可见 | 记录首次看齐三个服务的时刻、授权核验和总耗时。超时记录失败和阻塞步骤 |

```sh
: "${WORKSPACE_ID:?workspace}" "${CLUSTER_ID:?stable cluster id}" "${CLUSTER_FILE:?desired config}"
(set -C && opsctl cluster apply --workspace "$WORKSPACE_ID" --cluster "$CLUSTER_ID" --file "$CLUSTER_FILE" > "$PILOT_RUN/created.json")
opsctl cluster get-config --workspace "$WORKSPACE_ID" --cluster "$CLUSTER_ID"
```

CLI 成功退出 0，参数错误 2，权限或明确业务拒绝 3，配置冲突 4，结果未确认 5，其他执行失败 1。成功输出脱敏回执。写后不确定时读回，如配置不相同或读回失败保留原文件，禁止生成新 UUID 或自动改 expectedRevision 重试。管理配置 GET 返回 workspaceId、clusterId 和 revision，将 revision 作为下次 expectedRevision，只提交 name、targets 与 expectedRevision。三目标缺任一条都会被拒绝。

### 首次同屏验证

核对首次创建回执为 CREATED 且 revision 为 1。重放或丢失回执后读回不作为首次创建凭证。在同一已校时操作机上使用隔离的 R 会话运行下列命令。由受控环境注入批准的 HTTPS origin、`OPSWEAVE_AUTHORIZED_ORIGINS`、`OPSWEAVE_TEST_EMAIL` 和 `OPSWEAVE_TEST_PASSWORD`。只需读两份回执，不向 R 提供管理员会话或配置文件。

```sh
: "${OPSWEAVE_URL:?approved origin}" "${WORKSPACE_ID:?workspace}" "${CLUSTER_ID:?cluster}" "${PILOT_RUN:?receipts}"
export OPS_CLUSTER_WORKSPACE_ID="$WORKSPACE_ID" OPS_CLUSTER_ID="$CLUSTER_ID"
export OPS_CLUSTER_TEMPLATE_RECEIPT="$PILOT_RUN/template.json"
export OPS_CLUSTER_CREATE_RECEIPT="$PILOT_RUN/created.json"
export OPS_CLUSTER_VISUAL_OUT="$(mktemp -d)"
OPSWEAVE_CLUSTER_REAL=1 OPS_CLUSTER_PHASE=first-results \
  pnpm --fail-if-no-match --filter @opsweave/ui-tests exec playwright test --config=cluster-real.config.ts
```

在输出目录的 `cluster-live-*/evidence.json` 核对 `timing`。首次三行同时可见且与同一详情响应匹配时记录 firstSeenAt，elapsedMs 必须 ≤900000。有效 503 计入已测，无数据、超时、失联和旧样本均不计。计时先于截图和双语矩阵。回执与操作机时间用于对账，现场仍须核对独立计时、服务端审计、三个目标的访问计数和关闭浏览器两分钟后的新结果。三宽度双主题两种语言需另跑 `measured`。核对所有截图的别名及时间后才可归档。

## 3. 值班故障定位

| 现象 | 首先核对 | 安全处置 |
| --- | --- | --- |
| 登录后 401 | 同一会话读 me，再读应用路径，检查实际部署版本和中间件回归 | 不改角色、不开开发 token |
| 403 或 404 | 应用 enabled、应用动词、成员资格、路径中的 workspaceId、构建和运行模式 | 由授权管理员核对，不能临时切到全局节点/来源接口 |
| 刚登记一直 NO_DATA | 从 T0 核对策略、绑定、调度 tick、容量和时钟 | 满 90s 仍无数据应为 UNKNOWN，保留诊断 |
| 某一项 HTTP 503 | 观察时间和采集点，独立查看真实服务侧返回 | 联系该服务维护者，首期不自动处置 |
| 多项同时 UNKNOWN | 看当前原因。优先核对激活版本、节点失联、策略撤回、采集限额或平台读取失败 | 单独确认被观测服务。恢复采集后等一次新样本，不批量重启目标 |
| 409 / 422 | 先 get-config，核对版本、旧目标、采集点和批准的 profile | 根据最新配置人工合并，冲突未解决前不覆盖 |

## 4. 退出、升级失败和恢复

1. **停单项**。读完整配置，将指定 target.enabled 置 false，更新 expectedRevision，同一入口 apply。确认无新派发、历史仍可读。恢复启用后检查代次增加。
2. **紧急撤销**。现场先收紧出口。切 read 并停止旧 worker，核对在途窗口已结束和目标无新访问。撤去策略项，再经管理员批准启动 collect。权限撤销只影响对应人员访问，不会自动停止被批准的定时任务。
3. **换采集点**。新 Node 先获准、就绪。新建 collector 和 profile，以同一 targetId 换引用。一次只有一个活动位置，不能并行时先停采。校验旧位置回包不入当前态。恢复原位置也用新的配置 revision。
4. **升级与回退**。记录当前 active revision、版本、digest、节点、最近样本和备份。Stage 新包，准备、验证 Ready、CAS 切激活、旧版排空、再回读路由与两次新样本。若准备失败不切流量，核对旧版仍工作。切换后异常先停采，确认旧包可信和容量，再按平台流程回退。202 只表示处理中，必须读回 ACTIVE 和实际结果。

   - 回读目标版本和当前代次，显式执行 `opsctl rollback opsweave.http-probe "$OLD_VERSION" --replicas 1 --expected-revision "$ACTIVE_GENERATION"`。[opsctl](../../../apps/opsctl/src/main.rs) 未指定副本时省略该参数。副本覆盖用于重建，仍须核对实际副本数。
   - [Kernel](../../../apps/kernel/src/deployments.rs) 重建时优先从目标部署恢复选择条件、每节点上限和副本数。目标只有暂存包时从当前激活部署继承。放置记录损坏返回 `ROLLBACK_PLACEMENT_INVALID`。两者均不存在时才使用空选择条件和默认 2 副本，显式参数可覆盖副本数。
   - 任何空选择条件、错位或容量不足均须保持停采。按第 1 节用旧版及明确的选择条件完成受控部署和激活。再次核对批准节点、槽位 0、单副本、代次与两轮新结果。
5. **功能回退**。停采 → read 验证历史 → 回退 Web/CLI → off → 停用插件 → 验证旧平台二进制与原账本。回退失败保留可读兼容版本，不还原整套业务库覆盖新数据，不自动删表。
6. **备份恢复**。依 [ADR-031](../../adr/ADR-031-backup-manifest-v2-and-isolated-restore.md) 用 format 2 静止备份。预先识别隔离 project、容器和 DB，禁止连接生产出口。恢复后先 off 或 read，核验独立迁移账本、配置、目标 ID、last 指针、审计与制品完整性。策略文件由部署人员另行重批。只向隔离服务换绑并重新运行 A1、A3 与 A4，核对无双调度者后才能申请恢复采集。记录恢复时长、丢失窗口与残留风险。
