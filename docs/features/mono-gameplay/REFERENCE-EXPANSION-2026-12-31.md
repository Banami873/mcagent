# 第三方参考项目扩充调研（2026-12-31）

状态：调研完成，只读检索 + 本地参考副本；未改业务代码、未新增依赖、未复制源码。本机参考副本在 `E:/tmp/ref-repos/`（浅克隆，锁定提交，共 36 个目录，含原有 `cogito`、`embark`）。是否引入依赖或照搬源码由服主拍板。

> 背景：项目按「开源拼接与 Lazy 原则」做事，能拿现成实现就不重写。此前已研究 Cogito、Embark、Blockhead、MC Claw、Mindcraft、MineAstr、minecraft-agent-harness、Odyssey（见 [THIRD-PARTY.md](../../../THIRD-PARTY.md) 与 [REFERENCE-STUDY-2026-12-27.md](REFERENCE-STUDY-2026-12-27.md)）。本轮按方向并行检索 GitHub、npm 与网页，补充 2025–2026 年活跃项目，重点覆盖全流程管家之后的缺口：新玩法、蓝图结构文件、寻路脱困、任务语义与证据、记忆与自主、评测回归。

## 1. 结论

最值得先读、暂不动代码的五个：

1. **AIRI `integrations/minecraft`**（MIT）：与 mono 身体同栈（Node + TypeScript + mineflayer），四层认知——感知事件经 YAML 规则引擎派生 `signal:*`、反射状态机、意识层 Brain 管事件队列/LLM 回合/安全与预算、动作层 `TaskExecutor` 校验参数执行；带只读世界查询 `query-dsl.ts`、沙箱计划 `js-planner.ts`、取消令牌 `task-state.ts`。注意上游 README 已公告 Mineflayer 路线进入弃用期（将迁 Fabric 模组），只借设计。
2. **Cairn**（AGPL-3.0）：模型提出计划 → `plan_guard` 用新鲜世界快照校验可执行性 → 队列逐个执行；每物理 tick 的生存控制器可打断挖矿去换气/逃跑/进食，条件恢复后续跑；`research/` 带可回放的评分回归（同一模型回复在新旧评分下 1.000→0.667）。
3. **mc_aiplayer**（MIT，Fabric 模组，Java）：LLM 只从 63 个工具里选意图，9 种 Goal + 34 个 Task 状态机执行；重启探针（双 JVM 恢复 checkpoint/队列/暂停/租约）；证据分级（源码检查/世界测试/发布证据）。与 mono 的 18 个任务、单身体租约、动作契约同构，适合对照补目标完成谓词与取消/替换/暂停语义。
4. **dsh-mc-agent**（MIT）：自主层默认只监测 + 叫醒（受伤/溺水/窒息/苦力怕贴脸/卡住/被叫），不替玩家吃捡穿；报成功必须回读证据；单次调用 ≤11 秒分片返回并带进度；`踩坑档案.md` 151 条「现象→根因→修法」可直接当检查表。
5. **AiCraft**（MIT）：按「游戏客户端在生存模式下能发的消息」反推动作全集（`docs/CAPABILITIES.md`），每个动作有前置检查、游戏回读与固定失败原因；`scenarios/brain/*.json` 是离线场景测试（合成镐、烤食物、守夜、打僵尸、存取箱子等），可借鉴成我们的任务场景回归。

可直接补能力缺口的现成件（均为 MIT/ISC，需服主同意后再引入或照搬）：

