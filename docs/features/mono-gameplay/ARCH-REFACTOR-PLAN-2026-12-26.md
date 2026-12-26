# 架构重构分步计划

日期：2026-12-26
依据：`ARCH-REFACTOR-REPORT-2026-12-26.md`（为什么改、改成什么样）。这份文件只回答分几件做、先后顺序、哪些能并行、每件做到什么算完，以及现在可以直接派出去的提示词。

## 一、开始前要知道的事

**pvp 未提交改动已备份移除。** 这批改动（9 个修改文件和 2 个新文件）原本与后续工作包要改的文件重叠，已于 2026-12-26 经用户确认存入 `git stash`（`stash@{0}`，说明为「pvp 未提交改动备份」），工作区已干净。需要恢复时用 `git stash pop` 或 `git stash apply`；若之后恢复，要与已合入的重构结果手工合并。

**三个仓库的钩子情况不一样。** 根仓库和模组仓库没有会触发外部动作的钩子，可以在 worktree 分支上安全提交。插件仓库的 post-commit 钩子不分分支，任何分支上的提交都会把文件同步到本机 AstrBot 插件目录（只同步文件、不重载插件），所以插件侧改动由主模型在 main 上做，不派 worktree 子代理。

**并行由主模型收口。** 子代理只在各自分支细粒度提交，不 push、不改 main；主模型按顺序合并、跑相关测试、推送。

**几个行为取舍按推荐默认写进了工作包。** 你要改的话在派发前说一声：

- 模型写动作继续直达，只加准入检查，不删入口。
- `mc_character` 标为过渡入口，新能力只走 `mc_do`。
- 单步写不抢占低优先级任务，只在身体空闲时放行。
- `eat`、`sort` 并进「完成判定补证据」。
- 管理员审批流本轮只出接口形状，不实现。
- `combat.defend` 不新增任务，保留在自保反射里。

## 二、工作包一览

> 进度注记（2026-12-26 晚）：下列七个工作包已全部实施并推送到各仓 main（模组清理、准入、完成判定确认、状态残留清理、返回形状统一、隐式依赖显式化、文档同步），相关定向单测均通过。下表「现在能派吗」列保留的是制定计划时的状态。本轮重构后的**隔离服直接调用层实机复测已于同日完成**（证据见 [`evidence/refactor-verify-2026-12-26/`](evidence/refactor-verify-2026-12-26/) 与 `dev-log.md`）：统一回执、`confirmed`、容器窗口编号、显式放置/工作台、写准入 409 与插件提示，以及建造、合成、整平闭环均通过；`woodcut.gather` 暴露出高树干站位与收工拾取的既有问题（非回执重构引起，待修）。真人 QQ/AstrBot 对话驱动模型的端到端链路本轮未测。

| 工作包 | 改哪里 | 依赖 | 现在能派吗 | 要实机吗 |
|---|---|---|---|---|
| 模组假人残留清理 | fabric-mod 的配置、协议文档、README，插件的配置提示 | 无 | 能 | 不需要 |
| 写入口准入检查点 | 根仓库 mcagent-body 的内核与 HTTP 入口 | 无 | 能 | 不需要，实机可选 |
| 完成判定补证据 | 根仓库 mcagent-body 的 collect、interact、follow、eat、sort | 无（pvp 已备份到 stash） | 能 | 建议实机看一眼 |
| 中断后状态残留清理 | 根仓库 mcagent-body 的 move、L2 窗口、自保停止 | 无（pvp 已备份到 stash） | 能 | 不需要 |
| 能力返回形状统一 | 根仓库 mcagent-body 的 23 个原子能力与内核执行入口 | 等「完成判定补证据」做完 | 暂时不能 | 不需要 |
| 隐式依赖显式化 | 根仓库 mcagent-body 的 L2 取放/关闭、合成、放置、进食，插件参数拼装 | 等「能力返回形状统一」做完 | 暂时不能 | 建议实机看一眼 |
| 文档同步 | 受影响的架构、任务、README、TODO 文档 | 随各工作包同步，全部完成后统一核对 | 不单独派 | 不需要 |

## 三、每个工作包做什么、做到什么算完

### 模组假人残留清理

**目标**：模组不再保留「假人执行器」的配置和说法，文档和代码一致。

