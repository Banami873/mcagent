# 代码健康与一致性审查 + 整改方案（2026-12-27）

范围：`astrbot-plugin`、`mcagent-body`、`fabric-mod` 三个仓库的源码与交付元数据（`metadata.yaml`、`fabric.mod.json`、`_conf_schema.json`、各 README），以及 `TODO.md`、根 `README.md` 的对外口径。全部结论来自对 2026-12-27 15:30 前后工作区代码的只读核对；未运行全量测试，未做实机。

## 一、问题清单

按影响从重到轻。每条都给出证据位置，供改完逐条核对。

### A. 架构契约（影响正确性）

**A1. 写入口闸门只有单向。**
- 现状：`server.js:77-86` 的准入只问内核 `admit('write')`，而 `kernel.js:604-618` 只看有没有活动或暂停的任务。单步写（`/move`、`/l2/run go_to` 等，`server.js:98-171`、`:193`）在执行期间没有在核心里登记，内核 `active` 仍为空。
- 后果：长跑的单步写执行中，提交任务能通过 `admit('task')` 直接启动，同时发第二个单步写也能通过，二者与在跑的单步写并发操作同一个角色。上一轮报告只堵住了「任务在跑 → 单步写被拒」，反方向没有堵。
- 测试缺口：现有用例（`test/server.test.js:424`、`:474`、`:501`）只覆盖「任务占用 → 写被拒」，没有反方向。

**A2. `confirmed` 字段有生产方，没有消费方。**
- 现状：`collect` 返回 `ok: true, confirmed: <bool>`（`capabilities/index.js:1505-1520`），但 `woodcut.js:286` 的 `await ctx.act('collect', ...)` 不读 `confirmed`；`mine.collect` 同样没有读。只有 `farm.js:389`、`livestock.js:319/536/567` 消费了它。
- 后果：捡不到东西时 `collect` 仍 `ok: true`，「发起即成功」在任务层依旧成立，与 `ARCH-REFACTOR-REPORT` 里「woodcut 调用 collect 一个都没捡到也收到 ok:true」的问题相同。

### B. 接口一致性

**B1. 三条通道三种回执形状。**
- 能力层（任务与 L2 内部调用）统一为 `{ok, reason, state}`（`capabilities/index.js:1622-1637`）。
- `/l2/run` 返回 `{ok, action, status, summary, reason, at, data}`（`skills/l2/index.js:355`）。
- `mc_character` 走的 12 个 L1 HTTP 写路由直接透传 `session.*` 的原始对象（`server.js:99`、`:108`、`:157` 等），没有经过能力层包装。

**B2. 两套模型工具入口语义重叠。**
- `mc_character` 仍有 26 个动作（`main.py:936` 起的名单），其中 `go`、`turn`、`equip`、`toss`、`eat`、`task_catalog/task_submit/task_status/task_cancel`、`focus_*` 与 `mc_actions`/`mc_do`/`mc_task`/`mc_focus_end` 重叠；`main.py` 另导出 10 个 `mc_*` 工具。
- 现状是两套都保留，靠提示词和测试约束模型别混用（`TODO.md` 曾把「与 mc_character 未混淆」列为验证点）。`ARCH-REFACTOR-REPORT` 的 Q2 建议把 `mc_character` 标为过渡冻结，但没有落地：`mc_character` 仍在随功能加动作。

**B3. 中文行为名与失败原因的映射不完整，且分散在多处。**
- `labels.py` 的 `TASK_LABELS` 有 16 个任务名，注册任务实际 17 个，缺 `place.station`，会回退显示英文任务名（`labels.py:49-55`）。
- 失败原因中文文案在 `notifications.py`，对照 `reasons.js` 的 31 个枚举有 12 个未覆盖（`block_not_allowed`、`capability_unavailable`、`food_full`、`no_held_item`、`no_open_window`、`not_connected`、`not_food`、`not_found`、`not_interactable`、`target_occupied`、`unsupported_target` 等），显示时可能落到英文键。
- `combo.py:27-36` 另有一套自己的原因集合（`TRANSIENT_REASONS` 等），与 `reasons.js` 不共享来源，新增失败原因时要改三处。

### C. 规模与职责堆积

