# 调研：LLM 抽象动作级控制 + mineflayer 生态分工 + MCP/平台适配器取舍

2026-12-20 · 调研稿（未改代码、未装包、未提交）。供服主拍板，不替代 SPEC/ADR。

> 背景：服主提出“退出自研底层，接入 mineflayer 生态，只负责 LLM 与 mineflayer 的对接；LLM 操控到抽象动作级（砍一棵树、去某个地点、拿一个物品），脚本做底层；脚本按需暴露；并判断该做平台适配器还是 MCP；同时保持 QQ/MC 同一人格与意识连续性”。

## 1. 现状纠偏

- **当前不是 MCP**。实际链路：AstrBot 插件 `@filter.llm_tool` 注册 3 个原生工具（`mc_status`、`mc_character`、`mc_command_exec`）→ 插件进程内 `skills.py` → `player_client.py` → 本地 Node sidecar `mcagent-body`（`127.0.0.1:8765`，白名单 HTTP）。MCP 在 ADR 0001 中为暂缓项，没有迁移成本问题，只有“要不要多搭一层”的问题。
- **偏离成立的部分**：不是“用了 mineflayer 还算自研”（ADR 0001 已定死用生态），而是任务框架 T2 在重写 `dig/place/attack/select_tool/collect` 原语实现、T4 手写 `woodcut.gather` 编排（树遍历、搭柱、拆架、捡掉落）、后续 T5/T6/T8 继续在 Node/Python 里复写坐标级流程。这些与 `mineflayer-collectblock` / `mineflayer-tool` / `pathfinder` 及其上层项目重叠。
- **LLM 接口仍停在动作级遥控**：`mc_character(action, args)` 是一个巨型动作枚举（go/turn/swim/shield/interact/follow/... + task_*），工具形态是“动词 + 坐标/参数”，不是“目标 + 语义对象”。对照服主举例的“先回家拿装备→下界→末地小黑塔刷经验→附魔台附魔”，当前模型仍需自己拆步骤并处理坐标细节。

## 2. 生态调研：抽象动作层已有参照

| 项目 | 许可/成熟度 | 与本需求的关系 | 可用/不可用 |
|---|---|---|---|
| `PrismarineJS/mineflayer` + pathfinder / collectblock / tool / pvp / auto-eat / armor-manager / prismarine-viewer | MIT，核心生态 | 底层身体与反射，已定案 | 26.3 官方未发（#4124 推进中）；现用 `@wp2508/mineflayer@4.42.10`；社区另有“PR 精确 commit”或 ViaProxy（26.1 客户端连 26.3 服）两条路 |
| **`hollowc2/Blockhead`**（CobbleBob） | TypeScript / Mineflayer；许可待核对 | **最贴合服主描述**：LLM 只从固定高层工具里选，**不产出代码/命令/坐标**；确定性 skills 干实际工作；scheduler + 任务租约；优先级 安全>主人>后台；SQLite 持久化、任务可续跑；反循环看门狗；安全策略硬规则 | 可参考架构与技能划分；是否可复用代码须先核对 LICENSE；版本面向 1.20 左右，数据表需适配 |
| `1357koushik/AiCraft` | MIT，TypeScript，0★，2026-12-19 更新；面向 1.21.6 | 约 35 个技能（chop_tree/mine/place/collect_drops/craft/use_station/equip/eat/guard/hunt/shelter/build/clear/farm/store）+ 4Hz 反射；`SkillContext` 仅需 `{bot, signal, log}` | 技能层可参考/有选择地引入（锁 commit）；无权限/区域概念，须由外层 scope 包住；4Hz 反射会抢身体，首版只用技能层 |
| `mindcraft-bots/mindcraft` | MIT，6k★ | `skills.js` 抽象（goToPosition/goToPlayer/collectBlock/craftRecipe/smeltItem/putInChest/equip...）+ action commands + task 模板，验证了“技能库”分层 | 自带完整人格，不能当底座；只参考技能清单与实现 |
| `yxengram/minecraft-mcp-server` | Apache-2.0 fork，67 工具 | Autopilot 后台任务（follow/flee/guard/gather/hunt/return-home）+ ~1 秒反射 + 单驱动器仲裁 + 事件流；证明“长任务后台化、LLM 不追每一步”可行 | 仍是把几十个工具直接给 LLM；但设计可参考 |
| `awesome-mineflayer-mcp` | MIT，123 工具 / 26 组 | `MCP_DISABLE_GROUPS` 等工具分组开关，是“按需暴露”的工程范例 | 工具描述约 11k token，不适合直接全量暴露 |
| 学术：Voyager 技能库；Google Gemini “写 JS 程序驱动 mineflayer”通关 | MIT / 实验 | 说明 code-as-action 路线可行 | 与本项目“mono 不写代码、固定受控技能”不符，不采用 |

