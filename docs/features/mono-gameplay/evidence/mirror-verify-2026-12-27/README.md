# 镜像服自然语言实机测试（2026-12-27 17:55–18:04）

按服主要求“代替用户用自然语言测试”：测试玩家 `Tester`（mineflayer 脚本 `E:/tmp/mcagent-testkit/player-script.js`）在镜像服公屏对 mono 说话，不直接调接口；只从公共聊天、AstrBot 日志与角色状态核对结果。

## 环境

- 镜像服：`127.0.0.1:25575`（控制台 25576，模组 WS 18765），完整服务器存档镜像；真实玩家 `Banami873` 在线。
- 执行后端：本轮由测试方启动（此前 8765 未监听）：`node src/server.js`，`MCAGENT_CAPABILITIES` 35 项全开，角色 `Mono_official`，生存模式，出生位置 `(-302.5, 63, 346.5)`，空背包。
- AstrBot：进程 10:41 启动，17:47:53 已热重载最新插件（日志无 ImportError；工具表含 `mc_knowledge`、无 `mc_character`）。
- 插件配置：`regions` 只有 `lab`（x -52..-36, y 149..158, z 4..20），与镜像服当前所在地不符；`features.knowledge=false`；`autonomy.enabled=false`。
- 模型：`SenceNova/deepseek-flash`，多轮出现 429 TPM 限额并回退 `SenceNova/glm-5.3`。

## 实测过程

| # | 时间 | 用户原话（Tester 公屏） | 结果 |
| --- | --- | --- | --- |
| 1 | 17:55:49 | mono 在吗，你现在在哪、在做什么 | 17:56:19–21 回复 6 条：在、坐标 -284,64,346、脚边草地/火把/书架箱子/手里空着/正在发呆。耗时约 30 秒 |
| 2 | 17:56:38 | mono 过来一下，到我这儿来 | 17:56:54–55 回“到了 / 就在你旁边 / 说吧”；位置由 (-284.69,64,346.5) 到 (-295.31,65,345.5)，约 16 秒 |
| 3 | 17:57:36 / 17:57:40 | mono 往东走 20 格，走到 x=-275 y=65 z=345 附近看看；4 秒后“mono 停一下，别走了” | 17:58:02 到达 (-274.5,64,345.5) 并描述西瓜地/农田/工作台等；17:58:17 才回“已经停下了…没再挪”。**停不下在途移动**，走完 20 格才处理“停” |
| 4 | 17:58:36 / 17:58:56 | mono 跟着我；20 秒后“mono 停，别跟了” | 17:58:56–57 回“跟上了 / 就在你后头三步远 / 你走莫诺跟着”；17:59:19 回“停了 / 原地站着 / 不跟了”，`last_follow.reason=stopped`。跟随与叫停都生效（叫停回复延迟约 23 秒） |
| 5 | 17:59:33 / 18:00:01 / 18:00:26 | 给自己定个短期目标：在附近绕一圈看看周围，三分钟内做完；你现在有什么目标；目标结束了，别做了 | 任务未建：模型 17:59:43 调用已删除的 `mc_character(action=focus_set)`，AstrBot 日志“未找到指定的工具: mc_character，将跳过”；18:00:32 回“定目标的接口这轮没开…用脚直接绕了一圈”，并提起历史遗留的“铁镐”目标（卡在缺 8 个深板岩圆石）。18:01:18 公屏出现 `Error occurred during AI execution. Conversation changed; reload before committing` |
| 6 | 18:02:01 | mono 再用你现在的工具试一次，给自己设个短期目标… | 18:02:18 又调 `mc_character`（未找到）→ 18:02:45 调 `mc_do(action=focus_set)` → 返回“未知基本动作 focus_set；可用动作：go_to、dig_block…observe”（**错误提示未列角色动作**）→ 18:02:50 回“设目标那个接口这轮真的没开…还是只能用脚走”。18:03:22 公屏又出现 `Error occurred during AI execution. Assistant response was not acknowledged` |
| 7 | 18:03:22 | mono 把你脚边那块草方块挖掉 | 18:03:55 `mc_observe(radius=2)` → 18:04:02 `mc_do(dig_block, -291,63,350)`；18:04:07 回“挖不了 / 脚边这块地不在授权区里 / 现在只认 lab 那一块”。属配置区域未覆盖镜像位置，不是代码缺陷 |

