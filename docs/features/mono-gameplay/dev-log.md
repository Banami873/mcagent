# DS 开发记录（A 版）

> 本文件是开发/自测记录，不是验收结论。验收标准以 SPEC.md 为准，最终由独立验收助手复核，服主批准启用。

## 基线与环境（阶段 1）

- 核对时间：2026-12-19
- 根仓库 HEAD：`2b8c207`（工作区未跟踪：`AGENT.md`、`docs/features/`、`.workbuddy/`，均为输入/记录，未清理）
- 插件仓库 HEAD：`b357866`（工作区干净）
- 模组仓库 HEAD：`b4f5434`（工作区干净）
- 协议副本：`git diff --no-index -- astrbot-plugin/protocol/PROTOCOL.md fabric-mod/protocol/PROTOCOL.md` 退出码 0；三份 `command-policy.json` 一致。
- Python 回归：`.venv/Scripts/python.exe -m pytest -q -p no:cacheprovider --basetemp=E:/tmp/...` → 69 passed（基线实测）。
- Java 回归：`fabric-mod/build.sh test build` → BUILD SUCCESSFUL（基线实测）。
- 环境限制：MCC 运行检查此前被环境执行限制拦截，限制未解除前不重试、不绕过。阶段 2（客户端实机）标记 **阻塞**；阶段 3/4/5 非客户端工作继续。

## 复用/新增记录

格式：验收号｜仓库与版本｜文件及符号｜现有测试｜许可证和保留声明｜方式｜不能直接用的证据｜最小改动

- G02c、G02d｜astrbot-plugin b357866｜`mcagent/identity.py` `IdentityService`、`Actor`；`tests/test_identity.py`｜现有测试保留通过｜项目自有代码｜适配扩展｜现有 `_mapping` 单值 dict，一个 QQ 只能存一个 MC 名，无解绑、无全局冲突检查、无在线状态与最近登录｜改为多角色集合，补充自绑定/解绑/冲突/在线选角/最近登录，保留 `resolve`/`map_user`/`mapping_list` 旧调用兼容。
- G02、G02d｜astrbot-plugin b357866｜`mcagent/bridge.py` `Bridge`；`tests/test_bridge.py`｜现有测试保留通过｜项目自有代码｜适配扩展｜现无 `#mc` 触发前缀校验、无离线署名、无来源去重｜保留 `on_qq_group_message` 旧调用语义，新增群消息入口做前缀筛选/去重/署名，由 ingress/main 调用。
- G02b、G02c｜astrbot-plugin b357866｜`mcagent/state.py`（新 SQLite 封装）、`mcagent/privacy.py`（新）｜无｜项目自有代码｜新写｜现有代码无逐项授权与受众过滤，绑定即单值映射无法表达事项/受众/版本｜新建最小 SQLite 存储与授权判定，不存私聊正文。
- G03a｜上游 MineAstr 0.12.1 (AGPL-3.0)、Xc-Star 2.7.1 (AGPL-3.0)｜`knowledge.py` 等｜—｜许可与发布方式未确认｜仅参考行为，不复制源码｜上游为 NeoForge 1.21.1、AGPL 未获许可处理决定｜本项目自写本服配方/快照最小实现。
- MCC / 真实玩家（G01、G04–G08、G12）｜`.workbuddy/mono-a/mcc` MCC 2.0 EA13 + mcc-remote-bridge 1.0.4（隔离候选，不提交）｜—｜—｜仅作隔离依赖｜阶段 2 阻塞｜环境执行受限，未验证 26.3 登录/安全停止/整理背包/真实截图｜不修改、不重试。

## 进度（本轮）

