# 离线核对契约与测试向量

在仓库根、具备 PyYAML、jsonschema 4 和 cryptography 的 Python 3 环境执行，不访问网络或数据库。先跑仓库已有校验，再单独校验本期样例。请勿使用 python -O 或设置 PYTHONOPTIMIZE 跳过断言。现有 `validate_contracts.py` 会扫描新 Schema 的语法，未自动枚举这里的两份新 OpenAPI 和样例集。下方检查覆盖引用和部分关系，不能代替完整 OpenAPI lint、真实签发、授权或网络测试。后续任务 C1 应将其接入现有 CI，不能把手工命令当成永久门禁。

测试向量使用 `SHA-256(ASCII("OPSWEAVE-CLUSTER-P1-PUBLIC-FIXTURE-ONLY"))` 的 32 字节作为公开测试种子。签发时用文件内 Claims 的键顺序，UTF-8 紧凑 JSON，无换行。验签只验证传入字节。接收端通过固定测试时钟 `2026-12-16T08:00:00.000Z` 单测验票，禁止把该密钥或时钟注入正式路径。文档网段在执行阶段必须被拒绝。这里仅检查语法和签名。

```sh
python3 tests/contract/validate_contracts.py
python3 - <<'PY'
import base64, json, yaml
from pathlib import Path
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from jsonschema import Draft202012Validator as V, FormatChecker

root = Path("contracts")
load = lambda p: json.loads((root / p).read_text())
s = load("schema/cluster-observation.v1.schema.json")
e = load("examples/cluster-observation-v1.json")
V.check_schema(s)
def check(kind, data):
    assert kind in s["$defs"]
    schema = {"$defs": s["$defs"], "$ref": "#/$defs/" + kind}
    return list(V(schema, format_checker=FormatChecker()).iter_errors(data))
if not __debug__: raise RuntimeError("assertions required")
assert e["fixtureOnly"]
assert set(e["valid"]) == set("Policy ApplyCluster Configuration Receipt ClusterList ClusterDetail TargetView TargetHistory Claims ProbeRequest ProbeResult Error".split())
for k, v in e["valid"].items():
    errors = check(k, v)
    assert not errors, (k, errors[0].message if errors else "")
assert len(e["invalid"]) == 15
for row in e["invalid"]:
    assert check(row["type"], row["input"]), row["type"]
V(load("schema/plugin-manifest.v1.schema.json")).validate(e["manifest"])
ids = set()
def refs(x, base):
    if isinstance(x, list):
        for y in x: refs(y, base)
    if not isinstance(x, dict): return
    if "$ref" in x:
        file, path = x["$ref"].split("#")
        assert file in ("", "../schema/cluster-observation.v1.schema.json")
        node = s if file else base
        for part in path.strip("/").split("/"): node = node[part]
    for y in x.values(): refs(y, base)
for file in ("ops-clusters-v1.yaml", "http-probe-v1.yaml"):
    doc = yaml.safe_load((root / "openapi" / file).read_text())
    assert doc["openapi"] == "3.1.0"
    refs(doc, doc)
    for path, entry in doc["paths"].items():
        for method, op in entry.items():
            if method == "parameters": continue
            assert op["operationId"] not in ids and "200" in op["responses"]
            ids.add(op["operationId"])
assert ids == set("listOpsClusters getOpsCluster getOpsClusterConfiguration applyOpsCluster runHttpProbeOnce getOpsTargetHistory".split())
v = e["valid"]
assert v["Configuration"]["targets"] == v["ApplyCluster"]["targets"]
assert v["ClusterList"]["items"][0] == v["ClusterDetail"]["cluster"]
assert {p["profileId"] for p in v["Policy"]["profiles"]} == {t["profileId"] for t in v["ApplyCluster"]["targets"]}
assert v["ProbeResult"]["attemptId"] == v["Claims"]["attemptId"]
assert v["ProbeResult"]["httpStatus"] == v["ClusterDetail"]["targets"][0]["lastHttp"]["httpStatus"] == 503
decode = lambda x: base64.urlsafe_b64decode(x + "=" * (-len(x) % 4))
prefix, payload, sig = v["ProbeRequest"]["ticket"].split(".")
assert prefix == "owp1" and json.loads(decode(payload)) == v["Claims"]
key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(e["publicKeyHex"]))
msg = (prefix + "." + payload).encode("ascii")
key.verify(decode(sig), msg)
try: key.verify(decode(sig), msg + b"!")
except InvalidSignature: pass
else: raise RuntimeError("tampered ticket accepted")
print("OK: 6 operations, 12 valid, 15 rejected, manifest, Ed25519 valid + tamper rejected")
PY
```

预期最后一行为 `OK: 6 operations, 12 valid, 15 rejected, manifest, Ed25519 valid + tamper rejected`。有意删除样例或让任一负例成为合法响应时，校验必须失败。
还可以用另一套实现独立检查测试向量，验证 Node.js 侧能识别 Python 产生的签名并拒绝错误域。下列只做密码学一致性检查，不含运行时授权、时间和地址判断。

```sh
node - <<'JS'
const {readFileSync} = require('node:fs')
const {createPublicKey, verify} = require('node:crypto')
const assert = require('node:assert/strict')
const fixture = JSON.parse(readFileSync("contracts/examples/cluster-observation-v1.json","utf8"))
const key = createPublicKey({format:"jwk", key:{kty:"OKP",crv:"Ed25519",x:Buffer.from(fixture.publicKeyHex,"hex").toString("base64url")}})
const [p,raw,sig] = fixture.valid.ProbeRequest.ticket.split(".")
assert.equal(p,"owp1")
const ok = msg => verify(null,Buffer.from(msg),key,Buffer.from(sig,"base64url"))
assert(ok(p+"."+raw))
assert(!ok("owa2."+raw))
assert.deepEqual(fixture.valid.Claims,JSON.parse(Buffer.from(raw,"base64url").toString()))
console.log("Node: signed fixture verified, wrong prefix rejected")
JS
```

## 本次设计检查实录

2026-12-16，基线 `17b2297c`，Python 3.14.6、jsonschema 4.26.0、PyYAML 6.0.3、cryptography 49.0.0、Node 22.23.3。

| 检查 | 结果 | 覆盖边界 |
| --- | --- | --- |
| `python3 tests/contract/validate_contracts.py` | PASS，19 个 schema，原有 7 个示例 | 工作树无 dist/plugins，bundle 检查 NOT_RUN |
| 本页 Python 命令 | PASS，5 个操作、11 个正例、12 个负例、Manifest 结构、有效签名及篡改拒绝 | 无实际地址请求，不能证明 Rust 签发逻辑 |
| 本页 Node 命令 | PASS，有效签名和错误前缀拒绝 | 未运行插件 |
| `uvx --from openapi-spec-validator==0.7.2 openapi-spec-validator contracts/openapi/ops-clusters-v1.yaml contracts/openapi/http-probe-v1.yaml` | PASS，两份 OpenAPI 均为 OK | 不含服务实现一致性 |
| `node tests/ci/check-retired-paths.mjs`、`node tests/ci/check-path-integrity.mjs` | PASS | 仓库规则检查，非运行时验收 |

以上为设计契约检查。另对既有版本做了 [真实登录对照测试](01-system-design.md)。本期新增功能的 PG、Rust、权限、前端、OCI、部署、撤销、升级和恢复实验全部 NOT_RUN，等实施候选交付后按验收表验证。
