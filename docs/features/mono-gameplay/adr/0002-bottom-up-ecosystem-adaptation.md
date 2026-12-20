# ADR 0002：自底向上重建执行层——mineflayer 原语 → 可拆借的 L2 动作库 → 抽象动作接口

2026-12-20 · 状态：已定案（服主确认架构与许可；**实施未开始**）· 修订 [ADR 0001](0001-embodiment-mineflayer.md) 部分条款

> 本文只决定工程选型、复用边界与分阶段路线，不改变 SPEC 的验收标准与次数；涉及验收文档的文字改动由服主确认后同步（见第 10 节）。许可与署名清单见仓库根 [`THIRD-PARTY.md`](../../../../THIRD-PARTY.md)。

## 1. 背景与结论

1. ADR 0001 定下“身体用 mineflayer、规则与记忆自研”后，T2 仍自写了 `dig/place/attack/select_tool/collect` 原语实现，T4 手写 `woodcut.gather` 的树遍历/搭柱/拆架/捡掉落，后续 T5/T6/T8 计划继续复写坐标级流程。这些在生态里已有更成熟的实现，违背“少自研”。
2. LLM 当前只看见一个巨型动作枚举 `mc_character(action, args)`，仍是“动词 + 坐标”遥控；而服主要求 LLM 停留在**人类思考的底层步骤**（去某位置、挖/放某方块、打开某物、拿/放、合成某物、按尺寸搭平台/清地面），更抽象的目标（砍树、回家拿装备、刷经验、附魔）由上层计划/模板组合，不直接作为基础工具。
3. 目标改为**自底向上**：先把最底层原语换成生态包，再逐层把现成 MIT 动作库“拆”进 L2/L3，每一层都只写胶水与权限外壳。
4. 服主确认至少一百年内不闭源、不商用、公开亦不强制，项目整体接受 **AGPL-3.0**，许可不再是复用 AGPL 代码的障碍（AstrBot 宿主本身即 AGPL-3.0）。

**决定（TL;DR）**

- 对外仍为 **AstrBot 原生 tool**，不做平台适配器、不迁 MCP（维护 ADR 0001 §2.4）。
- 执行层自底向上分 L0–L4；**LLM 可直接调用的是 L2 基本动作**，不是 L1 按键级、也不是 L3 玩家目标级。
- L1 直接用 npm 生态包（不复制源码）；L2/L3 拆借 **Blockhead（MIT，主）**、**mc_claw（MIT，补配方树与 handler 形态）**、**Mindcraft（MIT，纯函数参考）**；知识/任务语义可复用 **MineAstr（AGPL-3.0）** 的 Python 侧。
- 所有复制/改写文件保留原声明并加文件头（模板见 `THIRD-PARTY.md` §4）。

## 2. 许可决定

| 项 | 决定 |
|---|---|
| 本项目许可 | 根仓、`astrbot-plugin/`、`fabric-mod/` 统一 AGPL-3.0，已放 `LICENSE` |
| 复制策略 | MIT/Apache：保留版权与许可声明、标注改动；AGPL：仅复制进整体 AGPL 的仓库，标注来源、提交与改动 |
| 义务 | 私有自用不触发公开义务；向朋友提供远程交互时，被请求时提供对应源码（私有仓库授权即可） |
| 署名 | 复制文件顶部按 `THIRD-PARTY.md` §4 写 SPDX、来源仓库、commit、原版权、改动说明；纯参考项目只在 `THIRD-PARTY.md` 致谢 |
| 偏好 | 同能力下仍优先 MIT/Apache（声明简单）；MIT 缺或 AGPL 明显更完整时直接复制 |
| 不复制 | 无 LICENSE 的仓库（如 `mineflayer-crafting-util` 等，以实际 LICENSE 为准）；未核许可的第三方数据 |

## 3. 底盘与版本策略

- 默认继续 `@wp2508/mineflayer@4.42.10`（已通过登录/发言/移动/重连冒烟；MIT）。
- **不做 ViaProxy 兼容验证**（服主决定 2026-12-20）：直接在 fork 上跑；出问题再单独议（再评估 ViaProxy 或切换栈）。
- 上游 mineflayer 原生支持 26.3 后切回官方包并删除过渡依赖。
- L1 生态包版本：以 Blockhead `package.json` 为参考基线（pathfinder 2.4.5、tool 1.2.0、collectblock 1.6.0、pvp 1.3.2、auto-eat 5.0.3、armor-manager 2.0.1、prismarine-viewer 1.33.0、minecraft-data 3.90.0），安装时以 `npm view` 复核并锁入 `package-lock.json`，写入 `mcagent-body/THIRD-PARTY.md` 与根 `THIRD-PARTY.md`。

