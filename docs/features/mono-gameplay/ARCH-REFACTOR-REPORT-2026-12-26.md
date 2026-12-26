# 架构审查与重构方案完整报告

日期：2026-12-26
状态：**设计定稿快照，后续代码已按方案实施**。本报告写于实施之前（当时 pvp 改动未提交、各检查点未落地），正文中的行号、「待拍板 Q1–Q7」和「现状」描述对应报告写作时点；报告里建议的默认选项已被采纳（保留直达写但加准入、`mc_character` 标过渡、单步写不抢占、审批流只出方案、`combat.defend` 不任务化、eat/sort 并入确认）。实施顺序、进度与验证结果以 [`ARCH-REFACTOR-PLAN-2026-12-26.md`](ARCH-REFACTOR-PLAN-2026-12-26.md) 和 [`dev-log.md`](dev-log.md) 为准。隔离服直接调用层实机复测已于 2026-12-26 完成（见 [`evidence/refactor-verify-2026-12-26/`](evidence/refactor-verify-2026-12-26/)），暴露的 `woodcut` 既有问题等未决项已如实记录、留待后续处理。另注：7.3 第 3 步提到的「第六节映射表」当时在对话中给出、未附进本报告正文，最终各能力的 `state` 字段以实现代码 `mcagent-body/src/capabilities/index.js` 为准。
依据：根仓库 `E:/mcagent` 当时工作区代码；`docs/features/mono-gameplay/ARCH-AUDIT-2026-12-26.md`；四份外部参考（均已按指定 commit 读取原文）。

---

## 一、这份报告回答什么

这份报告要回答三个问题。第一，这个项目现在是什么样子，哪些地方已经做对、哪些地方有缺陷，缺陷是从哪里来的。第二，我们为每个缺陷各找了一份外部参考，参考原文说了什么，我们打算取哪一条、不取哪一条、为什么。第三，按这套方案重构之后，系统会变成什么样子，每一步改什么、怎么验证、哪些事本轮不做，还有哪些事需要你拍板。

这份报告里不省略前提：凡是「我们约定不做」的事、凡是「还没决定」的事、凡是「工作区里存在的干扰项」，都会写明。报告中的行号以 2026-12-26 当天工作区代码为准，动手改代码之前会再核对一次。

---

## 二、先统一几个说法

- **执行后端**：真正操作 Minecraft 角色的那个进程。本项目是 `mcagent-body`，一个跑在 Node 上的 mineflayer sidecar；AstrBot 插件通过本机回环 HTTP 调用它。旧的 MCC 桥接已经冻结，只作降级通道。
- **L0 常驻反射**：不需要模型参与、随时可能打断其他动作的安全层，例如自动进食、危险规避、自保反射 `self_defense`。
- **L1 原子能力**：`mcagent-body/src/capabilities/index.js` 里的 23 个最小动作（13 个基础能力加 10 个新能力），每个都做权限检查、参数校验、完成判定，是「动作」这一层。
- **L2 动作**：`mcagent-body/src/skills/l2/index.js` 里的 11 个动作（go_to、dig_block、place_block、open、take、put、craft、equip、eat、close、observe），模型通过 `mc_do` 直接调用，是模型能看见的「基本操作」层。
- **内置任务**：`mcagent-body/src/tasks/builtins/` 里的 6 个脚本化任务（move.to、inventory.unload、woodcut.gather、terrain.flatten、build.structure、craft.item），由任务内核调度，是多步、可恢复、可抢占的「脚本」。
- **任务内核**：`mcagent-body/src/tasks/kernel.js`。它管理「同一时刻只有一个任务能占用身体」，负责优先级比较、抢占、暂停与恢复、任务事件与状态查询。
- **租约**：内核里「当前哪个任务有权操作身体」这件事的记录。当前活动任务叫 `active`，被暂停的任务放在 `suspended` 栈里。
- **回执**：每个动作返回给调用方的结构化结果。项目统一的回执形状是 `{ok, status, summary, reason, at, data}`，失败时 `reason` 取 `primitives/reasons.js` 里的枚举。
- **见证与确认**：一个动作「被服务端看见发生了」（见证）和「动作造成的结果被核对过」（确认）是两件事。这份报告的一个核心结论就是：我们现在把这两件事混成了一个恒为真的 `verified: true`。
- **优先级带**：`tasks/registry.js:6-13` 定义的六档，从高到低是 safety 1000、self_preserve 900、defense 800、user 500、maintenance 300、autonomous 100。

---

## 三、前提与边界

这些前提在四份参考的取舍里都成立，后面的方案不违反它们。

