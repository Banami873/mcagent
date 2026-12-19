# Stage D 正式逐轮证据（U06 首步 / G01 / G08）

- 测试时间：2026-12-19 20:12–20:45（北京时间），隔离测试服 + 根仓库 `mcagent-body/` sidecar，无 MCC，未触碰运行中的 AstrBot（PID 45248）与真实 MC 客户端。
- 版本标识：根仓库 `134ad06`、`astrbot-plugin` `0856b62`（工作区另有其他工作流的未提交改动 `main.py`/`mcagent/context.py`/`mcagent/tasks.py`/`mcagent/skills.py` 等，**本测试未加载、未使用**）、`fabric-mod` `905a47d`；`mcagent-body` 0.1.0（根仓库 `134ad06`），依赖 `@wp2508/mineflayer@4.42.10` + `mineflayer-pathfinder@2.4.5`。**本次未改任何业务代码、验收文档，未提交 git、未推送。**
- 环境：隔离测试服 `127.0.0.1:25575`（Minecraft 26.3 / Fabric Loader 0.20.1 / fabric-api 0.169.0+26.3 / mcagent 0.1.0，Java 25.0.2 Zulu，online-mode=false，max-players=8，pause-when-empty=60s）、Node v22.23.4、sidecar 只监听 `127.0.0.1:8765`；测试平台 y=110、x -10..160、z -6..16。`ops.json` 中 `Mono_official` 仍为 level 4 op（现状，记录在案；阶段 2 不要求无 OP）。
- 模型调用：全程 0 次（纯脚本 + 控制台测试准备，不调用任何 LLM/模型服务）。
- 逐轮记录：`rounds.jsonl`（33 行，每行一条：验收号及分支、轮次、版本与改动路径、环境和初始状态、复跑方法、输入、固定预期、实际与前后状态、耗时、模型次数与 Token、脱敏证据位置、结论）。原始明细在 `raw/`（含 150ms 位置采样、每轮 `/status` 样本、服务端原始日志、临时驱动脚本副本）。

## 汇总表

