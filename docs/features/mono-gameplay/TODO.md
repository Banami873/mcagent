# MC Agent 待办清单（2026-12-20）

> 状态说明：状态以 [`dev-log.md`](dev-log.md) 为准；`[x]` 表示已完成并记录，`[ ]` 表示待办、待验证或尚未做正式独立验收。自 2026-12-20 定案任务框架（[`TASK-FRAMEWORK.md`](TASK-FRAMEWORK.md)）以来，T1 内核、T2 原子能力层、T3 Python 薄桥接、T4 移动/伐木、T5 平地（`terrain.flatten` v2）以及 17 个内置任务与 11 个 L2 动作均已落地，并做过多次隔离服冒烟与实机自测（见 dev-log 12-20 至 12-26 各节）；正式独立验收项仍以 SPEC 为准，不因自测通过而自动勾选。测试数量随用例增删变化，这里不再写死总数，最近一次定向/全量运行结果看 dev-log。模型工具入口已收敛为 `mc_actions`/`mc_do`/`mc_observe`/`mc_task`（`mc_character` 已从模型工具表移除，旧动作并入 `mc_do`、长期目标并入 `mc_focus_end`），执行后端为 `mcagent-body`。2026-12-26 已完成一轮架构重构（写入口准入、完成判定确认、中断残留清理、返回形状统一、隐式依赖显式化，见 `ARCH-REFACTOR-PLAN-2026-12-26.md`），**这批重构后的隔离服直接调用层实机复测已于 2026-12-26 完成**（见 dev-log「重构实机复测」与 `evidence/refactor-verify-2026-12-26/`；复测暴露的 `woodcut` 高树干站位与收工拾取问题已修复）。2026-12-31 又完成动作契约、写前日志与恢复、补救决策树的隔离服实机验证（见 `evidence/action-contract-verify-2026-12-31/`）。通过真人 QQ 对话驱动模型的端到端链路本轮未测；正式独立验收仍由服主复核。

## A. 需要服主决定或操作（当前阻塞）

- [ ] **重载 AstrBot 插件**：历史重载与真实对话复核见 dev-log「M3 元工具真实对话实机复核」；后续提交仍会自动同步文件但不自动重载，当前最新插件提交（含黑名单模式单步写、`mc_observe` 坐标展示等 8 个未推送提交）尚未重载，需服主批准后重载才生效。
- [x] **批准启隔离测试服 + sidecar**：已在 12-19 至 12-25 多次批准并执行隔离服冒烟与实机自测（证据见 `evidence/` 与 dev-log）；后续新功能或本轮重构后的实机验证仍需单独经服主批准开服。
- [ ] **补齐正式运行配置**（坐标类按服主决定保持留空，重点是接上未接的配置并清理失效配置）：
  - **正式服 link 基线与测试残留**（2026-12-31 已执行）：`link` 从隔离服 `127.0.0.1:18765` + `isolated-test-token` 换回 `prod-link.bak` 的 `k1.minekuai.com:20466` + 正式 token；隔离测试残留恢复默认：`autonomy.idle_minutes` 1→10、`allowed_tasks` `["woodcut.gather"]`→`[]`、`focus_max_turns` 3→20、`focus_max_minutes` 60→120、`focus_failure_limit` 2→3、`budget.daily_autonomous_tokens` 2000000→500000、`player_client.regions_whitelist` false→true。配置改动需重载 AstrBot 才生效。
  - **模组侧正式配置**：正式服 `config/mcagent.json` 的 `owner_auth`（ownerpass）、`identity`（`mono_players`/`owners`）、`guard` 等尚未启用或未写入的项。
  - **sidecar 启动环境变量**：sidecar 没有配置文件，正式启动靠环境变量——`MC_HOST`/`MC_PORT`/`MC_USERNAME`/`MC_AUTH`、`MCAGENT_CAPABILITIES`、自保参数（`MCAGENT_SELF_DEFENSE_*`、`MCAGENT_PLAYER_ATTACK_REACTION`）、`MCAGENT_BUILD_PLANS_DIR` 等的正式取值清单与启动方式。
  - **插件功能开关拍板**：`features.privacy` / `features.conversation` / `features.knowledge`、`mc_chat.allowed_players`、`autonomy` 正式值。
  - **清理旧备份**（2026-12-31 已执行）：`data/config` 下 6 个旧 `astrbot_plugin_mcagent_config.json.*bak` 已移出配置目录（回收站接口被拦，改移到 `E:/mcagent-cleanup-backup-20261231/astrbot-config-20261231/moved-from-config/`），只保留 `prod-link.bak`。
  - **坐标类保持留空**：`player_client.interact_targets`、`places`、`regions` 留空，不填坐标。