1. **不新增依赖**，不引入新库，不改 `package.json` 的依赖清单。
2. **不重写能力的内部实现**。这次改的是接口形状、判定时机、状态清理和准入位置，不是把 mineflayer 相关逻辑推倒重来。
3. **参考只取契约思路**。不整体移植参考仓库的代码，不照搬它们的目录结构和命名风格，不引入它们的工具链（例如 cairn 的 advisor 循环、dregg 的 Lean 证明后端）。
4. **不触碰工作区里未提交的 pvp 改动**。当前工作区有 9 个已修改文件和两个未跟踪文件（`src/pvp.js`、`test/pvp.test.js`），属于另一条工作线，重构时不会改动它们，也不会把它们混进提交。
5. **文档以代码实际行为为准**。凡是文档和代码矛盾的地方，先记录矛盾，方向由你拍板后再改文档。
6. **每一步只做一件事**：改代码、跑定向测试、同步受影响文档、报告进度、等你确认，再进下一步。
7. **本轮不做的事**：不新增任务或能力，不实现管理员审批流（只出接口形状），不删除 L2 或 L1 的写入口（是否删除取决于问题 Q1 的拍板），不拆分 `terrain.js`。
8. **测试方式**：sidecar 用 `node --test test/<文件>.test.js`，插件用 `E:/miniforge3/python.exe -m pytest -p no:cacheprovider tests/test_<文件>.py`；默认只跑与改动直接相关的测试，不擅自跑全量。

---

## 四、现状

### 4.1 三个仓库各做什么

根仓库 `E:/mcagent` 下有 `mcagent-body`（执行后端）、`fabric-mod`（Fabric 服务端模组）、`docs`（设计与实机记录）、`testkit`。插件 `astrbot-plugin` 是一个独立的 Git 仓库，位于 `E:/mcagent/astrbot-plugin`。

`fabric-mod` 的职责需要单独说清楚，因为它和这次发现的「假人残留」有关。按现有代码，模组做四件事：按命令策略表守卫受控命令、把操作写入审计日志 `logs/mcagent-audit.jsonl`、把聊天和玩家进出等事件上报给插件、提供只读查询（`status`、`players`、`player`）。模组里没有任何假人执行器，`Protocol.CAPABILITIES` 里也没有 `bot.*` 能力，RPC 分派里没有 `bot.spawn` 之类的方法。它是世界状态的观察者和约束者，不是第二个操控后端。

### 4.2 一条指令现在怎么走

模型这一侧能看到 8 个工具：`mc_status`、`mc_character`、`mc_place`、`mc_actions`、`mc_do`、`mc_observe`、`mc_task`、`mc_command_exec`。

如果模型走「任务」：`mc_task` 提交一个任务名和参数，请求到达 `mcagent-body` 的 `POST /tasks/run`，内核 `launch` 做校验、比较优先级、必要时抢占当前任务，然后启动任务；任务在内部通过 `ctx.act(...)` 调用 L1 能力，通过 `ctx.observe()` 观察世界，通过 `ctx.loop` 控制循环。

如果模型走「单步」：`mc_do` 把 `go_to`、`dig_block` 这类动作翻译成 `POST /l2/run`，L2 层再调 L1 能力；`mc_character` 则直接映射到一组 L1 路由，例如 `POST /move`、`POST /eat`、`POST /interact`、`POST /follow`。

这三条路径的终点都是 `server.js` 里的路由表。当前共 28 个白名单路由：其中 12 个是 L1 写路由（`POST /turn`、`/move`、`/swim`、`/shield`、`/walk_through_door`、`/sort`、`/equip`、`/toss`、`/eat`、`/interact`、`/follow`、`/flee`），1 个是 L2 入口 `POST /l2/run`，其余 15 个是只读查询、控制类（`/stop`、`/quit`、`/login`、`/tasks/cancel`）和聊天。

### 4.3 已经做对的部分

重构不能误伤已经正确的设计，所以先把它们列出来。

**内核的优先级抢占和暂停恢复已经存在。** `kernel.js:620-643` 在提交任务时比较 `active.priority` 和新任务的优先级：新任务优先级不高于当前任务就返回 `busy`，高于当前任务就调用 `preemptActive`（`:550-584`），把当前任务压进 `suspended` 栈、撤销它的本次尝试、以 `preempted` 中止它，然后启动新任务。新任务结束后，`:462` 会调用 `resumeNext()` 恢复被压栈的任务，恢复走的是重新观察世界的路径，不沿用旧路径。自保反射则走另一条专用路径 `pause()`（`:714-754`）和 `resume()`（`:756-767`），在自保占用期间（`active` 为空但 `suspended` 非空），新任务提交在 `:626-631` 被拒绝。

**有一批能力已经做了真正的前后比对。** `dig` 在挖后比较方块名，没变就抛 `verification_failed`（`capabilities/index.js:570-573`）；`toss` 在丢弃前后数背包，数量差不对就抛错（`:412-424`）；`place` 在放置后核对目标格（`:688-701`）。这些不需要改判定方式。

**自保反射的设计是对的。** `self_defense.js` 在溺水、血量危急、低血量、敌对生物靠近四档威胁下暂停任务并执行逃生，威胁解除后恢复任务；自动反击默认关闭，需要显式开启环境变量并且能力集包含 `attack`。这条符合「反应层不进 LLM」的原则。

**模组的定位是对的。** 如上节所述，它是守卫、审计、事件源和只读查询。

---

