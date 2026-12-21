# MC Agent 待办清单（2026-12-20）

> 状态说明：状态以 [`dev-log.md`](dev-log.md) 为准；`[x]` 表示已完成并记录，`[ ]` 表示待办或待验证。2026-12-20 任务注册与执行框架 T0 定案（[`TASK-FRAMEWORK.md`](TASK-FRAMEWORK.md)），T1 内核、T2 原子能力层代码与单测、T3 Python 薄桥接与单测、T4 `move.to`/`woodcut.gather` 代码与单测已完成（**T2 隔离服冒烟、T3 重载/实机、T4 隔离服闭环与抢占恢复证据未做**；新增/未冒烟原语默认关闭，待冒烟后经 `MCAGENT_CAPABILITIES` 启用；P1 观测/取消已并入）。当前：根仓本次提交见 `git log`；插件仓本轮提交见 `astrbot-plugin git log`（post-commit 同步运行目录，待重载）；执行层 `mcagent-body` 全量单测 **142 项**；插件 `pytest tests` **317 项**。ADR 0002 M3 暴露部分（`mc_actions/mc_do/mc_observe/mc_task` 接通 L2 与任务）已重载并完成真实对话实机复核（读/移动/拒绝/任务状态通过；写动作未实测，服主决定暂缓点坐标式交互，等方块感知/语义目标改进；见 dev-log）。未连接真实服务器。

## A. 需要服主决定或操作（当前阻塞）

- [x] **重载 AstrBot 插件**：已于 16:38、17:00 两次重载（运行 8 个工具：`mc_status/mc_character/mc_actions/mc_do/mc_observe/mc_task/mc_place/mc_command_exec`）；真实对话复核见 dev-log「M3 元工具真实对话实机复核」：读/移动/拒绝/任务状态链路通过，写动作未成功实测。
- [ ] **批准启隔离测试服 + sidecar**：用于主动下线/叫醒、L1/L2 路由、元工具（`mc_do/mc_observe`）与后续任务框架竖切的实机探针。
- [ ] **补齐正式运行配置**：`interact_targets` 练习区坐标、`places` 登记地点、`regions` 至少登记一块练习区授权区域（`mc_do` 的 `dig_block/place_block/open/craft(station)` 在无登记区域时会按设计拒绝）、`features.embodiment`、`player_client` 指向；确认是否开启 `features.conversation` / `features.privacy`。
- [ ] **MCC 停止能力拍板**：是否放开“不改桥接”约定，为桥接加请求级取消路由。不放开的结论是 G08「叫停后 1 秒内不再发起动作」记不支持、Phase 2 首步止步。
- [ ] **`testkit/cases/l1.js` 遗留改动**：`follow_arrives_and_stops` 用例是否保留并提交（当前未提交、未实机）。
- [ ] **真实 QQ 端到端与本人目视验收**：群聊桥接、两个审批入口（独立 QQ 管理账号私聊 + MC 审批入口）、叫醒链路、MC 公屏发言真人可见确认。
- [ ] **低优先确认**：`E:/tmp` 临时下载（`fabric-installer.jar`、`mcc-src`）是否删除；`POST /quit` 去留是否已定；正式服是否启用 `ownerpass` 口令。

## B. 重载后助手可立即做的验证

- [ ] 核对真实模型请求工具列表：普通成员为 `mc_status` + `mc_character` + `mc_place` + `mc_actions/mc_do/mc_observe/mc_task`（无 `mc_command_exec`）；无角色控制时仅 `mc_status`；管理员才有 `mc_command_exec`；`features.tools` 关闭时全部隐藏。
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
- [ ] 正式验收由验收助手独立复核；当前仅“已实现 + 单测通过（插件 278 / 执行层 68）+ 未实机验证”，不自行宣布通过。

## D. 后续功能候选（对照 MineAstr 差距，按建议优先级）

- [x] **P1 任务观测/取消**：已并入任务框架 T3：`mc_character` 新增 `task_catalog` / `task_submit` / `task_status` / `task_cancel`，sidecar 白名单路由 `/tasks/catalog`、`/tasks/run`、`/tasks/status`、`/tasks/cancel`；停止可直达取消路由。取消动作是否免审批口径仍待服主确认（当前未另加审批层）。
- [ ] **P2 工具按场景再裁剪**：评估启用 AstrBot `skills_like` 或按“是否有在线角色/管理员/场景”拆分工具描述；涉及运行配置时先报服主。
- [ ] **P3 多步任务/任务图**：转入任务框架（见下节 E），原“固定 action 扩展为多步计划”由注册任务树承接。
- [ ] **后续按需**：截图异步审批、临时保护区、地区活动摘要、主动聊天独立循环、寻路挂起恢复。
- [ ] **明确不做**：WorldMind 示范学习 DSL（mono 不生成技能）、复制 AGPL 的 MineAstr 代码、NeoForge 结构。

## E. 任务注册与执行框架（2026-12-20 定案；详见 [TASK-FRAMEWORK.md](TASK-FRAMEWORK.md)）

方向：任务内核放在 `mcagent-body`（Node），Python 控制面只做根任务状态机、授权与薄桥接；底层动作统一为共享原语，安全/防御反射可抢占，紧循环不调用模型。以下按阶段推进，业务代码尚未开始：