**改什么**：删掉配置里没有任何地方使用的假人相关字段和开关，保留还在用的聊天长度上限；同步示例配置；协议文档里删掉没有实现的旧预留方法，把已经实现的 MC 内审批通道从「预留」移到正式方法；把 `is_bot` 的说明从「假人/系统消息」改成「mono 自己的角色」；模组 README 删掉「预留给 M5/M6」；插件配置里「需要 MCC」「P0 未实现」这类过时提示改对。

**不做什么**：不改任何运行逻辑，不改协议能力清单，不改模组「守卫、审计、事件、只读查询」的定位。

**做到什么算完**：模组配置里没有假人字段；文档里没有「假人执行器」「预留给 M5/M6」的说法；带着旧字段的配置文件仍然能正常加载。

**怎么验证**：模组用仓库自带的 gradlew 编译并跑现有测试；确认旧配置加载不报错。

### 写入口准入检查点

**目标**：任务在跑的时候，模型直接发的单步动作不会再同时改世界；身体空闲时照常放行。

**改什么**：内核新增准入判断，任务提交沿用现在的逻辑（比较优先级、抢占、自保占用拒绝），单步写只在空闲时放行，占用时拒绝并说明是谁在占用，自保暂停期间同样拒绝并说明是自保占用；服务入口的 12 个 L1 写路由（转向、移动、游泳、举盾、过门、整理背包、装备、丢弃、进食、交互、跟随、逃跑）在真正执行前过这道判断，被拒时返回「忙」，带上占用者信息；模型基本动作入口对写动作过同一道判断，只读的观察放行；停止、退出、登录、取消任务、聊天、任务提交不在这道门里。

**不做什么**：不删写入口；不让单步写抢占低优先级任务；不改任务提交的优先级与抢占规则；不改自保反射。

**做到什么算完**：有任务在跑时单步写收到「忙」和占用者信息，任务继续不受影响；空闲时单步写正常执行；自保暂停期间单步写被拒且原因写清是自保占用；任务提交行为和现在完全一致。

**怎么验证**：相关单测（内核准入、写路由拒绝与放行、基本动作入口的写动作拒绝与只读动作放行、任务提交行为不变），只跑相关测试。

### 完成判定补证据

**目标**：collect、interact、follow、eat、sort 不再「函数返回就成功」，而是等真实证据出现并如实标注是否确认。

**改什么**：collect 在拾取前记背包里对应物品的数量，掉落物实体消失后等数量涨到期望值，回执带上等完之后看到的数量和是否确认；interact 在交互前记下方块状态，交互后等状态变化，门类看开关翻转、按钮看短暂按下、拉杆看开关翻转，回执带上变化前后的状态、变了什么、是否确认；follow 发起后开一个短确认窗口（一两秒，短于它自己的超时），窗口内到达跟随距离或明显靠近就算确认，否则标未确认，不改变「持续跟随」的后台语义；eat 看食物数量减少，sort 回读窗口；follow 被中止时停止跟随。未确认不当作失败，不抛错。

**不做什么**：不改已经有真比对的 dig、place、toss；不把等待窗口拉长到拖住模型；不引入外部工具模块。

**做到什么算完**：五个动作的回执都带确认标志和观察到的值；模拟「动作先返回、状态晚到」时能等到证据；等不到时在窗口结束时标未确认而不是报错。

**怎么验证**：相关单测（每个动作的确认、未确认、边界），建议实机看一眼。

**依赖**：无（pvp 改动已备份到 stash）。

### 中断后状态残留清理

**目标**：动作被中断后不留下让后续动作误判的状态。

**改什么**：move 提前失败时清掉「正在移动」的标记；L2 的容器窗口在断线、死亡、窗口关闭后清掉；自保停止时中止在途反击并清掉暂停标记。

**不做什么**：不改正常路径的行为；不动 follow（并入「完成判定补证据」）。

**怎么验证**：相关单测。

**依赖**：无（pvp 改动已备份到 stash）。

### 能力返回形状统一

**目标**：23 个原子能力统一返回 `{ok, reason, state}`，state 是这次动作的状态证据；去掉含义不一的 verified 字段；reason 只在 ok 为否时是非空枚举。

**改什么**：按报告里的映射表逐个改；内核收到 ok 为否时按失败处理（只影响 select_tool 的「要求工具但没有工具」这一种情况，现有任务调用不传这个参数，行为不变）。