**关键结论**：生态里**没有**现成库提供“砍一棵树 / 去家 / 拿物品 / 刷经验 / 附魔”这种玩家语义技能 + 权限边界。生态最上层只到 `collectblock/craft/place/use-station` 这类“原子组合”。
因此要自研的不是“动作”，而是三件生态不提供的东西：
1. **薄技能层**：声明式技能（语义参数、前置条件、失败枚举、脚本实现），脚本内部尽量全调生态包；
2. **调度与身体仲裁**：单身体租约、优先级抢占、取消、写后核对、反射（饥饿/苦力怕/坠落/岩浆）优先；
3. **权限/范围/审批/隐私/预算**（已有，保留）。

## 3. 建议的目标分层

```
意识层  mono 人格（AstrBot/Python）：QQ 与 MC 同一个“脑子”
        只看到少量元工具 + 按场景注入的技能目录；输出“计划/目标”，不碰坐标
   │  原生 llm_tool（同进程，带身份/审批/预算上下文）
技能/任务层（可放 Python 或 Node，建议留在 Node 任务内核 + Python 根状态机）
        计划执行、技能注册表、单身体租约、优先级抢占、取消、回执
   │
执行层  mineflayer 生态（pathfinder / collectblock / tool / pvp / auto-eat / armor-manager）
        + 薄封装的 scope 校验、写后核对、look_at
```

抽象动作第一版候选（语义化、不带逐块坐标）：
`go_to(place|named|coords)`、`come(player)`、`follow(player)`、`get_item(item,count)`、`bring(item,to)`、`craft(item,count)`、`use_station(station,action)`、`chop_tree(tree?)`/`gather(kind,count)`、`stash(item)`、`rest/sleep`、`observe/look_around`、`say(text)`、`stop`；战斗/避险作为反射 + 可选技能 `defend`。
每个技能回执：结果 + 可读摘要 + 失败枚举（缺工具/缺材料/无路径/超范围/被抢占/背包满/需要求助），让 LLM 决定下一步或开口要，而不是重试坐标。

按需暴露建议：
- 常驻 3–5 个元工具：`actions_list(类别)`（或直接注入 system prompt 的可用技能摘要）、`do(action, params)`、`task_status`、`task_cancel`、`observe`；其余动作只在被选中后展开参数说明。
- 利用已有 `on_llm_request` 裁剪 `func_tool`，按场景（是否有在线角色、是否管理员、是否在战斗/建造/农业场景）增删工具组，避免一次性暴露全部。

## 4. 该做平台适配器还是 MCP？

两者不是同一维度：
- **平台适配器**（`@register_platform_adapter`）管“消息进出”：把 MC 聊天变成 AstrBot 的一个消息平台会话。适合纯对话。项目当前用 `custom_filter` + Fabric 事件把 MC 聊天接入同一人格，已能工作，且避免了再注册一个 `minecraft` 平台/`/mc` 命令归属冲突（ARCHITECTURE 明确要求只保留一个 minecraft 平台）。**不建议改。**
- **MCP** 管“把工具以协议提供给 Agent”。它是给跨客户端复用/独立进程/动态工具发现用的。本项目只有 AstrBot 一个消费者，而且原生 `llm_tool` 在同进程里能直接拿 `event`、发令身份、审批、隐私过滤、预算、任务状态机上下文；改 MCP 反而要另起鉴权与上下文传递，ADR 0001 也已指出社区 MCP 没有 `submit_task/cancel_task` 语义。