| 验收号及分支 | 轮次 | 耗时（轮 1/2/3） | 关键实际 | 结论 |
|---|---|---|---|---|
| U06 首步·登录（冷启动 sidecar） | 3 | 2728 / 1467 / 2091 ms | spawn 成功并返回坐标；服务端 `logged in` + `joined the game`；控制台 `list` 均 `There are 1 of a max of 8 players online: Mono_official` | 通过 3/3 |
| U06 首步·真实玩家发言 | 3 | 6 / 6 / 9 ms（HTTP） | `POST /chat` 200 `accepted:true`；服务端各 1 条 `[Not Secure] <Mono_official> [stage-d-r{n}] … real player chat`，无 `[Server]` 系统广播 | 通过 3/3 |
| U06 首步·移动 | 3 | 2138 / 2199 / 2135 ms | `result:"arrived"`；起点 `(-4.5,111,5.5)` → 终点 `(7.5,111,5.5)`，距目标中心 `(8.5,111,5.5)` 1.0 格（≤ range=1） | 通过 3/3 |
| U06 首步·停止（=G08 途中叫停共用证据） | 3 | 10013 / 10007 / 10004 ms | 目标距起点 70 格；10s 已走 55.51 格；`/stop` 返回 `stopped:true, had_motion:true`（5/3/2 ms）；`/move` 返回 `result:"stopped"`；叫停后 1s/2s/5s 位移 0.000 格、`motion:null` | 通过 3/3 |
| U06 首步·断线重连 | 3 | 2377 / 2495 / 2394 ms（合计） | 控制台 `kick` 后约 106/105/106 ms 见 `state:disconnected`、`reconnect_attempt:1`；1142/1269/1160 ms 后重连 `connected_at` 更新、位置保持、`list` 仍仅 1 个 mono；服务端 `lost connection`/`left the game` → `logged in`/`joined` | 通过 3/3 |
| U06 首步·手动退出 60 秒不重连 | 3 | 65021 / 65024 / 65020 ms | `/quit` 返回 `quit:true, manual_exit:true`；13 次取样全为 `state:"quit"`、`connected:false`、`manual_exit:true`；服务端离开后新登录 0 次 | 通过 3/3 |
| G01·绕障（16 格 + 3 宽 2 高石墙） | 3 | 3026 / 3046 / 3029 ms | 绕南侧（z 最大 7.59）`result:"arrived"`，墙 6/6 完好、无传送；但终点 `(10.3,111,5.5)` 距目标中心 **1.20 格 > 1.0** | **失败 3/3** |
| G01·封闭终点（3×3×3 石块） | 3 | 19388 / 19464 / 19510 ms | 角色挖掉 `(19,111,5)`、`(19,112,5)` 两块石头后 `result:"arrived"`（外壳 23/25），终点距目标中心 1.19 格；无“不可达”说明 | **失败 3/3** |
| G01·连续在线 10 分钟 | 1（600s 期） | 600623 ms | 12:33:38.374Z–12:43:39.000Z，21 次取样全部 `connected`、同一 `connected_at`、health≥20、位置固定、`list` 均仅 1 个 mono；无掉线、无死亡 | 通过 |
| G01·角色退出后 QQ 查服 | — | — | 需真实 QQ 会话向运行中 AstrBot 发查询并读取回复；本任务禁止触碰运行中 AstrBot，无测试 QQ 入口 | **阻塞** |
| G08·无位移卡住（不可达目标） | 3 | 30297 / 30297 / 30297 ms | 走到目标正下方 `(20.42,111,5.5)` 后静止约 24s；30001–30003 ms 返回 `result:"timeout"`；无改路尝试/次数、无“暂停并说明” | **失败 3/3** |
| G08·拉杆切换后回执丢失并断线 | — | — | 依赖 G07 拉杆交互；sidecar 无方块交互/拉杆路由 | **阻塞（依赖 G07）** |
| G08·重复提交同一拉杆任务 3 次 | — | — | 依赖 G07；补充观察：`/move` 用同一 `request_id` 顺序提交 3 次均执行（无幂等） | **阻塞（依赖 G07）** |
| G08·角色死亡 | 1（无法重复 3 轮） | 15021 ms 观察窗 | `/kill` 后 ≤0.5s 自动重生到出生点 `(-48.5,86,-8.5)`、health 20；`/status` 无死亡状态/字段，sidecar 无死亡日志、无任务停止、无死亡通知、无复活后位置/背包核对 | **失败（未实现）** |
| G08·角色死亡后重连行为（观察项） | 1 | 10403 ms | 死亡/重生状态下 `kick`：106 ms 见断开（`reconnect_attempt:1`），1259 ms 后重连，仍为 `connected`、health 20 | 观察通过（不计验收） |

## 失败项详情与原因（未改代码，留给代码负责人）

1. **G01 绕障（3/3 失败，仅差“距目标中心 1 格内”）**：绕墙路径、耗时约 3.0s（≤60s）、不破墙（6/6）、不传送（150ms 采样最大步长 1.05–1.31 格）均满足；终点距目标中心 1.20 格。原因：sidecar `/move` 的 `range` 交给 `mineflayer-pathfinder` 的 `GoalNear`，按 `floor` 后的整数方块坐标判定（目标 `(11.5,111,5.5)` 视为方块 `(11,111,5)`，`range=1` 允许站在方块 `(10,111,5)`），因此在 `(10.3,111,5.5)` 即触发 `goal_reached` 并返回 `arrived`。若按“实际到请求坐标的距离 ≤ range”验收则不达标；未调整请求参数掩盖该事实（`raw/rounds-detail.jsonl` `g01_detour`）。
2. **G01 封闭终点（3/3 失败）**：`mineflayer-pathfinder` 默认 `canDig=true`，sidecar 未设置 `Movements`，也没有“不可达即停并说明”逻辑；角色空手挖穿 x=19 一侧 2 块石头进入后返回 `arrived`（约 19.4–19.5s），测后外壳由 25 块变为 23 块，未停下、未说明不可达（`g01_closed_target`）。
3. **G08 无位移卡住（3/3 失败）**：对平台上方空中目标 `(20.5,125,5.5)`，角色走到正下方后无位移约 24s；sidecar 无卡住检测、无改路重试（更无次数统计）、无 30 秒内“暂停并说明”文案，只在 `timeout_ms=30000` 到点返回 `timeout`（elapsed 30001/30001/30003 ms）并调用 `stop()`（`g08_stuck`）。
4. **G08 角色死亡（失败/未实现）**：控制台 `kill Mono_official` 后服务端日志 `Mono_official was killed`；sidecar `/status` 仍只显示 `state:"connected"`（无 death/dead 字段），标准输出只有启动与 spawn 两行（无死亡/重生日志）；观察到 mineflayer 在 ≤0.5s 内已自动重生到出生点（首次取样 504ms 即 `(-48.5,86,-8.5)`、health 20/food 20），未采到 `health=0` 的中间态。没有“停止原任务、记录死亡并通知、复活后核对位置与背包才接受新任务”的任何实现（`raw/death-detail.jsonl`）。该分支只跑 1 轮（当时无重置入口，自杀会改变初始状态，3 轮复测未完成）。