**不做什么**：state 不做全量世界快照；前置条件失败仍抛错；不改能力的内部逻辑。

**怎么验证**：相关单测（返回形状、内核映射）。

**依赖**：等「完成判定补证据」做完，把确认字段一起收进 state。

### 隐式依赖显式化

**目标**：同样的调用参数总是得到同样的行为，不再依赖「之前有人打开过窗口」「附近正好有工作台」「主手正好拿着东西」。

**改什么**：取放和关闭容器要显式窗口句柄（或由打开动作返回句柄）；合成不再隐式找附近工作台（或显式给半径）；放置要求显式物品；进食显式物品或在文档里标注；插件侧对应参数拼装同步改。

**不做什么**：不新增动作；不改任务脚本对能力的调用语义（确有必要就同步改）。

**怎么验证**：相关单测，建议实机看一眼。

**依赖**：等「能力返回形状统一」做完。

### 文档同步

每个工作包做完顺手改受影响文档；全部做完后统一核对 `TASK-FRAMEWORK.md`、`mcagent-body/README.md`、`TODO.md`、根 `README.md`、`docs/dev-conventions.md`、`ARCHITECTURE.md`、`HIGH-LEVEL-TOOLS-PLAN.md`、`TERRAIN-FLATTEN.md` 与代码一致。模组文档在「模组假人残留清理」里完成。

## 四、并行安排

现在可以同时派出去两件：**模组假人残留清理**（独立的模组仓库）和**写入口准入检查点**（根仓库，不碰 pvp 改过的文件）。两件互不重叠，各自在 worktree 分支上提交，主模型先合模组清理、再合写入口准入。

等 pvp 改动处理完以后，「完成判定补证据」和「中断后状态残留清理」也可以并行，因为前者改的是能力层，后者改的是会话、L2 窗口和自保反射，文件不重叠。之后按顺序做「能力返回形状统一」「隐式依赖显式化」，文档随包同步。

## 五、现在可派发的提示词

### 提示词一：模组假人残留清理

```text
你在参与 mcagent 项目（让 AstrBot 角色 mono 在 Minecraft 里活动的项目）。fabric-mod 是装在 Minecraft 服务端的 Fabric 模组，职责只有四件：按策略表拦截不该执行的命令、写审计日志、把游戏事件（聊天、玩家进出、死亡）上报给插件、提供只读查询。它不操控角色，不是假人执行器。早期规划里曾经有过 M5/M6 的假人执行器与探针，后来取消，但配置和文档里留下了残留，需要清理。

仓库：E:/mcagent/fabric-mod（独立的 git 仓库，当前在 main）。
工作方式：用 git worktree 在新分支 refactor/fabric-cleanup-2026-12-26 上工作；不要改 main，不要 push（合并和推送由主模型做）。只改这个仓库里的文件。提交用中文、细粒度，说明为什么改。不要引入依赖。

要做的事：
1. src/main/java/com/mcagent/config/ModConfig.java：删除 Limits 类里没有任何地方使用的 max_bots、bot_radius、items_per_organize、actions_per_tick 四个字段；删除整个 Features 类（probe、executor、registry_export 三个开关）以及它在 ModConfig 里的字段；删除 validate 里对 max_bots、bot_radius、actions_per_tick 的校验；保留 chat_max_length 及其校验，它还在用。
2. config/mcagent.example.json：删掉上面这些字段，删掉整个 features 段。
3. fabric-mod/README.md：删掉表格里「limits.* | 预留给 M5/M6」和「features.* | 预留开关」两行。
4. protocol/PROTOCOL.md：删掉「预留方法」里的 bot.*、container.*、entity.feed、world.query、recipe.get、registry.manifest；approval.prompt 和 approval.reply 已经实现（Protocol.java 的 CAPABILITIES 里有 approval.mc@1），把它们从「预留、P0 不实现」移到正式方法说明；把 is_bot 的说明从「假人/系统消息为 true」改成「mono 自己的角色（identity.mono_players 命中）为 true」；示例里的 bot_alex 改成 mono 角色的名字。
5. src/main/java/com/mcagent/protocol/Protocol.java：注释里说 approval.mc@1 尚未实现，与同文件 CAPABILITIES 里已有它矛盾，改注释。
6. 如果发现别处还有「假人」「预留 M5/M6」「executor」这类过时说法，一并列出并在报告里说明；不确定要不要改的先列出来问。

不要做的事：不改任何运行逻辑（命令守卫、审计、事件、查询都不动）；不改 CAPABILITIES 里的能力清单；不新增功能；不碰 astrbot-plugin 和 mcagent-body。

怎么验证：在 fabric-mod 下用仓库自带的 gradlew 编译并跑现有测试（src/test 下已有 JUnit 测试）。只跑模组相关测试，不要跑其他仓库的测试。另外确认旧配置文件里带着被删掉的字段时加载不报错（配置用 Gson 解析，默认忽略未知字段），方便的话加一个最小测试，不方便就在报告里说明判断依据。

完成后报告：改了哪些文件、每个文件改了什么、编译和测试命令及结果、有没有发现计划外的残留、提交号。状态只用「通过 / 失败 / 未验证 / 阻塞」。
```