- **蓝图/结构文件**：`mineflayer-schem`（MIT，1.5.2，支持从箱子取料、缺块跳过，依赖 pathfinder/tool/nbt/item/minecraft-data/vec3 都是现有包）+ `prismarine-schematic`（MIT，1.3.0，读 `.schem`/`.schematic`，不支持 litematic）。对应 `build.design` 只有内置模板的缺口。
- **村民交易 / 附魔 / 铁砧 / 熔炉窗口**：`mineflayer-gui`（ISC，4.0.2，统一嵌套窗口）+ `mineflayer-mouse`（MIT，0.1.30，真实鼠标点槽位）；mineflayer 内置已有 `villager.js`、`anvil.js`、`enchantment_table.js`、`furnace.js`、`fishing.js`、`bed.js`，多数新玩法只需薄封装。
- **搭桥 / 脚手架 / 爬行**：`@miner-org/mineflayer-physics-reworked`（ISC，1.0.0，零依赖）；**路径回滚脱困**：`mineflayer-cicerone`（MIT，2.1.0，挖错填回、搭错挖掉）。
- **保命小件**：`mineflayer-totem-auto`（npm 包名，仓库 `Chicken-Jocky/mineflayer-autototem`，MIT，零依赖，自动副手图腾）、`mineflayer-death-event`（MIT，零依赖，死亡事件）。
- **鞘翅（T9 预研）**：`mineflayer-elytrafly`（npm 标 ISC，1.4.8）或 `mineflayer-mcefly`（MIT，1.1.0）。

引入前必须注意：

- 这些插件依赖写的是 `mineflayer`，npm 会另装一份上游 4.x；sidecar 用的是 `@wp2508/mineflayer` fork，需在 `package.json` 用 overrides/别名指向同一实例，否则运行时拿到两个不同实例。
- 多数插件按 1.20/1.21 编写，26.3 协议下能否工作一律未实机验证，必须逐个隔离服冒烟。
- 许可不明（仓库无 LICENSE 文件、仅 package.json 写许可）的，照搬前先确认。

## 2. 本轮新增参考副本（`E:/tmp/ref-repos/`）

### 2.1 Minecraft 智能体与执行架构

| 目录 | 仓库 | 锁定提交 | 许可 | 看点 |
|---|---|---|---|---|
| `airi` | https://github.com/moeru-ai/airi | `aa3ec62ede90479d463390cde4093a7ec3fd854b` | MIT | 只拉 `integrations/minecraft`（sparse，约 5MB）：四层认知、query-dsl、js-planner 沙箱、task-state 取消令牌、事件总线 |
| `cairn` | https://github.com/VasilisDragon/cairn | `77e4b136d841708ebb4cd517f0a0ef1a277251f6` | AGPL-3.0 | `plan_guard` 计划世界校验、每 tick 生存控制器、独立规划库（材料/机会路线/体素寻路）、回放评分回归 |
| `mc-aiplayer` | https://github.com/zoyluoblue/mc_aiplayer | `a029fa6a3760fd0f83834c104051b041d986da60` | MIT | 9 Goal + 34 Task 状态机、重启探针与租约、证据分级；Fabric 模组（Java） |
| `dsh-mc-agent` | https://github.com/blueziii/dsh-mc-agent | `af7ea21d203e3d975b3e7a99152a35561e813e1a` | MIT | 只叫醒不代劳的自主层、证据式成功、11 秒分片带进度、`踩坑档案.md`、80 项离线自检 |
| `aicraft` | https://github.com/1357koushik/AiCraft | `004faddfe5aa0e0bc192a798dabbf99ba180634c` | MIT | 三速架构（脑/反射/技能）、66 条客户端消息反推动作全集、`scenarios/brain/*.json` 离线场景、1.21.6 原版数据导出 |
| `lyra-mc-skills` | https://github.com/lyrasamaishere/lyra-mc-skills | `090f7e5879bdb09ca5629c14736c608470a13f05` | MIT | 无脑的技能身体：IntentProvider/EmotionProvider 接口、进度阶梯数据、蓝图与 NBT 读取、下界门/要塞三角定位/末地门/打龙（实验） |
| `astrcraft` | https://github.com/iownmmiku/astrbot_plugin_astrcraft | `77c3bc3ed90de04313e6b2bc25119bc02c5936da` | MIT | AstrBot 插件 + 内置 Node 引擎（JSON-RPC，mineflayer 4.39）：life 循环/作息/顾问/预算、`engine/skills/`（farming/mining/building/blueprint/traverse/exploration）、按服务器/维度隔离的地点记忆 |
| `mindcraft-ce` | https://github.com/mindcraft-ce/mindcraft-ce | `257f13a901fb967ba1843b78d2c3c1567bb0e722` | MIT | 相对上游增量：`docs/world-memory.md`（places/chests/things/changes/trail）、`fair-play` 公平感知、agent system |
| `mcpfabric` | https://github.com/denfry/mcpfabric | `dad9afc5cdf511b1fab2ef46b73c25740e40a6e9` | MIT | 单 SQLite 承载 FTS5 记忆、目标树、区块级世界地图与未探索前沿、合成规划；MCP 传输层不采用 |
| `minecraft-agent-harness` | https://github.com/yc-software/minecraft-agent-harness | `775d558689f5e4eaa0f1d0d7a320035190b1fce6` | MIT | 已部分移植（`perception.js`），补本地副本便于对照 |
| `mc-claw` | https://github.com/mewamew/mc_claw | `341183035aa6f1b8ce9654f87d98d102a9ce19ed` | MIT | `THIRD-PARTY.md` 2.2 已列、此前无本地副本，补拉 |
| `mineastr-plugin` | https://github.com/Hgit-1/mineastr-plugin | `b0336d4e2fbaf22b4c241e31a068135369200610` | AGPL-3.0 | `THIRD-PARTY.md` 2.4 已列，补本地副本（只读参考） |
| `odyssey` | https://github.com/zju-vipa/Odyssey | `260303c8c0c5afd86d8b50edffb5ffac0de01d4f` | MIT | 只拉 `MC-Comprehensive-Skill-Library`（约 3MB）：技能词汇与 JSON |
| `voyager` | https://github.com/MineDojo/Voyager | `55e45a880755d0c8c66ca7fb5fe7962ac8974f89` | MIT | 技能库/自动课程（2024 停更，历史参考） |

