# 架构审查报告（2026-12-26，只读审计快照）

> 状态注记（2026-12-26 晚）：本报告为审计当时的历史快照（其中提到的未提交 pvp 改动后来已备份到 `git stash` 并移出工作区）。A/B/C/D/E/F 中列出的多数问题已在随后重构中修复或写入文档（写入口准入、完成判定确认、状态残留清理、`{ok, reason, state}` 形状统一、隐式依赖显式化、F 表文档同步），实施结果以 `dev-log.md` 与代码为准；行号与旧结论保留原文以便追溯。

范围：根仓 `E:/mcagent`（HEAD `2be9997`，工作区另有未提交的 `src/pvp.js` 及 `combat/self_defense/session/capabilities` 改动，未触碰）、插件仓 `astrbot-plugin`（HEAD `d92936c`）、`fabric-mod`（HEAD `b5d488e`）。
判据：本次任务的五条架构目标。所有结论以代码实际行为为准；行号对应当前工作区文件。

---

## A. 能力契约清单

`LLM 直达` = 模型能否经 `mc_do`（L2）或 `mc_character`（L1 路由）直接触发该能力。`[隐式]` = 依赖 bot 全局状态/前序动作而非显式参数。

### A1 原子能力（`mcagent-body/src/capabilities/index.js`）