### 提示词二：写入口准入检查点

```text
你在参与 mcagent 项目。mcagent-body 是操作 Minecraft 角色的 Node 程序（mineflayer sidecar），插件通过本机 HTTP 调它。角色动作分几层：任务内核调度脚本任务（同一时刻只允许一个任务占用身体，高优先级可以抢占低优先级，自保反射可以暂停任务）；模型还能直接发单步动作，走 HTTP 入口的 /l2/run 或一组 L1 写路由。现在的问题：单步动作不经过内核，任务在跑的时候模型同时发单步动作，两边会同时改同一个角色。这次只做一件事：给所有写入口加一道准入检查，身体空闲才放行，占用就拒绝。

仓库：E:/mcagent（根仓库，当前在 main）。只改 mcagent-body/ 下的文件。
重要：工作区里有一批别人没提交的 pvp 改动（package.json、package-lock.json、capabilities/index.js、primitives/combat.js、self_defense.js、session.js 和几个测试文件），不要动、不要提交、不要恢复它们。你的分支从 main 出发，这次不碰这些文件。
工作方式：用 git worktree 在新分支 refactor/write-admission-2026-12-26 上工作；不要改 main，不要 push（合并和推送由主模型做）。提交用中文、细粒度。不要引入依赖，不重写已有能力的内部实现。

要做的事：
1. 内核（mcagent-body/src/tasks/kernel.js）：新增一个准入判断函数。任务提交的准入保持现在行为完全不变（比较优先级、必要时抢占、自保占用期间拒绝）。新增「单步写」模式：只有内核空闲（没有活动任务，也没有被暂停的任务）才放行；有活动任务时拒绝，并给出占用者信息（run_id、任务名、优先级）；没有活动任务但暂停栈非空（自保反射占用）时拒绝，原因标为 self_defense_paused，并带上被暂停任务的 run_id、任务名、优先级。
2. HTTP 入口（mcagent-body/src/server.js）：把 12 个 L1 写路由——POST /turn、/move、/swim、/shield、/walk_through_door、/sort、/equip、/toss、/eat、/interact、/follow、/flee——在调用 session 之前过准入。拒绝时返回 409，响应体包含 error: "busy"、reason（有活动任务时为 busy，自保占用时为 self_defense_paused）和 active 对象（run_id、task、priority）。POST /stop、/quit、/login、/chat、/tasks/run、/tasks/cancel 以及所有 GET 路由不设门禁。
3. /l2/run（server.js 里）：读完请求体并校验 action 之后、调用 l2.run 之前过准入；只读的 observe 放行，其余 10 个写动作过门禁，拒绝时同样 409 和同样的响应体。
4. 不要做的事：不删任何 L2/L1 写入口；不让单步写抢占低优先级任务（只做空闲放行、占用拒绝）；不改任务提交的优先级比较与抢占规则；不改自保反射；不改 capabilities 里的能力实现。

怎么验证：只加或改与本次相关的单测（内核：单步写在空闲时放行、有活动任务时拒绝并带占用者、自保暂停时拒绝并标原因、任务提交行为不变；服务入口：写路由被拒返回 409 和响应体、空闲时正常执行、控制路由和只读路由不受影响、/l2/run 的写动作被拒而 observe 放行），只跑相关测试文件（node --test test/<相关文件>.test.js），不要跑全量。

完成后报告：改了哪些文件、每个文件改了什么（行为层面）、测试命令与结果、提交号、有没有未决问题。状态只用「通过 / 失败 / 未验证 / 阻塞」。
```