### 2.2 AstrBot 插件生态

| 目录 | 仓库 | 锁定提交 | 许可 | 看点 |
|---|---|---|---|---|
| `livingmemory` | https://github.com/lxfight-s-Astrbot-Plugins/astrbot_plugin_livingmemory | `bc3d7f07a6f836cf48d1d5e5b793b1a39dd145a8` | AGPL-3.0 | 运行中的 AstrBot 已装：记忆原子/图谱、FTS+向量 RRF、衰减整合、外部 API 桥 |
| `proactive-chat` | https://github.com/Pancakes-Labs/astrbot_plugin_proactive_chat | `fdc4edd16e996672fc8873c4b7127a5c2edd306e` | AGPL-3.0 | 主动消息分层管线（门控→生成→分段投递）、免打扰时段、动态情绪、持久化 |
| `angel-heart` | https://github.com/kawayiYokami/astrbot_plugin_angel_heart | `00013e365ad1b23a7066daa05e9b825a6f3c01ac` | AGPL-3.0 | 群聊四态时机、助理/秘书双防抖、精力账本（按字数和时间恢复）、最近十次决策留痕 |
| `angel-memory` | https://github.com/kawayiYokami/astrbot_plugin_angel_memory | `ae3308f455d9c84804f6e3c4c77ad307fcdeee64` | GPL-3.0（LICENSE 为 GPLv3 正文） | 凌晨睡眠整理：衰减到尽头交模型审，整批失败一条不动，每日备份 |
| `self-learning` | https://github.com/NickCharlie/astrbot_plugin_self_learning | `d1bdaa872f17a3a703b4692936b96d65b4c2dce0` | AGPL-3.0 | 学习结果先进审查队列，批准/拒绝/回滚后才注入（few-shot、黑话、关系、人格增量） |
| `memory-companion` | https://github.com/menglimi/astrbot_plugin_memory_companion | `44c3b7f635c63372f21d4861cf38f77c6f39ae6a` | MIT | 注入分 mention/tone/uncertain 三档并声明「临时资料，冲突以当前消息为准」；可回滚审计 |
| `dafeiyu-astrbot` | https://github.com/whyever77/dafeiyu-astrbot | `64274354c4331591620a925b3df498725df4564f` | MIT | `deploy/bili_activity/*.md`：LifePlanner 打分（续做/衰减/兴趣/重复扣分/冷却/休息）、CONTACT_V01 与主动发言共享日额度与冷却、日程感知、心境 |
| `minecraft-wiki` | https://github.com/Mxpea/astrbot_plugin_minecraft_wiki | `dd353dca9ae0fe5693fd1a909516915dea8b3d4c` | AGPL-3.0 | LLM 用统一工具查 MC Wiki：auto/summary/search/command/mechanic/recipe/section/full_page、术语归一化 |