| 能力 | 显式输入参数 | 前置条件 | 完成判定 | 副作用（bot 状态） | 可中断点 | LLM 直达 |
|---|---|---|---|---|---|---|
| move | x,y,z, range?, sneak?, avoid_water?, timeout_ms? | 已连接、未死亡、目标在 scope.regions 内、无在途 motion（busy） | 状态验证：`session.move` 返回 `result==='arrived'` 且真实距离 ≤ range（含最多 3 次收紧） | `session.motion`、pathfinder 目标、control 状态、movements.liquidCost/allowSprinting | abort→`session.stop()`；goal_reached/path_update/卡住/超时/死亡/断线 | 是（`go_to`、`mc_character.go`） |
| follow | player, range?, timeout_ms? | 玩家在线且有 entity、无在途 motion | **动作发起即成功**：立即返回 `{following:true}`，到达/离开只靠 `last_follow`/`motion` 轮询 | `session.motion(type=follow)`、`_follow` 定时器、pathfinder GoalFollow | abort 不停止跟随（未挂 stopOnAbort） | 是（`mc_character.follow`） |
| flee | timeout_ms? | 无（内部 `findBlocks` 6 格内找 HAZARD_BLOCKS）[隐式：威胁来源=附近危险方块，不含敌对实体] | 状态验证：委托 `move` 的结果；无威胁时 `ok:true, fled:false` | 同 move | 同 move | 是（`mc_character.flee`） |
| swim | x,y,z, range?, timeout_ms? | 未死亡、目标在 scope 内、无在途 motion | 状态验证：距离 ≤ range 或水平对齐（`session.swim` 100ms 轮询） | `session.motion(type=swim)`、forward/jump/sprint/sneak 控制位、朝向 | abort→`session.stop()`；超时/死亡/断线 | 是（`mc_character.swim`） |
| walk_through_door | x,y,z, to_x,to_y,to_z, timeout_ms? | 方块为门/活板门/栅栏门、起点距门 ≤4.5、终点在 scope 内、无在途 motion | 状态验证：沿门方向位移 `along ≥ 1.1` → `passed` | motion、控制位、门方块状态（激活） | abort→stop；3 次未开门→`door_not_open`；超时 | 是（commission / `mc_character` 间接） |
| turn | x,y,z | 未死亡、bot.lookAt 可用 | **动作发起即成功**：`lookAt` 完成即返回 yaw/pitch，不核对是否朝向目标 | 朝向 yaw/pitch | 无 abort 监听 | 是（`mc_character.turn`） |
| shield | hold_ms?, offhand? | 未死亡、主手/副手为盾、`activateItem` 可用 | 弱状态：返回 `blocking=everBlocking` 但 `ok` 恒 true（未格挡也算成功） | 使用物品状态（按下/松开）、`_shield` 句柄 | `session.stop()` 释放；定时器结束释放 | 是（`mc_character.shield`） |
| interact | x,y,z | 方块存在、名称匹配门/按钮/拉杆白名单、脚距 ≤5、scope 可写 | **弱验证**：只检查交互后 `blockAt` 仍可读即 `verified:true`，未核对门开/按钮状态（index.js:371-376） | 方块状态（激活） | abort 无 stop 清理 | 是（`mc_character.interact`） |
| inventory | 无 | 已连接 | 只读 | 无 | — | 是（`mc_character.inventory`） |
| sort | 无 | 已连接 | **动作发起即成功**：只按本地记账返回 merges/clicks，不回读窗口核对（session.js:559-611） | 背包槽位（clickWindow 序列）、cursor | 无 abort 监听 | 是（`mc_character.sort_inventory`） |
| equip | item, destination? | 背包有该物品 | 状态验证：同步窗口后核对目标槽位名称，否则 `wrong_item` | 装备槽/主手、窗口 | 无 abort 监听 | 是（`mc_character.equip`、L2 `equip`/`place_block`） |
| toss | item, count | scope.allowDiscard、背包有该物品、count ≤ 持有数 | 状态验证：丢弃前后背包数量差 == count | 背包、掉落物实体 | 无 abort 监听 | 是（`mc_character.toss`） |
| eat | item? [隐式：不传 item 时自选背包第一种食物] | 食物存在、非创造时饱食度未满 | 状态验证：食物数量减少 1（走 `session.eat` 回退路径时无核对） | 主手、饱食度、食物数量 | abort→`autoEat.cancelEat()` | 是（`mc_character.eat`、L2 `eat`） |
| scan | min,max, blocks?\|pattern?, count? | 扫描盒完全落在某个授权 region 内、半径 ≤64 | 只读（`complete` 标记是否截断） | 无 | abort 检查 | 否（仅任务） |
| dig | x,y,z | 方块存在非空气、scope 可写、未受保护、脚距或眼距 ≤4.5、`bot.dig` 可用 | 状态验证：挖后 `blockAt` 名称变化，否则 `verification_failed` | 世界方块、手持耐久、掉落物 | abort→`bot.stopDigging()` | **是（L2 `dig_block`）** |
| place | x,y,z, against?, item?, allow_fluid? [隐式：item 缺省取主手 `bot.heldItem`] | 目标可替换、依托面实心、眼距 ≤5.3、主手物品匹配 item、scope 可写 | 状态验证：目标格变为该物品（重力方块向下找落点、海绵→湿海绵），否则 `verification_failed` | 世界方块、主手数量、掉落物 | abort→`pathfinder.stop()` | **是（L2 `place_block`）** |
| collect | x,y,z, radius?, count?, timeout_ms? | 拾取中心在 scope 内、已连接 | **弱验证**：返回 `verified:true` 恒成立，`collected` 可为空数组（index.js:976） | 位置（走近实体）、拾取掉落物 | abort→cancelTask/stop；超时 | 否（仅任务） |
| attack | entity_id, timeout_ms?, use_pvp?, pvp_engine? | 实体存在、非玩家、属 HOSTILE_MOBS、距 ≤ scope.attackRange、`pvp_engine=advanced` 与 `use_pvp=false` 互斥 | 状态验证：`killed===true`（实体死亡/消失），超时未死→`target_alive` | 主手挥击/走位、实体血量、可能的击杀 | abort→pvp.stop/swordpvp.stop/停挥击；checkRange 越界中止 | 否（自保反射、任务） |
| select_tool | x,y,z, require_harvest? | 方块存在、未加载拒绝 | **弱验证**：`no_tool` 也返回 `ok:true, tool:null`；仅回退路径核对主手 | 主手物品 | 无 abort 监听 | 否（任务） |
| look_at | x,y,z, force? | 已连接 | **动作发起即成功** | 朝向 | abort 检查 | 否 |
| inspect | min,max | 盒完全落在授权 region 内、格数 ≤65536 | 只读（`complete`=无 unobserved） | 无 | abort 检查 | 否（任务） |
| craft | item, count?, station?, station_radius? | item 合法、count 1–64；station 给定时须为工作台且 scope 可写；否则**隐式**在 4 格内找附近工作台 | 状态验证：产物数量核对（craftItem 窗口核对 + `craft.item` 任务前后背包差） | 背包材料/产物、工作台窗口、光标 | abort 检查；窗口 finally 清理 | **是（L2 `craft`、任务 `craft.item`）** |
| smelt | x,y,z, item, count?, fuel?, timeout_ms? | 方块为熔炉类、眼距 ≤4.5、scope 可写；背包有料与燃料（fuel 缺省**隐式**按偏好选） | 状态验证：产出数量累计到 n，否则 `timeout` | 熔炉窗口、背包、经验（游戏侧） | abort 检查；finally 关窗 | 否（无 L2 动作、无任务） |