## 六、现在可派发的第二批提示词

这两个工作包改的文件互不重叠，可以同时派。之前未提交的 pvp 改动已备份到 `stash@{0}`，不再阻挡合并。

### 提示词三：完成判定补证据

```text
你在参与 mcagent 项目。mcagent-body 是操作 Minecraft 角色的 Node 程序（mineflayer sidecar）。它有一批「原子能力」，每个能力操作角色前会检查权限和参数，做完返回一个结果。现在的问题：有几个能力在「函数返回了」时就宣布成功，没有等真实的物理结果出现——collect 的 verified 恒为 true（把「掉落物实体消失」当成「我捡到了」，而实体消失也可能是自然消失或被别的玩家捡走），interact 只检查方块还在（门开没开根本没看），follow 发起后立即返回成功（没核对是否真的在靠近）。这次只修这几个能力的完成判定，不改它们的内部执行方式。

仓库：E:/mcagent（根仓库，当前 main）。只改 mcagent-body/ 下文件。
工作方式：用 git worktree 在新分支 refactor/verify-evidence-2026-12-26 上工作（从 main 出发）；不要改 main，不要 push（合并和推送由主模型做）。不要动主工作区（E:/mcagent）里任何未提交的文件。提交用中文、细粒度。不要引入依赖。

背景知识：mineflayer 在服务端第一个「动作被见证」的包上就 resolve（比如挖掘的方块更新、吃东西的 entity status），而重画背包槽的包晚一个 tick 左右；所以动作刚返回时去读背包，读到的可能是动作前的数量。判断结果时要多等几个 tick，但窗口要短（几百毫秒量级），不能拖住调用方。原则是：动作有没有被看见（原来的字段/执行结果）和结果有没有被确认（新的 confirmed）分开报告；confirmed 为 false 只表示「等到截止时间还没看到期望证据」，不表示动作失败，不抛错。

要做的事（都在 mcagent-body/src/capabilities/index.js 的对应能力里，必要时可改 mcagent-body/src/primitives/ 下直接相关的原语和对应测试）：
1. collect：拾取前按物品名记背包数量快照；collectDrops 返回后，针对捡到的目标物品在短窗口（建议 300–600ms）内轮询背包计数，等期望数量出现。返回 { ok:true, collected, via, inventory_after, confirmed }，去掉 verified。collected 为空时不抛错（无掉落时期望增量为 0，confirmed 可为 true）。注意 task 层会读 result.collected.length 判断拾取结果，保持这个字段的含义不变。
2. interact：交互前记录目标方块的属性快照（block.getProperties?.()，拿不到就 stateId 或 metadata）；session.interact 后轮询（窗口建议 500ms）直到目标方块的属性与之前不同。返回 { ok:true, interacted:..., state_before, state_after, changed, confirmed }，去掉 verified。门/活板门/栅栏门看 open 翻转（如果本来就开着，交互后应变成关上），按钮是瞬态（powered 短暂为 true 后可能回弹，窗口内捕获到即可），拉杆看 powered 翻转。到时间没变化则 confirmed:false，不抛错。保留原有的方块白名单、scope 和距离检查。
3. follow：session.follow 返回后开一个短确认窗口（建议 1500ms，且不超过 params.timeout_ms），轮询 bot 与目标玩家的距离：窗口内 distance_after <= range（到位）或距离比开始时减少至少 1 格（在靠近），confirmed 为 true；否则 false。返回 { ok:true, following:true, player, range, distance_before, distance_after, arrived, confirmed }。不改变「持续跟随」的后台语义（返回后跟随继续跑），并确认这个窗口时长明显短于 session.follow 自身的 timeout 定时器。另外给这个能力的 abort 接上「停止跟随」（原来调用方 abort 时跟随不会停，可参考 session.stop() 或现有的跟随停止方式，别影响其他 motion）。
4. eat：在现有返回上补 confirmed——判断食物确实被消耗（背包食物数量减少或饱食度上升），必要时短窗口等待几个 tick；走 session.eat 回退路径时也要做同样核对（现在直接返回 food_after 不核对）。不改「不传 item 时自选食物」的既有行为。
5. sort：sortInventory 返回后回读一次背包，把回读结果与预期对照，给 confirmed；保持原有 merges/clicks 返回字段。

不要做的事：不改 dig、place、toss、attack、select_tool、scan、inspect、move 的能力实现和返回形状（形状统一是后面的工作包）；不新增依赖；不重写 mineflayer 相关执行逻辑。

怎么验证：只改和本次相关的测试（mcagent-body/test/capabilities.test.js，如改了原语再改对应原语测试），覆盖：动作先返回但状态晚到 → 等到证据、confirmed:true；一直不到 → 窗口结束 confirmed:false 且不抛错；原有参数/scope/前置检查失败仍抛错。只跑相关测试文件（node --test test/capabilities.test.js 等），不要跑全量。注意：如果工作区里 capabilities.test.js 有别人的未提交改动，你的 worktree 分支里没有它们，不要跨 worktree 复制或合并。

完成后报告：改了哪些文件、每个能力的新返回字段和确认逻辑（用行为描述）、测试命令与结果、提交号、有没有未决问题。状态只用「通过 / 失败 / 未验证 / 阻塞」。
```

