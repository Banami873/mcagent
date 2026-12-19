# 部署到 k1.minekuai.com:20466（模组在 Minekuai，插件在云服务器）

`k1.minekuai.com:20466` 是**玩家进入 Minecraft 的地址**，不是插件的 WebSocket 地址。
链路方向是模组主动向外拨号：`Minekuai 上的 Fabric 模组 ──wss://──► 云服务器上的 AstrBot 插件`，
所以 Minekuai 侧**不需要开放任何入站端口**，20466 保持给 MC 玩家即可。

```
QQ ──► 云服务器：AstrBot + astrbot_plugin_mcagent（WS 服务端）
                 ▲
                 │ wss://bot.example.com/mcagent（模组主动拨出）
                 │
        k1.minekuai.com:20466：Fabric 26.3 + fabric-api + mcagent-0.1.0.jar
```

## 0. 前提

- Minekuai 面板服**不需要安装任何额外软件**：只需在 `mods/` 放 `mcagent-0.1.0.jar` 与
  `fabric-api-0.169.0+26.3.jar`，并用面板文件管理器改 `config/mcagent.json`。
  Caddy（方案 A）或证书（方案 B）都装在**跑 AstrBot 的那台云服务器**上，不是面板服。
- 面板服需支持 **Fabric 26.3 + Java 25**；如果面板版本列表里没有 26.3，模组无法加载。
- 云服务器（或任何公网可达机器）上跑着 AstrBot ≥ 4.30 + 本插件；如果 AstrBot 目前只在家里电脑上，
  需要先迁到云服务器，或用 frp 等隧道把插件的 WS 暴露成公网 `wss://`。
- 一个解析到云服务器的域名（推荐，Let's Encrypt 证书用）；没有域名可用方案 B 自签证书。
- 若云服务器上也不想装额外软件，直接选 **方案 B（插件原生 TLS）**；只想临时跑通选方案 C（明文 ws）。
- 面板服的出站端口以 443 最稳；方案 B 可以把插件端口设成 443（云服务器需 root 或 `setcap`）。

## 1. 云服务器（插件侧）

把 `E:\mcagent\astrbot-plugin` 整个目录放到 AstrBot 的 `data/plugins/astrbot_plugin_mcagent`，重启 AstrBot。

生成共享 token（≥ 32 字符）：

```sh
python -c "import secrets;print(secrets.token_hex(32))"
```

### 方案 A（推荐）：Caddy 反向代理，插件只绑回环

插件 WebUI 配置：

| 键 | 值 |
|---|---|
| `link.host` | `127.0.0.1` |
| `link.port` | `18765` |
| `link.path` | `/mcagent` |
| `link.token` | 上面生成的 64 位 hex |
| `link.tls.enabled` | `false` |
| `security.allowed_ips` | **留空**（反代模式下插件看到的来源 IP 是 127.0.0.1，填了只会拦住 Caddy；来源限制放到云防火墙/Caddy 做） |
| `security.unsafe_allow_plaintext_remote` | `false` |
| `adapters.llm` / `adapters.ops` | 按云服务器上 AstrBot 的实例 ID 填（如 `default` / `QQ_NapCat`） |

Caddyfile：

```caddyfile
bot.example.com {
    @mcagent path /mcagent
    handle @mcagent {
        reverse_proxy 127.0.0.1:18765
    }
    handle {
        respond 404
    }
}
```

安全组只放行 **443**（可限制来源为 Minekuai 出口 IP）。模组连 `wss://bot.example.com/mcagent`。

> 注意：方案 A 下插件 socket 的对端永远是 `127.0.0.1`（Caddy），所以插件的 `security.allowed_ips`、
> 按 IP 的认证失败冷却在 A 下不能区分真实客户端；要按来源 IP 限制请在云安全组或 Caddy 层做。

### 方案 B：插件原生 TLS，不用反代

| 键 | 值 |
|---|---|
| `link.host` | `0.0.0.0` |
| `link.port` | `18765`（或 `443`） |
| `link.tls.enabled` | `true` |
| `link.tls.cert_file` | 证书链 PEM 路径（如 `/etc/letsencrypt/live/bot.example.com/fullchain.pem`） |
| `link.tls.key_file` | 私钥 PEM 路径（如 `.../privkey.pem`） |

安全组只放行对应端口；`security.allowed_ips` 可填 Minekuai 出口 IP。模组连 `wss://bot.example.com:18765/mcagent`。

自签证书也能用：把 CA 证书 PEM 放到 Minekuai 服务器的 `config/` 下，模组填 `link.ca_cert_path`；
`insecure_skip_verify + unsafe_allow_insecure_tls` 只建议临时调试。

### 方案 C：直接明文 ws（能用，但不推荐）

插件配置：

| 键 | 值 |
|---|---|
| `link.host` | `0.0.0.0` |
| `link.port` | `18765` |
| `link.path` | `/mcagent` |
| `link.token` | 至少 32 字符 |
| `link.tls.enabled` | `false` |
| `security.unsafe_allow_plaintext_remote` | `true`（必须显式打开，否则插件拒绝启动） |
| `security.allowed_ips` | 强烈建议填 Minekuai 出口 IP |