### A2 L2 动作（`mcagent-body/src/skills/l2/index.js`，全部 LLM 直达）

| 动作 | 显式输入 | 前置条件 | 完成判定 | 副作用 | 可中断点 |
|---|---|---|---|---|---|
| go_to | x,y,z 或 place；range? | 插件侧解析 place、校验区域/距离；`move` 全部前置 | 状态验证（move 结果 `arrived`，否则抛错） | 同 move | abort→stop |
| dig_block | x,y,z | 插件侧要求坐标落在某登记 region；`dig` 前置 | 同 dig | 同 dig | 同 dig |
| place_block | x,y,z, item, against? | region、equip 成功、place 前置 | 同 place | 先 `equip` 改主手，再放 | 同 place |
| open | x,y,z | 距 ≤ reach+1.5、scope 可写、方块可开 | **动作发起即成功**（开窗即返回） | `state.window` 闭包状态、`bot.currentWindow` | 无 abort 检查 |
| take | item, count? | **隐式**依赖 `bot.currentWindow \|\| state.window`（前序 open，或任何他人打开的窗口） | 数量核对（primitives/container） | 窗口/背包 | 无 abort 检查 |
| put | item, count? | 同上 | 数量核对 | 窗口/背包 | 无 abort 检查 |
| craft | item, count?, station?, station_radius? | 同 craft | 同 craft | 同 craft | abort 检查 |
| equip | item?, destination? | 空 item + 护甲位走 `equipArmor` 一键穿甲（隐式选最佳护甲） | 槽位核对（经 `equip`） | 装备槽 | 无 |
| eat | item? | 同 eat | 同 eat | 同 eat | 同 eat |
| close | 无 | **隐式**取 `bot.currentWindow \|\| state.window` | 关闭成功即成功 | 关窗、清 `state.window` | 无 |
| observe | radius?, block? | radius 0–32、block 合法 | 只读（直接读 `session.bot`，绕过 observer） | 无 | 无 |

### A3 内置任务（`mcagent-body/src/tasks/builtins/`）

| 任务 | 显式输入 | 前置条件 | 完成判定 | 副作用 | 可中断点 |
|---|---|---|---|---|---|
| move.to | place | place 在 scope.places | 状态验证：`finishMove` 观察实际坐标 ≤ range+1 | 同 move | 内核 signal → 原语 abort |
| inventory.unload | 无 | 背包满；`scope.allowDiscard` 且 `discardItems` 非空（**没有存储点/归仓参数**） | 状态验证：观察 used slots < 36 | 丢弃背包物品 | 原语级 |
| woodcut.gather | region, species?, count? | region 在 scope；能力集含 move/scan/dig/select_tool/collect/inventory/toss | 状态验证：目标树 component 清空且 cut ≥ target（但 `collect` 返回值不核对） | 世界方块、背包、丢弃 | 内核 signal + loop 守卫 |
| terrain.flatten | region, height?, fill?, option?, dry_run? | region 在 scope、尺寸 ≤32、能力集、不缺氧/背包未满、世界可观察 | 状态验证：`verifyFlattenArea` 逐列复核（verify 阶段） | 世界方块、背包、围堤、掉落物 | 内核 signal + loop 守卫 + pause/resume 重观察 |
| build.structure | region, shape, width, height, length, material?, anchor? | region 足够大、地面平整（观察）、蓝图校验/编译、材料齐 | 状态验证：循环重新 inspect，全部 op 方块名匹配才 succeeded | 世界方块、主手、背包 | 同上 |
| craft.item | item, count?, region? | region 可选（给定时 scan 工作台并靠近）；材料或可补料 | 状态验证：前后背包数量差 ≥ produced | 背包、工作台窗口 | 同上 |

---

## B. 分层违规定位（按五条目标）