### 2.3 mineflayer 生态插件

| 目录 | 仓库 | 锁定提交 | 许可 | 看点 |
|---|---|---|---|---|
| `mineflayer-schem` | https://github.com/AnonymoDGH/mineflayer-schem | `c4b0abdd6c78caae6e75152c6d6e03dbb95cf0e1` | MIT | `mineflayer-builder` 的修复分支，schem 建造、箱子取料、缺块跳过；依赖均为现有包 |
| `prismarine-schematic` | https://github.com/PrismarineJS/prismarine-schematic | `4b80a265f026d43ed2c7ce9101d85d591ed57c8f` | MIT | `.schem`/`.schematic` 解析（不支持 litematic） |
| `mineflayer-gui` | https://github.com/firejoust/mineflayer-GUI | `caab3f1b308b935981391caf961ddaddbe47cb06` | ISC（package.json，仓库无 LICENSE 文件） | 嵌套窗口统一管理，交易/附魔/铁砧/熔炉 UI |
| `mineflayer-mouse` | https://github.com/zardoy/mineflayer-mouse | `74144ad175e8ec07fb7dbb2cc20858aab9af498b` | MIT（package.json，仓库无 LICENSE 文件） | 模拟真实鼠标点击槽位 |
| `mineflayer-craft-engine` | https://github.com/IveNeSGaming/mineflayer-craft-engine | `091c9e0cca0665ad7f4bd6a42f22b7d330aedc40` | MIT | 配方书合成 + 容量感知 + 起止箱路由 |
| `mineflayer-cicerone` | https://github.com/Lirihiwa/mineflayer-cicerone | `125e25a3fb4ac6adf6d4356072d99986d0e049b3` | MIT | 动作执行 + 路径回滚（挖错填回、搭错挖掉） |
| `mineflayer-baritone` | https://github.com/miner-org/mineflayer-baritone | `5bbb91eeb2ace18b4c83a56d00fcd494f0f976f2` | npm 标 ISC，仓库无 LICENSE 文件 | A* + 跑酷 + 破块 + 搭桥 + 游泳 + 梯子 + 局部重规划；依赖 GPL-3.0 的 physics-util，建议只借思路 |
| `mineflayer-elytrafly` | https://github.com/amoraschi/mineflayer-elytrafly | `588a00af1bd36ca0d6d8591980cdc46009b836ab` | npm 标 ISC，仓库无 LICENSE 文件 | 鞘翅飞行（T9 预研） |
| `mineflayer-autototem` | https://github.com/Chicken-Jocky/mineflayer-autototem | `07517c1cfb4a86f2125c5a3584de2912b6cc0648` | MIT（package.json，仓库无 LICENSE 文件） | 自动副手图腾（npm 包名 `mineflayer-totem-auto`），零依赖 |
| `mineflayer-death-event` | https://github.com/tuanzisama/mineflayer-death-event | `c01aae29bf7da580e0ba3420b740dec7be43c615` | MIT | 死亡事件，零依赖，体量极小 |
| `mineflayer-statemachine` | https://github.com/PrismarineJS/mineflayer-statemachine | `30193e6d7fec2754a3de72876abeeaf6931cd23d` | MIT | 状态机/行为树设计参考；依赖 express/socket.io，不直接引入 |
| `mineflayer-builder` | https://github.com/PrismarineJS/mineflayer-builder | `f268deed675aa0ee6da96602ac0158281d9d6a9b` | MIT | 官方 WIP，需 op/创造模式，已被 `mineflayer-schem` 取代，仅历史参考 |