- [x] **MCC 停止能力拍板**：已放弃「不改桥接」限制，执行后端改为 `mcagent-body`，叫停直接走本机取消路由；不再需要为 MCC 桥接加请求级取消。
- [x] **`testkit/cases/l1.js` 遗留改动**：`follow_arrives_and_stops` 用例已提交；实机仍按 C 节验证。
- [ ] **真实 QQ 端到端与本人目视验收**（需先重载插件）：按 12-26 实机结果收窄到未验证部分——QQ 回原会话、`speak_qq`、两个审批入口（独立 QQ 管理账号私聊 + MC 审批入口）、离线跳过通知、`allowed_players` 非空丢弃、宽限期后平台缺失告警、自主 GO、重载后自主回合触发、MC 公屏发言真人目视确认。已实机确认：MC 公屏点名进模型并回复、点名下线与唤醒、暂停/完成通知上公屏、用户与自主任务提交完成、抢占与自动恢复。
- [ ] **低优先确认**：
  - [x] `E:/tmp` 历史下载（`fabric-installer.jar`、`mcc-src`）：已迁至 `tools/reference/`，`E:/tmp` 无残留。
  - `POST /quit`：保留（「主动下线 → 60 秒不重连 → QQ 呼叫上线」依赖的本机回环接口，无参数、不暴露给插件客户端）。
  - 正式服 `ownerpass`：启用；服主在正式服控制台执行 `/mcagent ownerpass <口令>`，再由 `Banami873` 进服 `/mc login <口令>` 验证；未启用前服主权限不受影响。
- [ ] **未推送提交是否 push**：根仓 45 个、插件仓 8 个本地提交未推送，待服主决定。

## B. 重载后助手可立即做的验证

- [ ] 核对真实模型请求工具列表：普通成员为 `mc_status` + `mc_place` + `mc_actions/mc_do/mc_observe/mc_task`（专注/自主另有 `mc_tell_user`/`mc_focus_end`；`features.knowledge` 开启时另有 `mc_knowledge`；无 `mc_command_exec`）；无角色控制时仅 `mc_status`；管理员才有 `mc_command_exec`；`features.tools` 关闭时全部隐藏。
- [x] 观察真实模型对 `mc_actions` / `mc_do(action, params)` / `mc_observe` / `mc_task` 的调用质量：先查目录再动作、`params` 用对象、越界拒绝如实转述、与 `mc_character` 未混淆（16:49–17:00 日志）；`go_to` 用坐标未用 `place`。
- [x] 隔离服真实对话冒烟元工具（部分通过，写动作暂缓）：`mc_observe`/`mc_actions`/`mc_do(go_to/observe/dig_block)`/`mc_task(status/cancel)`/`mc_place(list)` 已实测；`dig_block` 两次均被区域规则拒绝（首次 regions 为空；第二次区域 `a` 的 x 下界 -100 未覆盖角色 -122.39）；`place_block/open/take/put/craft` 未实测——服主决定暂缓点坐标式写动作交互。
- [ ] 验证 `CharacterWakeFilter` 真实链路：`is_at_or_wake_command`、`set_extra("mcagent_wake")` 跨 `on_llm_request` 注入是否生效。
- [ ] 验证“主动下线 → 60 秒不重连 → QQ 呼叫上线”的真实会话行为。
- [ ] 记录阶段二前后每轮系统提示与工具 schema 的 Token 占用对比。
- [ ] **高层工具优先（服主 18:01 决定，见 [HIGH-LEVEL-TOOLS-PLAN.md](HIGH-LEVEL-TOOLS-PLAN.md)）**：先不写 L2 语义目标（脚边/面前等），按 Blockhead 方式直接上高层任务（`terrain.flatten`、`build.structure`、`craft.item`、`collect.resource` 等，经 `mc_actions/mc_do` 暴露，不新增 LLM 工具）；先保证整体任务闭环，再回头补底层。观察仍做：移植 harness 感知函数补 `mc_observe` 脚边、可见方块摘要、地标与上限。顺带把 `go_to` 内层 30 秒超时对齐到 `nav_timeout_seconds`，并解决 `paused` 任务占根任务槽需先叫停的问题。