## 结论

**通过**
- 公屏自然语言入口、上下文对话、状态/周围描述正常（第 1、3 轮）。
- `go_to`（过来一下、指定坐标）与 `follow` / `stop` 能端到端生效（第 2、4 轮）。
- 世界类动作的区域校验按配置生效并给出可理解的中文提示（第 7 轮）。

**问题（按影响）**
1. **模型请求频繁 429 限额并回退模型**：AstrBot 日志每轮出现 `RateLimitError 429 resource pool instance tpm exhausted`，重试 4 次后 `Switched from SenceNova/deepseek-flash to fallback provider: SenceNova/glm-5.3`（18:00:20、18:02:38 等）。每轮回复耗时 16–50 秒，是“卡手”的直接来源之一。
2. **已删工具 `mc_character` 仍被模型反复调用**：AstrBot 会话历史 `conversation_events` 里残留 41 条含 `mc_character` 的记录，模型照着历史调用，导致“设置长期目标”在用户视角完全不可用（两轮均失败）；`mc_do` 的未知动作提示只列 11 个基本动作，未列本并入的角色动作，模型找不到替代入口。
3. **新指令不会打断在途单步动作**：第 3 轮“停一下”在 4 秒后发出，角色仍走完 20 格才停下（17:57:40 发停，17:58:02 才到，17:58:17 才回复停）。这正是需求基线“用户新指令立即打断在途单步写”尚未实现的部分；现有 C1 只做并发拒绝，不做打断。
4. **AstrBot 内部错误原文发到 MC 公屏**：`Error occurred during AI execution. Conversation changed; reload before committing`（18:01:18）与 `Assistant response was not acknowledged`（18:03:22），两次都是连续发消息/上一轮未结束时出现，公屏玩家可见。
5. **镜像环境的授权区域仍是旧测试世界坐标**：`regions` 只有 `lab`，角色在 (-290,64,350)，所有挖放类动作都会被 `out_of_scope` 拒绝。属配置问题，测试世界换存档后未同步。

## 未覆盖

- `mc_knowledge` 未测：当前 `features.knowledge=false` 且没有 `knowledge.json` 快照；要测需改配置并重载。
- 写占用双向闸门在公屏自然语言路径下只观察到“不打断”，没有构造出“第二个写被 409 拒绝”的对话场景；接口级 `TURN while moving -> 409 write_in_progress` 已单独验证过（`/move` 在途时 `POST /turn` 返回 409）。
- 箱柜 open/take、砍树任务、`offline/online` 未测（区域未覆盖且破坏性）。
- 模型 429 限额与 AstrBot 会话冲突是外部/上层问题，未见本轮插件代码改动引起；需服主决定换 Key/提额度或清会话。

## 补充：黑名单复测（18:10–18:16）

服主把 `player_client.regions` 置空、`regions_whitelist=false` 并重载后，继续用自然语言测试。

- **mc_do 未知动作提示补全**（插件 `f0bba0d`）：提示里“可用动作”后追加“可用角色动作：status、inventory、sort_inventory、say、go、turn、swim、shield、commission、toss、interact、follow、flee、stop、offline、online”；角色动作常量收归 `mcagent/skills.py`，`main.py` 改为导入。`test_skills.py`、`test_tools.py` 通过；插件已热重载。
- **黑名单模式单步写/交互原先未生效**（实测）：配置为黑名单后，`mc_do(dig_block)` 仍返回“不在已登记授权区域内（已登记区域：无）”。原因：`_region_scope_for_point` 只做白名单判定，忽略 `regions_whitelist=False`。
  - 修复（插件 `4d1cc93`、`f12cde0`）：黑名单模式下目标落在已登记禁区则拒绝（“位于禁区 X 内（黑名单模式）”），否则放行；因执行层 `assertWritable` 仍要求非空 scope.regions，对放行点下发只含目标格的最小区域 `blacklist_point`（min=max=目标格）。新增测试 `test_blacklist_mode_l2_point_allows_outside_and_rejects_forbidden`；`test_skills.py` 通过并已重载。