**结论**：
1. 不做平台适配器；
2. 不把现有插件迁成 MCP；继续保持“插件原生高层工具 + 本地执行后端”；
3. 若以后想让 Node 身体与控制面解耦更标准，或要让别的 Agent 前端接入，再做一层**薄 MCP 封装在自己任务引擎外面**（只暴露元工具），这是可后置的内部边界，不是当前方向问题；
4. 绝不要把社区 mineflayer MCP（123 工具 / 67 工具）直接挂给 mono。

## 5. 人格统一与意识连续性（现状 + 补强方向）

已有：同一 mono 人格跨 QQ/MC、生活状态/情绪/计划共享、按受众的隐私过滤、自主每日 Token 预算与作息、玩家/任务/资源驱动的自主目标。

“连续性”不靠模型常驻，而靠持久化 + 唤醒时恢复：
- 持久化自我状态：当前目标、计划栈、未完成承诺、最近经历、情绪/精力、地标与家/小黑塔等具名地点；
- 每次被 QQ/MC/事件唤醒时注入“自传式摘要 + 当前状态 + 未完成事项”，而非全量历史；
- 低预算心跳只在“有事件/计划到点/状态变化”时触发（已有 autonomy/budget 骨架）；
- MC 经历（到达、获得物品、死亡、被抢占、帮助了谁）写入同一记忆，但私人内容仍先过滤；身份以绑定表关联 QQ↔MC。
- 可借鉴 Blockhead 的持久任务/恢复/看门狗与 MineAstr 的目标-任务结构（仅架构参考，不复制 AGPL 代码）。

## 6. 建议的收敛路线（待服主拍板）

1. **技能底座三选一**：
   - A（推荐）：自研薄技能层 + 直接依赖生态原语（pathfinder/collectblock/tool/pvp/auto-eat/armor-manager），技能清单参考 Blockhead/AiCraft/Mindcraft；不整块并入任何 Agent 项目。
   - B：锁 commit 引入 AiCraft 技能层替换 `woodcut` 等编排（注意 0★、1.21.6 数据风险、需外层 scope）。
   - C：评估 ViaProxy 过渡，让 bot 以 26.1 官方 mineflayer 连 26.3 服，消除 fork 风险（多一个本地代理组件）。
2. **收缩自研**：T2 的 `dig/place/attack/select_tool/collect` 改为生态包的薄包装（保留 scope 校验/写后核对/取消）；T4 `woodcut.gather` 优先用 `collectblock` 或技能库重写；T5/T6/T8 不再复写坐标级流程。
3. **接口升级**：把 `mc_character` 从“动作枚举”改成“元工具 + 技能目录”，先做 5 个核心语义动作（go_to / get_item / craft / use_station / chop_tree）的真实对话评测，再扩。
4. **文档纪律**：拍板后再更新 ADR/TASK-FRAMEWORK/UPSTREAM-RESEARCH/dev-log，并只按 AGENT 授权范围改代码。

## 7. 三方案对比与最终建议（2026-12-20 追加）

| 维度 | A. 原生 tool（`@filter.llm_tool`） | B. MCP server | C. 平台适配器（`@register_platform_adapter`） |
|---|---|---|---|
| 解决的问题 | 把受控能力提供给 LLM 调用 | 跨进程/跨客户端供给工具 | 把 MC 聊天作为消息平台接入 |
| 身份/审批/隐私上下文 | 同进程直接拿 `event`/actor/预算/任务状态 | 需经参数传递，模型可见可伪造；或另做鉴权 | 有事件但会另起一套消息管线 |
| 按需暴露 | `on_llm_request` 可按会话/角色/场景裁剪 `func_tool`（已有） | 多为全局/按服务器开关，按场景动态裁剪弱 | 不适用 |
| 工具发现与复用 | 与 AstrBot 版本耦合，代码在本仓库 | 标准协议，可复用社区 server/客户端 | 可复用社区 MC 适配器（但版本/功能不合） |
| 进程隔离 | 插件内，sidecar 已独立进程 | 多一层协议进程边界 | 同插件 |
| 本项目匹配度 | 高：单一消费者 AstrBot、强身份/审批/隐私 | 低：无第二消费者，且社区 MCP 无任务语义 | 低：已有事件+过滤器接入，避免第二个 minecraft 平台 |
| 主要风险 | 接口设计不当会工具膨胀 | 绕过 tasks.py/审批；工具过多耗 token | 与现有聊天桥/`/mc` 命令归属冲突 |