## C. 实机与验收缺口

- [ ] 实机未冒烟：`/eat` 成功进食路径、`/follow`（新用例）、装备/整理点击序列在 26.3 服务端的实测。
- [ ] G02c / G02d 实机：群内/游戏内绑定、冲突、重启、在线选角、离线署名。
- [ ] G12 开放场地绕墙组合与弯路线路（过门落点目前按直线推算，弯路线路需扩展路线点配置）。
- [ ] 正式验收由服主复核；当前已有隔离服实机自测与 12-31 动作契约实机验证证据（见 dev-log 最近记录与 `evidence/`），仍不自行宣布通过。

## D. 后续功能候选（对照 MineAstr 差距，按建议优先级）

- [x] **P1 任务观测/取消**：已并入任务框架 T3：`mc_character` 新增 `task_catalog` / `task_submit` / `task_status` / `task_cancel`，sidecar 白名单路由 `/tasks/catalog`、`/tasks/run`、`/tasks/status`、`/tasks/cancel`；停止可直达取消路由。取消动作是否免审批口径仍待服主确认（当前未另加审批层）。
- [x] **P2 工具按场景再裁剪**（2026-12-27，Cogito 语义改写）：角色控制未启用时只留只读查询（`mc_status`）；角色离线或链路未连接时只留状态/唤醒类工具（`mc_status`、`mc_do`）；在线时按角色与权限暴露；专注事件回合额外隐藏 `mc_tell_user`/`mc_focus_end` 或只保留它们；实机（2026-12-27，证据 `evidence/oss-verify-2026-12-27/`）验证了在线普通回合与自主专注回合路径；实机后收尾（2026-12-27）把自主专注回合改为保留只读观察工具 `mc_status`/`mc_observe`，专注块列出自主白名单，普通回合的 `[SILENT]` 占位丢弃并审计；离线/角色离线/非管理员路径仍未逐项观测。
- [ ] **P3 多步任务/任务图**：转入任务框架（见下节 E），原“固定 action 扩展为多步计划”由注册任务树承接。
- [ ] **后续按需**：截图异步审批、临时保护区、地区活动摘要、主动聊天独立循环、寻路挂起恢复。
- [ ] **第三方参考扩充调研（2026-12-31）**：见 `REFERENCE-EXPANSION-2026-12-31.md`（`E:/tmp/ref-repos/` 新增 34 个参考副本，按缺口对照与可照搬件清单）；是否引入 `mineflayer-schem`/`mineflayer-gui`/`mineflayer-mouse` 等依赖或照搬源码待服主拍板。
- [ ] **蓝图与截图（评估结论）**：Cogito 的蓝图与截图依赖其客户端模组的 `get_screenshot`/`put_blueprint`/`blueprint_info`/`find_build_site`/`build_status`；我方 sidecar 与服务端模组没有对应能力，本轮不接入，等先有画面采集与蓝图文件能力再谈。
- [ ] **明确不做**：WorldMind 示范学习 DSL（mono 不生成技能）、复制 AGPL 的 MineAstr 代码、NeoForge 结构。

## E. 任务注册与执行框架（2026-12-20 定案；详见 [TASK-FRAMEWORK.md](TASK-FRAMEWORK.md)）

方向：任务内核放在 `mcagent-body`（Node），Python 控制面只做根任务状态机、授权与薄桥接；底层动作统一为共享原语，安全/防御反射可抢占，紧循环不调用模型。以下按阶段推进（部分阶段已实现并有单测，见各条括注与 dev-log）：

> 2026-12-31 说明：下面未勾选的项表示“正式独立验收未完成”，不代表能力不存在。17 个内置任务已注册（含 `smelt.item`、`mine.collect`、`build.design`、`place.station`、`storage.deposit/withdraw`、`farm.harvest`、`breed.animals`、`shear.sheep`、`ensure.item`、`item.give`），均有单测（见 `dev-log.md`）。`smelt.item` 已有内置任务但没有对应的 L2 基本动作、也尚未在隔离服实机冒烟；`mine.collect` 已在 12-31 动作契约实机验证中闭环通过。