- 阶段 1：完成。协议副本与三份策略一致；Python 69→现 115 项全部通过；Java 30→现 33 项通过并 build 成功。
- 阶段 2：阻塞（MCC 运行受环境限制，未重试、未绕过）。
- 阶段 3（部分）：
  - `mcagent/identity.py`：一对多绑定的 overlay v2（兼容旧单值读取）、自助绑定/全局冲突/单独解绑/不泄露他号、在线名单同步、唯一在线选角、全部离线按最近登录署名、重启保留。
  - `mcagent/ingress.py` + `main.py`：指定群 `/mc bind <MC名>` 单端绑定，不经模型、不跨端广播；群消息走新 `Bridge.handle_qq_group_message`，要求 `#mc ` 前缀并剥离，无前缀/空正文/句中前缀/仅@不转发；全部离线输出 `[QQ·离线] 名：内容`，未知/多在线不误报不转发；`identity.bind`、`privacy.grant` 私有事件入口；连接/重连用 `players.list` 对账在线状态。
  - `mcagent/state.py`（SQLite mono-a.sqlite3，user_version 迁移 1–5）、`mcagent/privacy.py`：事项级授权（owner+item_ref+audience+binding_version）、未知受众 fail-closed、解绑/重绑失效、撤回；不存私聊正文。
  - `mcagent/queries.py`：公开查服/在线名单区分真人与 mono；坐标/背包仅本人或管理员可见，离线不返回快照。
- 阶段 4（部分）：`mcagent/approval.py` 持久化（申请/决定/执行占位原子化、重启使待批失效、已批准未执行不可用、已占用未回执记 unknown 不再重发、双端竞争只一个生效）；`mcagent/channels.py` 增加 `MCPrivateApprovalChannel`、`DualApprovalChannel`（单端可达即保留）；`main.py` 执行前 claim + 固定 execution_key + 记录执行结果。未实现 Fabric 侧真人直输拦截与 MC 审批命令，M01–M03 实机未验证。
- 阶段 5（部分）：`mcagent/budget.py` 三类用量分开、北京时间零点换日、调用前预留全部输入+最大输出、未知用量保留预留、并发不重复占用；`mcagent/knowledge.py` 本服配方快照（校验失败保留旧快照并标 stale）、正反查与缺料计算、外部查询仅公开字段/缓存/断网明确无法确认、经验 pending/verified/needs_review 与版本失效。知识与预算未接入游戏内对话入口；`autonomy.py` 低余额降频/静置零调用未实现。
- 阶段 6：未验证。`mcagent/tasks.py` 仅实现单写任务状态机（幂等提交、同号不同目标拒绝、第二任务拒绝、暂停/恢复、叫停不自动恢复、写意图后结果未知只核对）；`skills.py`、`player_client.py`、`vision.py`、`player_mcp.py` 未实现，依赖 MCC 运行验证。
- Fabric：`ModConfig.identity`（`mono_players`/`owners` 仅来自配置，校验玩家名）、`McCompat.isBot(player, config)`、`McQueryService`/`EventHooks` 统一识别 mono（status bots、players/player is_bot、事件 is_bot）；示例配置同步。`protocol/PROTOCOL.md` 第 12 节与两端 `fixtures/mono-a.json` 一致（声明未实现能力不得在 hello 宣告）。
- 未做：`PlayerCommandGate`、`PrivateCommands`、`RegistrySnapshot`、`ScopedObservation`、协议新能力协商实现、对话/陪伴插件与 LivingMemory 接入（G02a/G02b 模型链路）、视觉、G10 隔离运行试验、完整实机证据。

## 复跑命令与结果（本轮实测）

- 协议比对：`git diff --no-index -- astrbot-plugin/protocol/PROTOCOL.md fabric-mod/protocol/PROTOCOL.md` → 退出码 0；`fixtures/mono-a.json` 两端一致；三份 `command-policy.json` 一致。
- Python：`cd astrbot-plugin && .venv/Scripts/python.exe -m pytest -q -p no:cacheprovider --basetemp=E:/tmp/mcagent-pytest-<时间戳>-<pid>` → 115 passed（原 69 项保留未改，新增 46 项）。
- Java：`cd fabric-mod && ./build.sh test build` → BUILD SUCCESSFUL；33 tests，0 failures（原 30 项保留未改，新增 3 项）。

## 提交与部署（服主授权后）