- [x] **T0 定案与文档**：社区取舍、优先级带、状态归属、第一版范围与不做项、分阶段 TODO 写入 `TASK-FRAMEWORK.md`、本文件与 `dev-log.md`；无业务代码改动。
- [x] **T1 Node 任务内核**：`mcagent-body/src/tasks/` 的注册表（定义/参数校验/原始坐标拒绝/目录过滤）、内核（单身体租约、优先级抢占与 LIFO 重入、取消传播、超时、子任务树、事件、非阻塞 `start`）、上下文与回路守卫（无进展/振荡/连续失败/上限/单步超时）、假会话单测 31 项全过。
- [ ] **T2 原子能力层**（代码与单测完成；**隔离服逐项冒烟待服主批准，未验证**）：`mcagent-body/src/capabilities/` 薄适配现有 move/follow/flee/swim/walk_through_door/turn/shield/interact/inventory/sort/equip/toss/eat，并补 dig/place/collect/attack/select_tool；区域/保护方块/允许清单/丢弃授权/攻击半径校验、写后核对、取消与 `AbortSignal` 传播、`createObserver`；新原语默认关闭（fail-closed）。
- [x] **T3 Python 薄桥接**：`player_client.py` 任务接口；`tasks.py` 迁移 v7 增加 `run_id/task_name/task_params/run_status` 与 `attach_run/set_run_status/apply_run_result`；`skills.py` 任务目录/提交/查询；`main.py` `mc_character` 新增 `task_catalog/task_submit/task_status/task_cancel`；`_send_character_stop` 有 `run_id` 时优先走 `/tasks/cancel` 并保留 `/stop` 兜底；状态 `SCHEMA_VERSION=7`。单测全过；**未重载、未实机**。
- [ ] **T4 竖切一（移动 + 伐木）**（代码与单测完成；**隔离服闭环与抢占恢复证据待服主批准测试服，未验证**）：新增 `src/tasks/builtins/` 与 `scan` 只读原语；注册 `move.to`、`inventory.unload`、`woodcut.gather`；`runtime.js` 默认注册内置任务；`scope.js` 增加 `places`、区域 `name` 别名与 `discard_items`；Python `player_client.regions`、`skills.submit_task` 只按申请的 `region/place` 语义参数解析并下发最小 scope，未登记 ID 在提交前拒绝；`player_client.task_run` 支持可选 `scope`。`move.to` 续用 `/tasks/run`，`woodcut.gather` 需 `MCAGENT_CAPABILITIES` 显式启用新原语（默认隐藏）。单测见 `dev-log.md`；隔离服实机闭环、26.3 方块扫描/挖掘/拾取与防御抢占恢复仍待验证。
- [ ] **T5 平地闭环**：`terrain.flatten` 小区域（脚本算坐标、按方块选工具、挖填、清理、流体/保护方块阻塞）。
- [ ] **T6 挖矿闭环**：`mine.collect`（授权范围可见矿物、工具、拾取、背包、复杂地形与怪物）。
- [ ] **T7 LLM 调控**：任务目录给模型、仅含已注册任务名与语义参数的计划提交、有限升级选项、调用次数与预算验证（循环内模型调用为 0）。
- [ ] **T8 机械/蓝图地基**：蓝图 + 锚点 + 朝向编译为坐标表，逐块放置与核对；LLM 不填坐标清单。
- [ ] **T9 鞘翅预研（独立门禁）**：隔离服连续 3 次验证起飞/航向/高度/烟花/落点；不通过记不支持，不阻塞其他项。
- [ ] **T10 验证与记录**：各阶段隔离服证据、回退与 `dev-log` 更新；正式验收仍由验收助手独立复核。

## F. ADR 0002 自底向上里程碑（2026-12-20 起；详见 ADR 0002）

- [ ] **M1 原语导入**（代码与单测完成；**隔离服已冒烟，剩 `attack/select_tool/collect/look_at` 无独立 HTTP 入口未实机**）：安装锁定 `mineflayer-tool@1.2.0`/`collectblock@1.6.0`/`pvp@1.3.2`/`auto-eat@5.0.3`/`armor-manager@2.0.1`（MIT）；新增 `src/primitives/*` 薄包装，`dig/place/attack/select_tool/collect/eat` 接入生态包并保留 scope/写后核对/取消/失败原因；新增 `look_at` 原语；`/tasks/status` 暴露 `result_reason`。单测 141 通过；L2 批量冒烟 37/42（证据 `evidence/l2-smoke-2026-12-20/`），`eat` 成功路径已复测通过；待通过启用能力的 `woodcut.gather` 等任务覆盖 `collect/select_tool/scan/dig` 与 `attack`。
- [ ] **M2 L2 核心动作**（代码与单测完成；**隔离服 11 动作已冒烟通过**）：`src/skills/l2/` 落地 `go_to/dig_block/place_block/open/take/put/craft/equip/eat/observe/close` 与统一回执、`/l2/actions`、`/l2/run`；`craft` 改为窗口点击逐次合成并含缺料清单与工作台需求；容器存取改读窗口背包区；26.3 组件物品 legacy nbt 清理（`item_compat.js`）；未移植 mc_claw 配方树、未封装 `smelt`。
- [x] **M3 L2 扩展与暴露**（暴露部分已重载并完成真实对话复核；写动作未成功实测，服主决定暂缓点坐标式交互，等方块感知/语义目标改进）：插件原生元工具 `mc_actions/mc_do/mc_observe/mc_task` 已对接 `/l2/actions`、`/l2/run`、`/tasks/*`（`mc_character` 过渡保留）；`mc_do` 写动作按目标坐标下发最小授权区域、越界 Python 拒绝；`go_to` 支持 `place` 与超时位置核对；`skills/l2` 的 `go_to` 按真实移动结果报失败。未做：`build_platform`/`clear_area`（拆 Blockhead terrain/building）；`mc_character` 退役需等元工具覆盖 `say/commission/offline/online/follow` 等旧动作后再评估。
- [ ] **M4 任务模板**：`woodcut.gather` 底层改 `collectblock`，按需移植 Blockhead/MineAstr 技能。