## 3. 按缺口对照：可借鉴与可照搬

| 我们的缺口（出处） | 现成参考 | 可拿的东西 | 建议 |
|---|---|---|---|
| 新玩法：村民交易、附魔、铁砧、钓鱼、烹饪（需求基线「后续领域能力」） | mineflayer 内置插件 + `mineflayer-gui` + `mineflayer-mouse` | 窗口槽位操作、交易选择、附魔/铁砧/熔炉界面 | 先做村民交易与附魔（管家高频），钓鱼/烹饪按需；薄封装成能力与任务，不动内核 |
| 蓝图只有内置模板，缺结构文件与 LLM 生成（TODO T8） | `mineflayer-schem`、`prismarine-schematic`、`lyra-mc-skills`（蓝图/NBT/材料清单/建造顺序）、`AiCraft`（原版 structures 数据）、`BuilderGPT`（Apache-2.0，LLM 生成结构） | 结构文件解析、材料清单与缺料计算、由底到顶建造顺序、从箱子取料 | 结构文件最值得引入；LLM 生成蓝图留作后续评估 |
| 寻路走走停停、缺搭桥/爬行、脱困 | `@miner-org/mineflayer-physics-reworked`、`mineflayer-baritone`、`mineflayer-cicerone`、`mineflayer-pathfinder-antilagback` | 搭桥/脚手架/爬行控制、路径回滚、高延迟防拉回 | 先读设计；需要时只引入零依赖的 physics-reworked 或照搬 cicerone 思路 |
| 死亡处理与保命反射 | `mineflayer-death-event`、`mineflayer-autototem`、`AiCraft` 反射层、`cairn` 生存控制器、`dsh-mc-agent` 叫醒策略 | 死亡事件、自动图腾、每 tick 打断与条件恢复、只叫醒不代劳 | 两个零依赖小件可照搬；生存控制器对照 `self_defense.js` 查漏 |
| 任务语义：目标完成谓词、取消/替换/暂停、计划世界校验 | `mc_aiplayer`（Goal/Task 状态机）、`cairn`（`plan_guard`）、`AIRI`（`task-state` 取消令牌） | Goal 谓词写法、计划执行前用新鲜快照校验、取消令牌语义 | 只读对照，补进任务内核与动作契约文档，不整体引入 |
| 长任务进度与「报成功要有证据」 | `dsh-mc-agent`（11 秒分片 + 回读证据）、`AiCraft`（动作前置/回读/失败原因）、`cairn`（回放评分） | 证据分级、分片进度、失败原因固定枚举 | 对照我们的动作契约与任务结果字段，补「证据」与「进度」字段 |
| 离线回归与场景测试 | `AiCraft` 的 `scenarios/brain/*.json`、`cairn` 的 `research/` 回放、`dsh-mc-agent` 的 `tools/check-all.mjs` | 场景 JSON 写法、同一回复在旧/新评分下的回放对比 | 借格式补任务场景回归；不引入其框架 |
| 世界记忆：地点/箱子/见过的方块与变化 | `mindcraft-ce`（`world-memory.md`）、`mcpfabric`（世界地图与探索前沿、目标树）、`astrcraft`（按服务器/维度隔离的地点记忆） | 数据表结构、地标与变化记录、探索前沿 | 对照现有地点登记与仓储台账，按需补「见过的方块/变化」 |
| 记忆注入与整理 | `memory-companion`（三档注入 + 临时资料声明）、`angel-memory`（睡眠整理）、`livingmemory`（图谱/衰减） | 注入块措辞、可回滚审计、整批失败不动、衰减后交模型审 | 只借措辞与规则；记忆链路仍以 AstrBot 与现有记忆插件为准 |
| 自主活动与主动发言的节奏/额度/防刷屏 | `astrcraft`（life 循环/作息/顾问）、`dafeiyu-astrbot`（LifePlanner 打分、CONTACT_V01）、`proactive-chat`（门控管线/免打扰）、`angel-heart`（精力账本/双防抖） | 候选打分与冷却、主动联系与自主活动共享额度、免打扰时段、按精力限流 | 先读设计，用于后续专注模式与主动发言；避免重复造轮子 |
| 人格演化 | `self-learning` | 采集→审查→批准→注入→可回滚 | 只借流程；mono 的人设修改仍由服主决定 |
| 游戏知识问答 | `minecraft-wiki` | 统一查询工具的多模式与术语归一化 | 对应 `features.knowledge` 的按需联网补全，可借模式划分 |
| 下界/末地进度 | `lyra-mc-skills` 的 `endgame.js`（下界门、要塞三角定位、末地门、打龙） | 进度阶梯与实验性流程 | 未来任务模板参考，当前不做 |
| 鞘翅（TODO T9 预研） | `mineflayer-elytrafly`、`mineflayer-mcefly` | 起飞/航向/高度控制 | 预研时参考；许可文件缺失，先确认再引入 |
| 自主活动与管家循环参考实现 | `astrcraft`（同为 AstrBot 插件 + mineflayer 引擎） | 插件侧 life 循环与引擎侧技能的职责划分、JSON-RPC 桥 | 对照我们「Python 控制面 + Node sidecar」的边界找差距 |