## 五、问题清单

### 5.1 写入口没有仲裁

**现象。** 任务提交要经过内核，但 L1 的 12 个写路由和 `/l2/run` 不经过内核，它们直接调用 `session.*` 或 `l2.run`。`server.js:88-145` 的每个写路由都是 `await readJson(req); return session.move(body);` 这样的形式；`/l2/run`（`:150-177`）自己新建一个 `AbortController`，直接调用 `l2.run`。

**后果。** 一个任务正在跑（例如整平地形、砍树），模型同时发一个 `dig_block` 或 `move`，两边会同时操作同一个角色：任务在走向目标，单步动作在改朝向、改主手、开容器，互相破坏对方的前提。模型和任务并发修改世界，这是目标 3（LLM 真实操控）和目标 4（防出错与延迟）共同的缺口。另外，单步动作在 `session` 层有自己的 `busy` 检查（例如 `session.follow` 在 `this.motion` 存在时抛 `busy`），但它只覆盖 motion 冲突，不覆盖「任务正在执行但当前没有 motion」的情况，也不覆盖容器窗口、主手切换这类状态冲突。

**来龙去脉。** 任务内核和租约是为长任务和自保反射先建的；L2 动作层和 `mc_do` 是后来为了让模型能真正操控而加的。两批功能分开做，写路由就没有接进内核，`/l2/run` 当时也只考虑了超时和取消，没有考虑与任务共存。

### 5.2 完成判定在错误的时间点用错误的证据

**现象。** 有三个能力在「动作函数返回了」时就宣布成功，没有等待或核对物理结果。

- `collect`（`capabilities/index.js:947-987`）：返回 `{ok: true, collected, via, verified: true}`，其中 `verified` 恒为真。`collected` 的来源是 `primitives/collect.js` 里「物品实体从 `listDrops()` 里消失了」（`:25`、`:61`、`:103-105`）。实体消失不等于「我捡到了」：掉落物五分钟后会自然消失，可能被别的玩家捡走，也可能因为区块卸载而消失。而且即使 `collected` 是空数组，回执依然是 `verified: true`。
- `interact`（`:361-377`）：交互后只做 `blockAt(bot, pos)` 并检查它非空（`:373-375`），然后 `verified: true`。方块当然还在，门被打开后方块依然是门。这个检查没有核对任何状态变化。
- `follow`（`:291-301`）：`session.follow` 是同步函数（`session.js:1300-1343`），设置 `GoalFollow` 后立刻返回 `{following: true, player, range, request_id, timeout_ms}`，能力层直接透传。它没有确认角色是否真的在靠近、是否到达了跟随距离。

**后果。** 任务层和插件层拿到的回执说「成功」，但实际上什么都没发生，或者结果未知。这属于失败归因里的 C 类（完成判定错误）：任务继续往下走，后面每一步都建立在错误前提上。例如 `woodcut` 砍完树调用 `collect`，即使一个都没捡到也收到 `ok: true`。

**来龙去脉。** 三个能力各有原因。`collect` 的回退路径是为了绕开 mineflayer-collectblock 在悬浮掉落物上卡住的问题（`primitives/collect.js` 开头注释写了这个背景），回退后用「实体消失」当成功标志，于是 `verified` 就成了恒真。`interact` 当时只做了「方块可读」这一层最省事的检查。`follow` 是持续动作，`session.follow` 的语义是「发起跟随并在后台持续」，能力层就照搬了「发起即成功」，没有定义「到达或靠近」的确认窗口。

**同类问题。** `eat` 的回退路径直接返回 `food_after` 而不核对（`:428-434`），`sort` 只按本地记账返回、不回读窗口（`:385-390`），`select_tool` 在没有工具时仍返回 `ok: true, tool: null` 并在 `ok: true` 里夹带 `reason`（`:867-874`），`attack` 的 `verified: true` 也是在已经用 `killed` 表示结果之后重复标注（`:935-943`）。

### 5.3 能力返回形状不统一

**现象。** 23 个能力的返回对象各写各的：`move` 返回 `{ok, moved, result}`，`dig` 返回 `{ok, dig: {...}, verified: true}`，`equip` 返回 `{ok, equipped, inventory}`，`toss` 返回 `{ok, ...res, verified: true}`，`collect` 返回 `{ok, collected, via, verified: true}`，`scan` 返回 `{ok, blocks, count, complete}`。字段名、嵌套层级、是否带 `verified`、是否透传下游结果，都没有统一约定。

**后果。** 调用方（任务层、L2 层、插件）只能逐个能力记住字段名；新加能力时没有模板可循；`verified` 的含义在不同能力里不一样（有的是真比对通过，有的是恒真）。这也让完成判定和状态验证无法统一治理。

**来龙去脉。** 23 个能力是分批加的，最初没有统一的工厂函数，每个实现按当时需要直接返回一个对象。

### 5.4 中断后的状态残留

按审计的 D 类（中断后状态残留），有四处：