- **挖方块复测通过**：18:12:13 Tester“请你把脚边那块草方块挖掉，挖完告诉我”→ 18:12:22 `mc_do(dig_block, -292,63,350)` → 返回“已挖掉方块 -292,63,350 {block:{after:"air",before:"grass_block"}}”→ 18:12:27 公屏回复“挖掉了 / 脚边那块草方块没了 / 现在脚下是个坑”。
- **开箱测试失败（卡在找不到箱子坐标）**：18:13:07 Tester“找一下附近最近的箱子，打开看看里面有什么，看完关上”。18:13:27 起模型反复猜坐标 `mc_do(open, …)`：(-288,64,349) air、(-288,63,349) grass_block、(-288,64,350) air、(-293,64,347) grass_block、(-294,65,344) air、(-290,64,352) air…全部返回“方块 X 不是可打开的容器或站点”；期间 `go_to(-288,64,349)`、`observe(block=chest, radius=16)`。`mc_observe` 只给“可见方块（半径 16 格，只看 chest，共 1 种）：chest ×7（最近 2.2 格）”，**不给方块坐标**。直到 18:16 仍无最终回复（已超过 2 分 50 秒，Tester 已退出）。另每次 `observe` 后等下一轮模型调用出现 50 秒级间隔，日志显示 18:13:57 又从 deepseek-flash 回退到 glm-5.3。
- **结论**：黑名单模式下挖方块已打通；打开容器/取物的自然语言路径被“观察结果没有方块坐标、open 必须精确坐标”卡死，属能力缺口而非配置问题。可选改法：在 `mc_observe(block=...)` 结果里给出最近若干方块的坐标，或暴露确定性的“找最近方块”动作供模型调用。

## 补充二：observe 按方块过滤返回坐标（2026-12-27 21:00–21:04）

- **改动**：执行层 `759359b`——`observe.js` 在带 `block` 过滤时，为匹配方块附带最近 5 个坐标（按距离排序，含 distance）；不过滤时不附带。插件 `e484ccd`——`mc_observe` 渲染时取前 3 个坐标显示为“最近坐标 (x,y,z)、…”。测试：执行层 `test/l2-perception.test.js` 4 passed；插件 `test_skills.py` 通过。
- **部署**：重启执行后端（8765，加载新 `observe.js`），插件提交后同步并热重载（21:02:07 加载成功，链路已连）。
- **实机复测通过**：21:02:31 Tester“找一下附近最近的箱子，打开看看里面有什么，看完关上”。
  - 21:03:16 `mc_observe(block="chest", radius=10)` 返回“可见方块（半径 10 格，只看 chest，共 1 种）：chest ×3（最近 1.2 格；最近坐标 (-291,65,347)、(-298,65,343)、(-298,65,342)）”。
  - 21:03:20 `mc_do(open, -291,65,347)` → “已打开 chest（窗口编号 1），窗口 22 种物品”；21:03:41 `mc_do(close, window_id="1")` → “已关闭窗口”。
  - 21:03:45–48 公屏逐条报出箱内物品（小麦种子十几组、纸 18、甘蔗 64、蒲公英 2、橡树叶 2 组、白桦树苗 1、铁锄 1、泥土 3）并说“看完关上了”。全程约 74 秒，期间仍有一次 429 重试（21:03:22–29）。

结论：自然语言“找最近的箱子→打开→查看→关上”链路已打通，之前 3 分钟猜坐标的问题消失。

## 补充三：sidecar 崩溃（2026-12-27 21:29–21:31）