## 4. 分层与 LLM 可调用边界

| 层 | 内容 | LLM 可见 | 说明 |
|---|---|---|---|
| L0 身体 | 连接、物理、区块、实体、收发消息 | 否 | `@wp2508/mineflayer`（fork，直连）；现有 sidecar 生命周期/单角色保护保留 |
| L1 原语 | 寻路到坐标、挖/放方块、`look_at`、选工具、吃、穿甲、攻击、开窗口、合成、熔炼、拾取 | 否 | npm 生态包 + 薄包装（scope 校验、超时/取消、写后核对、失败枚举） |
| L2 基本动作 | `go_to`、`dig_block`、`place_block`、`open`、`take`、`put`、`craft`、`equip`、`eat`、`observe`、`sleep`、`build_platform`、`clear_area` | **是**（经元工具转发） | 人类想事情的底层步骤；批量动作只收锚点+尺寸/区域，不收逐块坐标清单 |
| L3 任务/模板 | 砍一棵树、回家拿装备、去小黑塔、附魔、刷经验 | 否（基础工具面不暴露；将来可作“模板名”可选调用） | 由 L2 组合或脚本模板执行，循环内不调模型 |
| L4 意识 | mono 人格、记忆、计划、预算、自主 | — | 现有 AstrBot 插件与 Python 模块，保持 |

- 反射（自动进食/穿甲/危险反应）属于 L0/L1 后台，不占 LLM 决策；抢占与单身体租约仍由现有任务内核负责。
- **不把逐块坐标清单交给 LLM**：`dig_block`/`place_block` 单点可带坐标；`build_platform`/`clear_area` 只收锚点与尺寸/范围。

## 5. 精确拆解清单

### 5.1 L1：npm 直接依赖（不复制源码）

| 包 | 供什么 | 替换/承接的现有自研 |
|---|---|---|
| `mineflayer-pathfinder` | A* 到坐标/跟随/停止、搭柱与搭桥 Movements | move/follow 内部实现 |
| `mineflayer-tool` | 自动选最佳工具/附魔/空手兜底 | `select_tool` |
| `mineflayer-collectblock` | 找到→接近→挖掘→拾取 | `collect`、`woodcut.gather` 底部 |
| `mineflayer-pvp` | 攻击/自卫 | `attack` |
| `mineflayer-auto-eat` | 自动进食 | `eat` 的反射部分 |
| `mineflayer-armor-manager` | 自动穿甲/升级 | `equip` 的护甲部分 |
| `prismarine-viewer` | 画面/截图（验收另认定） | 视觉项 |
| mineflayer 内置 | `lookAt`、`blockAt`、`findBlocks`、`openContainer`/`openFurnace`/`openEnchantmentTable`、`craft`/`recipesFor`、`attack`/`useOn`、`placeBlock`、`dig` | 其余原语底座 |

自研保留：scope/保护方块/区域校验、写后核对、取消与 `AbortSignal`、失败原因枚举、`look_at` 原语、`/tasks/status` 的 `result_reason`、任务内核（注册表/租约/优先级/事件）。

### 5.2 Blockhead — MIT（主拆解对象）

- 源：`https://github.com/hollowc2/Blockhead`，commit `6b5cb37e396e14aa85cf92f7f3da2e34bb11f664`（2026-12-15），Copyright (c) 2026 Corey，MIT。
- 语言：TypeScript ESM（Node ≥20.3）；移植方式：**拆出后改写为 CommonJS/JS 放进 `mcagent-body/src/`**，保留文件头署名，不引入其 tsx 构建链。