**C1. `main.py` 4500 行。**
- 结构：49 个顶层函数（第 170 到 1245 行几乎全是模块级辅助函数）+ 1 个 `MCAgentPlugin` 类 97 个方法；从 `mcagent` 各模块导入 87 个符号。
- 最大的几块：`_run_character_action` 230 行、`on_llm_request` 203 行、`_build` 173 行、`_enter_mc_chat_llm` 142 行、`_maybe_run_autonomy` 119 行、`on_ops_traffic` 104 行。
- 已经装进 `mcagent/` 的模块有 40 个文件、约 1.47 万行，但三块本应属于模块的逻辑仍留在 `main.py`：
  - 待唤醒队列约 600 行（`main.py:393-830` 的 `_pending_wake_queue`、`_enqueue_pending_wake`、`_flush_pending_wakes`、`_mark_wake_failure`、`_publish_merged_wake` 等），与 `mcagent/wakes.py` 并存；
  - MC 公屏回合窗口约 150 行（`main.py:285-355`、`1640-1685`）；
  - 工具参数解析器约 150 行（`main.py:1019-1128` 的 `_tool_*_arg`）。
- 影响：改一个功能要看 4500 行的文件，函数依赖插件实例状态靠 `plugin: Any` 传递，测试只能整插件实例化。

**C2. `mcagent/skills.py` 3255 行。** 单个 `CharacterSkills` 类同时承担地点登记、任务提交与进度、L2 动作转发、参数归一化、回执转中文、审计，与 `main.py` 的回执格式化也有重复。

**C3. `mcagent-body` 的大文件。** `session.js` 2201 行、`tasks/builtins/terrain.js` 1967 行、`capabilities/index.js` 1674 行、`building/slice.js` 994 行。12-26 报告已把 `terrain.js` 拆分列为「单独放一档」，本轮不纳入必改。

### D. 配置、元数据与文档过期

**D1. 插件元数据 `metadata.yaml` 的描述过时。** 仍是「AstrBot × Minecraft 受控管理插件：LLM 与非 LLM 流量分流、受控指令白名单、QQ 私聊审批、双向聊天桥接与审计」，没有角色、任务、自主活动、专注目标、记忆与人格这些现在的核心定位；`version` 仍为 `0.1.0`。

**D2. 模组 `fabric.mod.json` 描述与 README 过时。**
- `description` 仍是「AstrBot × Minecraft 受控管理模组：WS 链路、命令守卫、查询与聊天事件」，未提审批通道、地点登记、mono 玩家事件，仍停在「管理模组」的旧定位。
- `fabric-mod/README.md:5-9` 写的 JDK/Gradle 路径是 `E:\tmp\mcenv`，而 `build.sh` 已改为 `E:/tools/mcenv`；写「30 个单测」，`src/test/java` 现有 61 个 `@Test`；「尚未在真实 26.3 服务端启动验证」一句若已在隔离服或正式服跑过就与事实不符（待服主确认，未擅自改）。

**D3. 配置项死开关与过时说明。**
- `features.knowledge`：`_conf_schema.json:298-302` 写「预留：知识库；阶段 5 接入；运行开关保持关闭」，但 `knowledge.py` 已有 336 行实现，而整个插件（除 `config.py` 解析外）没有任何地方读取 `features.knowledge` —— 开关没有消费者，描述也停在预留状态。
- `limits.event_queue_max`、`limits.max_inflight_requests`：描述自己写着「预留背压参数」，代码里只在 `config.py` 定义和校验，没有队列或并发限制使用它们。

**D4. 对外口径与代码漂移。**
- 根 `README.md:13` 写「15 个内置任务」并列出 15 个名字，注册任务实际 17 个：漏 `place.station` 与 `build.design`。
- `README.md` 的「当前状态」停在 2026-12-26，12-27 的 `mc_tell_user`/`mc_focus_end` 工具、35 个原子能力、蓝图任务都没写。
- `TODO.md:3` 仍写「6 个内置任务与 11 个 L2 动作」；`:17` 的普通成员工具清单没有 `mc_tell_user`/`mc_focus_end`；E 节开头保留着 12-20 的「业务代码尚未开始」原句（虽有 12-27 补充说明，但首句仍会被误读）。
- `ARCH-REFACTOR-REPORT` 写 28 个白名单路由，`server.js` 现在 33 个（新增 `/tasks/catalog`、`/tasks/needs*`、`/l2/actions` 等）。
- `mcagent-body` 的 35 个能力数字与 README 一致（已核对），这一项不需改。

