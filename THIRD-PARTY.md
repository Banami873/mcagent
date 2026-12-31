# 第三方代码、数据与许可清单（THIRD-PARTY）

2026-12-20 · 对应 [ADR 0002](docs/features/mono-gameplay/adr/0002-bottom-up-ecosystem-adaptation.md)

## 1. 本项目许可

MC Agent（根仓库 `E:/mcagent`、插件仓库 `astrbot-plugin/`、模组仓库 `fabric-mod/`）自 2026-12-20 起整体以 **GNU Affero General Public License v3.0 (AGPL-3.0)** 发布，LICENSE 文本见各仓库根目录 `LICENSE`。服主确认至少一百年内不闭源、不商用，公开亦不强制。

- 私有自用、不对外分发时，不触发公开源码义务。
- 若修改后的版本通过 QQ / Minecraft 等网络供他人远程交互，按 AGPL §13，应在被请求时向这些用户提供对应源码（例如私有仓库读取权限）。
- 修改自 AGPL 代码的文件保留原许可与版权声明，并在文件头注明修改。

AstrBot 宿主本身为 AGPL-3.0（`AstrBotDevs/AstrBot`，Copyright (C) 2022-2099 Soulter）。本项目只通过其公开插件接口运行，不复制其源码。

## 2. 引用的上游源码（按 ADR 0002，拆解/移植计划）

> 说明：下表区分“直接依赖（npm，不复制源码）”“复制/改写源码（保留声明并标注改动）”“仅参考（不复制代码）”。复制发生时，被拆出的每个文件顶部加第 4 节的文件头，并把实际纳入的文件增补到本表“已纳入文件”。

### 2.1 Blockhead（MIT，复制/改写）

- 仓库：https://github.com/hollowc2/Blockhead
- 锁定提交：`6b5cb37e396e14aa85cf92f7f3da2e34bb11f664`（2026-12-15）
- 作者/版权：Copyright (c) 2026 Corey
- 许可：MIT License
- 用途：L2 基本动作（mineflayer 薄包装）、L3 技能/地形/建造编排的拆解蓝本。
- 计划拆出（复制并适配为 CommonJS/JS，适配我们的 scope 与任务内核）：
  - `src/minecraft/{primitives,movement,world,inventory,containers,crafting,smelting,entities,station-reach,danger-zones,protection,natural-blocks,events}.ts`
  - `src/terrain/{schema,geometry,classification,mutation,verification}.ts` 及对应 `*.test.ts`
  - `src/building/{schema,validation,compiler,templates,saved-plan,village}.ts`
  - `src/skills/{skill-library,terrain-project,reasons,utility,collect-resource,ensure-item,field-craft,gather-food,sleep,farm,light-home,night-shelter,organize-storage,delivery,defense,armor,death-recovery,branch-mine,develop-land,ensure-torches,expedition,tidy-home,bootstrap-survival}.ts`
  - `src/policy/{safety,action-boundary,combat,destructive-authorization,item-policy,protection}.ts`（仅作对照，权限判定仍以本项目 scope/审批/审计为准）