## 4. 建议的下一步（按性价比）

1. **先读与对照，不动代码**：`dsh-mc-agent/踩坑档案.md` 逐条对照现有任务挑出适用项；读 `AIRI` 的 `query-dsl.ts`、`js-planner.ts`、`task-state.ts`，`cairn` 的 `plan_guard` 与生存控制器，`mc_aiplayer` 的 Goal/Task 状态机，`AiCraft/docs/CAPABILITIES.md` 与 `scenarios/brain/`。
2. **值得服主拍板的现成件**（先写设计文档，再引入或照搬，补登记与文件头）：
   - `mineflayer-schem` + `prismarine-schematic`：让 `build.design` 支持结构文件与缺料清单。
   - `mineflayer-gui` + `mineflayer-mouse`：村民交易、附魔、铁砧窗口操作。
   - `mineflayer-autototem`、`mineflayer-death-event`：零依赖小件，可照搬源码。
   - `@miner-org/mineflayer-physics-reworked`：搭桥、脚手架、爬行。
3. **兼容性实机验证**：上述插件在 MC 26.3 + `@wp2508/mineflayer` 下逐个隔离服冒烟；先解决 `mineflayer` 包名重复实例问题。
4. **文档维护**：移植发生时按 `THIRD-PARTY.md` 第 3、4 节补文件头与「已纳入文件」，并在对应功能文档写清行为与限制。

## 5. 仅记录、未拉取（许可或形态原因）