| 源路径 | 拆什么 | 归属层/阶段 | 适配点 |
|---|---|---|---|
| `src/minecraft/primitives.ts` | 基础动作原语（挖/放/靠近/交互等） | L1/M1 | 底层改调生态包，保留签名语义 |
| `src/minecraft/movement.ts` | 移动、寻路、搭柱/脱困 | L1/M1 | 接 pathfinder；取消走 `AbortSignal` |
| `src/minecraft/world.ts` | 方块查询/修改、写后核对 | L1/M1 | 接我们的 scope 与审计 |
| `src/minecraft/inventory.ts` | 背包、装备、丢弃、计数 | L1/M1 | 接 `equip/eat/take/put` |
| `src/minecraft/containers.ts` | 箱子/容器存取与核对 | L2/M2 | 对应 `open/take/put` |
| `src/minecraft/crafting.ts` | 合成、工作台、配方 | L2/M2 | 配合 mc_claw 配方树算缺料 |
| `src/minecraft/smelting.ts` | 熔炉加料/燃料/取成品 | L2/M2 | 对应 `open` + 站点操作 |
| `src/minecraft/entities.ts` | 实体/附近生物/交互 | L1/M2 | 对应 `observe`/战斗 |
| `src/minecraft/station-reach.ts` | 站点可达性判定 | L2/M2 | 服务 `open`/`use_station` |
| `src/minecraft/natural-blocks.ts` | 自然方块分类 | L2/M2 | 服务 `clear_area`/`gather` |
| `src/minecraft/danger-zones.ts`、`protection.ts` | 危险区域、保护方块 | L1/M1 | 并入我们的 scope/保护规则，不另立规则 |
| `src/minecraft/events.ts` | 事件封装 | L1/M1 | 并入现有事件流 |
| `src/terrain/schema.ts`、`geometry.ts`、`classification.ts`、`mutation.ts`、`verification.ts`（及对应 `*.test.ts`） | 区域框选、几何、分类、逐块变更、写后核对 | L2/M3 | `build_platform`/`clear_area` 的核心；上限/流体/危险阻塞沿用 |
| `src/building/schema.ts`、`validation.ts`、`compiler.ts`、`templates.ts`、`saved-plan.ts`、`village.ts` | 声明式建造 → 编译 → 可续跑计划 | L2/M3 | `build_platform` 与后续 `build_design`；坐标表只在校验后内部使用 |
| `src/skills/reasons.ts` | 失败原因枚举 | L1/M1 | 直接统一为 `result_reason` |
| `src/skills/utility.ts`、`base.ts` | 通用工具、家/基地判定 | L2/M2 | 语义参照 |
| `src/skills/skill-library.ts` | 技能注册/目录形态 | L3/M4 | 只取目录形态，不取其调度器 |
| `src/skills/terrain-project.ts` | 地形工程技能（清理/平整/挖掘） | L2/M3 | 接 `terrain/*` |
| `src/skills/collect-resource.ts`、`ensure-item.ts`、`field-craft.ts`、`sleep.ts`、`gather-food.ts`、`farm.ts` | 采集/备料/野外合成/睡觉/食物/农作 | L3/M4 | 按需移植，不全部启用 |
| `src/skills/light-home.ts`、`night-shelter.ts`、`organize-storage.ts`、`delivery.ts`、`armor.ts`、`defense.ts`、`death-recovery.ts`、`branch-mine.ts`、`develop-land.ts`、`ensure-torches.ts`、`expedition.ts`、`tidy-home.ts`、`bootstrap-survival.ts` | 过夜/仓储/递送/战斗/死亡找回/支洞挖矿/远征等 | L3/M4 | 仅优先移植与 mono 生活相关的少数 |
| `src/policy/{safety,action-boundary,combat,destructive-authorization,item-policy,protection}.ts` | 安全判定/动作边界/破坏授权 | 参考 | 只对照，判定权仍在我们的 scope/审批/审计；不整块引入 |

**不纳入**：`src/agent/`（其调度器/任务租约/看门狗）、`src/llm/`、`src/memory/`、`src/tools/`、`src/dashboard/`、`src/status/`、`src/tui/`、`src/observer/`、`src/scorecard/`、`src/triage/`、`src/trace/`、`src/index.ts`、`src/minecraft/bot.ts`（连接管理以现有 `session.js` 为准）、`mode.ts`（创造模式）、`docs/`、`eval/`、`scripts/`、配置文件。

### 5.3 MC Claw — MIT（补配方树与 handler 形态）

- 源：`https://github.com/mewamew/mc_claw`，commit `341183035aa6f1b8ce9654f87d98d102a9ce19ed`（2026-04-08），Copyright (c) 2026 MC Claw Contributors，MIT。
- 语言：CommonJS（直接可移植，但面向 1.20，API 需按 26.3 与我们的生态包改写）。

