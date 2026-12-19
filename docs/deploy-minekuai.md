# 部署到 k1.minekuai.com（模组监听、AstrBot 插件连入）

先确认这台服上现有端口的用途（已从本机 AstrBot 配置核实）：

| 地址 | 用途 |
|---|---|
| `k1.minekuai.com:20465` | **Minecraft 游戏端口**（玩家进入 MC 的地址，见 `astrbot_plugin_minecraft_motd_config.json` 的 `default_java_server`） |
| `k1.minekuai.com:20466` | 已用于 `astrbot_plugin_minecraft_adapter`：`ws://k1.minekuai.com:20466/astrbot`（AstrBotAdapter 模组监听的 WS 服务端） |

因此 mcagent **既不能用 20465（MC 自己监听），也不能用 20466（Adapter 已监听）**。默认方向（模组监听、插件连入）需要面板**再分配一个独立的 TCP 端口**，下文记为 `P`（例如面板若允许再加一个就是 `20467`）；如果面板只给两个端口，请看文末 §6「旧拓扑」（模组拨出，不占面板入站端口）。

链路方向与 `astrbot_plugin_minecraft_adapter` 一致：**模组在面板服监听 WS，插件（本地 Windows 或云服务器上的 AstrBot）主动拨入**。

```
本地 Windows / 云服务器：AstrBot + astrbot_plugin_mcagent（link.mode=client，WS 客户端）
      │  ws(s)://k1.minekuai.com:<第三个端口 P>/mcagent（Bearer token）
      ▼
k1.minekuai.com:20465：Fabric 26.3 + fabric-api + mcagent-0.1.0.jar（link.mode=server，WS 服务端监听 P）
   同容器内 20465 = MC 游戏端口，20466 = AstrBotAdapter 的 /astrbot
```

好处：AstrBot 不需要公网 IP、不需要域名、不需要 Cloudflare Tunnel / frp，只要能**出站**连到面板服分配的端口即可。
代价：面板服必须**多分配一个 TCP 端口**给模组监听（`P`），且这个端口会暴露在公网上（靠 token + TLS 保护）。

> 如果面板不允许额外分配端口，或你更想沿用旧拓扑（模组拨出连插件），见文末 §6「旧拓扑」。

---

## 0. 前提与需要人工确认的点

- **面板服额外端口（当前阻塞项）**：在 Minekuai 面板为这个服务器再申请/分配一个 TCP 端口 `P`（不能是 20465 或 20466）。
  - 模组 `link.listen_port` 填面板显示的**容器内部端口**；插件 `link.port` 填**对外端口** `P`。
  - 多数面板内外端口相同（即都填 `P`）；如果面板显示了端口映射，以映射到容器内部的端口为准。
  - 确认 `P` 不是 MC 游戏端口、也不是 Adapter 的 20466；面板端口列表里新增的第三个分配才是给 mcagent 的。
- Minekuai 面板服**不需要安装任何额外软件**：只需在 `mods/` 放 `mcagent-0.1.0.jar` 与 `fabric-api-0.169.0+26.3.jar`，
  并用面板文件管理器改 `config/mcagent.json`（TLS 时再上传一个 `config/mcagent.p12`）。
- 面板服需支持 **Fabric 26.3 + Java 25**。
- 本机（或云服务器）上的 AstrBot ≥ 4.30 已加载本插件；Python 侧不需要任何额外依赖。
- 生成共享 token（≥ 32 字符），两端填同一个：
  ```sh
  python -c "import secrets;print(secrets.token_hex(32))"
  ```

---

## 1. 模组侧（k1.minekuai.com 面板服）

1. 面板里选 Fabric 26.3、Java 25；把以下两个 jar 放进 `mods/`：
   - `fabric-api-0.169.0+26.3.jar`
   - `mcagent-0.1.0.jar`（`E:\mcagent\fabric-mod\build\libs\mcagent-0.1.0.jar`）
2. 首次启动会生成 `config/mcagent.json`；此时缺 token 会拒绝启动（预期行为，fail-closed），用面板文件管理器编辑。
3. 默认就是 `link.mode = "server"`（模组监听）。按安全档二选一：

### 档 1（推荐）：自签 TLS，token 与命令内容全程加密

在**你自己的电脑**上生成证书与 PKCS12（面板服不用装 openssl/keytool）：