- `session.move` 在提前 reject 的分支没有清 `this.motion`（`session.js:863-867`），后续动作会被误判为 `busy`。
- L2 的窗口状态 `state.window`（`skills/l2/index.js:81`）在断线、死亡或窗口关闭后没有清理，`take`、`put`、`close` 依赖 `bot.currentWindow || state.window`，可能对着已经失效的窗口操作。
- `self_defense.stop()` 只清定时器，不中止在途的反击，也不清 `paused` 状态。
- `follow` 被 abort 时不会停止跟随（能力层没有传 `stopOnAbort`，`session.follow` 的 motion 也不会因调用方 abort 而停止）。

### 5.5 隐式依赖

L2 的 `take`、`put`、`close` 不接收窗口参数，依赖「之前有人调用过 `open`，或者别的什么打开了 `bot.currentWindow`」。`craft` 在没有指定 `station` 时会隐式在附近 4 格找工作台。`place` 在缺省 `item` 时用主手物品。`eat` 不传 `item` 时自选背包里第一种食物。这些都让「同样的调用参数可能得到不同结果」，违反「输入全部显式传参」的验收标准。

### 5.6 文档漂移与模组残留

文档漂移有 13 条，记录在 `ARCH-AUDIT-2026-12-26.md` 的 F 节，最需要处理的是 `TASK-FRAMEWORK.md` §9（说 LLM 看不到原子动作，与现状矛盾）、`mcagent-body/README.md` 缺自保环境变量和若干依赖、`TODO.md` 的测试计数和勾选过时。

模组残留是这次新发现的一类，它的性质是「旧设计的文字和配置还在，代码没有」。残留清单：

| 位置 | 残留内容 | 处置 |
|---|---|---|
| `ModConfig.java:70-76` | `Limits` 的 `max_bots`、`bot_radius`、`items_per_organize`、`actions_per_tick` 四个字段零引用 | 删除；`chat_max_length` 保留，`validate` 在用 |
| `ModConfig.java:78-82` | `Features{probe, executor, registry_export}` 整个类零引用 | 整类删除 |
| `ModConfig.java:275` | `validate` 仍在校验 `max_bots`、`bot_radius`、`actions_per_tick` | 随字段一起删 |
| `config/mcagent.example.json:34-45` | 对应的 `limits` 和 `features` 段 | 同步删除 |
| `fabric-mod/README.md:112-113` | 「预留给 M5/M6」「预留开关」 | 删这两行 |
| `protocol/PROTOCOL.md:256` | 预留方法里的 `bot.*`、`container.*`、`entity.feed`、`world.query`、`recipe.get`、`registry.manifest` | 删除；同句的 `approval.prompt` / `approval.reply` 已实现，移到正式方法表 |
| `protocol/PROTOCOL.md:150`、`:319-322` | 称 `approval.mc@1`「P0 不实现、不注册」 | 与 `Protocol.java:44` 实际注册矛盾，改写 |
| `Protocol.java:32` | 注释说 `approval.mc@1` 尚未实现 | 与 `:44` 矛盾，改注释 |
| `PROTOCOL.md:268` | `is_bot` 注释为「假人/系统消息为 true」 | 实际语义是 `identity.mono_players` 命中，即 mono 自己的角色；改为「mono 玩家为 true」，`:188` 示例名 `bot_alex` 一并改 |
| `McQueryService.status()` 的 `bots` 字段 | 字段名像假人列表，实际是 mono_players 命中者 | 改名有兼容风险，只在文档注明语义 |
| `_conf_schema.json:213-217` | `fallback_to_mc` 的提示写「P0 未实现」 | 过时，先核对实际接线再改措辞 |
| `_conf_schema.json:311`、`:314` | 描述与提示仍写「MCC 桥接」「需要本机运行 MCC 与 mcc-remote-bridge」 | 改为 mcagent-body |

**来龙去脉。** 早期设计里模组端有 M5/M6 的假人执行器与探针计划（`docs/design-brief-review.md`、`progress-2026-12-18.md` 都提到过），后来 ADR 0001 把执行后端定为独立的 mineflayer sidecar，假人执行器没有写代码就冻结了，但配置字段、协议里的预留方法和「假人」措辞没有清理，一直留到现在。

**删除字段是安全的。** `ModConfig.load` 用 Gson 默认解析（`ModConfig.java:141-145`），Gson 默认忽略未知字段，所以已经部署的旧配置文件不会因为删字段而启动失败，只是下次写回时这些键会消失。

---

## 六、四份参考：原文说了什么，我们取什么、不取什么

### 6.1 baritone-ts（`nuxdie/baritone-ts`，`docs/processes.md`，commit `f9dd747`）

**原文说了什么。** 它把高层行为（挖矿、战斗、建造、农场等）做成 process，由 `ProcessManager` 统一管理：`register`、`activate`、`deactivate`、`getActive`，同一时刻只有一个 process 处于 active；注册时可以带 `{ priority }`，高优先级的 process 可以打断低优先级的；process 有 start、pause、resume、stop、complete、error 生命周期事件；process 在每个 tick 的 `onTick()` 里返回 `{goal}`、`{idle}` 或 `{complete}`。