- 不纳入：`src/agent`、`src/llm`、`src/memory`、`src/tools`、`src/dashboard`、`src/status`、`src/tui`、`src/observer`、`src/scorecard`、`src/triage`、`src/trace`、`src/index.ts`、`docs/`、`eval/`、`scripts/`。（例外：`src/skills/base.ts` 的 `runDesignSlice`/`verifyDesignOperations` 等与 `src/minecraft/{world,inventory,movement}.ts` 的相关小函数已移植到 `src/building/slice.js`；未移植 BuildProjectManager/SQLite 项目持久层、创造模式与搭架寻路。）
- 已纳入文件：
  - `mcagent-body/src/terrain/classification.js`（`src/terrain/classification.ts`）、`mcagent-body/test/terrain-classification.test.js`
  - `mcagent-body/src/terrain/geometry.js`（`src/terrain/geometry.ts`，删 owner/owner_front 锚点辅助）、`mcagent-body/test/terrain-geometry.test.js`
  - `mcagent-body/src/terrain/schema.js`（`src/terrain/schema.ts`）、`mcagent-body/test/terrain-schema.test.js`
  - `mcagent-body/src/terrain/verification.js`（`src/terrain/verification.ts`）、`mcagent-body/test/terrain-verification.test.js`
  - `mcagent-body/src/building/schema.js`（`src/building/schema.ts`）、`mcagent-body/src/building/validation.js`（`src/building/validation.ts`）、`mcagent-body/test/building-schema.test.js`
  - `mcagent-body/src/building/compiler.js`（`src/building/compiler.ts`）、`mcagent-body/test/building-compiler.test.js`；2026-12-27 追加 `ORIENTATION_ROTATION`/`compileOrientedDesign`（复用上游 `rotate`/`createBlueprintPhases`，归一化到锚点最小角并重算哈希，上游编译逻辑未改）
  - `mcagent-body/src/building/templates.js`（`src/building/templates.ts`，导出模板枚举）、`village.js`（`src/building/village.ts`，未知种类抛错）、`saved-plan.js`（`src/building/saved-plan.ts`，拆出只读 `readSavedPlan` 供先取勘测 home）、`mcagent-body/src/minecraft/natural-blocks.js`（`src/minecraft/natural-blocks.ts`）
  - `mcagent-body/src/building/slice.js`（`src/skills/base.ts` 的 `runDesignSlice`/`verifyDesignOperations` 等与 `src/minecraft/{world,inventory,movement}.ts` 相关小函数）：`bot` 改为 `ctx.act` + `inspect` 视图、原因码改为 MC Agent 命名、游标放 `ctx.shared`；省略创造模式/搭架寻路/清自己填充块
  - `mcagent-body/src/building/catalog.js`、`mcagent-body/src/tasks/builtins/build-design.js` 为自写蓝图目录/任务外壳，`mcagent-body/test/{building-design,tasks-build-design}.test.js` 为自写测试
  - `mcagent-body/src/building/simple.js`（`src/tools/base.ts` 的 `simpleStructureDesign`/`preferredPlank`；金字塔层由空心环改为实心层，适配能力的实心依托规则）
  - `mcagent-body/src/terrain/flatten.js`（`src/skills/terrain-project.ts` 的整平预检与规划；支撑搜索只到授权区域下界）
  - `mcagent-body/src/storage/ledger.js`（`src/memory/storage.ts`，SQLite 改 JSON 落盘、按维度+坐标、补被动记录）；`mcagent-body/src/storage/categories.js`（`src/skills/organize-storage.ts` 的分类映射与扩容决策）；`mcagent-body/src/tasks/builtins/organize.js`（`src/skills/organize-storage.ts` 整理流程，改为任务外壳并接入授权区域与能力层）；`mcagent-body/test/storage-ledger.test.js` 为自写测试（含照搬的分类/决策用例）
  - 其余 M1/M2 的 `mcagent-body/src/primitives/*.js`、`src/skills/l2/index.js` 与 C3 的 `src/tasks/builtins/{terrain,build,craft}.js` 为依据生态包 API 与 Blockhead 模块划分**自行编写**的薄包装/任务外壳，未逐行复制 Blockhead 源码。

### 2.2 MC Claw（MIT，复制/改写）

- 仓库：https://github.com/mewamew/mc_claw
- 锁定提交：`341183035aa6f1b8ce9654f87d98d102a9ce19ed`（2026-04-08）
- 作者/版权：Copyright (c) 2026 MC Claw Contributors
- 许可：MIT License
- 用途：配方依赖树数据、合成/熔炼/容器/采集/战斗/建造 handler 的参照与移植。
- 计划拆出：
  - `bot-service/data/recipes/{func,map_name,pre_collect,pre_item,pre_smelt,pre_tool}.json`（配方数据来自 Odyssey，MIT，见 2.5）
  - `bot-service/services/recipeService.js`
  - `bot-service/handlers/{craft_improved,smelt,useChest,findAndCollect_improved,eat,fight,build}.js`
  - `bot-service/data/blueprints/{small_house,animal_pen,wheat_farm}.json`（仅作模板样例，按需）
  - `bot-service/primitives/{navigation,placement,tools}.js`（仅参考，L1 已由 npm 生态包承担）
- 不纳入：`bot-service/index.js`（其 HTTP/反射层/记忆）、`experienceManager.js`、`memoryManager.js`、`repositories/`、`dashboard/`、`SKILL.md`（人格型使用说明）。
- 已纳入文件：**暂无**（M2 `craft` 当前仅用 mineflayer 内置 `recipesFor/recipesAll/craft` 与自制缺料计算，未复制 mc_claw 的配方树与 handler 源码；配方树数据移植留待按需启用时登记）。

### 2.3 Mindcraft（MIT，仅参考；个别函数可移植）