- [x] **T0 定案与文档**：社区取舍、优先级带、状态归属、第一版范围与不做项、分阶段 TODO 写入 `TASK-FRAMEWORK.md`、本文件与 `dev-log.md`；无业务代码改动。
- [x] **T1 Node 任务内核**：`mcagent-body/src/tasks/` 的注册表（定义/参数校验/原始坐标拒绝/目录过滤）、内核（单身体租约、优先级抢占与 LIFO 重入、取消传播、超时、子任务树、事件、非阻塞 `start`）、上下文与回路守卫（无进展/振荡/连续失败/上限/单步超时）、假会话单测 31 项全过。
- [ ] **T2 原子能力层**（代码与单测完成；部分原语已随 L2 冒烟与任务实机自测验证，**正式逐项冒烟验收仍未做完**）：`mcagent-body/src/capabilities/` 薄适配现有 move/follow/flee/swim/walk_through_door/turn/shield/interact/inventory/sort/equip/toss/eat，并补 dig/place/collect/attack/select_tool/look_at/inspect/craft/smelt；区域/保护方块/允许清单/丢弃授权/攻击半径校验、写后核对与确认窗口、取消与 `AbortSignal` 传播、统一 `{ok, reason, state}` 回执、`createObserver`；新原语默认关闭（fail-closed）。`smelt` 尚未实机。
- [x] **T3 Python 薄桥接**：`player_client.py` 任务与 L2 接口；`tasks.py` 根任务状态映射；`skills.py` 任务目录/提交/查询与 `mc_do`；插件元工具 `mc_actions/mc_do/mc_observe/mc_task` 已重载并完成真实对话实机复核（见 dev-log M3 复核节，单步写随后亦多次实测）；`mc_character` 保留过渡入口与 `task_*` 兼容动作，并已补充任务占用时的可读提示。
- [ ] **T4 竖切一（移动 + 伐木）**（代码与单测完成；移动、伐木、拾取等已在隔离服实机自测中跑通并迭代，12-26 重构实机复测与 12-31 动作契约实机验证已完成，**正式独立验收未做**）：`src/tasks/builtins/` 注册 `move.to`、`inventory.unload`、`woodcut.gather` 等 17 个内置任务；`scope.js` 支持 `places`、区域 `name` 别名与 `discard_items`；Python 只按申请的 `region/place` 语义参数解析并下发最小 scope，未登记 ID 提交前拒绝。单测与实机自测记录见 `dev-log.md`。
- [ ] **T5 平地闭环**（已实现为 `terrain.flatten` v2，正式独立验收未做）：按授权区域勘察并给出报价，再砍树、围堤、挖高、排水、填低并复核，缺料时停下返回备货报价；流体与保护方块按规则阻塞。
- [ ] **T6 挖矿闭环**（`mine.collect` 已实现，12-31 动作契约实机验证中闭环通过；复杂地形与怪物场景未完整覆盖）：在授权范围内找可见矿物、选工具、采集并核对背包。
- [ ] **T7 LLM 调控**：任务目录给模型、仅含已注册任务名与语义参数的计划提交、有限升级选项、调用次数与预算验证（循环内模型调用为 0）。
- [ ] **T8 机械/蓝图地基**（代码与单测完成（2026-12-27），未隔离服实机）：移植 Blockhead 蓝图模块（地标模板、村庄小屋、勘测计划、自然方块判定、朝向编译器、分段执行器）与 `build.design` 任务：参数只收区域、蓝图种类/名称、朝向与锚点，坐标在任务内编译；逐操作执行、逐块核对，缺料/场地被占/世界变化时阻塞，被抢占或重新提交后跳过已建部分；插件任务目录列出可用蓝图并解析地点型 anchor；LLM 不填坐标清单。
- [ ] **T9 鞘翅预研（独立门禁）**：隔离服连续 3 次验证起飞/航向/高度/烟花/落点；不通过记不支持，不阻塞其他项。
- [ ] **T10 验证与记录**：各阶段隔离服证据、回退与 `dev-log` 更新；正式验收仍由服主复核。

## F. ADR 0002 自底向上里程碑（2026-12-20 起；详见 ADR 0002）