## 阻塞与未验证项

- **G01 角色退出后 QQ 查服仍返回新状态：阻塞（未验证）**。需从真实 QQ 会话向运行中的 AstrBot 发查服指令并在角色退出前后对比返回；本任务禁止操作运行中的 AstrBot/QQ，且未提供测试 QQ 会话入口。仅能确认测试服启动后插件 WS 于 20:12:31 连上 `127.0.0.1:18765`（`raw/server.log`）。解除条件：服主在测试 QQ 会话发一次查服并回传结果，或提供隔离 QQ 适配器入口。
- **G08 拉杆切换后回执丢失并断线：阻塞（依赖 G07）**。G07 拉杆交互未实现；`mcagent-body/src/server.js` 白名单仅 `GET /health`、`GET /status`、`POST /chat`、`POST /move`、`POST /stop`、`POST /quit`，无方块交互/拉杆/回执链路。
- **G08 重复提交同一拉杆任务 3 次：阻塞（依赖 G07）**。任务层 `TaskManager` 幂等仅存在于 `astrbot-plugin` 单测，未接入本机 sidecar 运行时。补充观察（不计验收）：对现有 `POST /move` 用同一 `request_id` 顺序提交 3 次，3 次均 200 并各自移动成功（3.87 / 2.75 / 2.75 格），sidecar 不按 `request_id` 去重（`rounds.jsonl` 对应条目、`raw/rounds-detail.jsonl` `dup_request_id_move_observation`）。
- **按现状记录、非本次被测分支**：真实视觉 **阻塞**（sidecar 无截图/图像路由）；受限 MCP **暂缓/未实现**（ADR 0001，`player_mcp.py` 条件项）；背包槽位、装备、游泳 **未验证**（sidecar 无背包/穿戴路由；本次未布置水域场景，未测）。以上均不算通过。

## 环境初始与最终状态

**初始（20:12）**

- 端口：25575/18765/25576/8765 无监听；AstrBot 6185 监听（PID 45248，未触碰）；真实 MC 客户端 `java.exe` 在跑（未触碰；交接称 PID 50936，结束时快照为 58352）。
- `tools/testserver/server.properties`：`server-port=25575`、`online-mode=false`、`difficulty=easy`、`max-players=8`、`pause-when-empty-seconds=60`、`gamemode=survival`、`level-name=world`；启动后控制台 `difficulty` 实测 `Easy`（Gate 0 的运行时 peaceful 未持久化，重启恢复 easy）。
- `ops.json`：`Banami873`、`Mono_official` 均 level 4（现状，记录在案）。
- 存档已有石头平台 y=110、x -10..160、z -6..16。测试期间控制台 `forceload add -16 -16 176 32`（52 区块）；结束时 `forceload remove -16 -16 176 32` 并确认 `No force loaded chunks were found`。
- 运行时测试准备（仅测试驱动，不计入被测动作）：每项开始前 `tp Mono_official -4.5 111 5.5`；绕障墙 `/fill 4 111 4 4 112 6 stone`、封闭盒 `/fill 19 111 4 21 113 6 stone` + 内部 2 格空气，每轮测后 `/fill … air` 并逐块 `execute if block` 核对（墙体 6/6 空气、封闭盒 27/27 空气）；每轮起停 sidecar 后 `netstat` 确认 8765 无监听（3 轮 + 10 分钟 + 死亡测试均无残留）。
- 难度/时间改动：3 轮正式测试（12:13–12:22 UTC）在 `difficulty=easy` 下完成；20:33（北京时间）为 10 分钟空闲与死亡测试做了测试准备：控制台 `difficulty peaceful`、`time set day`（**未改** `server.properties`）。