### 目标 1：意识连续性（无 bot 侧第二 LLM/记忆/人设）
- **未发现违规**。`mcagent-body` 无任何模型调用、无记忆/人设存储；MC 事件与聊天经插件 `main.py` `_on_mc_event` / `CharacterWakeFilter` 进入 AstrBot 会话；`conversation.py` 明确不做第二人设、不存全量转写（仅去重环）。
- 唯一独立模型调用：`astrbot-plugin/mcagent/small_ai.py`（`main.py:777-783`），仅用于 T1 受限命令审查、只能降权、不涉人设/记忆/聊天内容 → 记录为**合规但需在文档标注**。

### 目标 2：脚本驱动而非 LLM 现编（违规集中区）
- `astrbot-plugin/main.py:1707-1761`（`mc_actions`/`mc_do`）：把 L2 底层坐标动作目录直接暴露给模型；`skills.py:1674-1832`（`l2_actions_text` / `_prepare_l2_call`）让模型逐个 `dig_block/place_block/open/take/put/craft/equip/eat/close/go_to` → **LLM 直接调用底层原语完成本应脚本化的任务**。
- `astrbot-plugin/main.py:1444-1705`（`mc_character`）：`go/turn/swim/shield/equip/toss/eat/interact/follow/flee` 直达 L1 会话方法（`player_client.py:233-359` → `server.js:88-145`），绕过任务内核与租约。
- `mcagent-body/src/capabilities/index.js:579-704`（place）、`537-577`（dig）：能力层设计为「单次坐标原语」，被 L2 逐格喂给模型；模型需要自己循环、自己重试。
- `mcagent-body/src/skills/l2/index.js:25-37`（ACTION_CATALOG）：11 个动作里 8 个是写/改世界动作（dig_block/place_block/open/take/put/craft/equip/close）。
- `astrbot-plugin/main.py:1460` 工具说明本身鼓励模型用 `task_submit`，但同一工具仍保留逐动作路径，模型实际优先用更短的 L2 单步。

### 目标 3：LLM 真实操控而非只当指挥官（现状：能操控，但操控路径不受仲裁）
- `mcagent-body/src/server.js:148-178`（`POST /l2/run`）：L2 动作直接用独立 AbortController 调 `l2.run`，**不经过 `kernel` 租约**；任务运行中模型仍可并发 `dig/place/craft/equip/take/put`。
- `mcagent-body/src/server.js:88-145`（`/move /swim /shield /turn /interact /follow /flee`）：直接调 `session.*`，只有 `session.motion` 这一个粗锁；`dig/place/craft/take/put/equip` 完全不检查 motion 或内核 `active`。→ 模型「即时介入」可行，但会与在途任务打架且无暂停/恢复语义（`kernel.pause/resume` 只被自保反射调用，`self_defense.js:604-615`）。
- 正向：模型确实能下高层任务（`mc_do(action=woodcut.gather, ...)`）也能即时指挥（`mc_character.go/flee`），无「只能下高层目标」的死板分层；问题是缺仲裁而不是缺入口。

### 目标 4：防 LLM 出错与延迟（契约缺口）
- **隐式依赖**：
  - `skills/l2/index.js:81,165-177,224-238`：`state.window` 闭包 + `bot.currentWindow`，`take/put/close` 依赖前序 `open`；窗口被外部关闭/角色死亡后残留。
  - `skills/l2/index.js:259`（observe）与 `observe.js`：直接读 `session.bot`，绕过 `createObserver`。
  - `capabilities/index.js:428-434`（eat 不传 item 自选）、`640-645`（place 缺省用主手）、`823-856`（smelt 缺省自选燃料）、`primitives/craft.js:67-77,272`（craft 缺省 4 格内找工作台）。
  - `self_defense.js:418-426`（`dispatchEscape` 直接 `session.move/swim`，不经能力层/内核租约）；`self_defense.js:447-455`（直接 `session.equip`）。
- **无前置检查/弱完成判定**：
  - `capabilities/index.js:371-376`（interact 只核对方块可读，不核对开关状态）。
  - `capabilities/index.js:976`（collect 恒 `verified:true`，空手也成功）。
  - `capabilities/index.js:291-301`（follow 发起即成功，无到达核对）；`343-349`（turn）、`436-444`（look_at）发起即成功。
  - `capabilities/index.js:859-876`（select_tool `no_tool` 也 `ok:true`）。
  - `session.js:559-611`（sortInventory 不回读核对）。
  - `session.js:716-769`（shield 不核对是否真的进入格挡）。