| 项目 | 许可 / 状态 | 结论 |
|---|---|---|
| `Whereis-Alice/astrbot_plugin_my_world` | 无 LICENSE 文件（有 NOTICE/THIRD_PARTY_LICENSES） | 最贴「管家 + 自主生活」：住处/作息/精力/心情、每日日程、牵挂事项书签、睡眠整理、主动发言白名单；只读文档思路，不复制代码 |
| `menglimi/astrbot_plugin_private_companion` | 自定义非商业协议 1.0 | 主动联系候选生命周期最完整（触发源→价值评估→免打扰/忙碌闸→人格复核→发送前自检→回执）；不复制 |
| `Deepsleep-one/astrbot-plugin-feiyu-memory` | 无 LICENSE 文件 | 主人身份锚点只由本地 CLI 写入、作用域物理隔离、证据链、版本取代 + 墓碑；只记思路 |
| `advent259141/astrbot_plugin_llmmc` | 无 LICENSE 文件 | MC/QQ 上下文互通 + 工具控 bot；只记思路 |
| `rmalde/minecraft-agent` | 无 LICENSE 文件，616★ | 规划器 + 有界动作控制器（模型只从有限合法动作里选）；只记思路 |
| `JMD-01/mineflayer-printer`、`wzhaoMS/minecraft-builder-skill`、`iLearn-Lab/Awesome-Minecraft-Agent` | 无 LICENSE 文件 | 排除（只看 README） |
| `CraftJarvis/JARVIS-1`、`MCU`、`HCID274/MC_Servant` 等 | 无 LICENSE 文件 | 排除 |
| `simon-lehmann/emil` | LICENSE 明写 proprietary | 排除 |
| `bigph00t/hermescraft` | MIT，但依赖 Hermes 运行时，2026-03 后停更 | 只记思路（每角色独立 SOUL/记忆/会话、公平感知） |
| `jeremy46231/axon` | GPL-3.0，Java，LLM + Baritone + Meteor 客户端模组 | 形态不符，只记思路 |
| `JesseRWeigel/minecraft-agent-swarm`、`NoblerWorks-HQ/minecraft-agentic`、`Pomilon/MC-CIV`、`gigio1023/minecraft-llm-agent-community` | MIT / 无许可，多智能体或演示形态 | 单身体不适用，排除 |
| `gautierdag/plancraft` | MIT，合成 GUI 规划评测，含故意无解子集 | 可选评测参考 |
| `CyniaAI/BuilderGPT` | Apache-2.0，LLM 生成 MC 结构 | 未来蓝图来源参考 |
| `yuniko-software/minecraft-mcp-server`、`G0Osey99/awesome-mineflayer-mcp` | Apache-2.0 / MIT，≤1.21.x | MCP 形态不采用（见 UPSTREAM-RESEARCH）；工具 schema 与错误处理可参考，不能直接用于 26.3 |
| `BAAI-Agents/Cradle`、`CraftJarvis/MineStudio`、`CraftJarvis/OpenHA` | 学术训练/评测框架，部分停更 | 排除 |
| `@nxg-org/mineflayer-static-statemachine` | MIT，依赖 express/socket.io | 只照搬设计 |
| `mineflayer-task-manager`、`mineflayer-scaffold`、`mineflayer-printer` | 停更/无许可/已有任务系统 | 不采用 |
| `mineflayer-pathfinder-antilagback`、`mineflayer-mcefly`、`mineflayer-movement`、`mineflayer-maps`、`mineflayer-boat`、`@miner-org/bloodhound` | MIT，按需再评估 | 暂未克隆，需要时再拉 |
| `mindcraft-ce/mindcraft-unleashed`、`yzi1b/whale-craft`、`SeupLio/ai-npc-agent`、`ReverseZoom2151/craftonomous`、`steve-pixel-cpu/mc-skill-library` 等 | 新建/低星/早期项目 | 只记名字与方向，暂不深入 |

## 6. 参考副本使用

- 全部浅克隆（`git clone --depth 1`）；`airi` 与 `odyssey` 用 sparse checkout 只拉相关目录，其余为完整工作树。目录名即上表「目录」列，`HEAD` 即锁定提交。
- 核对或重拉某个提交：`GIT_SSL_NO_VERIFY=true git -C E:/tmp/ref-repos/<目录> fetch --depth 1 origin <提交>`。本机 Git 的证书吊销检查会拦 GitHub，Git 需 `GIT_SSL_NO_VERIFY=true`，curl 需 `--ssl-no-revoke`。
- 参考副本只读，不进仓库、不提交；真正照搬时按 `THIRD-PARTY.md` 第 3、4 节在文件头保留来源、提交、版权与许可并登记「已纳入文件」。

## 7. 调研方法与局限

- 2026-12-31 通过 GitHub Search API、npm registry 与网页搜索三路并行调研（三个子代理分别覆盖 AstrBot 插件生态、Minecraft LLM 智能体、mineflayer 生态插件），星标与更新时间以当日为准。
- 未逐个读完全部源码；推荐顺序来自初筛，移植前需按需细读并在隔离服实机验证。所有与 MC 26.3 / `@wp2508/mineflayer` 的兼容性结论均未实机验证。