云安全组放行 `18765`（尽量只对 Minekuai 出口 IP 放行）。模组 `link.url` 填
`ws://<云服务器公网IP或域名>:18765/mcagent`。注意：本协议只有 Bearer token，没有应用层加密，
公网明文 ws 会把 token 与命令内容暴露给链路上的抓包者；仅建议测试服或配合 IP 白名单短期使用。

## 1.5 AstrBot 在本地 Windows（没有公网 IP）

面板服上的模组要主动连出来，所以本地 Windows 的插件必须有一个公网可达的 `wss://` 入口。
面板服不能装软件，隧道客户端装在你的 Windows 上即可：

### 方式 1（最省事，免费、不用域名）：Cloudflare Tunnel 临时隧道

1. 在 Windows 下载 `cloudflared.exe`（Cloudflare 官方 GitHub releases），运行：
   ```powershell
   cloudflared.exe tunnel --url http://127.0.0.1:18765
   ```
   终端会打印一个 `https://xxxx.trycloudflare.com` 地址。
2. 插件配置保持默认即可：
   `link.host=127.0.0.1`、`link.port=18765`、`link.path=/mcagent`、`link.token=<64位>`、
   `link.tls.enabled=false`、`security.unsafe_allow_plaintext_remote=false`、
   `security.allowed_ips` 留空。
3. 面板服模组 `config/mcagent.json`：
   ```json
   {
     "link": {
       "url": "wss://xxxx.trycloudflare.com/mcagent",
       "token": "<同一个 token>"
     },
     "node": { "node_id": "k1-minekuai", "server_name": "k1.minekuai.com:20466" }
   }
   ```
   注意：`trycloudflare.com` 地址**每次重启 cloudflared 都会变**，变了要同步改模组配置；
   要固定地址就用 Cloudflare 命名隧道（需要自己的域名）或下面的 frp。
4. 电脑要一直开机、不休眠；本地只需放行 cloudflared 出站，不需要路由器端口映射。

### 方式 2（稳定、需一台公网 VPS + 域名）：frp 转发

- VPS 上跑 `frps`（开放 7000 与 18765）；Windows 上跑 `frpc`，把 `127.0.0.1:18765` 转发到 VPS 的 18765。
- 插件开启原生 TLS（`link.host=127.0.0.1`、`link.tls.enabled=true`、`cert_file`/`key_file` 用 VPS 域名证书），
  frp 只做 TCP 透传；模组连 `wss://bot.example.com:18765/mcagent`（自签证书时配 `ca_cert_path`）。

### 方式 3：家里有公网 IPv4

- 路由器把外网 18765 端口映射到 Windows 的 18765，配 DDNS + 证书；插件同样开原生 TLS（或明文 ws + 显式开关）。
  多数家宽是 CGNAT，没有真公网 IP，先确认路由器 WAN 口拿到的是公网地址。

> 长期 24 小时在线更推荐把 AstrBot 迁到云服务器（回到方案 A/B）；本地 Windows 方案依赖电脑常开与隧道稳定。

## 2. Minekuai 服务器（模组侧，`k1.minekuai.com:20466`）

1. 面板里选 Fabric 26.3、Java 25；把以下两个 jar 放进 `mods/`：
   - `fabric-api-0.169.0+26.3.jar`
   - `mcagent-0.1.0.jar`（`E:\mcagent\fabric-mod\build\libs\mcagent-0.1.0.jar`）
2. 首次启动会生成 `config/mcagent.json`（此时会因缺 token 拒绝启动，这是预期），用文件管理器编辑：

```json
{
  "link": {
    "url": "wss://bot.example.com/mcagent",
    "token": "把云服务器上同一个 64 位 token 填这里",
    "token_env": "MCAGENT_TOKEN",
    "connect_timeout_seconds": 10,
    "heartbeat_seconds": 10,
    "max_frame_bytes": 262144,
    "reconnect_max_seconds": 30,
    "ca_cert_path": "",
    "insecure_skip_verify": false,
    "unsafe_allow_insecure_tls": false
  },
  "node": {
    "node_id": "k1-minekuai",
    "server_name": "k1.minekuai.com:20466"
  },
  "guard": {
    "command_table_path": "config/mcagent/command-policy.json",
    "default_deny": true,
    "unsafe_allow_tiers": []
  }
}
```

其余分组（`limits`、`features`、`audit`）保持默认即可；`config/mcagent/command-policy.json`
会在首次启动时从 jar 释放。重启服务器，日志出现 `[mcagent] 初始化完成` 后会自动重连。

## 3. 验证

- 模组 `logs/mcagent-audit.jsonl` 出现 `link.connected`。
- AstrBot 里 `/mcagent status` 显示该节点在线、能力协商正常。
- 连不上时依次查：域名解析/证书、云安全组、token 是否一致、`allowed_ips` 是否误拦、
  Minekuai 主机是否允许出站 443/18765。
- 注意：**不要把 `link.url` 写成 `wss://k1.minekuai.com:20466/mcagent`**，20466 是 MC 协议端口，不是本插件的 WS 端口。