- **超时/中断清理缺口**：
  - `session.js:863-867`：`this.motion = motion` 之后 `bot.on` 缺失时直接 `reject`，未清 `this.motion`（D 类残留）。
  - `capabilities/index.js:291-301`（follow）无 `stopOnAbort`，abort 后跟随继续。
  - `self_defense.js:669-672`（stop 只清 timer，不 abort 在途 `attacking`，不清 `paused`）。
  - `l2/index.js:181-199`（craft 直接调 `craftItem` 而非 `act('craft')`，绕过能力层 scope/审计）；`l2/index.js:201-213`（equip 护甲直接 `equipArmor`，绕过 `act('equip')`）。
  - `l2/index.js:140-158`（open 直接 `openBlockWindow`，绕过能力层统一错误码）。

### 目标 5：脚本审批流
- **不存在「LLM 自行生成并注册脚本」的代码路径**（`server.js:72-222` 路由表无注册/定义入口；`tasks/registry.js` 只由 `registerBuiltinTasks` 静态注册；`tasks.py`/`approval_flow.py` 只服务服务器命令审批）→ 该条无违规，属于「收口已天然完成」。
- **缺口在另一侧**：没有任何「管理员编写/审批新脚本」的入口（见 E）；模型遇重复任务只能回到 L2 逐动作现编。

---

## C. 失败归因（dev-log 2026-12-22～12-26 实机记录 + 代码审计）

| 类别 | 次数 | 代表案例（dev-log 章节） |
|---|---|---|
| A 前置条件未检查 | 11 | S9 落水（`scafoldingBlocks` 拼写 + collectblock 换 movements）；沼泽 `water_above_plane`；挖开邻水方块水流入坑；站水里 `no_path`；`live-dike-15-1 no_path`（落点 y 写死）；`live-dike-9-1` 海草当普通格；`live-trees-15-1 no_progress`（触及不足）；`live-trees-15-2 move_timeout`（站位不合法）；`resume-ok-4/5` 2 格高平台 `move_timeout`（×2）；自保 T5 溺水（26.3 无 `oxygenLevel` 未探测） |
| B 执行中无重试/恢复 | 7 | S6/S7 海绵掉落未捡（×2）；S9 挖石柱 `no_path`（无备选站位）；沼泽远距离涉水固定 15s 超时；`live-trees-15-3 repeated_failure`（无 detail、无定位）；`resume-ok-3` fallback 落点悬空仍硬走 8s 超时；T6 `landing:fallback` |
| C 完成判定错误 | 5 | S5 重力方块下沉延迟即判失败；S9 `verification_failed`（放 dirt 核成 cobblestone，未彻底归因）；`live-n5-1` 填了又挖、报价漏算缺料 14；S6/S7 `collect` 空手仍 `verified:true`（×2，代码审计确认） |
| D 中断后状态残留 | 实机 4 + 代码 4 | 实机：`resume-smoke-1/2`、`resume-ok-2` 恢复后 `unsafe_geometry`（`ctx.shared` 跨尝试保留而 `grid` 新建，×3）；S9 collectBlock 换 `pathfinder.movements` 未恢复。代码审计：`session.js:863-867` 残留 `this.motion`；`l2/index.js:81` 残留 `state.window`；`self_defense.js:669-672` 残留 `attacking`/`paused`；`server.js:88-178` L1/L2 与内核任务并行无租约，任务被模型动作打断后无恢复 |

---

## D. 臃肿判断定位（>3 层嵌套或 >20 行条件块）

