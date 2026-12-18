# 跨机设计修订（v0.3 增补，2026-12-18）

> 用户决定：**一步到位做跨机**，目标是部署到云服务器。本文档修订 `requirements-v0.2.md` 中与"同机/127.0.0.1/无 TLS"相关的部分，其余决策不变。

## 1. 修订了哪些决策

| 编号 | v0.2 | v0.3（本文） |
|---|---|---|
| D2 | 同机部署，模组走 `127.0.0.1`，token 认证，P0 不做 TLS/配对 | **默认按跨机设计**：插件 WS 服务端可绑定任意地址；非回环地址必须 TLS（`wss://`）且必须配置 token，否则拒绝启动（除非显式 `unsafe_allow_plaintext_remote: true`）。支持"插件原生 TLS"和"反向代理终止 TLS"两种模式。不做配对流程（仍是 token + TLS + 可选 IP 白名单）。 |
| G8 | 默认端口 18765，路径 `/mcagent` | 不变；跨机时推荐 `wss://<域名>/mcagent`（443 经 Caddy/Nginx）或 `wss://<IP>:18765/mcagent`（插件原生 TLS）。 |
| G11 | 配置化 | 新增 `tls`、`security`、`allowed_ips`、`public_host` 等配置；新增跨机安全护栏（见 §3）。 |
| 连接方向 | 模组为客户端，插件为服务端 | 不变。这是跨机最省事的形态：MC 服务器/家里机器**不需要开任何入站端口**，由模组主动拨出到云上的插件。 |

## 2. 两种部署拓扑

### 拓扑 A（推荐）：AstrBot + 插件在云服务器，MC 服务器 + 模组在别处（家里/另一台云）

```
QQ 官方/OneBot ──► 云服务器：AstrBot + 插件（WS 服务端 :18765 或反代 :443）
                              ▲
                              │ wss://（模组主动拨出，NAT 友好）
                              │
                     MC 26.3 服务器：Fabric 模组（WS 客户端）
```

- 云服务器只需放行一个端口（443 或 18765）；MC 侧不需要公网入站。
- 适合"服务器在家里/朋友机器，机器人在云上 24 小时在线"。

### 拓扑 B：AstrBot + 插件与 MC 服务器在同一台云服务器

- 仍是跨机代码路径（wss 或 ws），只是延迟为 0；配置同 A，把域名换成 `127.0.0.1` 即可走本地回环。

## 3. 跨机安全护栏（fail-closed）

1. **TLS 强制**：绑定地址不是回环（`127.0.0.1` / `::1` / `localhost`）且 `tls.enabled=false` 且没有显式 `security.unsafe_allow_plaintext_remote=true` → 插件拒绝启动并打印原因。
2. **Token 强制**：`token`（或环境变量 `MCAGENT_TOKEN`）为空 → 拒绝启动；非回环绑定时要求 token 长度 ≥ 32 字符。
3. **常量时间比较**：token 校验用 `hmac.compare_digest`；失败不透露细节。
4. **认证失败退避**：同一 IP 连续失败 N 次（默认 5）→ 冷却 60 秒（指数退避，上限 10 分钟）；握手 5 秒超时。
5. **连接上限**：默认最多 8 条连接；同一 `node_id` 只允许 1 条活跃连接（新连接顶掉旧连接并记审计）。
6. **IP 白名单（可选）**：`security.allowed_ips: []` 为空表示不限制；填了则只允许这些 IP/网段（支持单 IP；CIDR 可后补）。
7. **反向代理模式**：`tls.enabled=false` 且绑定 `127.0.0.1`，由 Caddy/Nginx 对外提供 `wss://`；文档要求反代只转发 `/mcagent` 路径。
8. **原生 TLS 模式**：`tls.enabled=true`，`tls.cert_file` / `tls.key_file`（PEM）；支持 Let's Encrypt 证书（推荐用 Caddy 自动续期，或 certbot + deploy hook 后重载插件）。
9. **模组侧信任**：`url` 以 `wss://` 开头时，默认用 JVM 系统信任库校验服务器证书；自签名/私有 CA 时配置 `tls.ca_cert_path`（PEM）；`tls.insecure_skip_verify=true` 必须同时设置 `security.unsafe_allow_insecure_tls=true` 才生效（启动告警）。禁止在 URL 里带 token。
10. **日志脱敏**：token、审批码、消息原文（默认不记）不进日志；认证失败只记 IP 与次数。