- [ ] **M1 原语导入**（代码与单测完成；L2 冒烟与后续任务自测已覆盖其中多项，**独立验收未全部完成**）：安装锁定 `mineflayer-tool@1.2.0`/`collectblock@1.6.0`/`auto-eat@5.0.3`/`armor-manager@2.0.1`（MIT）与近战引擎 `@nxg-org/mineflayer-custom-pvp@1.7.16`（GPL-3.0，已替换旧 `mineflayer-pvp`）；新增 `src/primitives/*` 薄包装，`dig/place/attack/select_tool/collect/eat` 接入生态包并保留 scope/写后核对/取消/失败原因；新增 `look_at` 原语；`/tasks/status` 暴露 `result_reason` 与 `result_data`。历史冒烟记录见 `evidence/l2-smoke-2026-12-20/`（37/42）与 dev-log，`eat` 已成功路径复测并加消耗确认。
- [ ] **M2 L2 核心动作**（代码与单测完成；11 动作曾在隔离服批量冒烟，后续窗口与显式参数契约已再改动，最新契约见 README）：`src/skills/l2/` 落地 `go_to/dig_block/place_block/open/take/put/craft/equip/eat/observe/close` 与统一回执、`/l2/actions`、`/l2/run`；`craft` 改为窗口点击逐次合成并含缺料清单与工作台显式需求（`window_id` 必传于容器取放关闭）；26.3 组件物品 legacy nbt 清理（`item_compat.js`）；熔炼原语 `smelt` 已实现（默认关闭、未实机），熔炼任务 `smelt.item` 已注册为内置任务但尚未实机冒烟，未移植 mc_claw 配方树。
- [x] **M3 L2 扩展与暴露**（暴露部分已重载并完成真实对话复核；12-26 重构实机复测与 12-31 动作契约实机验证已覆盖 L2 挖/放、写前日志恢复与任务闭环；`build_platform`/`clear_area` 未做）：插件原生元工具 `mc_actions/mc_do/mc_observe/mc_task` 已对接 `/l2/actions`、`/l2/run`、`/tasks/*`（`mc_character` 已从模型工具表移除，旧动作并入 `mc_do`、长期目标并入 `mc_focus_end`）；`mc_do` 写动作按目标坐标或语义参数下发最小授权区域，越界在插件侧拒绝；`go_to` 支持 `place` 与超时位置核对，并按真实移动结果报失败。未做：`build_platform`/`clear_area`（拆 Blockhead terrain/building）。
- [ ] **M4 任务模板**（17 个内置任务已注册，含 `smelt.item`、`mine.collect`、`build.design`、`place.station`；正式独立验收与部分实机冒烟未做）：`woodcut.gather` 已改用 `collect`（collectblock）原语，并修复高树干站位与收工拾取；Blockhead 地形/建造模块与 harness 感知函数已按需移植，MineAstr/Mc_claw 技能未全量移植。

## G. 全流程管家实机测试缺口（2026-12-31，见 STEWARD-E2E-PLAN-2026-12-31.md 与 STEWARD-GAPS.md 设计文档）

- [x] **自然语言发起任意多步计划**（已按 `STEWARD-GAPS.md` 恢复实现：插件仓 `9d14535`，相关测试通过；实机验证见全流程管家实机测试）：没有进行中目标时可用计划直接新建目标（带一句说明），沿用自动推进、缺料自动补做、失败暂停与恢复。
- [x] **地标感知补全**（已按 `STEWARD-GAPS.md` 恢复实现：根仓 `d11c1bd`、插件仓 `5654f93`，相关测试通过；实机验证见全流程管家实机测试）：附近地标新增农田、木桶、潜影盒，高炉/烟熏炉并入熔炉，快照中文标签同步。
- [x] **运行中的 AstrBot 重载**（2026-12-31 22:53 服主批准后经面板重载接口完成，加载了 `7f459a0` 及两个缺口实现；重载前把磁盘插件配置临时切回隔离测试服并备份原正式配置，测后恢复再重载）。
- [x] **L2 动作不更新仓储台账**（2026-12-31 实机开箱时发现，当日修复）：模型日常走的 `mc_do` 的 `open` / `take` / `put` 之前只走容器原语、不写台账，导致开箱后【仓储台账】仍为空；现已把台账传入 L2 动作，打开/取出/放入成功后按窗口实际内容记账，仅记可存取容器，`storage-ledger.test.js` 补了对应用例。
- [ ] **实机测试新增待查问题**（2026-12-31 夜，详见 `evidence/steward-e2e-2026-12-31/RESULTS.md`）：① `place`/`place_block` 放种子类物品实际种下但写后核对按物品名比对误报（`actual wheat, expected wheat_seeds`、`actual carrots, expected carrot`）；② 刚合成的木镐 `equip` 报 `wrong_item actual null`；③ 放箱子多次失败（`still white_banner`、`still air`、书架占位），根因未查；④ 任务链路因 sidecar 默认能力集未启用而未测到，需带全量 `MCAGENT_CAPABILITIES` 重测。