**对应缺陷。** 5.1 的写入口没有仲裁。但要修正一点：我们的内核**并不缺**优先级抢占，`:620-643` 已经按优先级带比较并抢占。缺的是这套判据只对任务提交生效，对直接写动作不生效。

**取哪条。** 取「提交时声明优先级、同一时刻只有一个活动者、高优先级可以打断低优先级」这个结构，用来把内核已有的判据推广到写入口。内核已有的 `preemptActive` 压栈和 `resumeNext` 恢复保持不动。

**不取哪条。** 不取 `onTick` 返回 goal/idle/complete 的拉模型，因为我们是 async/await 加 AbortSignal 的长任务，改成 tick 模型要重写 6 个内置任务。不取 `register`/`activate`/`deactivate` 三段式 API，因为内核已有 `submit`、`start`、`cancel`、`pause`、`resume`，不引入第二套接口。不取它 100/50/25 的数值刻度，因为我们的优先级带已经被测试依赖。另外，它的文档本身有一处没有写清：「同一时刻只有一个 active」，但 Guard Bot 示例同时激活了 follow（50）和 combat（100），而且没有定义被抢占的低优先级进程是暂停等待恢复还是被销毁。这一点不取，语义以我们内核现有实现为准。

### 6.2 mine-ai-mcp（`aibengineering/mine-ai-mcp`，`docs/mcp/concepts.md`）

**原文说了什么。** 那一节回答「为什么回执会说计数未确认」：mineflayer 在服务端发来的第一个见证包上就 resolve 动作（吃东西是 entity status 的 `consume`，放置是目标格子的 block update），而重画背包槽的包要晚一个 tick 左右，所以在动作后的下一行去数物品，读到的是动作前的数量，吃东西的回执会读成「1 变成 1」。因此每个要计数物品的回执都等待它期望的计数出现（`settleInventoryCount`），等待只有几个 tick，因为「说不清背包里有什么时应当快速说明，而不是拖住模型」。等待结束时观察到的值叫 `inventoryAfter`，`confirmed` 表示等待以哪种方式结束：`true` 是服务端送来了期望计数，`false` 是截止先到。`false` 只表示这个数字是最后看到的值、不是结论，绝不表示动作失败。动作本身是否被看见，仍由原来的见证字段（`consumed` 或 `placed`）报告。

**对应缺陷。** 5.2 的三个弱完成判定。

**取哪条。** 取「见证与确认分离」：动作是否被见证由原有字段报告，结果是否被确认由 `confirmed` 报告。取「`confirmed: false` 不表示失败、不抛 `verification_failed`」，由任务或插件决定重试还是降级。取「等待窗口是几个 tick 或几百毫秒量级」，不拖住模型。字段命名用我们回执的 snake_case 惯例（`inventory_after`、`state_after`、`distance_after`），不照搬它的 camelCase。

**不取哪条。** 不引入它的 `settleInventoryCount` 工具模块和 watcher 目录结构，等待逻辑就地写在对应能力的验证里。不引入它的 `rationale`、`response_format` 协议参数。不引入它的前台锁和 `[ACTION_BUSY]` 机制，那是 5.1 的事。不把 `confirmed: false` 做成抛错。不把 `inventoryAfter` 这个名字套到非库存动作上。

### 6.3 cairn（`VasilisDragon/cairn`，`CONTRIBUTING.md`，commit `9d87f4b`）

**原文说了什么。** 三层循环：反应层每个物理 tick 运行、无 LLM、硬编码、有硬中断优先级；技能执行器每个动作运行、确定性地一次只执行一个技能、按顺序队列；顾问层由 LLM 做规划，只在技能失败或任务检查点触发。模型只是规划者，从冻结的技能词汇表发出结构化调用，不写代码、不驱动底层、不碰反应层。每个技能返回 `{ ok: boolean, reason: string, state: <world-state snapshot> }`，其中 `ok` 是状态验证的结果，`state` 是执行后的世界快照。反应层可以中断并暂停当前技能：`acquire('skill')` 在反应层持有令牌时返回 null，技能返回 `{ preempted: true }`，之后恢复；技能通过 `ctx.callState` 跨抢占保留状态。世界快照的字段是 position、health、food、saturation、inventory、nearbyHostiles、timeOfDay、currentSubtask、remainingQueue。

**对应缺陷。** 5.3 的能力返回形状不统一。

**取哪条。** 取三键形状 `{ ok, reason, state }` 本身，23 个能力全部收敛到它。取「`ok` 是状态验证的结果，不是函数没抛错」。取「技能是薄包装、反应层硬中断不进 LLM」——这条只作为自保反射定位的佐证，不改代码。