**D5. 根仓库脏项。** 根仓有未跟踪的 `data/` 目录（`cmd_config.json`、`t2i_templates`、`temp`，不是 `.gitignore` 忽略的运行产物），要不要纳入或不跟踪，需服主定。

## 二、整改方案

顺序按「先正确性、再一致性、最后结构」；每一步单独提交、单独验证，不合并成大改。

### 第 0 步：写占用登记（补 A1）

- 做什么：在任务内核新增写占用持有者（`beginWrite(name)` / `endWrite(token)`），`admit('task')` 与 `admit('write')` 都检查它；`server.js` 的每个写路由和 `/l2/run` 的非 `observe` 动作在准入通过后持有占用，`finally` 释放（超时、abort、报错都走 `finally`）。
- 拒绝时的形状沿用现有 409：`{error:'busy', reason:'write_in_progress', active:{task:'<动作名>'}}`，插件侧照旧转成「谁在占用」的中文提示。
- 不改什么：不改抢占策略、不改单步写规则（空闲才放行），不改自保反射。
- 验收：`node --test test/server.test.js test/tasks-kernel.test.js` 新增两类用例——（1）单步写进行中提交任务返回 409 且任务不启动；（2）单步写进行中第二个写路由返回 409，结束后恢复可写。

### 第 1 步：让任务消费 `confirmed`（补 A2）

- 做什么：`woodcut.gather` 调 `collect` 后读 `confirmed`，为 `false` 时记一次重试或把该轮记为「未确认拾取」并在任务结果里如实带出；`mine.collect` 同样处理。与 `farm.js`、`livestock.js` 现有的写法对齐。
- 不改什么：不改 `collect` 内部实现与确认窗口时长（先看实机数据再调）。
- 验收：新增单测（替身会话模拟「实体消失但背包未增加」）；`node --test test/tasks-builtins.test.js test/tasks-mine-collect.test.js` 通过。

### 第 2 步：元数据、配置与对外口径清理（补 D 类）

- `metadata.yaml` 描述改为现状（mono 角色、任务、自主与专注、记忆与人格、受控管理并存）；版本号是否升由服主定。
- `fabric.mod.json` 描述与 `fabric-mod/README.md` 状态段按现状重写（路径、单测数、真实服务端验证状态以服主确认的事实为准）。
- `_conf_schema.json`：`features.knowledge` 二选一——要么接入消费端，要么标成「未接入，保留开关」并去掉「阶段 5」字样；`limits` 两个预留参数同样标清或删除。
- 根 `README.md`、`TODO.md` 口径按代码更新（17 个任务、10 个工具、`mc_character` 过渡冻结的定位、删除会误读的首句）。
- 验收：只改文字不改逻辑；`pytest tests/test_config.py tests/test_tools.py` 通过。

### 第 3 步：中文名称与原因映射单一来源（补 B3）

- 任务中文名不由插件硬编码：任务目录从 sidecar `/tasks/catalog` 取，插件只保留缺省回退；或至少补全 `place.station` 并加一条单测，保证 `TASK_LABELS` 键集合等于注册任务集合。
- 失败原因中文只在 `notifications.py` 维护一张表，补齐 `reasons.js` 全部枚举；`combo.py` 引用同一份集合，不再自建。
- 验收：新增一致性单测（或脚本）对比 `TASK_LABELS` 与任务注册数、`reasons.js` 与中文表；`pytest tests/test_labels.py`（如有）通过。

### 第 4 步：拆分 `main.py`（补 C1）

按职责把与插件实例无关的代码搬回 `mcagent/`，`main.py` 只保留插件装配、AstrBot 钩子和 10 个工具方法：

1. 待唤醒队列（约 600 行）→ `mcagent/wake_queue.py`，与 `wakes.py` 合并或分层；
2. MC 公屏回合窗口 → `mcagent/mc_chat_flow.py`；
3. 工具参数解析器 → `mcagent/tool_args.py`；
4. 命令回执与观察文本格式化（`_format_command_result` 等）→ `mcagent/tool_output.py`。

每次搬一块：先搬函数与测试、再改 `main.py` 调用，单独提交；搬完 `pytest tests/test_tools.py tests/test_autonomy_wiring.py tests/test_focus_wiring.py` 通过。目标不是行数指标，而是 `main.py` 内不再有超过 100 行的辅助函数簇。`skills.py` 的拆分另起一步，不在本步做。

### 第 5 步：回执与入口统一（补 B1、B2）