## 4. 跨机带来的行为调整

- **超时**：`request_timeout_seconds` 默认 10 秒（跨机可调到 15）；心跳 10 秒；连续 3 次无响应判死；重连指数退避上限 30 秒。
- **写操作不自动重试**：跨机断线概率更高，规则不变——超时/断线返回"结果未知"，由用户决定是否重发（`idempotency_key` 仅在模组进程生命周期内去重）。
- **事件对账**：重连后插件调用 `status.get`/`players.list` 对账；断线期间丢失的事件不补发。
- **时钟**：审批 TTL 用插件侧单调时钟；事件带 `ts` 仅用于展示与审计，不参与判定。
- **限速**：QQ→MC 与 MC→QQ 的限速在插件侧；模组侧再限一次 `chat.send`（双保险）。

## 5. 新增/调整的配置项

插件（`_conf_schema.json`）：

| 键 | 默认 | 说明 |
|---|---|---|
| `link.host` | `127.0.0.1` | 跨机原生 TLS 时设 `0.0.0.0`；反代模式保持 `127.0.0.1` |
| `link.port` | `18765` | 原生 TLS 可直接用 443（需权限）或高端口 |
| `link.tls.enabled` | `false` | 原生 TLS 开关 |
| `link.tls.cert_file` / `key_file` | `""` | PEM 路径 |
| `security.allowed_ips` | `[]` | 可选 IP 白名单 |
| `security.max_connections` | `8` | 连接上限 |
| `security.auth_fail_limit` / `auth_fail_cooldown_seconds` | `5` / `60` | 认证退避 |
| `security.unsafe_allow_plaintext_remote` | `false` | 显式允许非回环明文（不推荐） |

模组（`config/mcagent.json`）：

| 键 | 默认 | 说明 |
|---|---|---|
| `link.url` | `ws://127.0.0.1:18765/mcagent` | 跨机改 `wss://域名/mcagent` |
| `link.tls.ca_cert_path` | `""` | 自签名/私有 CA 时填 PEM |
| `link.tls.insecure_skip_verify` | `false` | 需配合 `security.unsafe_allow_insecure_tls=true` |
| `link.request_timeout_seconds` | `10` | 跨机可调 15 |

## 6. 云服务器部署清单（给人照着做）

1. 云服务器装 Python 3.12+ 与 AstrBot（≥ 4.30），装插件 `astrbot_plugin_mcagent`，在 AstrBot WebUI 填配置：
   - `adapters.llm` = 官方机器人实例 ID（本机为 `default`）
   - `adapters.ops` = 非 LLM 适配器实例 ID（本机为 `QQ_NapCat`，待你确认）
   - `link.token` = 至少 32 位随机串（或用环境变量 `MCAGENT_TOKEN`）
2. 选一种 TLS：
   - **推荐**：装 Caddy，`Caddyfile` 写 `your.domain { reverse_proxy 127.0.0.1:18765 }`，自动 HTTPS；插件保持 `host=127.0.0.1`、`tls.enabled=false`。云安全组只放行 443。
   - **直连**：插件设 `host=0.0.0.0`、`port=18765`、`tls.enabled=true`、证书路径；安全组只放行 18765 给 MC 服务器 IP（可配 `security.allowed_ips`）。
3. MC 服务器侧：装 JDK 25 + Fabric 26.3 + Fabric API + `mcagent` 模组；`config/mcagent.json` 填 `link.url=wss://your.domain/mcagent` 与同一 token。
4. 验收：`/mcagent probe` 显示 link 在线；插件侧 `status.get` 返回节点信息；断网 10 秒内重连；错 token 被拒且日志不打印 token。

## 7. 验证方式（不需要云服务器也能先验）

- 插件仓库 `tests/test_link_tls.py`：用自签名证书起 `wss://127.0.0.1:<port>/mcagent`，客户端带 token 握手成功；错 token 被拒；明文远程绑定被配置校验拒绝。
- 插件仓库 `tests/test_link_auth.py`：认证失败退避、连接上限、同 node_id 顶号。
- 模组 `./gradlew test`：纯 Java 的协议/策略/信任库测试（不依赖 MC）。