```sh
# 1) 自签证书：SAN 必须包含 k1.minekuai.com（插件按这个域名连接并校验证书）
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout mcagent-key.pem -out mcagent-cert.pem \
  -subj "/CN=k1.minekuai.com" \
  -addext "subjectAltName=DNS:k1.minekuai.com"
# 2) 打包成 PKCS12 给模组（Java KeyStore），密码换成强密码
openssl pkcs12 -export -in mcagent-cert.pem -inkey mcagent-key.pem \
  -out mcagent.p12 -name mcagent -passout 'pass:换成强密码'
```

- 把 `mcagent.p12` 上传到面板服的 `config/mcagent.p12`；
- 把 `mcagent-cert.pem` 留在跑 AstrBot 的机器上（插件 `link.ca_cert_path` 用），**`mcagent-key.pem` 用完删掉，不要上传到面板服以外的任何地方**。

`config/mcagent.json`（模组）：

```json
{
  "link": {
    "mode": "server",
    "listen_host": "0.0.0.0",
    "listen_port": 20467,
    "path": "/mcagent",
    "unsafe_allow_plaintext_remote": false,
    "tls": {
      "enabled": true,
      "keystore_path": "config/mcagent.p12",
      "keystore_password": "上面 openssl 的强密码",
      "keystore_type": "PKCS12"
    },
    "token": "把两端共用的 64 位 token 填这里",
    "token_env": "MCAGENT_TOKEN",
    "heartbeat_seconds": 10,
    "max_frame_bytes": 262144
  },
  "node": {
    "node_id": "k1-minekuai",
    "server_name": "k1.minekuai.com:20465"
  },
  "guard": {
    "command_table_path": "config/mcagent/command-policy.json",
    "default_deny": true,
    "unsafe_allow_tiers": []
  }
}
```

> 自签证书有效期 10 年；到期或换了连接域名（`link.host`）就要重新生成，并把新的 `mcagent-cert.pem` 给插件。

### 档 2（仅临时/测试）：明文 ws，显式打开危险开关

```json
{
  "link": {
    "mode": "server",
    "listen_host": "0.0.0.0",
    "listen_port": 20467,
    "path": "/mcagent",
    "unsafe_allow_plaintext_remote": true,
    "tls": { "enabled": false },
    "token": "至少 32 字符的随机 token",
    "token_env": "MCAGENT_TOKEN",
    "heartbeat_seconds": 10,
    "max_frame_bytes": 262144
  },
  "node": { "node_id": "k1-minekuai", "server_name": "k1.minekuai.com:20465" }
}
```

非回环监听默认**拒绝启动**，必须显式写 `unsafe_allow_plaintext_remote: true` 且 token ≥ 32 字符；明文 ws 会把 token 和命令内容暴露给公网链路上的抓包者，只建议测试服短期使用。

其余分组（`limits`、`features`、`audit`）保持默认即可；`config/mcagent/command-policy.json` 会在首次启动时从 jar 释放。

重启服务器，模组日志应出现：

```
[mcagent] WS 服务端已监听 0.0.0.0:<P>/mcagent tls=true|false
[mcagent] 服务器已启动，WS 服务端监听 0.0.0.0:<P>
```

---

## 2. 插件侧（本地 Windows 或云服务器上的 AstrBot）

在 AstrBot WebUI 里配置 `astrbot_plugin_mcagent`（或改 `data/config/astrbot_plugin_mcagent_config.json`）：

| 键 | 档 1（TLS，推荐） | 档 2（明文 ws） |
|---|---|---|
| `link.mode` | `client` | `client` |
| `link.host` | `k1.minekuai.com` | `k1.minekuai.com` |
| `link.port` | 第三个端口 `P`（如 `20467`） | 同左 |
| `link.path` | `/mcagent` | `/mcagent` |
| `link.token` | 与模组相同的 64 位 token | 同左 |
| `link.tls.enabled` | `true` | `false` |
| `link.tls.ca_cert_path` | `mcagent-cert.pem` 的绝对路径（如 `C:/mcagent/mcagent-cert.pem`） | 留空 |
| `link.connect_timeout_seconds` | `10` | `10` |
| `link.reconnect_max_seconds` | `30` | `30` |
| `security.unsafe_allow_plaintext_remote` | `false` | **`true`**（明文远程必须显式打开，否则插件拒绝启动） |
| `security.allowed_ips` | 留空 | 留空 |

说明：

