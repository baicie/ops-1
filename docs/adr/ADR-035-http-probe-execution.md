# ADR-035 · 定时检查的授权与单次 HTTP 执行

状态 **Proposed** · 2026-12-16 · OPS-CLUSTER-P1 · 安全、插件与运行时评审。关联 [ADR-011](ADR-011-node-lease-and-data-endpoint-policy.md)、[ADR-017](ADR-017-credential-endpoint-binding.md)、[ADR-018](ADR-018-automation-principal.md)、[ADR-020](ADR-020-plugin-identity-hardening.md)、[ADR-021](ADR-021-bounded-reads-and-concurrent-dispatch.md)。

## 背景与选择

检查必须在用户退出、浏览器关闭后继续，又必须在部署被撤销时有界停止。人类 Session 不应成为常驻身份。现有 `owa2` 由事件和来源策略约束，不能靠制造假事件启动周期任务。Node 的控制身份也不能传给插件。

决定使用 **Ops 定时领取 → 内部 Gateway 选路和签发 → Node 私有代理 → 无状态插件单次 GET → 原路返回**。活跃且获准的实例只能执行当前票据指向的一个端点。浏览器无立即探测 API。插件没有定时器、DB、回调入口和任意 URL 入口。访问只取最终响应头，不保存响应正文。HTTP 状态是探测事实，不具备 ADR-015 的证据签名等级。

- 复用 `signing.rs` 的 Ed25519 签名能力与已注入公钥，独立前缀、签名字节域、audience、operation、闭集字段和极短有效期。不可交换用户、工作负载、自动化与检查身份。具体字节和一个负例集合由 [契约](../../contracts/cluster-observation-v1.md) 定义。
- 复用受信激活版本、实例就绪、Node 心跳和数据端点校验，不从浏览器转发票据。不增加 Node API，不修改 Runtime v1。私有动作在 Manifest 的业务 apiPrefix 以外，且插件自身验票。内外代理与插件均有拒绝用例。
- 静态匹配工作空间、批准地址、端口、路径与采集位置。首版仅支持确切 IPv4，TLS 仍校验授权主机名。禁止重定向、环境代理、外带认证、开放网络范围与请求自报目的地。试点要在容器外单独验证出站限制。部署方对端点只读语义签字，GET 本身无法证明业务无副作用。参照 [RFC 9110 §9.2.1](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.1) 和 [OWASP 出站请求防护](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)。
- 在派发前和提交时分别检查活动路由、节点代次、策略与绑定。已离开进程的 GET 无法撤回。有效期限制新请求，超时限制在途请求，旧结果被栅栏拒收。紧急撤销要同时收紧网络策略。禁止承诺物理请求全局恰好一次。

## 选项、影响与回退

| 选项 | 取舍 |
| --- | --- |
| 插件按本地配置自主轮询并回调 | 断网后仍可继续访问，换版期间两个实例可能同时执行，增加回调身份和离线队列。试点排除 |
| 扩大 `owa2` 或直接复用 G13 自动采证流程 | 需要改变事件、预算、凭据和权限的语义。单次无凭据检查不需要建单和采证。排除 |
| 共用签名基础设施，独立动作与验证器 | 独立跨语言向量必须测试，新增一个短时票据类型。无需给插件 DB、Secret 或源管理权限，采用 |

风险在于信任受审插件及节点、同实例重启会清空内存重放表、时钟偏移和部署策略更新窗口。上线前需通过跨语言验签、时钟边界、错误实例、重放、撤权、有界响应、实际容器出站与升级失败演练。证据见 [验收表](../design/cluster-observation-p1/05-acceptance.md)。若无法证明策略生效，保持停采，禁止降为匿名请求。关闭调度、排空、停用采集器即可回退，旧用户与自动化票据不变。