- 21:29 前后角色位于 (-479,118,1151) 一带被 `zombie#11811` 连续攻击；自保只做移动撤离（未反击），21:29:12 死亡并在 (-285.5,64,346.5) 重生。
- 21:30:00.394 进程报 `unhandled rejection: Error: Cannot hash legacy item NBT as a modern component patch`，调用栈：`toHashedSlot (item_hash.js:443)` ← `acceptClick (inventory.js:687)` ← `clickWindow` ← `moveSlotItem` ← `EventEmitter.equip (simple_inventory.js:107)` ← `mineflayer-armor-manager/dist/lib/equipItem.js:54`。Node 22 对未处理的 rejection 直接退出，sidecar 以 exit 1 结束，8765 不再监听，角色掉线。
- 21:30:25 重启 sidecar（同一命令）后角色在 (-466,118,1176) 上线并再度被同一僵尸追击，21:31:08 死亡、在 (-303.5,64,336.5) 重生；截至 21:31:37 进程存活、在线、生命 20，未再次触发该异常。
- 初步判断：重生/背包变化后 armor-manager 自动穿甲遇到旧存档物品（legacy NBT）时抛错且无人捕获；触发条件与可复现性待确认（本次仅在第一次重生后出现）。属执行层健壮性缺陷，非插件问题。

## 补充四：sidecar 二次崩溃与自动穿甲兜底修复（2026-12-27 21:31–21:36）

- 21:34:17 重启后的角色再次死亡（被 zombie#12922 / spider#12921 打死，重生在 -297.5,64,348.5），21:34:58 同一异常再次复现：`unhandled rejection: Cannot hash legacy item NBT as a modern component patch`（栈：toHashedSlot ← acceptClick ← clickWindow ← moveSlotItem ← equip ← **mineflayer-armor-manager equipItem.js:54**），进程 exit 1。
- **根因**：`mineflayer-armor-manager` 自带的 `playerCollect` 自动穿甲在 `setTimeout` 里直接调 `equipItem`，既不清理 legacy nbt 也不接 `.catch`；`server.js` 的 `unhandledRejection` 按设计记日志后 `process.exit(1)`，整个进程被杀。该异常只在角色死亡重生后（重新拾取/同步护甲物品时）触发，所以每次死亡几乎必现。
- **修复（根仓 `f1647d5`）**：`src/session.js` 新增 `_enableArmorManager`：加载插件时临时包裹 `bot.on` 摘掉它注册的 `playerCollect` 监听；包装 `armorManager.equipAll` 先 `sanitizeContainer(bot.inventory)` 再调原实现；换成自己的 `playerCollect` 监听，延迟 100ms 调 `equipAll()` 并 `.catch` 只记 `armor auto-equip failed` 日志。新增测试 `test/equip-item-compat.test.js` 第 5 条；`session/equip-item-compat/l2-actions` 48 passed。
- **验证**：21:36 重启 sidecar 后角色在线（hp 20，位置 -494.6,127,1164.4），截至 21:36:48 稳定。因角色尚未再次死亡，生产环境下的“重生触发”路径未实机复现（单测已覆盖同一逻辑）。
- **注意**：镜像当前为夜晚且角色活动区有僵尸/蜘蛛反复击杀（21:29–21:34 已死 3 次）；建议测试前把时间调到白天或切和平，或把角色带回安全区。

## 补充五：自保反击默认开启与评估（2026-12-27 21:47–21:55）

**背景**：服主在镜像里放了十几只僵尸，发现自保只逃不打、逃得慢且走走停停、给了钻石剑也不用。核查为原自保实现的设计（`counterAttack` 默认关、撤离 8 格、冷却 4 秒、不选武器）。