**最终建议：A 为唯一对外控制面，内部保持“Python 原生工具 → 任务/技能引擎 → Node mineflayer sidecar（白名单 HTTP）”三层，不做平台适配器、不迁 MCP。**
- B 仅在出现第二个 Agent 消费者或需要标准化对外时，在本项目任务引擎外做薄 MCP 封装（只暴露元工具）；不改变内部结构。
- C 只用于纯聊天接入场景；MC 会话继续走现有事件 + 过滤器。
- 配合 AstrBot Skills（SKILL.md 按需读取）或 `on_llm_request` 注入技能目录，实现“工具少而常驻、技能说明按需展开”。
- 需要尽早做的迁移不是 A→B/C，而是把 `mc_character` 巨型动作枚举迁成“元工具 + 抽象动作技能目录”，并把重复的底层编排换回 mineflayer 生态。

## 8. 自底向上架构草稿（2026-12-20 讨论）

LLM 可调用的是“人类想事情的底层步骤”：去某地、打开某物、合成某物、拿/放物品、按尺寸搭平台、按尺寸清地面；不是“砍树/刷经验/附魔”这类目标，也不是“按什么键、每块放哪”的微操。目标类由计划/模板组合，不直接作为基础工具。

| 层 | 内容 | 复用（MIT 为主） | 我们只写 |
|---|---|---|---|
| L0 身体 | 连接、物理、区块、背包、实体 | `@wp2508/mineflayer`（或 ViaProxy+官方）；prismarine-* | 进程/重连/单角色保护（已有） |
| L1 原语 | 走到坐标、挖/放方块、看某处、用工具、吃、穿甲、攻击、开容器/站点、合成、拾取 | pathfinder、tool、collectblock、pvp、auto-eat、armor-manager、mineflayer 内置 API | 薄包装：scope 校验、超时/取消、写后核对、失败枚举、look_at |
| L2 基本动作（LLM 可见） | `go_to(地点|坐标)`、`dig_block`、`place_block`、`open(箱子/工作台/熔炉/附魔台/… )`、`take/put`、`craft(item,count)`、`equip/eat`、`observe`、`build_platform(位置,尺寸)`、`clear_area(区域,深度)` | 由 L1 组合；蓝图/搭结构优先 `mineflayer-builder` + `prismarine-schematic`（待核对版本许可） | 调度与参数语义；尺寸+锚点，不接受逐块坐标清单 |
| L3 任务/模板 | 砍一棵树、回家拿装备、去小黑塔、附魔台附魔、刷经验 | 参考 MIT 技能库：Mindcraft `skills.js`、AiCraft skills、Blockhead（许可待核对） | 任务模板/计划执行（无 LLM 循环）；单身体租约/抢占已有 |
| L4 意识 | mono 人格、记忆、计划、预算、自主 | AstrBot + 现有插件模块 | 已有，保持 |

许可口径：MIT 可直接用/改/再分发（保留版权与许可声明）；Apache-2.0 可用（保留 NOTICE、声明改动）；**AGPL-3.0 不可直接复制**（MineAstr/Xc-Star 只参考行为与架构，不做逐行改写），除非整个作品按 AGPL-3.0 发布并履行网络使用开源义务。无许可证仓库不复制。