| 位置 | 规模 | 实际在决策的策略 | 建议收敛为 |
|---|---|---|---|
| `mcagent-body/src/session.js:881-1073`（`move` Promise 体，尤其 948-1012、1027-1058） | ~190 行 | 到达/收紧重试/无路径/路径超时/卡住重规划/超时收口 | `arrivalPolicy` / `replanPolicy` 纯函数（输入 outcome+距离+计数 → 动作） |
| `mcagent-body/src/session.js:106-1074` 中 `onGoalReached`/`onPathUpdate` | 各自 >30 行嵌套 if | 结果归类与 `finish` 调用 | 统一 `classifyPathEvent()` |
| `mcagent-body/src/tasks/builtins/terrain.js:1191-1900` 循环体（1213-1450 P0、1458-1535 trees、1536-1647 dike、1648-1689 dig、1690-1727 drain、1728-1857 fill、1858-1890 verify） | 单函数 ~1500 行、7 段相位 if 链 | 阶段选择、报价/缺料、站位、挖填排策略 | 每相位拆 `phaseSurvey/phaseTrees/phaseDike/phaseDig/phaseDrain/phaseFill/phaseVerify` 策略函数 + 统一结果归一 |
| `terrain.js:495-518` `placeStandSpot`、`519+` `treeStandSpot` | 5 层嵌套循环+if | 站位合法性策略（脚底 solid/脚可站/头通空/眼距） | 复用 `isStandable(grid, x,y,z)` 守卫 |
| `terrain.js:1235-1247` 行走面校验、`1285-1299` 围堤判定 | 嵌套 if | 几何前置检查 | `validateWalkingPlane()` / `decideDike()` |
| `mcagent-body/src/tasks/builtins/build.js:306-509` 循环体 | ~200 行 | 逐块状态分类（satisfied/needDig/site_not_clear/missing_materials/equip/approach/place）+ 4 处错误码 if-chain（400-413、430-450、482-496） | `classifyOpState()` + `mapActError(err)` 表驱动 |
| `mcagent-body/src/tasks/builtins/craft.js:74-124`（`trySupplement`）+ `211-293`（错误码 if-chain 80 行） | 80 行条件链 | 缺料补料策略 + 错误码→任务结果映射 | `classifyCraftError(code)` 表 |
| `mcagent-body/src/tasks/builtins/woodcut.js:99-298`（尤其 205-233、238-254） | ~200 行 | 移动结果/挖掘错误归类 | 复用 `common.js` 的 `mapMoveOutcome()`（当前与 `approachTarget` 重复实现） |
| `mcagent-body/src/tasks/loop.js:104-148`（`runLoop`） | 45 行多分支 | 取消/超时/失败计数/守卫收口 | 已较集中，可抽 `classifyLoopError(err)` |
| `mcagent-body/src/tasks/kernel.js:112-215`（`executeAct`）、`398-464`（`completeEntry`） | 100 / 66 行 | 动作超时/取消/结果状态映射；结算与缺料事件 | `normalizeActOutcome(res)` / `finalizeResult(entry,result)` |
| `mcagent-body/src/self_defense.js:531-659`（`tick`） | ~128 行 | 威胁评估→冷却→升级→抢占→反击/撤离→恢复 的状态机 | `decideSelfDefense(state, threat, now)` 纯函数 + 执行壳 |
| `self_defense.js:245-328`（`escapeTarget`） | 84 行 | 溺水分支/方向候选/落点安全/fallback 下探 | `pickEscapeCandidate()` + 现有 `landingSafe` |
| `mcagent-body/src/capabilities/index.js:579-704`（`place`） | ~125 行 | 依托面候选选择、手持校验、放置后核对（重力/海绵） | `chooseSupport()` + `verifyPlaced()` |
| `mcagent-body/src/capabilities/index.js:878-945`（`attack`） | 68 行 | 目标合法性/范围/引擎选择 | `validateAttackTarget()` |
| `astrbot-plugin/mcagent/skills.py:1834-2020`（`run_do`） | ~190 行 | 名称分派（L2/L1/task）、参数预处理、回执格式化 | 拆 `_run_l2()` / `_run_task()` / `_format_receipt()` |
| `astrbot-plugin/mcagent/skills.py:1535-1658`（`task_status`） | 123 行 | 运行状态回写 + notes 拼装（暂停/恢复/缺料） | `_collect_status_notes()` |
| `astrbot-plugin/mcagent/skills.py:268-331`（`format_task_result_data`） | 63 行 | 结果摘要优先级与去重 | `_summarize_result()` |

---

## E. 审批流缺口（复杂且需复用、当前却是 LLM 每次现编）

