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