- 仓库：https://github.com/mindcraft-bots/mindcraft
- 锁定提交：移植时锁定最新提交并登记
- 作者/版权：Copyright (c) 2024 Kolby Nottingham
- 许可：MIT License
- 参考位置：`src/agent/library/skills.js`（goToPosition、goToPlayer、goToNearestBlock、collectBlock、craftRecipe、smeltItem、equip、consume、putInChest、takeFromChest、autoLight 等）、`src/agent/commands/actions.js`
- 不纳入：其人格、对话、自主循环与历史记忆；仅当 Blockhead 缺某函数时移植个别函数并保留声明。

### 2.4 MineAstr（AGPL-3.0，复制/改写）

- 仓库：https://github.com/Hgit-1/mineastr-plugin
- 锁定提交：`b0336d4e2fbaf22b4c241e31a068135369200610`（2026-12-13，v0.12.1）
- 作者/版权：Copyright (C) 2026 Hgit-1 及贡献者；AGPL-3.0 or later
- 用途：知识/配方/快照来源分级、任务协议与技能词汇、companion 会话状态。
- 计划拆出（复制并适配；衍生部分整体受本项目 AGPL-3.0 约束）：
  - `knowledge.py`（KnowledgeCoordinator：配方正反查、快照、来源分级 authoritative>verified>reference>unverified、RAG 同步）
  - `world_knowledge.py`
  - `companion.py`（高层目标 + 单步原子动作、不可逆动作限流）
  - `task_graph.py`、`task_runner.py`、`survival_planner.py`、`survival_tables.py`、`survival_limits.py`、`skills/minecraft-survival/`
  - `worldmind.py` 仅参考 `SAFE_ACTIONS` 动作词汇，不引入技能 DSL/代码生成
- 不纳入：`minecraft_adapter.py`（不注册第二套 minecraft 平台）、`main.py`、`views/`、`ml/`、NeoForge Mod 源码、模组内嵌 Node agent。
- 已纳入文件：待实际移植时登记。

### 2.5 其他引用

| 来源 | 许可 | 用途 | 是否复制 |
|---|---|---|---|
| `zju-vipa/Odyssey` | MIT | MC Claw 配方依赖树数据来源 | 通过 MC Claw 数据间接使用；复制数据时保留 Odyssey 声明（待核对具体提交） |
| `Xc-Star/astrbot_plugin_mc_admin` | 标注 AGPL-3.0（复制前复核 LICENSE） | wiki 查询/缓存/清洗参考 | 仅参考，本 ADR 不复制 |
| `AstrBotDevs/AstrBot` | AGPL-3.0 | 宿主框架 | 不复制 |
| `Railgun19457/astrbot_plugin_minecraft_adapter` | MIT（SPEC 记录） | 平台适配器参考 | 不采用 |

2026-12-31 扩充调研新增的参考项目（只读参考、未复制代码）见 2.10 节。

### 2.6 npm 直接依赖（不复制源码）

| 包 | 锁定版本（参考） | 许可 | 用途 |
|---|---|---|---|
| `@wp2508/mineflayer` | `4.42.10` | MIT | 26.3 协议 bot 框架（过渡） |
| `mineflayer-pathfinder` | `2.4.5` | MIT | A* 寻路/停止 |
| `mineflayer-tool` | 安装时锁定（Blockhead 参考 `1.2.0`） | MIT | 自动选工具/附魔/兜底 |
| `mineflayer-collectblock` | 安装时锁定（参考 `1.6.0`） | MIT | 采集方块与掉落 |
| `@nxg-org/mineflayer-custom-pvp` | `1.7.16` | GPL-3.0 | 近战/弓战斗引擎（替代 `mineflayer-pvp`） |
| `@nxg-org/mineflayer-tracker` / `-trajectories` / `-physics-util` / `-util-plugin` | 随 custom-pvp 锁定（`1.3.2` / `1.2.1` / `1.9.10` / `1.9.4`） | GPL-3.0 | custom-pvp 传递依赖（实体追踪/弹道/物理/util） |
| `@nxg-org/mineflayer-smooth-look` | 随 custom-pvp 锁定（`1.2.4`） | MIT | custom-pvp 传递依赖（平滑转头；带 `three`、`@tweenjs/tween.js`） |
| `mineflayer-auto-eat` | 安装时锁定（参考 `5.0.3`） | MIT | 自动进食 |
| `mineflayer-armor-manager` | 安装时锁定（参考 `2.0.1`） | MIT | 自动穿甲 |
| `mineflayer-crafting-util` | `0.5.0` | MIT | 多级合成链规划（`ensure.item`） |
| `prismarine-viewer` | 安装时锁定（参考 `1.33.0`） | MIT | 画面/截图（验收另认定） |
| `zod` | `3.25.76` | MIT | 运行时 schema 校验（`terrain/schema.js`、`building/schema.js`） |
| `vec3` | `0.1.10` | BSD-3-Clause | 向量类型（mineflayer 与 `perception.js`、`verification.js` 直接使用） |
| `prismarine-world` | `3.7.0` | MIT | `perception.js` 的 `RaycastIterator` 直接使用 |