- **client 模式下 `security.allowed_ips` 不生效**：插件不接收入站连接，它是主动拨出的客户端；来源限制只能靠 token + TLS（或云防火墙，但面板服端口一般无法按 IP 限制）。
- 插件侧的 `link.tls.cert_file` / `link.tls.key_file` 只用于旧的 `server` 模式，client 模式不需要。
- 插件连不上时会指数退避重连（上限 `link.reconnect_max_seconds`），模组重启/断线后自动恢复；重连后重新 `hello` 与能力协商。
- AstrBot 在本地 Windows 时不需要任何穿透工具，只要 Windows 能出站访问 `k1.minekuai.com:P`。

---

## 3. 验证

- 模组 `logs/mcagent-audit.jsonl` 依次出现 `link.listening` → `link.connected`（含 `remote_ip`、`capabilities`）。
- AstrBot 日志出现 `[mcagent] WS 客户端已启动，正在连接模组：wss://k1.minekuai.com:P/mcagent`（明文时为 `ws://`）。
- AstrBot 里 `/mcagent status` 显示该节点在线、能力协商正常。
- 连不上时依次查：
  1. 面板是否真的把第三个端口 `P`（如 `20467`）分配给了这个服务器，`listen_port` 是否与容器内部端口一致；
  2. 面板服主机/安全组是否放行 `P` 的 TCP 入站；
  3. 两端 token 是否完全一致（多空格/换行都不行）；
  4. 档 1：插件 `link.host` 是否与证书 SAN 一致（`k1.minekuai.com`）、`ca_cert_path` 是否指向 `mcagent-cert.pem`、模组 `keystore_password` 是否正确（错误时模组日志会报 keystore 相关错误且 `link.start_failed` 审计）；
  5. 档 2：插件 `security.unsafe_allow_plaintext_remote` 是否为 `true`；
  6. 模组审计里是否有 `link.auth_failed`（token 不对）或 `link.hello_failed`（协议主版本/握手问题）。

> 注意：`link.host` / `link.port` 不要写 `k1.minekuai.com:20465`（MC 游戏端口）或 `k1.minekuai.com:20466`（Adapter 的 `/astrbot`），mcagent 要用面板新分配的第三个端口 `P`。

---

## 4. 安全边界（面板服端口暴露在公网时）

- 入口只有一条：`/mcagent` 路径 + `Authorization: Bearer <token>`（常量时间比较）；路径不对 404、token 不对 401。
- 同一时刻只保留一个插件连接，新连接会以 4001 顶掉旧连接（`link.replaced` 审计）。
- 模组侧当前**没有**按 IP 的认证失败冷却（那是插件 `server` 模式的能力）；公网暴露时请务必用档 1（TLS）和 64 位随机 token。
- 命令执行仍受模组本地 guard（白名单 + 固定权限源，默认拒绝）约束，不依赖插件是否可信。

---

## 5. 与旧文档的差异（重要）

- 之前「模组拨出、插件监听」的说明对应**旧拓扑**：模组 `link.mode=client`、插件 `link.mode=server`。
- 现在默认改为 Adapter 方向：模组 `link.mode=server`、插件 `link.mode=client`（插件的默认值已是 `client`）。
- 协议本身没变：仍然是「请求只允许插件 → 模组、响应与事件只允许模组 → 插件、`hello` 由模组发起」；变的只是谁监听 TCP/WS。

---

## 6. 旧拓扑（模组拨出、插件监听；`mode=client` / `mode=server`）

如果面板只给两个端口（20465 游戏 + 20466 Adapter）、无法再分配第三个端口，或者你愿意把插件暴露到公网，可以沿用旧方向（不占面板入站端口）：

- 模组 `link.mode="client"`，`link.url="wss://bot.example.com/mcagent"`（或 `ws://...`），并保留 `connect_timeout_seconds`、`reconnect_max_seconds`、`ca_cert_path`、`insecure_skip_verify`、`unsafe_allow_insecure_tls` 等旧字段。
- 插件 `link.mode="server"`，`link.host` 填监听地址、`link.port` 填监听端口，`link.tls.cert_file` / `link.tls.key_file` 配证书（原生 TLS），或只绑 `127.0.0.1` 前面放 Caddy 反代。
- 本地 Windows 的 AstrBot 用这种方式时需要公网入口：Cloudflare Tunnel（`cloudflared tunnel --url http://127.0.0.1:18765`，地址每次重启会变）、frp + VPS、或家宽公网 IP 映射；模组连 `wss://<入口>/mcagent`。
- 安全约束同样适用：非回环必须 TLS 或显式 `unsafe_allow_plaintext_remote`，token ≥ 32 字符；插件 `server` 模式下 `security.allowed_ips` 才有效（反代下插件只看到 `127.0.0.1`，需在 Caddy/防火墙层限制）。