**不取哪条。** 不取冻结技能词汇表和顾问层的队列与重规划循环，因为我们有 L2 动作目录和任务内核，模型入口另有 `mc_do` 和 `mc_character`。不取全量世界快照字段，因为我们已经有 `createObserver`（`capabilities/index.js:1003` 起）和 L2 `observe`、`mc_observe` 专门产出世界快照；每个动作再带一份全量快照既重复，又会撑大经 `/tasks/status` 暴露的回执（`viewResultData` 会截断）。不取 `ctx.callState`，因为我们的能力是薄包装、无状态，任务状态在任务层（`suspended` 栈加 `state.stale` 重观察）。不取 `pathfinderOwner` 的 `acquire('reactive')` / `acquire('skill')` 令牌模型，因为 5.1 的检查点方案用内核租约加准入函数，不再加第二套令牌。不取它的 `logout`、`build_from_schematic` 技能清单。

### 6.4 dregg/harness（`emberian/dregg`，`harness/README.md` 与 `harness/src/governor/governor.js`）

**原文说了什么。** 循环是「观察世界、模型提 action、governor 决定、admit 才应用、refuse 则世界不变」。seam 是 `governorDecide(ctx)`，入参 `{world, nextWorld, proposal}`，返回 `{admit, reason, backend}`；`proposal` 对 governor 不透明，它只对动作前后的状态投影做判定（`govStep`：执行后是否保住 floor）。关键性质是下游只看得见被 admit 的 move，actuator 只在 admit 分支可达。

**对应缺陷。** 5.1 的写入口缺少准入检查点。

**取哪条。** 取「所有写入口先过一个 admit/refuse 函数，拒绝即世界不变」这个位置和性质，落成「写路由不经 `admitWrite` 就够不到 `session.*`」。取「下游只看得见被 admit 的调用」。取「判定输入保持最小：路由标识加内核状态，不为了判定去读 body」。

**不取哪条。** 不取 `world`/`nextWorld` 投影与「预演一步动作」，因为它们的 floor 是「每个 agent 距安全点不超过预算」这个可判定不变量，而我们的 floor 是内核租约加 scope 白名单，判定不需要预演世界。不取 Lean 后端和 `stub`/`lean` 双后端切换，也不需要子进程协议。不取每 tick 轮询的循环结构，因为我们是请求驱动的 HTTP 入口。不把 scope 和区域校验搬进 governor，它们留在路由和能力层。

### 6.5 四份参考共同的约束

四份参考都只用来回答一个已定位的问题，不整体移植，不引入依赖，不改参考仓库的代码风格。参考只提供契约思路，最终形状服从我们已有的回执格式和 `reasons.js` 枚举，不为了对齐参考而引入新概念。

---

## 七、重构之后的样子

### 7.1 总目标形态

重构完成后，写入口只有一个闸门：任务的提交、L1 的 12 个写路由、L2 的写动作，全部先经过内核的准入判断，空闲才放行，占用就返回 `busy` 并告诉调用方是谁在占用。23 个原子能力全部返回 `{ok, reason, state}`，`state` 是这次动作的状态证据，弱完成判定带 `confirmed` 标志，失败仍以抛错表示前置条件或契约不满足。模组只保留守卫、审计、事件源和只读查询，配置和文档里不再有假人执行器的残留。文档和代码一致。

### 7.2 一条指令重构后怎么走

**走任务时**：`mc_task` 到 `POST /tasks/run`，内核 `launch` 照旧校验、比较优先级、必要时抢占，然后启动任务。行为不变。

**走单步时**：`mc_do` 到 `POST /l2/run`，或者 `mc_character` 到 L1 写路由。请求在到达 `session.*` 或 `l2.run` 之前，先调用 `admitWrite`：内核当前没有活动任务、`suspended` 栈也为空，就放行；否则返回 409 `busy`，并在响应里带上当前占用的任务名和 `run_id`。模型收到 `busy` 后可以选择等待、取消任务，或者让任务继续。

**被自保暂停时**：`active` 为空但 `suspended` 非空，`admitWrite` 同样拒绝，原因记为自保占用。这与现有任务提交被拒的语义一致。

**动作返回时**：`collect` 回执带 `inventory_after` 和 `confirmed`，`interact` 带 `state_before`、`state_after`、`changed`、`confirmed`，`follow` 带 `distance_before`、`distance_after`、`arrived`、`confirmed`；每个能力的返回都收敛为 `{ok, reason, state}`。

### 7.3 分步方案

**第 0 步：清理模组端假人残留。** 只改配置字段、注释和文档，不碰运行逻辑：删 `ModConfig.java` 的 `Limits` 四个字段和整个 `Features` 类以及 `:275` 的校验，删 `mcagent.example.json` 的 `limits` 和 `features` 段，删 `fabric-mod/README.md` 的两行预留说明，删 `PROTOCOL.md:256` 的 M5/M6 预留方法并把已实现的 `approval.prompt`/`approval.reply` 移到正式方法表，改 `PROTOCOL.md:150`、`:319-322` 和 `Protocol.java:32` 的过时注释，改 `PROTOCOL.md:268` 的 `is_bot` 措辞，改 `_conf_schema.json:213-217`、`:311`、`:314` 的过时提示。验证方式是编译模组并跑模组测试。这一步不依赖其他任何一步。