安装时以 `npm view <pkg> license version` 复核并写入 `package-lock.json`；`node_modules` 不入库，包内 `LICENSE` 保持原样。

### 2.7 minecraft-agent-harness（MIT，复制/改写）

- 仓库：https://github.com/yc-software/minecraft-agent-harness
- 锁定提交：`775d558689f5e4eaa0f1d0d7a320035190b1fce6`
- 作者/版权：Copyright (c) 2026 Y Combinator
- 许可：MIT License
- 用途：视线/可见性感知函数（C2 的 L2 `observe` 可见方块、地标与可见实体）。
- 已纳入文件：`mcagent-body/src/skills/l2/perception.js`（`src/skills/perception.js`，ESM → CommonJS，逻辑未改）；测试 `mcagent-body/test/l2-perception.test.js` 为自行编写。
- 不纳入：其 agent 循环、LLM 技能、世界快照与记忆模块。

### 2.8 astrbot_plugin_cogito（MIT，复制/改写）

- 仓库：https://github.com/Kitsunegami-HI/astrbot_plugin_cogito
- 锁定提交：`12c227c24270b98f2918f9151843e3ac57bf75d0`
- 作者/版权：Copyright (c) 2026 MagicFoxDemon
- 许可：MIT License
- 用途：插件侧专注模式状态机与回合处理、唤醒队列落库与重试、工具按场景隐藏、目标追加说明。
- 已纳入文件（插件仓 `astrbot-plugin/`，文件头保留来源、提交、版权与 MIT 声明，并注明改动）：
  - `main.py`（专注回合临时块、静默侧消息、事件回合回复只作笔记、空转唤醒、主动发言 `mc_tell_user` 与 `mc_focus_end`；待发唤醒 SQLite 落库、合并投递、固定间隔重试与一天过期丢弃；工具按角色与链路状态裁剪、目标追加 `replan`）
  - `mcagent/focus.py`（专注状态机的 `objective`/`paused`/`fails`/`note`/`nudged` 字段与专注块语义，沿用我方 `focus.json` 落盘与旧字段迁移）
  - `mcagent/autonomy.py`（专注上下文读取新字段）
  - `mcagent/wakes.py`（wake 表读写与重试状态）
  - `mcagent/state.py`（wake 表迁移）
  - `mcagent/goals.py`（追加要求后重新展开计划）
- 不纳入：Cogito 的客户端模组、Link 协议、游戏实例绑定、SQLite 唤醒表原实现、美元花费上限；我方测试文件为自行编写。

### 2.9 Embark-Ai（MIT，复制/改写）

- 仓库：https://github.com/Syrthax/Embark-Ai
- 锁定提交：`67734237187315b668204df94d98be9a1ff2f149`
- 作者/版权：Copyright (c) 2026 Sarthak G
- 许可：LICENSE 为 MIT License（上游 package.json 写 ISC，以 LICENSE 为准）
- 用途：执行层身体韧性模块（位置守护、实体存活监控、恢复仲裁、致命失同步、生命完整性看门狗、卡住脱困、伤害管线、进程监督）与周期性环境扫描。
- 已纳入文件（根仓 `mcagent-body/src/`，文件头保留来源、提交、版权与 MIT 声明，并注明改动）：
  - `entity_liveness.js`、`position_guard.js`、`recovery_engine.js`、`fatal_desync_recovery.js`、`health_integrity_watchdog.js`、`locomotion_recovery.js`、`damage_pipeline.js`、`environment_perception.js`
  - `resilience.js`、`self_defense.js`、`session.js`、`supervisor.js`（原有实现改写为 Embark 语义并接入会话/自保）
- 不纳入：Embark 的 LLM 调用、TUI、动作表与任务系统；我方测试文件为自行编写。

### 2.10 参考副本（2026-12-31 扩充，仅参考，未复制代码）

