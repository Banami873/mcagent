# MC Bot 上游调研与"少自研"架构建议

2026-12-19 · 调研记录（定案见 [ADR 0001](adr/0001-embodiment-mineflayer.md)）· 面向服主与 Harness 中的 DS

> 2026-12-19 方案敲定：执行层采用 mineflayer 生态、控制面保留自研、新增根仓库 `mcagent-body/` sidecar、MCP 暂缓、MCC 冻结为降级通道。正文保留为调研与取舍依据；与 ADR 0001 不一致处（如第 5 节 `player_client.py` 改为 MCP 代理）以 ADR 为准。

> 本文不改变 SPEC 的验收标准，也不改变 AGENT.md 的授权边界。它回答一个问题：**现有自研里，哪些可以直接换成上游成熟项目？换成谁？换的代价是什么？**

---

## 1. 结论（TL;DR）

1. **角色执行层应从 MCC 换成 mineflayer 生态**。MCC 桥接 1.0.4 已证明缺三件事：停止寻路、装备/整理背包、真实截图，而这三件在 mineflayer 插件里都是现成的（`mineflayer-pathfinder` 有 `pathfinder.stop()`，`mineflayer-armor-manager`、`prismarine-viewer` 首人称渲染）。
2. **MCP 层不要自己写**。上游已有 4 个可用 MCP server，其中 `yuniko-software/minecraft-mcp-server`（Apache-2.0，855★）被 mineflayer 官方 README 列为推荐第三方；`G0Osey99/awesome-mineflayer-mcp`（MIT，123 工具）自带只读模式、命令白名单、主机白名单、工具分组开关，正好对得上我们的权限模型。
3. **唯一硬阻塞是版本**：mineflayer 官方只到 26.1（protocol 775），本服是 26.3（protocol 777）。26.3 起服务端强制"每客户端 tick 一个位置包 + `client_tick_end`"，mineflayer 不发这个包，进服约 1.5 秒必被踢（issue #4189）。已有社区 fork 与实测记录证明补齐后可用，补丁量在几十行量级，**不需要重写协议栈**。
4. **管理与审批通道保留 Fabric 模组，不要试图用 MCP 替代**。MCP bot 只能操作它自己那个角色，无法拦截真人直输的管理命令，也无法提供"申请—审批—执行"的持久状态。这部分自研是必要的，不是浪费。
5. **"LLM + 脚本混合"已有现成参照**：`yxengram/minecraft-mcp-server` 的 Autopilot（后台任务：follow/flee/guard/gather/hunt/return-home/lead + 1 秒内危险反应的 instinct）和 MineAstr 的"高层目标 / 原子动作"分离，正是我们要的分工。MineAstr 是 AGPL-3.0，**只参考架构，不复制代码**。

---

## 2. 上游候选评估

| 项目 | 定位 | 许可 | MC 版本 | 维护度 | 可复用什么 | 不能直接用 |
|---|---|---|---|---|---|---|
| `PrismarineJS/mineflayer` | 协议级 bot 框架（Node） | MIT | 1.8–26.1（777 需补丁） | 核心项目，持续更新 | 移动/挖掘/放置/合成/容器/交易/事件/背包全套 API | 26.3 需 tick_end 补丁 |
| `mineflayer-pathfinder` | A* 寻路 | MIT | 随 mineflayer | 活跃 | `goto`、`follow`、`stop()`（解决 G08 叫停） | — |
| `mineflayer-collectblock` / `-pvp` / `-tool` / `-auto-eat` / `ArmorManager` | 采集、战斗、自动选工具、自动进食、自动穿甲 | MIT | 随 mineflayer | 活跃 | L1 的生存与采集几乎全部 | — |
| `prismarine-viewer` | 无头首人称渲染 | MIT | 随 mineflayer | 活跃 | 真实截图（G03/U06 视觉） | 需 node-canvas-webgl / 浏览器渲染环境 |
| `yuniko-software/minecraft-mcp-server` | MCP server，23 工具 | Apache-2.0 | ≤26.1 | 855★，官方 README 推荐 | MCP 骨架、stdio 传输、工具 schema | 工具偏基础，无后台任务 |
| `yxengram/minecraft-mcp-server`（fork） | 67 工具 + Autopilot + instinct | Apache-2.0 | 26.1.2 实测 | fork，个人维护 | **后台任务 + 危险反应 + 单驱动器仲裁 + 聊天分流**，最贴合混合驱动 | fork 维护度；26.3 未验证 |
| `G0Osey99/awesome-mineflayer-mcp` | 123 工具 / 26 组，npm 发布 | MIT | ≤1.21.x | 单人，活跃（12★） | **只读模式、命令白/黑名单、主机白名单、分组禁用、截图与 waypoint** | 工具过多（约 11k token 描述），需裁剪 |
| `Hgit-1/mineastr-plugin` + MineAstr Mod | AstrBot 插件 + NeoForge Mod + 服务端托管 Mineflayer Agent | **AGPL-3.0** | 1.21.1 NeoForge | 活跃，v0.12 | **架构**：高层目标 vs 原子动作、任务轮询、知识快照/RAG、截图审批、WorldMind 技能 DSL | 代码不可复制（AGPL 未获许可决定）；NeoForge 1.21.1 与本服 26.3 Fabric 不兼容 |
| `mindcraft-bots/mindcraft` | mineflayer + LLM agent | MIT | ≤1.21.11 | 活跃 | 任务系统、profile 结构、多模型接入 | 自带完整人格，会和 mono 抢身份；不能当底座 |
| `MineDojo/Voyager` | LLM + 技能库（学术） | MIT | 1.19 时代 | 停更 | 技能库"写成代码、检索复用"的思路 | 协议过旧 |
| MCC + `mcc-remote-bridge`（当前） | C# 控制台客户端 | MIT/GPL 视组件 | **26.3 可用** | 一般 | 现成的 26.3 连接 | 无停止寻路、无截图、无装备接口 |