**第 1 步：写入口准入检查点。** 在内核里把 `launch` 中 `:620` 的比较逻辑抽成 `admit(requester)`：`mode` 为 `task` 时行为与现在完全一致（比较优先级、必要时抢占）；`mode` 为 `transient` 时只在 `active === null && suspended.length === 0` 时放行，否则返回 `{admit: false, reason: 'busy', active}`，`active` 为空但 `suspended` 非空时 `reason` 记为 `self_defense_paused`。在 `server.js` 里声明 `WRITE_ROUTES` 集合（12 个 L1 写路由），在 `handler` 里拿到 `route` 之后、调用 `route(req)`（`:262`）之前，对写路由调用 `admitWrite`，拒绝时抛 `HttpError(409, 'busy')`（`busy` 已在 `:277` 的 `CONFLICT` 集合里映射 409）。`/l2/run` 在路由内部、`readJson` 和动作校验之后、`l2.run`（`:168`）之前调用同一个 `admitWrite`，只读的 `observe` 放行。控制路由（`/stop`、`/quit`、`/login`、`/tasks/cancel`）、只读路由、`/chat` 和 `/tasks/run` 不在门禁里。

**为什么不在这步让单步写按优先级抢占低优先级任务。** 单步写不是内核里的任务条目，它如果调用 `preemptActive` 把低优先级任务压进 `suspended`，任务会滞留，因为 `resumeNext()` 只在任务结算时被调用（`kernel.js:462`）。而且此时 `active` 为空、`suspended` 非空，`kernel.js:626-631` 会把这种情况解释成「身体正被自保反射占用」，提示会不真实。要支持单步写抢占，需要同时补「写操作结束后恢复被压栈任务」和「区分暂停原因」两件事，改动面比第一步大，所以列为后续增强项。第一步先做「空闲放行、占用拒绝」，它已经能消除并发改世界的问题。

**第 2 步：补三项完成判定。** `collect` 在拾取前按物品名记背包快照，实体消失后等待该物品计数达到期望（最多几百毫秒），回执增加 `inventory_after` 和 `confirmed`；`interact` 在交互前记 `state_before`（`getProperties()` 或 `stateId`），激活后等方块属性变化，门类期望 `open` 翻转、按钮要捕获短暂的 `powered`、拉杆期望 `powered` 翻转，回执增加 `state_before`、`state_after`、`changed`、`confirmed`；`follow` 在 `session.follow` 之后开一个 1 到 2 秒的确认窗口（短于 `session.follow` 自己的 timeout 定时器），窗口内观察到 `distance_after <= range` 或距离明显减小就 `confirmed: true`，否则 `confirmed: false`，回执增加 `distance_before`、`distance_after`、`arrived`、`confirmed`。`confirmed: false` 不抛错。`eat` 和 `sort` 属于同一类问题，是否并进这一批由你定。验证方式是为每个能力补单测，模拟「动作 resolve 但库存/方块状态晚到」的时序。

**第 3 步：23 个能力收敛为 `{ok, reason, state}`。** 按第六节的映射表改：`state` 放动作自己的结果证据，不是全量世界快照；`verified` 字段全部去掉；`reason` 只在 `ok: false` 时是非空枚举（走 `reasons.js`），`ok: true` 时为 `null`；失败仍以抛 `TaskError` 表示前置条件或契约不满足。`ok: false` 只用于「执行了但结果没达成」：按映射表只有 `select_tool` 在 `require_harvest=true` 且无合适工具时返回 `{ok: false, reason: 'no_tool', state: {tool: null, changed: false, block}}`，其余能力的失败都保持抛错。因为 `kernel.js:183-196` 的 `executeAct` 只认 `res.status` 不看 `res.ok`，要在 `executeAct` 里加一处判断，把 `res.ok === false` 映射成 `TaskError(res.reason || 'act_failed', ...)`。现有内置任务调用 `select_tool` 时都不传 `require_harvest`，所以这处改动不影响现有任务行为。

**第 4 步：清理四处状态残留。** `session.move` 的提前 reject 分支清掉 `this.motion`；L2 的 `state.window` 在断线、死亡和窗口关闭时清理；`self_defense.stop()` 中止在途反击并清 `paused`；`follow` 被 abort 时停止跟随。

**第 5 步：隐式依赖显式化。** `take`、`put`、`close` 要求显式窗口句柄，或强制由 `open` 返回句柄；`craft` 去掉隐式附近工作台，或者要求显式 `station_radius`；`place` 要求显式 `item`；`eat` 显式化或在文档中标注。这一项改动中等，涉及 L2 层和插件侧的参数拼装。

**第 6 步：文档同步。** 按 F 表逐条更新：`TASK-FRAMEWORK.md` 的 §7、§8、§9、§10，`mcagent-body/README.md` 的环境变量、能力节和依赖节，`TODO.md` 的测试计数和勾选，根 `README.md` 的状态段，`docs/dev-conventions.md` 原则二.1，`ARCHITECTURE.md` 的 §1、§2、§8，`HIGH-LEVEL-TOOLS-PLAN.md` 的计划项状态，`TERRAIN-FLATTEN.md` 的暂停恢复语义。每做完一步就同步这一步涉及的文档，第 6 步做收尾核对。

