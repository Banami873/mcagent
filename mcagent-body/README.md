# mcagent-body

`mono` 的执行层 sidecar（ADR 0001）。Node 22 单进程，只监听 `127.0.0.1`，只提供白名单 HTTP；后端是 mineflayer。它不提供 `/command`、`/host` 或任意路径，也不含人格、记忆与审批——那些仍在 Python 控制面与 Fabric 模组。

当前状态：**Gate 0 冒烟已在隔离测试服通过（2026-12-19，ADR 0001 §4.1）**：连接、发言、移动 10 秒后 `/stop`、踢出后自动重连、持续行走/空闲、手动退出 65 秒不重连，3 轮逐项通过，证据见 [`docs/features/mono-gameplay/evidence/gate0-2026-12-19/`](../docs/features/mono-gameplay/evidence/gate0-2026-12-19/)。U06/G01/G08 的正式验收证据仍需按 SPEC 单独整理。

## 路由

| 路由 | 语义 |
|---|---|
| `GET /health` | 进程存活、版本、会话状态 |
| `GET /status` | 连接/角色/坐标/生命/饥饿/游戏模式、在线名单、断线原因、`manual_exit`、`last_exit_at`/`last_exit_reason`、当前移动请求 |
| `POST /chat` | `{text, request_id}`，以玩家身份发言 |
| `POST /move` | `{x, y, z, range?, timeout_ms?, request_id?}`，导航到目标附近；到达由 pathfinder 的 `goal_reached` 事件判定，返回到达/被叫停/超时/断线 |
| `POST /stop` | 取消在途导航（`pathfinder.stop()` + `pathfinder.setGoal(null)`，走上游 `fullStop` 清控制状态并归零水平速度），幂等 |
| `POST /quit` | 手动退出：断开且不重连（Gate 0 的“手动退出 60 秒不重连”用；`state` 保持 `quit`，记录 `last_exit_at/last_exit_reason`） |
| `POST /login` | 把手动退出的角色重新上线（仅 `state=quit/manualExit` 可恢复；已在线/连接中幂等；意外断线仍由自动重连处理，返回 `409 not_manual_exit`） |

未知路径一律 `404 unknown_path`；方法不匹配 `405`；请求体上限 8 KB；非回环来源 `403`。

## 运行

```bash
cd E:/mcagent/mcagent-body
npm install            # 首次；已带 .npmrc 指向官方源
npm test               # 68 项单测，替身会话，不连服务器
npm start              # 默认连 127.0.0.1:25575，角色 Mono_official，协议版本 26.3
```

环境变量：`BODY_PORT`（默认 8765）、`BODY_HOST`（只允许回环）、`MC_HOST`、`MC_PORT`、`MC_USERNAME`、`MC_AUTH`（`offline`）、`MC_VERSION`（默认 `26.3`；实测 `version: false` 自动探测会直接断线）、`MC_RECONNECT`。

启动前确认 8765 空闲：MCC 的桥接会占用同一端口，需先停 `Mcc.Cli.exe`。启动前也要确认测试服里没有残留的同名会话（同一时间只允许一个 mono 在线）。

## 依赖

`@wp2508/mineflayer@4.42.10`（自带 26.3/协议 777 修补栈，`testedVersions` 含 `26.3`）+ `mineflayer-pathfinder@2.4.5`，均为 MIT。清单与切回官方包的条件见 [THIRD-PARTY.md](THIRD-PARTY.md)。

**安装注意**：`@wp2508/*` 系列在 `registry.npmmirror.com` 上不全（`minecraft-protocol@1.69.9`、`prismarine-block@1.23.1` 均 404），必须用官方源，仓库已带 `.npmrc`。用镜像源会误报成“版本不存在”。

## 与验收的关系

单测只覆盖路由白名单、参数校验、停止幂等与替身会话行为，**不等于** A 验收。实机证据按 ADR 0001 §4.1 的 Gate 0 与 SPEC U06/G01/G08 记录。