**证据来源**：mineflayer README（"Supports Minecraft 1.8 to 26.1"，第三方插件表）、`PrismarineJS/minecraft-data` 的 `protocolVersions.json`（26.3 = protocol 777，已收录）、mineflayer issue #4189（26.3 踢人原因与修复方案）、`@wp2508/mineflayer` npm 页面（声称支持 26.1/26.2/26.3）。

---

## 3. 硬阻塞：26.3 协议

### 3.1 现象

26.3 起，服务端 `handleMovePlayer` 在每个 tick 只接受**一个**位置包，且只由 `serverbound client_tick_end` 重置计数。mineflayer 从不发 `client_tick_end`，所以第二个位置包到达即踢：`multiplayer.disconnect.invalid_player_movement`（约进服 1.5 秒）。

### 3.2 已有人验证过的补丁面（不是重写）

| 层 | 需要什么 | 量级 |
|---|---|---|
| `mineflayer` | 每个物理 tick 在移动包之后发 `tick_end`；且必须在**写入 socket 时**配对，不能在 write wrapper 里配（有缓冲节流时会错位） | 十几行 |
| `minecraft-data` | 26.3 数据（PR #1300/#1301），已合入 master 的 26.4 版本线 | 依赖升级 |
| `node-minecraft-protocol` | 26.3 协议支持（PR #1532/#1538） | 依赖升级 |
| `prismarine-physics` | `features.json` 各版本表补 `"26.3"`，否则 `Physics()` 抛 "No liquid gravity settings" | 每表一行 |
| `prismarine-chunk` | `src/index.js` 增加 `26.3: require('./pc/1.18/chunk')` | 一行 |

已有人用这套组合在 vanilla 26.3 与 NeoForge 26.3 模组服上连续跑数小时（登录、配置、区块解码、行走、挖掘、拾取）。另有 `@wp2508/mineflayer` 直接发布支持 777 的 fork（周下载 1.1k，单人维护，2026-11 更新）。

### 3.3 三条路，成本与风险

| 选项 | 做法 | 成本 | 风险 |
|---|---|---|---|
| A（推荐） | 用 `@wp2508/mineflayer` 或自打 5 处小补丁，先跑通 26.3 冒烟 | 低 | 上游 26.2/26.3 正式支持落地后即可删补丁 |
| B | 等官方支持 26.2+（PR 在推进） | 零代码 | 时间不可控，阻塞 L1 |
| C | 测试/正式服降到 26.1 | 零代码 | 要动服务器版本，玩家客户端也要回退 |
| D | 继续 MCC 补桥接 | 高（C# 自研，且缺停止/截图/装备接口） | 与"少自研"目标相反 |

**A 的验收方式**：先用隔离服跑 `connect → spawn → 移动 10 秒 → 停止 → 挖掘 → 拾取 → 截图`，连续 3 次不掉线；再决定是否保留 fork 依赖。若 30 分钟内拿不到稳定连接，退回 D 并记录。

---

## 4. 推荐架构：三层 + 两条保留通道

```
            ┌─────────────────────────────────────────────┐
  LLM 层    │  mono 人格（AstrBot）                        │
            │  只看见少数高层工具：observe / task / cancel  │
            │  / say / query；按需调用，受每日预算限制       │
            └───────────────┬─────────────────────────────┘
                            │ MCP (stdio)
            ┌───────────────▼─────────────────────────────┐
  MCP 层    │  mineflayer MCP server（上游裁剪）            │
            │  原子工具按组开关：movement/mining/inventory  │
            │  read-only、allow-list、host allow-list      │
            └───────────────┬─────────────────────────────┘
                            │ 进程内
            ┌───────────────▼─────────────────────────────┐
  脚本层    │  mineflayer + pathfinder/collectblock/pvp    │
            │  Autopilot 后台任务、instinct 危险反应、       │
            │  作息循环、采集/补种/回仓宏；不消耗 token      │
            └─────────────────────────────────────────────┘

  保留通道（与上面并行，互不替代）
  ┌──────────────────────────────────────────────────────┐
  │ AstrBot 插件 ⇄ Fabric 模组（WebSocket）                │
  │ 查服、在线名单、绑定、审批、真人命令拦截、QQ 转发       │
  └──────────────────────────────────────────────────────┘
```