| 源路径 | 拆什么 | 阶段 | 适配点 |
|---|---|---|---|
| `bot-service/data/recipes/{func,map_name,pre_collect,pre_item,pre_smelt,pre_tool}.json` | 788 物品获取方式与依赖树（数据源 Odyssey，MIT） | M2 | 版本核对：26.3 新物品（杨木、混凝土台阶等）缺失需以本服快照/知识补；复制时保留 Odyssey 声明 |
| `bot-service/services/recipeService.js` | 配方正反查/递归依赖 | M2 | 可被 MineAstr `knowledge.py` 的配方匹配替代或合并，二选一避免双份 |
| `bot-service/handlers/craft_improved.js` | 合成（含缺料检查、工作台放置） | L2/M2 | 改调 `mineflayer-tool` + 生态原语 |
| `bot-service/handlers/smelt.js` | 熔炼（找炉/燃料/取成品） | L2/M2 | 改调 Blockhead `smelting.ts` 或直接内置 |
| `bot-service/handlers/useChest.js` | 箱子存取/查看 | L2/M2 | 与 Blockhead `containers.ts` 二选一 |
| `bot-service/handlers/findAndCollect_improved.js` | 寻找→选工具→挖→捡 | L1/M1 | 改用 `mineflayer-collectblock` 为底层 |
| `bot-service/handlers/eat.js`、`fight.js` | 进食、战斗 | L1/M1 | 改用 `auto-eat`/`pvp` |
| `bot-service/handlers/build.js` | 按蓝图建造 | L2/M3 | 参照；主实现仍用 Blockhead `building/*` |
| `bot-service/data/blueprints/*.json` | 蓝图样例 | 可选 | 仅作模板样例 |
| `bot-service/primitives/{navigation,placement,tools}.js` | 原语参考 | 参考 | 已被 npm 包替代，不复制 |

**不纳入**：`bot-service/index.js`（HTTP/反射/事件循环）、`experienceManager.js`、`memoryManager.js`、`models/`、`repositories/`、`logger.js`、`runtime/`、`services/actionExecutor.js`、`actionRegistry.js`、`dashboard/`、`SKILL.md`（自带人格型指令）、`README.md` 中的决策框架。

### 5.4 Mindcraft — MIT（纯函数参考）

- 源：`https://github.com/mindcraft-bots/mindcraft`，Copyright (c) 2024 Kolby Nottingham，MIT；提交在移植时锁定。
- 参考：`src/agent/library/skills.js`（goToPosition、goToPlayer、goToNearestBlock、collectBlock、craftRecipe、smeltItem、equip、consume、putInChest、takeFromChest、autoLight 等）、`src/agent/commands/actions.js`。
- 仅在 Blockhead/mc_claw 缺失某函数时移植个别函数并加文件头；不引入其 agent、prompts、history、人格。

### 5.5 MineAstr — AGPL-3.0（Python 侧可复制）

- 源：`https://github.com/Hgit-1/mineastr-plugin`，commit `b0336d4e2fbaf22b4c241e31a068135369200610`（2026-12-13，v0.12.1），Copyright (C) 2026 Hgit-1 及贡献者，AGPL-3.0 or later。

| 源路径 | 拆什么 | 阶段 | 适配点 |
|---|---|---|---|
| `knowledge.py` | KnowledgeCoordinator：配方正反查、快照、来源分级（authoritative>verified>reference>unverified）、RAG 同步 | 并行（知识线，M3 前后） | 快照格式改接本 Fabric `registry.*`；不重建共享库 |
| `world_knowledge.py` | 世界/注册表知识整理 | 并行（知识线） | 同上 |
| `companion.py` | 高层目标 + 单步原子动作分离、不可逆动作限流与确认 | L4/M4 | 接现有 autonomy/budget/审批；不复制其会话存储路径 |
| `task_graph.py`、`task_runner.py`、`survival_planner.py`、`survival_tables.py`、`survival_limits.py`、`skills/minecraft-survival/` | 任务图、生存技能/配方表、上限 | L3/M4 | 仅移植与 mono 生活相关部分；动作名对齐 L2 |
| `worldmind.py` | 仅参考 `SAFE_ACTIONS` 动作词汇 | 参考 | **不引入**技能 DSL、示范编译与代码生成 |

**不纳入**：`minecraft_adapter.py`（平台适配器，避免第二套 minecraft 平台）、`main.py`、`views/`、`ml/`、`remote_survival.py`（仅参考）、NeoForge Mod（Java）与模组内嵌 Node agent（版本不适用）、`tasks.py`/`tests/` 整包（按需取用例思路）。