- 服主确认：由 DS 负责提交与部署，以后可随时细粒度提交。
- astrbot-plugin：`eca1c96` 协议 → `5f5532a` 配置 → `14412a2` state → `799397f` identity → `78c37dd` bridge → `a651a7d` privacy → `199bf55` budget → `8e56f0c` knowledge → `d3dda43` query → `3ccfe1b` task → `3f257d8` approval/channels → `b26619e` ingress → `700e45c` main，共 13 个提交。post-commit 钩子逐个同步到 `E:/Githubs/AstrBot/data/plugins/astrbot_plugin_mcagent`，最终 `--dry-run` 更新 0 未变 54 移除 0。
- fabric-mod：`6012d83` config → `d13ae40` mc 识别 → `38db4ea` protocol，共 3 个提交。
- 根仓库：`13cf4fd` 输入文档 → `de92106` dev-log → `78b29a8` 忽略 `.workbuddy/`。`.workbuddy/` 未入库，提交为本地提交，未推送。
- 部署：备份旧版插件（b357866）到 `E:/tmp/mcagent-backup`；于 12:07 重启 AstrBot（新进程 21040/20476）。12:09 插件加载成功，自动补全新配置默认键并创建 `plugin_data/astrbot_plugin_mcagent/mono-a.sqlite3`；首次 WS 握手超时，12:10:09 重连成功。AstrBot 运行日志见 `E:/Githubs/AstrBot/data/logs/`。
- 回退：插件可从 `E:/tmp/mcagent-backup` 恢复旧文件后重启 AstrBot；仓库改动用 `git revert <提交>` 或 `git reset --hard <提交>`（仅本地）。

## 阶段 2：MCC 实机实测（2026-12-19，隔离环境）

> U06 首步（登录、真人可见发言、移动、停止、重连）实测记录，不是验收结论；验收由独立验收助手复核。实测时引入的临时依赖路径（`.workbuddy`、`E:/tmp`）按服主新规则后续再迁移，本轮未迁。

### 环境与版本

- 客户端：MCC 2.0.0-early-access.13（`Mcc.Cli.exe`，.NET 10）；桥接插件 `mcc-remote-bridge` 1.0.4（source，SHA-256 `134bad9a926da71c7aca15dcb0d98200998d697b66631258133526a44c02c3d5`，`/plugins install` 安装后 `state loaded`）；离线账号 `Mono_official`。MCC 配置在 `.workbuddy/mono-a/mcc/configurations`（`Reconnect.MaxAttempts=0`、`Pathfinding=true`、`DebugMessages=true`）；桥接只监听 `127.0.0.1:8765`。
- 隔离服务端：`.workbuddy/mono-a/server`，Minecraft 26.3 官方服务端 + Fabric Loader 0.20.1，`online-mode=false`、`127.0.0.1:25575`、独立存档 `world`、`max-players=8`，不含正式服数据。
- 模组清单：`mods/` 放 `mcagent-0.1.0.jar`（本地构建）与 `fabric-api-0.169.0+26.3.jar`（Gradle 缓存现成包）。服务端日志确认加载 mcagent 0.1.0、fabric-api 0.169.0+26.3（40 个子模块）、fabricloader 0.20.1、minecraft 26.3、java 25；mcagent 初始化 `node_id=mc-isolated-test listen=127.0.0.1:18765`。
- 测试用配置：`config/mcagent.json`（`identity.mono_players=["Mono_official"]`、`owners=["Banami873"]`、`guard` 指向 `config/mcagent/command-policy.json`）；`ops.json` 仅把 `Mono_official` 设为 op（隔离测试服内，用于发物品）。
- 地形提示：日志多次出现 `standing on air - force-sending blocks below`；测试区域地形破碎，多个 `/move`、`/nav` 目标返回 `No path to the goal was found.` 或 `Navigation failed after exhausting replans.`。

### 首步结果