### 4.1 为什么原子工具不能直接全给 LLM

SPEC 要求：任务状态机唯一、叫停优先、写操作先记意图、拒绝第二个改变世界的任务。如果 123 个原子工具直接进人格，LLM 会绕过状态机，且工具描述就吃掉上万 token。做法：

- MCP server 用分组开关（`MCP_DISABLE_GROUPS` 之类）**只对 AstrBot 暴露**：`observe`、`submit_task`、`cancel_task`、`say`、`status`、`screenshot`。
- 原子工具（move/mine/place/equip/craft…）留给脚本层内部调用，不经 LLM。
- `submit_task` 背后就是现有 `tasks.py`：先查权限与预算，再由脚本层展开为原子动作序列，最后回报一次。

### 4.2 脚本层承担的重复性工作

| 工作 | 谁做 | LLM 参与 |
|---|---|---|
| 跟随、避险、吃饭、穿甲、选工具 | `pathfinder` / `pvp` / `auto-eat` / `ArmorManager` / `tool` | 0 |
| 危险反应（苦力怕贴脸、掉岩浆） | instinct 式规则 + 本地小模型 | 0（仅在需要判断时 1 次） |
| 采集 N 个方块、补种、回仓 | `collectblock` + 宏脚本 | 0 |
| 到某地、做某任务 | 任务状态机展开 | 理解 1 次 + 汇报 1 次 |
| 聊天、解释、规划 | mono 人格 | 正常 |

这与既定"自主预算 + 低频按需思考"一致：日常循环不花 token，只有理解与汇报花。

---

## 5. 自研模块处置表

| 现有模块 | 处置 | 说明 |
|---|---|---|
| `player_client.py`（MCC HTTP 白名单） | **替换后端，不删**（2026-12-19 按 ADR 0001 修订：原写“删除/替换为 MCP 工具代理”） | 仍是唯一受限适配器，保留“只允许回环 + 白名单路由”的校验思路；后端从 MCC 换成 `mcagent-body/` 的 HTTP 白名单 sidecar（mineflayer），MCP 暂缓，不作阶段 2/阶段 6 依赖 |
| `tasks.py` | **保留** | 任务状态机背后仍是唯一任务状态机；新增"展开为脚本宏" |
| `skills.py`（未建） | **简化** | 技能 = MCP 工具组合 + 少量本地宏，不再逐个手写动作 |
| `queries.py` | **部分替换** | 状态/背包/附近实体改由 MCP observe 返回；在线名单与审批仍走 Fabric |
| `knowledge.py` | **保留** | 本服快照与来源分级是本地知识，MCP 的 `list-recipes/craft-item` 只做精确查询补充 |
| `recipes.py` | **不建** | 直接用 mineflayer 的 `bot.recipesFor` / MCP `get-recipes` |
| `approval*` / `channels` / `pipeline` / `rules` / `identity` / `privacy` / `budget` / `bridge` / `ingress` / `state` | **全部保留** | 这些是"权限与记忆"，上游不提供，也不该由 LLM 决定 |
| `conversation.py` / `hooks.py` / `context.py` | 保留 | 与上游陪伴/LivingMemory 对接 |
| Fabric `CommandRunner` / `CommandGuard` / `PlayerCommandGate` / `EventHooks` / `McQueryService` | **保留** | 真人命令拦截与审批只有模组能做 |
| Fabric `RegistrySnapshot` / `ScopedObservation` | **可后置** | 先由 MCP 的 read/observe 满足；正式服再决定是否补 |

**净效果**：动作执行与感知从"自研 C# 桥接 + 手写 HTTP 客户端"变成"上游 mineflayer + 上游 MCP + 几十行胶水"，权限与记忆继续自研。

---

## 6. 落地顺序（建议）

1. **冒烟**（1 天）：隔离服 26.3 + mineflayer 26.3 补丁，跑通连接/移动/停止/挖掘/拾取/截图，记录是否掉线。
2. **MCP 接线**（1 天）：把一个上游 MCP server 注册进 AstrBot，用测试人格只开 `observe`，确认工具可见、可调用、可拒绝。
3. **任务桥**（2 天）：`tasks.py` 增加 MCP 执行器；先做"去某地"一条，对比 G12 的 5 轮标准。
4. **脚本层**（2 天）：接入 pathfinder stop、auto-eat、armor-manager，验证叫停 1 秒内生效。
5. **权限回归**：确认 LLM 拿不到原子写工具、拿不到 `/command`、拿不到 `/host`。
6. **文档回填**：ARCHITECTURE.md 第 2/3 节、SPEC 4.1 的上游版本与许可表同步更新。

## 7. 待服主确认

- 是否接受 `@wp2508/mineflayer` 或等价小补丁作为 26.3 过渡依赖（会随上游更新移除）。
- MCP 暴露给人格的工具集是否就按"5 个高层工具"收口。
- MCC 是否保留为降级通道（26.3 异常时临时切换），还是彻底移除。