自底向上里程碑：
1. **M1 原语导入**：锁定/引入 pathfinder、tool、collectblock、pvp、auto-eat、armor-manager（+look_at），替换自研 dig/place/attack/select_tool/collect；补 `result_reason`；隔离服逐项冒烟。
2. **M2 基本动作**：在 Node 里把 L1 组合成 L2（go_to/open/take/put/craft/equip/eat/dig_block/place_block/observe 先行；build_platform、clear_area 后置）。
3. **M3 暴露**：原生 tool 元工具 + 按场景技能目录，替换 `mc_character` 枚举；先做 goto/open/craft 真实对话评测。
4. **M4 任务模板**：砍树/拿装备/附魔等用模板或 LLM 现场组合 L2，生态有 MIT 实现就移植，不重写。

### 8.1 补充：AGPL 与 L2 现成仓库核查（2026-12-20）

- AGPL：可以选择把本项目整体以 AGPL-3.0 发布，从而允许合规复用 AGPL 代码（保留声明、标注改动、向网络交互用户提供对应源码）。MineAstr 的真实阻碍是 NeoForge 1.21.1 与自身运行时，不只是许可；若不愿整体开源，则继续不复制、只参考。
- `hollowc2/Blockhead`：**已核实 MIT**（LICENSE, Copyright 2026 Corey），依赖正是 pathfinder 2.4.5 / tool 1.2.0 / collectblock 1.6.0 / pvp 1.3.2 / auto-eat 5.0.3 / armor-manager 2.0.1 / prismarine-viewer 1.33.0（mineflayer 4.39.0）。`src/skills`（gathering/food/crafting/smelting/storage/building/combat/delivery/death recovery）、`src/terrain`（clear_area/flatten_area/excavate_volume/dig_mineshaft）、`src/building`（声明式设计→编译）、`src/minecraft`（移动/背包/容器/世界薄包装）、`src/policy` 是 L2/L3 最完整的 MIT 参照。
- `mewamew/mc_claw`：**MIT**，1.20 时代；bot-service + 20+ action handlers（基础+craft/smelt/findAndCollect/useChest/fight/build）+ 反射层 + 配方依赖树（数据来自 Odyssey，MIT）。形态最接近我们 sidecar，可移植 handlers/primitives/recipes。
- Mindcraft（MIT）`skills.js`：最“纯动作库”的 MIT 实现，但带 Mindcraft 工具函数耦合；AiCraft（MIT，0★，1.21.6）、lyra-mc-skills（MIT，缺战斗/搭柱）次之。
- 结论：L2 不必从零写。优先拆 Blockhead 的 skills/terrain/building/minecraft 薄包装（保留 MIT 声明、锁 commit、适配我们的 scope/kernel 与 26.3），mc_claw 补 handler 形态与配方树，Mindcraft 作纯函数参考。

### 8.2 许可决定（2026-12-20 服主确认）

服主确认至少一百年内不闭源、不商用，公开也不一定，**接受项目整体 AGPL-3.0**；许可不再是复用 AGPL 代码的阻碍。AstrBot 本身为 AGPL-3.0，本插件采用 AGPL-3.0 也更一致。执行口径：
- 根仓与子仓补 LICENSE（AGPL-3.0）、SPDX 头、THIRD-PARTY 清单（保留 MIT/Apache 声明，标注对 AGPL 代码的修改）。
- 私有自用、不对外分发时不触发公开义务；但若合友经 QQ/MC 远程使用，按 AGPL §13 应在被请求时能提供对应源码（私有仓库授权即可）。
- 优先复用顺序：同能力下 MIT/Apache 优先（声明简单）；MIT 不够或 MineAstr 等 AGPL 实现明显更完整时可直接复制/改写并保留声明与改动说明。
- 可吃的 AGPL 目标：MineAstr 插件 Python 侧（`knowledge.py` 配方/注册表/来源分级/RAG 同步、agent 任务协议与工具语义、companion 会话）、Xc-Star wiki 查询；其 NeoForge Mod 与模组内嵌 Node agent 因平台版本不适用，只取其协议/技能语义。
- L2 的 mineflayer 动作实现仍以 MIT 的 Blockhead / mc_claw / Mindcraft 为主（它们的依赖栈与 L1 一致）；MineAstr 提供技能词汇与任务协议参照。