| 项 | 判定 | 证据（2026-12-19，隔离测试服 `127.0.0.1:25575`） |
|---|---|---|
| 登录 | 通过（4 次） | 12:30:08 首次 `logged in`；12:35:04、12:36:13、12:36:53 重连后 `logged in`/`joined the game`；`/status connected=true` |
| 真人可见发言 | 通过（3 次，服主确认可见） | 12:41:43/45/46 发 `mcc-visible-1/2/3`，服务端日志为 `<Mono_official> ...`，服主当时以 `Banami873` 在线并确认聊天框可见；此前 12:30:51–53 已发 `mcc-test-chat-1/2/3` |
| 移动 | 通过（多次成功） | `/move` 前后坐标：`(-50.17,83,-2.51)→(-47.49,83,0.41)`、`(-48.35,83,0.49)→(-45.49,84,0.51)`、`(-47.86,83,-2.5)→(-47.5,83,0.54)`、`(-47.5,83,0.54)→(-50.17,83,-2.51)`。注意 `/move` 返回 ok 不保证到达目标块（UMPK 文档说明需调用方自行校验），有 `ok` 但停在一格外的记录 |
| 寻路 `/nav` | 通过（3/3） | 目标 `(-43,84,0)`、`(-43,85,2)`、`(-46,84,3)`（range 1），位置 `(-45.49,84,0.51)→(-43.94,84,0.50)→(-42.52,85.2,3.31)→(-45.70,85,3.53)` |
| 停止 | **不通过（不支持）** | `POST /stop` → `{"ok":false,"error":"unknown path /stop"}`；寻路请求 HTTP 超时后寻路继续执行至到达（`(-45.70,85,3.53)→(-48.12,83,-1.45)`）；只有 `/disconnect` 能中断在途寻路（发起 `(-41.48,84,3.19)→(-50,83,-2)` 后 0.5 s 断线，位置停在 `(-41.7,84,1.8)`，重连后不续走）。核查：MCC 2.0 EA13 的 `DMCBK.Commands` 0.1.0-preview.8 共 41 个命令类，无 Stop/Cancel 命令；UMPK 0.9.0-beta.4 `Navigator` 无停止方法，寻路只接受调用方 `CancellationToken`（桥接 1.0.4 传的是插件生命周期令牌，非请求级） |
| 重连 | 通过（3 次手动） | `/connect {"server":"127.0.0.1:25575"}` 分别在 12:35:04、12:36:13（服务端重启后）、12:36:53 成功；`/disconnect` 后 20 秒内无自动重连 |
| 手动下线 60 秒 | 通过（0 次自动重连） | 12:41:52 `/disconnect` → `LocalStop`；t+0/15/30/45/60 s 均 `connected=False, Disconnected, LocalStop`；日志仅 `lost connection: Disconnected`、`left the game`，60 秒内无 `logged in` |
| 背包/快捷栏（首步外补充） | 通过 | 初始 45 槽全空；`give Mono_official minecraft:iron_sword 1` → 槽 36 `iron_sword×1`；`give ... diamond 3` → 槽 37 `diamond×3`；`/inventory` 与之一致；`/slot 2→1→0` 三次 `held_slot` 分别为 2、1、0 |
| 真实视觉 | 不可用 | MCC 无渲染画面，桥接无截图接口 |
| 受限 MCP | 未验证 | 桥接为 HTTP/WS，不是 MCP |
| 游泳 | 未测 | 未找到/未安排水域；按服主要求先不测 |

### 首步门槛与待决事项

- SPEC 要求首步每项独立 3 次全部成功才进入完整 L1 测试；“停止寻路”无接口，因此**不进入完整 L1 测试**，后续 `skills.py` / `player_client.py` 等保持未实现。
- 待服主决定（二选一）：(a) 将“停止寻路”记为不支持，交验收判定首步是否算过；(b) 扩展 `mcc-remote-bridge`（本地已有源码：把 `/move`、`/nav` 改为请求级 `CancellationToken` 并新增 `/stop` 路由，需经批准后重装插件并重启 MCC）。
- 阶段 2 其它能力（完整背包/装备操作、游泳、真实视觉、受限 MCP）均未有通过证据。