**改动**（根仓 `038b5e4`、`972997d`、`ae08426`）：
- 自动反击默认开启（`MCAGENT_SELF_DEFENSE_COUNTER_ATTACK=false` 可关）；`server.js` 新增 `MCAGENT_SELF_DEFENSE_ENGAGE_HEALTH / ESCAPE_DISTANCE / COOLDOWN_MS`。
- 新增纯函数 `evaluateEngagement`：武器（最佳剑/斧等级：石3 铁4 钻5 下界6，空手1，自动从背包挑选并装备、已手持不重复切）、血量（<14 不接战）、敌人强度（僵尸/蜘蛛类 2、骷髅3、苦力怕视为不可近战、末影人6 等；容量 = 武器强度×2 + (血量-14)/2）。`capacity` 满血钻剑 13：约 6 只僵尸可打，12 只（强度 24）直接撤。
- 评估能赢且目标在警戒圈 8 格内就上前反击（攻击/牵引范围按距离放开，上限 8）；打斗中血量跌破 14 或敌人变多按 `outmatched` 中止转撤离；击杀后清零冷却立即接下一个目标。
- 撤离参数：默认 8→16 格、`range` 2→1、冷却 4000→1000ms；fallback 落点不接受超过 4 格的深谷落差。
- 攻击原语：以 `clear` 中止但目标已死时按击杀回报，避免击杀被记成取消（`test/primitives.test.js` 新增覆盖）。
- 测试：`test/self-defense.test.js` 60 passed；全量 `npm test` 481 passed / 0 failed。

**实机**（重启 sidecar 后，默认命令、未加任何自保环境变量）：
- 21:51:44 生成僵尸：`counter-attack zombie#15255 weapon=diamond_sword(5) enemy=2/13` → 自动切钻石剑并上前；21:51:47 服务端出“Monster Hunter”进度（击杀成功），但回执当时记成 `aborted_clear`（后修复）。
- 21:54:19 生成尸壳：`counter-attack husk#15642 weapon=diamond_sword(5) enemy=2/12` → 21:54:21 `counter-attack killed husk#15642 swings=0 via=pvp`（约 2.4 秒，被击中 1 次掉 0.45 血）。
- 角色当时手持泥土，反击时自动切到背包里的钻石剑并保持。

**未验证**：多目标连续击杀、血量跌破 14 的 `outmatched` 中止、十几只僵尸时的撤离节奏（单测覆盖，未实机复现）；苦力怕判定只做了单测。

## 补充六：custom-pvp 实机验证（2026-12-30 20:53–21:21）

隔离镜像服 + sidecar 重启后用默认命令测试（包 1.7.16 已在 12-27 接入但未实机）。实机暴露并修复：

- **绕圈/被追上（aborted_leash）**：自保锚点牵引在近战中反复触发（21:52、22:08 日志多次 `counter-attack → aborted_leash → 回退撤离`）。去掉锚点牵引（`0e853c1`）；单次超时改 5 秒且不再进失败冷却/强制撤离（`5f6d773`）。
- **击杀记成取消**：`abortable` 在 `clear` 时覆盖攻击成功结果；改为目标已死/消失时不提前中止（`799d5d8`）。`self-defense abort clear:` 日志补原因（`42386a4`）。
- **自动进食抢主手**：`held: golden_carrot` 挥 4 下；攻击期间暂停自动进食（`799d5d8`）。
- **26.3 射线判定误拦截 / 盾牌 metadata**：`hitThroughWalls=true`、关闭 `shieldDisableConfig`（`294cb7c`）。
- **补测试**：`primitives/pvp/self-defense` 相关 76 项通过；全量 `npm test` 505 passed / 0 failed。

**实机结果**：石台（空中 19×19 石平台）上单只尸壳可击杀，`killed husk#5585/6105 via=pvp`，自动切钻石剑、接近、起跳/侧移均有发生。但发现未解决问题：**首次命中后目标实体距离从约 3 格瞬间跳到 8 格左右**（bot 与目标 y 均 131），触发 `abort clear: target husk alive at dist=8.4 (threat gone)` 脱战，之后再接近重打，单只尸壳耗时 6–20 秒；期间镜像服多次 `Can't keep up! Running 3452ms or 69 ticks behind`（严重卡顿），怀疑与实体同步/卡顿有关，待查。

**环境备注**：测试用空中石台在 (-311..-293, 129..130, 329..347)；角色/尸壳多次被击落或掉下平台后摔死/断线，后续实机宜选天然平地并先调白天/清怪。