### 5.6 仅参考、不复制

- `Xc-Star/astrbot_plugin_mc_admin`（标注 AGPL-3.0，复制前复核）：wiki 查询/缓存/清洗思路。
- `Railgun19457/astrbot_plugin_minecraft_adapter`（MIT）：平台适配器参考，不采用。
- `yxengram/minecraft-mcp-server`（Apache-2.0）：Autopilot/instinct/单身体仲裁思路；不整块并入。
- `1357koushik/AiCraft`（MIT，0★）：技能清单参考，不引入依赖。

## 6. 代码落位

```
mcagent-body/src/
  session.js, server.js            # 不变：连接/生命周期/白名单 HTTP
  tasks/                           # 不变：内核（注册表/租约/优先级/取消/事件）
  capabilities/scope.js            # 不变：区域/保护/允许清单（权威）
  primitives/                      # 新增：L1 薄包装（替代原 capabilities 中的自研实现）
    movement.js tool.js collect.js combat.js eat.js armor.js look.js container.js craft.js smelt.js
  skills/                          # 新增：L2 基本动作实现（拆自 Blockhead/mc_claw）
    l2/ go-to.js open.js take.js put.js craft.js equip.js eat.js dig-block.js place-block.js observe.js
    terrain/ building/             # M3：框选清理、按尺寸/设计建造
    reasons.js                     # 统一失败原因枚举
  tasks/builtins/                  # L3 模板（woodcut 改用 collectblock；后续按需加）
astrbot-plugin/mcagent/
  skills.py, tasks.py              # L2 目录与元工具转发；不再新增动作枚举
  main.py                          # mc_actions / mc_do / mc_task / mc_observe；mc_character 过渡后退役
```

- 每个从上游拆出的文件加 SPDX 头与来源/改动注释；实际纳入后同步更新 `THIRD-PARTY.md` 的“已纳入文件”。
- `mcagent-body/THIRD-PARTY.md` 更新为直接依赖 + 已复制代码两节。

## 7. L2 契约 v1 与暴露方式

**L2 动作（语义参数）**

| 动作 | 语义参数 | 备注 |
|---|---|---|
| `go_to` | `place`（具名地点）或 `xyz`、`range` | 具名地点来自登记 places；坐标用于无名地点 |
| `dig_block` | `xyz` 或 `block`+`count`（附近） | 单点/少量；批量用 `clear_area` |
| `place_block` | `xyz`、`block`（从背包取） | 单点 |
| `open` | 目标：`container`/`station`（工作台/熔炉/附魔台/箱子）或 `entity` | 返回窗口摘要 |
| `take` / `put` | `item`、`count` | 作用于已打开/定位的容器/站点 |
| `craft` | `item`、`count`、可选 `station` | 缺料返回 `missing_materials`，可附带依赖树摘要 |
| `equip` / `eat` / `sleep` | `item` / 可选 `item` / 无 | 生存类 |
| `observe` | `radius`（可选） | 状态、背包、附近方块/实体、事件摘要 |
| `build_platform` | `anchor`、`width`、`depth`、`height?`、`material?` | 只给尺寸+锚点 |
| `clear_area` | 两个角点或 `anchor`+`size`、`depth?`、`filter?` | 区域框选，内部算逐块 |
| `stop` | 无 | 急停，直达取消 |

统一回执：`{ok, status, summary, reason, at, data?}`；`reason` 取自统一枚举（如 `no_path`、`no_tool`、`missing_materials`、`out_of_scope`、`protected_block`、`inventory_full`、`interrupted`、`target_not_found`、`timeout`），供 LLM 决定继续、求助或换计划。

**LLM 暴露（AstrBot 原生 tool）**

- 常驻元工具：`mc_status`（保留）、`mc_actions(category?)`（列出当前场景可用动作与语义参数）、`mc_do(action, params)`（统一入口，参数校验后转发任务/技能引擎）、`mc_task(action, task_id?)`（状态/取消）、`mc_observe(radius?)`；管理员另有 `mc_command_exec`。
- 技能说明按需展开：使用 AstrBot Skills（`SKILL.md`）或 `on_llm_request` 按“是否有在线角色/管理员/场景”注入目录摘要；不把全部 schema 常驻。
- `mc_character` 在 `mc_do`/`mc_task` 覆盖 T3/T4 现有能力后退役；过渡期两者并存但同一后端。

## 8. 里程碑与回退