### 7.4 不在本轮的事

管理员审批流（`smelt.item`、`mine.collect`、`storage.*` 等任务的脚本沉淀和审批入口）本轮只出接口形状文档，不写实现、不加任务。`terrain.js` 的 1935 行相位拆分单独放一档，不进本轮。`combat.defend` 不新增任务，只改文档把它标为计划项，现状由自保反射覆盖。`mc_character` 的定位、L2 写动作是否收口、单步写是否按优先级抢占低优先级任务，都等你拍板。

---

## 八、待拍板事项

| 编号 | 问题 | 选项 | 我的建议 |
|---|---|---|---|
| Q1 | L2/L1 写动作是否继续允许模型直达 | A：只保留 `go_to`、`observe` 等只读和移动，写动作改为仅任务可用；B：保留现状，只加准入检查点；C：连 `mc_character` 的 L1 写动作也只在空闲时可用 | B（先加检查点，观察一段时间再决定是否走 A） |
| Q2 | `mc_character` 的定位 | A：标为过渡兼容、冻结新增，新能力只走 `mc_do`；B：继续双入口并行 | A |
| Q3 | 重构顺序 | A：第 0 步清理，然后第 1 到第 6 步；B：先做第 3 步形状统一 | A |
| Q4 | 管理员审批流入口 | A：本轮只出方案；B：本轮同时实现 | A |
| Q5 | `combat.defend` | A：保留在自保反射内，不注册任务；B：按 `TASK-FRAMEWORK.md` §10 任务化 | A |
| Q6 | `eat` 和 `sort` 是否并入第 2 步 | A：并批；B：本轮只做 collect、interact、follow | A（同一类问题一次改完，避免二次改动） |
| Q7 | 单步写是否允许抢占低优先级任务 | A：不抢占，只在空闲时放行；B：允许抢占 `maintenance` 和 `autonomous` 任务，并补写后恢复 | A（本轮）；B 列为后续增强 |

---

## 九、验收标准对照

| 验收标准 | 本轮方案的状态 | 说明 |
|---|---|---|
| 输入全部显式传参，无隐式依赖 | 第 5 步完成后满足 | `take`、`put`、`close`、`craft`、`place`、`eat` 的隐式依赖在这一步显式化 |
| 完成判定基于状态验证 | 第 2 步完成后满足（含 `eat`、`sort` 则更完整） | 三项加 `confirmed`；`dig`、`toss`、`place` 已有真比对，不改 |
| 前置条件缺失报明确错误 | 满足 | 现状已大多是带枚举 `reason` 的 `TaskError`；第 3 步保持这一性质 |
| 中断后清理无 D 类残留 | 第 4 步完成后满足 | 四处状态残留逐一清理 |
| LLM 调用路径不直接触达底层原语 | 本轮不满足，待 Q1、Q2 拍板 | 默认 B 方案只加准入检查点，不删除 L2 和 L1 的写入口；走 A 方案才能满足这一条 |
| 重复任务已指向脚本 | 本轮不满足，待 Q4 拍板 | 本轮不新增任务；需要先把高频操作沉淀成脚本并接入审批入口 |
| 文档同步 | 第 0 步、第 6 步完成后满足 | 按 F 表逐条更新，并补模组残留的处置记录 |
| 未新增能力、未重写内部逻辑、未引入新依赖 | 全程满足 | 只改接口形状、判定时机、状态清理和准入位置 |

---

## 十、风险与注意事项

**未提交的 pvp 改动。** 工作区有 9 个已修改文件和两个未跟踪文件属于 pvp 工作线。重构提交时按文件逐个暂存，不把 pvp 改动混进来；`session.js`、`self_defense.js`、`capabilities/index.js` 可能同时在两边被改，动手前先看这几个文件的当前差异。

**内核改动面。** 第 1 步只在内核里抽取 `admit` 和新增一个 `transient` 模式，不改任务提交的现有行为；第 3 步在 `executeAct` 加一处 `ok === false` 映射。两处改动都要有对应单测，确认现有任务流程和自保抢占不受影响。

**行为变化会传到插件侧。** 单步写被拒绝时返回 409 `busy`，插件需要把「谁在占用」转达给模型，否则模型只会看到一条失败。这一步涉及 `astrbot-plugin/mcagent/skills.py` 的错误提示，属于第 1 步的配套改动。

**等待窗口的时长。** 第 2 步的确认窗口是几百毫秒到 1 到 2 秒量级，必须短于动作自身的超时，且不改变「持续跟随」等动作的后台语义。窗口过长会拖慢模型，过短会误报 `confirmed: false`，实机需要调一次参数。

**文档与行号。** 本报告的行号以 2026-12-26 工作区为准，动手前会重新核对；`ARCH-AUDIT-2026-12-26.md` 里部分行号是估算的，以本报告和实际代码为准。