> 2026-12-31 调研见 `docs/features/mono-gameplay/REFERENCE-EXPANSION-2026-12-31.md`。以下项目浅克隆到 `E:/tmp/ref-repos/`，锁定提交如下，只作阅读与对照，**未复制代码**；若后续照搬，按第 3、4 节补文件头，并把文件登记到对应条目。许可以仓库 LICENSE 文件为准；仓库没有 LICENSE 文件、仅 `package.json` 声明的已在「许可」列注明，照搬前先确认。

| 本地目录 | 仓库 | 锁定提交 | 许可 | 用途 |
|---|---|---|---|---|
| `aicraft` | https://github.com/1357koushik/AiCraft | `004faddfe5aa0e0bc192a798dabbf99ba180634c` | MIT | 动作全集、离线场景测试 |
| `airi` | https://github.com/moeru-ai/airi | `aa3ec62ede90479d463390cde4093a7ec3fd854b` | MIT | 四层认知、query-dsl、js-planner 沙箱（只拉 `integrations/minecraft`） |
| `angel-heart` | https://github.com/kawayiYokami/astrbot_plugin_angel_heart | `00013e365ad1b23a7066daa05e9b825a6f3c01ac` | AGPL-3.0 | 群聊时机、精力账本 |
| `angel-memory` | https://github.com/kawayiYokami/astrbot_plugin_angel_memory | `ae3308f455d9c84804f6e3c4c77ad307fcdeee64` | GPL-3.0 | 睡眠整理记忆 |
| `astrcraft` | https://github.com/iownmmiku/astrbot_plugin_astrcraft | `77c3bc3ed90de04313e6b2bc25119bc02c5936da` | MIT | AstrBot 插件 + Node 引擎自主游玩 |
| `cairn` | https://github.com/VasilisDragon/cairn | `77e4b136d841708ebb4cd517f0a0ef1a277251f6` | AGPL-3.0 | 计划世界校验、每 tick 生存控制器 |
| `dafeiyu-astrbot` | https://github.com/whyever77/dafeiyu-astrbot | `64274354c4331591620a925b3df498725df4564f` | MIT | 自主生活打分与主动联系额度 |
| `dsh-mc-agent` | https://github.com/blueziii/dsh-mc-agent | `af7ea21d203e3d975b3e7a99152a35561e813e1a` | MIT | 只叫醒不代劳、证据式成功、踩坑档案 |
| `livingmemory` | https://github.com/lxfight-s-Astrbot-Plugins/astrbot_plugin_livingmemory | `bc3d7f07a6f836cf48d1d5e5b793b1a39dd145a8` | AGPL-3.0 | 长期记忆原子/图谱 |
| `lyra-mc-skills` | https://github.com/lyrasamaishere/lyra-mc-skills | `090f7e5879bdb09ca5629c14736c608470a13f05` | MIT | 技能库、进度阶梯、蓝图、下界/末地 |
| `mc-aiplayer` | https://github.com/zoyluoblue/mc_aiplayer | `a029fa6a3760fd0f83834c104051b041d986da60` | MIT | Goal/Task 状态机、重启探针、证据分级 |
| `mc-claw` | https://github.com/mewamew/mc_claw | `341183035aa6f1b8ce9654f87d98d102a9ce19ed` | MIT | 已列于 2.2，补本地副本 |
| `mcpfabric` | https://github.com/denfry/mcpfabric | `dad9afc5cdf511b1fab2ef46b73c25740e40a6e9` | MIT | 记忆/目标树/世界地图 SQLite 表结构 |
| `memory-companion` | https://github.com/menglimi/astrbot_plugin_memory_companion | `44c3b7f635c63372f21d4861cf38f77c6f39ae6a` | MIT | 三档记忆注入 |
| `mindcraft-ce` | https://github.com/mindcraft-ce/mindcraft-ce | `257f13a901fb967ba1843b78d2c3c1567bb0e722` | MIT | 世界记忆、公平感知 |
| `mineastr-plugin` | https://github.com/Hgit-1/mineastr-plugin | `b0336d4e2fbaf22b4c241e31a068135369200610` | AGPL-3.0 | 已列于 2.4，补本地副本 |
| `minecraft-agent-harness` | https://github.com/yc-software/minecraft-agent-harness | `775d558689f5e4eaa0f1d0d7a320035190b1fce6` | MIT | 已列于 2.7，补本地副本 |
| `minecraft-wiki` | https://github.com/Mxpea/astrbot_plugin_minecraft_wiki | `dd353dca9ae0fe5693fd1a909516915dea8b3d4c` | AGPL-3.0 | Wiki 查询工具 |
| `mineflayer-autototem` | https://github.com/Chicken-Jocky/mineflayer-autototem | `07517c1cfb4a86f2125c5a3584de2912b6cc0648` | MIT（package.json） | 自动副手图腾 |
| `mineflayer-baritone` | https://github.com/miner-org/mineflayer-baritone | `5bbb91eeb2ace18b4c83a56d00fcd494f0f976f2` | ISC（npm） | 寻路/搭桥/跑酷（只借思路） |
| `mineflayer-builder` | https://github.com/PrismarineJS/mineflayer-builder | `f268deed675aa0ee6da96602ac0158281d9d6a9b` | MIT | WIP，历史参考 |
| `mineflayer-cicerone` | https://github.com/Lirihiwa/mineflayer-cicerone | `125e25a3fb4ac6adf6d4356072d99986d0e049b3` | MIT | 路径回滚脱困 |
| `mineflayer-craft-engine` | https://github.com/IveNeSGaming/mineflayer-craft-engine | `091c9e0cca0665ad7f4bd6a42f22b7d330aedc40` | MIT | 配方书合成、起止箱路由 |
| `mineflayer-death-event` | https://github.com/tuanzisama/mineflayer-death-event | `c01aae29bf7da580e0ba3420b740dec7be43c615` | MIT | 死亡事件 |
| `mineflayer-elytrafly` | https://github.com/amoraschi/mineflayer-elytrafly | `588a00af1bd36ca0d6d8591980cdc46009b836ab` | ISC（npm） | 鞘翅飞行（T9 预研） |
| `mineflayer-gui` | https://github.com/firejoust/mineflayer-GUI | `caab3f1b308b935981391caf961ddaddbe47cb06` | ISC（package.json） | 嵌套窗口管理 |
| `mineflayer-mouse` | https://github.com/zardoy/mineflayer-mouse | `74144ad175e8ec07fb7dbb2cc20858aab9af498b` | MIT（package.json） | 鼠标点槽位 |
| `mineflayer-schem` | https://github.com/AnonymoDGH/mineflayer-schem | `c4b0abdd6c78caae6e75152c6d6e03dbb95cf0e1` | MIT | schem 建造、箱子取料 |
| `mineflayer-statemachine` | https://github.com/PrismarineJS/mineflayer-statemachine | `30193e6d7fec2754a3de72876abeeaf6931cd23d` | MIT | 状态机设计参考 |
| `odyssey` | https://github.com/zju-vipa/Odyssey | `260303c8c0c5afd86d8b50edffb5ffac0de01d4f` | MIT | 已列于 2.5，补本地副本（只拉技能库） |
| `prismarine-schematic` | https://github.com/PrismarineJS/prismarine-schematic | `4b80a265f026d43ed2c7ce9101d85d591ed57c8f` | MIT | schem/schematic 解析 |
| `proactive-chat` | https://github.com/Pancakes-Labs/astrbot_plugin_proactive_chat | `fdc4edd16e996672fc8873c4b7127a5c2edd306e` | AGPL-3.0 | 主动消息管线、免打扰 |
| `self-learning` | https://github.com/NickCharlie/astrbot_plugin_self_learning | `d1bdaa872f17a3a703b4692936b96d65b4c2dce0` | AGPL-3.0 | 学习审查队列、可回滚注入 |
| `voyager` | https://github.com/MineDojo/Voyager | `55e45a880755d0c8c66ca7fb5fe7962ac8974f89` | MIT | 技能库/自动课程（历史参考） |

## 3. 署名与改动标注规则

1. 每个复制/改写的上游文件顶部加 SPDX 头与来源注释（见第 4 节），保留原版权行。
2. 文件级改动不改变上游许可；AGPL 来源的衍生文件随仓库按 AGPL-3.0 发布。
3. 纯参考（未复制代码）的项目只在本清单致谢，不进入文件头。
4. 每次真实移植时，把文件路径补进第 2 节各条的“已纳入文件”。

## 4. 文件头模板

```js
// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from <project> (<repo URL>)
// Commit: <sha>
// Copyright (c) <year> <original author> — licensed under <MIT|AGPL-3.0>
// Adapted for MC Agent (2026-12-xx): <changed points>
```

## 5. MIT License 全文（适用于 Blockhead、MC Claw、Mindcraft、Odyssey、Cogito、Embark-Ai 及 2.10 中标注 MIT 的参考项目）

```text
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

AGPL-3.0 全文见各仓库 `LICENSE`。