| 阶段 | 内容 | 出口条件（gate） |
|---|---|---|
| **M1 原语导入** | 锁定并安装 5.1 的 npm 包；拆 Blockhead `src/minecraft/*` 薄包装与 `reasons.ts`；替换自研 `dig/place/attack/select_tool/collect`；补 `look_at` 与 `/tasks/status` 的 `result_reason`（不做 ViaProxy 验证） | 单测全绿；隔离服逐项冒烟：走到坐标、挖/放、攻击、吃、穿甲、拾取、取消后 1 秒静默、连续行走不掉线；未过项默认关闭 |
| **M2 L2 核心动作** | 拆 mc_claw 配方树/handlers 与 Blockhead `containers/crafting/smelting/station-reach/utility`；落地 `go_to/open/take/put/craft/equip/eat/dig_block/place_block/observe` | 单测 + 隔离服闭环：开箱存取、合成木板→工作台→木镐、熔炼、缺料返回；不调用模型 |
| **M3 L2 扩展与暴露** | 拆 Blockhead `terrain/*`、`building/*` 与 `terrain-project.ts`；落地 `build_platform`/`clear_area`；插件侧元工具替换 `mc_character`；知识线并行接 MineAstr `knowledge.py` | 隔离服：3×3 平台、2×2×2 清理、保护方块阻断、取消可恢复；真实对话评测 `go_to/open/craft`；工具列表 token 对比 |
| **M4 任务模板** | 按需移植 Blockhead 的 `collect-resource/ensure-item/field-craft/sleep/gather-food/farm` 等 Skill 与 MineAstr `companion.py` 会话思路；`woodcut.gather` 改用 `collectblock` 后回归 T4 | 隔离服 T4 闭环证据；`woodcut.gather` 达到砍整棵并捡完；调用次数/预算记录 |

- 每阶段独立提交（根仓与插件仓各自提交，沿用 post-commit 部署），未过 gate 不并入下一阶段。
- 回退：新原语默认关闭（`MCAGENT_CAPABILITIES` 显式启用）；每阶段可按 git revert 单独回退；旧 `mc_character` 在 M3 gate 前保留。
- 依赖许可/版本变更同步写入 `mcagent-body/THIRD-PARTY.md`、根 `THIRD-PARTY.md` 与 `dev-log.md`。

## 9. 风险与待验证

| 风险 | 应对 |
|---|---|
| 26.3 与生态包兼容性 | 直接在 `@wp2508/mineflayer` fork 上逐包冒烟验证；不过的项关闭并记录；出现无法绕过的问题再另议替换底盘 |
| Blockhead 代码为 TS ESM 且依赖其自身上下文 | 拆文件改写为 CommonJS，只移植函数与数据结构，不搬其调度器/类型体系 |
| mc_claw 面向 1.20、Blockhead 4.39 时代的数据差异（1.21.6/26.3 新方块与配方） | 配方/方块以本服 `minecraft-data` 与知识快照为准；配方树缺项回退到正查/求助 |
| 拆借代码含其自身安全假设 | 我们的 scope/审批/审计/取消为唯一权威；其 policy 仅对照 |
| 许可与署名遗漏 | 文件头模板 + `THIRD-PARTY.md` 清单 + 每次提交检查；AGPL 衍生文件随仓库 AGPL |
| 范围膨胀 | L3 模板不进入基础工具面；每阶段只移植 gate 所需文件 |

## 10. 需同步的文档（服主已确认方向，文字修订随后）

- `ADR 0001`：§2.1 依赖表补充 L2/L3 拆解来源；§2.6 “不并入 Mindcraft” 细化为“只拆 `skills.js` 函数、不并入人格”；§2.4 MCP 暂缓不变。
- `TASK-FRAMEWORK.md`：T2/T4/T5/T6/T8 的“自研实现”改为“生态包 + 拆借 L2/L3”；“不新增 MCP 控制面”不变。
- `SPEC.md` §4.1 上游版本与许可表：加入 AGPL-3.0 项目许可、Blockhead/mc_claw/Mindcraft/MineAstr 条目；验收标准与次数不变。
- `AGENT.md`：授权范围与“AGPL 只参考”口径更新为“项目整体 AGPL-3.0，可按清单复制并保留声明”。
- `UPSTREAM-RESEARCH.md` 顶部标注以 ADR 0001/0002 为准；`TODO.md` 与 `dev-log.md` 按里程碑更新。