| 任务 | 现状 | 是否应沉淀为待审批脚本 |
|---|---|---|
| 挖矿/采集指定方块（圆石、矿石、泥土、沙子） | 无任务；模型循环 `dig_block`+`observe`/`collect` 现编 | 是（`mine.collect`，TASK-FRAMEWORK §10 已列目标） |
| 箱子存取/归仓（存入/取出指定物品） | 无任务；模型 `open→take/put→close` 三步现编，依赖 `state.window` | 是（`storage.deposit/withdraw`，带存储点参数） |
| 熔炼（湿海绵烘干、矿石烧炼） | 有 `smelt` 能力但无 L2 动作、无任务，模型实际不可达 | 是（`smelt.item`，把能力包成脚本） |
| 批量合成链（原木→木板→木棍→工具/火把） | `craft.item` 仅一层 + 木板/木棍补料；多级依赖靠模型多轮 | 是（`ensure.item` 生产链） |
| 复杂建筑（带门窗/屋顶/混材/按蓝图） | `build.structure` 仅 room/wall/tower/pyramid 纯木板；其余模型 `place_block` 逐块现编 | 是（`build.from_blueprint`） |
| 区域清理/清障 | 无（`terrain.flatten` 仅整平） | 是（`clear.area`） |
| 守卫/护送/巡逻（守护某区域 N 分钟） | 自保反射内置反击，无任务；模型无法下「守在这里」脚本 | 是（`combat.defend` 任务化，或明确只保留反射） |
| 探索/找生物群系 | 无 | 是（`explore`，低优先） |
| 背包整理/卸货到指定存储点 | `inventory.unload` 只丢弃、无存储点参数 | 是（补存储点参数或新 `storage.unload`） |

**审批入口缺口**：当前 `registry` 静态注册、无「候选脚本提交 → 管理员审批 → 启用」的通道；`approval_flow.py` 只审服务器命令。建议新增管理员审批入口（仅管理员可提交/批准脚本；脚本以声明式参数 schema + 既有任务形状注册，LLM 无提交权），需服主拍板是否纳入本轮。

---

## F. 文档漂移清单

| 文档/段落 | 矛盾点 | 处理方向 |
|---|---|---|
| `docs/features/mono-gameplay/TASK-FRAMEWORK.md` §9（"LLM 只看到高层任务入口与任务目录…不看到原子动作或底层坐标接口"） | 代码实际经 `mc_do` 暴露 11 个 L2 动作（8 个写动作），经 `mc_character` 暴露 L1 原语 | 以代码为准先记录，但**方向需服主拍板**：收口 L2 写动作，还是改文档承认过渡期 |
| `TASK-FRAMEWORK.md` §7 表（自保 900 "饥饿过低时进食、低血量撤离等"）与 §10 `combat.defend` | 自保已实现为 `self_defense.js` 常驻反射（不注册为任务），反击在反射内；§8 "方块…战斗当前缺失" 已过时（dig/place/attack 已实现并实机） | 以代码为准更新 §7/§8/§10 状态 |
| `TASK-FRAMEWORK.md` §10 `inventory.unload`（"存储点 ID、保留/丢弃策略"） | 代码 `inventory.unload` 无参数、只按 `discardItems` 丢弃，无存储点 | 以代码为准改为现状 + 标注计划项 |
| `mcagent-body/README.md` 环境变量段 | 缺 `MCAGENT_SELF_DEFENSE_COUNTER_ATTACK/ATTACK_TIMEOUT_MS/LEASH_RADIUS/ATTACK_RETRY_MS/WEAPON`（`server.js:318-323`） | 以代码为准补全 |
| `mcagent-body/README.md` 能力节/状态段 | 缺 `attack` 的 `use_pvp`/`pvp_engine` 参数；`/status` 缺 `self_defense_*` 字段；未提 `pvp.js` 与 `@nxg-org/mineflayer-custom-pvp`（未提交改动） | 以代码为准补全（待 pvp 改动提交后） |
| `mcagent-body/README.md` 依赖节 | 只列 mineflayer+pathfinder，实际还加载 `mineflayer-tool/collectblock/pvp/armor-manager/auto-eat` 及 custom-pvp（`session.js:271-293`、`pvp.js`） | 以代码为准补全 |
| `docs/features/mono-gameplay/TODO.md` 第 3 行 | "mcagent-body 全量单测 142 项；插件 pytest 317 项" 已过时；"T2 隔离服冒烟、T3 重载/实机、T4 闭环证据未做" 已过时 | 以 dev-log/实际为准更新计数与勾选 |
| `TODO.md` 第 8 行 | "批准启隔离测试服 + sidecar" 未勾选，实际已多次实机 | 更新勾选 |
| `TODO.md` 第 59 行 | "未封装 smelt" 与 `capabilities.smelt` + `primitives/smelt.js` 矛盾 | 更新 |
| 根 `README.md` "当前状态（2026-12-19 更新）" | 插件 68 tests、模组 30 tests、未提 mcagent-body L1/L2/任务层落地 | 以代码/dev-log 为准刷新或标注历史快照 |
| `docs/dev-conventions.md` 原则二.1（"游戏里只给她高层工具，原子动作不暴露给模型做微操"） | 与 `mc_do`/`mc_character` 现状矛盾 | 同上，需服主定方向后同步 |
| `docs/features/mono-gameplay/ARCHITECTURE.md` §1/§2/§8 | 仍以 MCC 通道为主线描述，未反映 mcagent-body 的 L2/任务层/自保反射落地（ADR 0001/0002 后续） | 补「执行层现状」小节或指向 ADR |
| `docs/features/mono-gameplay/HIGH-LEVEL-TOOLS-PLAN.md` | 计划项（`collect.resource`、`defend_self` P4 等）状态未随落地更新 | 标注状态 |
| `docs/features/mono-gameplay/TERRAIN-FLATTEN.md` | 12-26 新增的暂停/恢复重观察语义（`state.stale=true` 每次尝试）未写入 | 以代码为准补一节 |