- 12 个 L1 直通写路由改为经 `capabilities.act` 返回统一 `{ok, reason, state}`，或在 `server.js` 统一包装；同时插件侧相应解析点一并改。
- `mc_character` 退役删除（服主 12-27 定）：先确认原有动作在 `mc_actions`/`mc_do`/`mc_task`/`mc_place`/`mc_tell_user`/`mc_focus_end` 都有对应，再移除工具本体及其动作分发，插件侧提示同步；不再往它上面加任何动作。
- 验收：`node --test test/server.test.js test/l2-actions.test.js`、`pytest tests/test_skills.py tests/test_tools.py` 通过；`_conf_schema.json` 对应提示同步。

## 三、不做与需确认

- 不引入新依赖，不重写能力内部实现，不动 `terrain.js` 拆分（另档）。
- 实机复测与重启服务需服主另行批准；本方案所有步骤先用单测验证。
- 需服主确认：（1）模组是否已在真实 26.3 服务端运行过（决定 README 该句怎么改）；（2）根仓 `data/` 目录是否纳入版本管理。
- 服主已定（2026-12-27 15:53）：`mc_character` 可以删（不只是冻结，进入退役删除）；`features.knowledge` 与 `limits.event_queue_max`/`max_inflight_requests` 三个预留项要正式接入实现，不删除、不只改描述；根仓 `data/` 目录去留待定，按需求再定。

## 四、施工状态（2026-12-27 晚）

服主决定“一次性全部做完”，以下已实施并通过定向测试，均未实机、未正式验收：

- **写入门禁（A1）**：任务内核新增 `beginWrite`/`endWrite` 写占用；`admit` 与任务/单步写均检查；`server.js` 12 个写路由与 `/l2/run` 写动作通过 `withWriteClaim` 占位并在 `finally` 释放；单步写占用时拒绝返回 `409 busy`、`reason: write_in_progress`。新增内核与 HTTP 两个测试。
- **完成判定（A2）**：`woodcut.gather` 读取 `collect` 回执的 `confirmed`，未确认时原地重试一次，仍未确认返回 `blocked` / `collect_unconfirmed`，不再报成功；插件中文原因表补 `collect_unconfirmed`。
- **回执统一（B1/M2）**：12 个 L1 写路由成功回执统一为 `{ok, reason, state}`；插件 `player_client` 自动解包 `state`，既有调用方不改；`busy` 提示新增单步写占用分支。
- **界面文案与文档（B3/D）**：补 `place.station` 中文名与 11 个缺失失败原因；`metadata.yaml`、`fabric.mod.json`、`fabric-mod/README.md`（路径与单测数）、根 README、TODO、`_conf_schema.json` 过时文字已改（模组 README 的“尚未在真实 26.3 服务端启动验证”一句保留待服主确认）。
- **死开关接入（D3/M3）**：`features.knowledge` 开启时装配 `KnowledgeService`、读取数据目录 `knowledge.json` 配方快照，并注册 `mc_knowledge` 工具（recipe / missing / experience / remember）；`limits.event_queue_max` 约束自主回合入队；`limits.max_inflight_requests` 约束执行后端并发 HTTP 请求（信号量）。对应新增测试。
- **mc_character 退役（M4）**：不再注册为模型工具（内部方法保留作旧动作分发实现）；旧角色动作（say/offline/online/follow/stop/flee/turn/swim/shield/toss/interact/sort_inventory/inventory/status/commission/go）由 `mc_do` 承接并列入动作目录；长期目标 set/status/pause/resume/stop 并入 `mc_focus_end`（默认 action=end 行为不变）。
- **拆分大文件（M5）**：`main.py` 顶层辅助搬到 `mcagent/wake_queue.py`、`mcagent/mc_chat_flow.py`、`mcagent/tool_args.py`、`mcagent/tool_output.py`；`skills.py` 顶层纯函数搬到 `mcagent/skills_format.py`；`main.py` 约 4600 → 4020 行，`skills.py` 3256 → 2850 行；`CharacterSkills` 类内方法未拆。
- **测试**：执行层 `npm test` 472 passed；插件相关 pytest 定向集通过（含 tools / focus / autonomy / context / skills / knowledge_wiring / player_client 等）。
- **未验证**：所有改动未上隔离服实机；`knowledge.json` 配方快照需服主另行提供，未提供时工具如实返回“无法确认”；M3 的事件队列上限只作用自主回合入队（AstrBot 队列本身未全局限流）。