### 提示词四：中断后状态残留清理

```text
你在参与 mcagent 项目。mcagent-body 是操作 Minecraft 角色的 Node 程序。角色有「正在做什么」的内部状态（当前运动、打开的容器窗口、自保反射的暂停和反击状态）。现在的问题是：动作被中断或结束时，有些地方没把这些状态清干净，导致后面的动作误判「身体忙」或对着失效的窗口操作。这次只清理中断后的状态残留，不改正常路径的行为。

仓库：E:/mcagent（根仓库，当前 main）。只改 mcagent-body/ 下文件。
工作方式：用 git worktree 在新分支 refactor/state-cleanup-2026-12-26 上工作（从 main 出发）；不要改 main，不要 push（合并和推送由主模型做）。不要动主工作区（E:/mcagent）里任何未提交的文件。提交用中文、细粒度。不要引入依赖。

要做的事（三处）：
1. session.move 提前失败时清掉运动状态（mcagent-body/src/session.js）：现在 move 的 Promise 体在部分提前 reject 的分支（比如前置检查抛错/路径不可达/内部异常导致 reject）没有清掉 this.motion，后续动作会误报 busy。要求：任何导致 move 提前失败返回的路径都不留下悬挂的 this.motion（注意只清属于本次 move 的 motion，不要误清后来新起的 motion）；正常到达、超时、主动停止的行为保持现状。
2. L2 的容器窗口状态清理（mcagent-body/src/skills/l2/index.js）：现在 state 里存了 { window, openedAt }，take/put/close 依赖 bot.currentWindow || state.window。要求：断线、角色死亡、窗口关闭后把 state.window 清成 null；take/put/close 在窗口句柄已经失效（比如窗口不再打开、已断线、已死亡）时明确报错（沿用现有错误风格），不要对着失效窗口继续操作。不要改这三个动作的参数形状（显式窗口参数是后面的工作包）。
3. 自保反射 stop() 的清理（mcagent-body/src/self_defense.js）：现在 stop() 只清定时器，不中止在途的自动反击、也不清暂停标记。要求：stop() 时中止在途 attacking（比如 abort 它的 AbortController / signal），清掉 paused 和 attack 相关的进行中状态；不要改变 stop() 原有的「停止自保控制器」语义，也不要改自保触发和撤离的逻辑。

不要做的事：不改 follow 的 abort 行为（另一件工作包在做）；不改 capabilities/index.js；不改任务内核；不重写能力内部实现；不引入依赖。

怎么验证：只改相关测试（mcagent-body/test/session.test.js、test/l2-actions.test.js、test/self-defense.test.js 中与改动直接相关的部分），每个改动至少覆盖「中断/断线/死亡后状态被清掉、后续动作不误报」和「正常路径不变」。只跑相关测试文件（node --test test/session.test.js test/l2-actions.test.js test/self-defense.test.js），不要跑全量。注意：你的 worktree 分支从 main 出发，不包含主工作区未提交的 pvp 改动，不要跨 worktree 复制或合并文件。

完成后报告：改了哪些文件、每处清理了什么状态（行为描述）、测试命令与结果、提交号、有没有未决问题。状态只用「通过 / 失败 / 未验证 / 阻塞」。
```