---

## 重构优先级（改动小、收益高 → 低）

1. **L2/L1 写动作收口到内核租约**（`server.js:88-178`）：`/l2/run` 与 L1 写路由在 `kernel` 有活动任务时拒绝（`busy`）或走 `pause/resume`；消除模型与任务并发改世界。小改动、直接命中目标 3/4。
2. **补 3 个「动作发起即成功/弱验证」完成判定**：`collect`（核对 collected>0 或返回部分结果）、`interact`（核对门/按钮状态变化）、`follow`（返回后需核对到达或明确为「持续跟随」语义）；同步改 `woodcut`/`terrain` 对 collect 的调用。小改动、命中 C 类失败。
3. **清 4 处状态残留**：`session.move` 提前 reject 清 `this.motion`；`l2.state.window` 在断线/死亡/close 后清理；`self_defense.stop()` abort 在途 `attacking` 并清 `paused`；`follow` abort 时停止跟随。小改动、命中 D 类。
4. **L2 隐式依赖显式化**：`take/put/close` 要求显式 `window_id`/或强制 `open` 返回句柄；`craft` 去掉「隐式附近工作台」或改为显式 `station_radius`；`place` 要求显式 `item`；`eat` 显式化或文档标注。中等改动、命中目标 4。
5. **能力形状统一**（`{name, params, precheck, run, verify, abort}`）：先在 `capabilities/index.js` 抽 `defineCapability` 工厂，把 23 个 `impl` 逐个收进统一形状；脚本层只依赖该形状。中等改动、为后续 6/7 铺路。
6. **臃肿策略收敛**：先做 D 表中低风险项（`l2/index.js` 的 outcome→error 映射、`woodcut.js`/`craft.js`/`build.js` 错误码表、`session.js` 到达/重卡策略），`terrain.js` 相位拆分放最后（改动最大、回归面最广）。
7. **文档同步**：随每步改完同步 F 表对应行，优先 `TASK-FRAMEWORK.md`、`mcagent-body/README.md`、`TODO.md`。
8. **审批流入口**：`smelt.item`、`mine.collect`、`storage.*` 等先沉淀为脚本形状 + 管理员审批入口；本轮是否做需拍板（改动大、涉及控制面）。

---

## 需要拍板的 grill-me 问题

1. **LLM 是否继续保留 L2 写动作直达？**
   - 选项 A（推荐）：保留 `go_to/observe` 等只读与移动，写动作（`dig_block/place_block/open/take/put/craft/equip/eat/close`）改为仅任务/脚本可用；模型改用已注册任务，缺的补脚本。
   - 选项 B：保留现状，仅加内核租约（先不删入口）。
   - 选项 C：全收口（连 `mc_character` 的 L1 写动作也只在无任务时可用）。
2. **`mc_character` 与 `mc_do` 的定位**：是否把 `mc_character` 标为过渡兼容、新能力只走 `mc_do`？还是继续双入口并行？
3. **重构顺序**：按上面 1→8 逐步做，还是先做「能力形状统一」（第 5 项）再回头修 1–4？
4. **审批流入口是否纳入本轮**：本轮只做「收口 + 契约 + 清理 + 文档」，还是同时设计管理员审批新脚本的入口？
5. **`combat.defend`**：保留在自保反射内（不注册任务），还是按 TASK-FRAMEWORK §10 任务化？