**10 分钟在线首次尝试（20:22–20:32，easy，已排除）**：第 340s 起角色在平台被 Phantom 攻击（`server.log` 20:30:48 `Mono_official was slain by Phantom`），随后 mineflayer 自动重生到 `(-54.5,78,-0.5)`；期间连接未断、`list` 始终仅 1 个 mono。因敌对生物干扰环境，该次不作为“连续在线 10 分钟”证据，原始记录保留在 `raw/idle10-attempt1-mobs.jsonl` 与 `raw/run-idle10-attempt1-mobs.log`；正式记录为 `difficulty=peaceful` 下 12:33:38–12:43:39 UTC 的一次（`raw/idle10-detail.jsonl`）。

**最终（约 20:45）**

- sidecar 已停；测试服经控制台 `stop` 正常退出（`[driver] server exited code=0`）；netstat 确认 25575/18765/25576/8765 均无监听；本次测试未留下后台进程（`E:/tmp/hy4-stageD` 的驱动/脚本随测试服退出结束；系统中其他 `node.exe` 属宿主/其他工具，未触碰）。
- 未触碰：AstrBot 6185（PID 45248，仍在监听）、真实 MC 客户端 `java.exe`（58352）。
- 世界状态：绕障墙、封闭盒均已还原为空气并逐块核对；平台未改；`forceload` 已清空；角色最后经 `kick` 重连落在出生点 `(-48.5,86,-8.5)`（health 20/food 20），测试服已停。

## 复跑命令（脚本副本见 `raw/scripts/`）

```bash
# 1) 起隔离测试服（后台）：Java 25 在 E:/mcagent/tools/testserver 跑 fabric-server-launch.jar nogui
#    日志 E:/tmp/hy4-stageD/server.log；控制台 POST 127.0.0.1:25576/cmd {"line":"..."}；GET /tail?n=
cd E:/tmp/hy4-stageD && node server-driver.js
# 2) 准备（控制台）：forceload add -16 -16 176 32；difficulty peaceful；time set day
# 3) 3 轮基础 + G01 绕障/封闭 + G08 卡住 + 手动退出 60s（每轮冷启停 sidecar）
cd E:/tmp/hy4-stageD && node run-rounds.js 3 1
# 4) G01 连续在线 10 分钟（21 次 /status + list 取样，结束后 /quit）
cd E:/tmp/hy4-stageD && node run-idle10.js
# 5) G08 死亡 + 死亡状态重连观察（放在最后）
cd E:/tmp/hy4-stageD && node run-death.js
# 6) 汇总为 rounds.jsonl
cd E:/tmp/hy4-stageD && node build-evidence.js
# 7) 收尾（控制台）：forceload remove -16 -16 176 32；stop
```

复跑前提：8765 空闲、无残留 `Mono_official` 会话、测试平台仍在 y=110；脚本依赖 `E:/tmp/hy4-stageD/server.log` 与 25576 控制台驱动。

## 遗留与未做

- 未提交 git；未改业务代码、测试、协议、验收文档；根仓库唯一新增为未跟踪的本证据目录（`docs/features/mono-gameplay/evidence/stage-d-2026-12-19/`）。
- 未在运行中的 AstrBot 上做任何重载/配置变更；其链路仍按 2026-12-19 现状（指向 `127.0.0.1:18765`），测试服现已停。
- 失败项（G01 绕障到达精度、G01 封闭终点挖墙、G08 卡住改路/说明、G08 死亡记录与通知）均按要求只记录、未改代码。
