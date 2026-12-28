# U6 · 核对镜像中提取的两个 UI 目录

> 以下为分阶段实验记录。当前构建、插件准入和恢复命令见[唯一构建路径](zeus-only.md)。历史包和历史命令不再用于发布。

任务 OPS-UI-ZEUS-EXTRACTED，基线 `41967ac3`，负责人 Codex。[切换手册](../design/ops-web-zeus/05-rollout.md)、[ADR-032](../adr/ADR-032-immutable-release-artifact-identity.md)、[ADR-041](../adr/ADR-041-ops-web-cutover.md) 和 [ADR-050](../adr/ADR-050-ui-zeus.md) 要求分别记录源码、构建、静态内容和制品身份。

[镜像构建检查](zeus-image.md)在复制前核对 Vite 清单。最终镜像不带该清单。此处在复制后，以独立保存的[静态包审计报告](zeus-bundle.md)为对照，核对两套目录实际内容。只增加本地只读检查，不改默认版本、镜像格式、发布收据、权限、运行时或数据。移除检查无需迁移。

## 输入与用法

1. 对用于验收的四份前端包执行 `node tests/ci/zeus-bundle.mjs --root "$STATIC" --json`。将成功的原始 JSON 字节保存为 `$REPORT`，单独保管其 SHA-256 小写十六进制值 `$PIN` 和相应锁文件。复核时从独立受信记录取回指纹。不可用待测镜像或本次读到的报告重新生成预期值。
2. 在隔离环境另行核实镜像来源与不可变身份。由调用方将该镜像的完整 `/app` 原样提取到新建的私有目录 `$APP`。提取须保留目录结构和链接信息，核验期间禁止并发改写。检查器不接收归档，不控制容器，不执行产物，也不访问网络。
3. 按事先选定的目标和变体逐个运行。省略 `--lock` 时使用当前检查器所在仓库的 `pnpm-lock.yaml`。示例核对完整 Zeus 候选。

```sh
node tests/ci/check-zeus-extracted.mjs \
  --report "$REPORT" --report-sha256 "$PIN" --lock "$LOCK" \
  --target runtime --variant zeus --app-dir "$APP"
```

## 状态矩阵

| 输入 | 通过条件 | 失败与恢复 |
| --- | --- | --- |
| 报告与锁 | 报告摘要和锁摘要符合预期。两应用各含 react、zeus，无审计问题，入口可区分 | 报告不完整、文件重名、同一资源 URL 在两版内容不同、锁或指纹变化均拒绝。回到已复核的原报告和锁 |
| `platform` | `web` 与指定版本的 platform-console 完全相符，`ops-web` 不存在 | 运维目录即使为空或为悬空链接也拒绝 |
| `runtime` | `web` 和 `ops-web` 分别与同一指定版本的 platform-console 和 ops-web 完全相符 | 只换一个应用、只换某个延迟加载分块、混用旧目录或整体选错版本均拒绝 |
| 目录和文件 | 每个 UI 目录只有 index.html 和 assets。按磁盘实际枚举的相对路径、长度和 SHA-256 逐项比对 | 额外、缺失、越界、空、链接、特殊文件、读取中断或超限均拒绝。失败不自动切换到其他包 |
| 结果 | 退出 0，输出 JSON，含目标、版本、报告与锁指纹、入口摘要、文件数和字节数 | 其他情况非零退出，只输出分类错误。缺失结果不放行，保留原完整包 |

每份报告和锁文件各限 4 MiB。四套静态清单合计最多 256 个文件、64 MiB，单件不超过 16 MiB。只核对当前目标的两个固定挂载位置，不要求 `data`、`node-state` 等无关目录的存在、权限或内容。报告中的路径仅用于内存匹配。发现新产物类型时先复核实际构建与约束。

## 证据边界

相同字节只能证明静态目录和受信报告一致。检查器不验证报告的签发者、不证明提取是否完整、不判断镜像实际运行的挂载配置。镜像索引、平台清单、配置摘要、签名、SBOM、启动、实际网络输送、激活和整包回退仍需独立证据。取自本地构建或合成目录的样本只能作为离线验证。

## 本地验证

2026-12-26T10:51:21Z，Node 22.23.3。[核验器](../../tests/ci/check-zeus-extracted.mjs)和[离线反例](../../tests/ci/zeus-extracted.test.mjs)均通过 `node --check`。执行以下命令，20 项通过。其中 7 项是新增的合成目录用例，覆盖两个目标和两种变体、跨版混装、等长内容替换、额外入口、缺少延迟加载块、链接、报告与锁不匹配、预算超限和参数错误。

```sh
node --test --test-concurrency=1 tests/ci/zeus-bundle.test.mjs tests/ci/zeus-image.test.mjs tests/ci/zeus-extracted.test.mjs
```

另用工作树中已有的前端构建做格式兼容检查。执行 `node tests/ci/zeus-bundle.mjs --json` 生成本次对照，原始报告 SHA-256 为 `169668d237562a64623b8bad3877ff679d61eb2abae04db72061c8043d7e2023`。将同批文件复制到仓库外模拟目录，按上述命令核对。React 精简和完整目录分别匹配 3、7 个文件，Zeus 分别匹配 5、10 个。另把 React 控制台和 Zeus 运维端混放，分别选两种变体均退出 1。此轮使用较早的 React 构建和同轮生成的报告，仅验证工具能读取实际文件与现有报告，未验证提取过程或签收版本。镜像实测与产品签收均未执行。

### 同一批双版本输入

对[8b7fc67c 的冻结构建](zeus-image.md)使用 `node tests/ci/zeus-bundle.mjs --root "$STATIC" --json` 导出报告，issues 为空，SHA-256 为 `fd38f0f2773f4ba1e26db066ae2dd75ed41dd37bcd5fe211c47d2e42787fcd69`。四种组合复用同一报告和对应锁文件，按上方命令逐项核对。模拟目录与报告一致，精简与完整版本的 React 各 3、7 个文件，Zeus 各 5、10 个文件。把 React 控制台和 Zeus 运维端放在同一完整目录，两种预期版本分别拒绝，原因是 CONTENT_MISMATCH 和 FILE_SIZE。未拉取、挂载或运行 OCI 镜像。对实际镜像需重新取得受信摘要、校验两个产品边界并完成独立的签收。
