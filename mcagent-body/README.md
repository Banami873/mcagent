# mcagent-body

`mono` 的执行层 sidecar（ADR 0001）。Node 22 单进程，只监听 `127.0.0.1`，只提供白名单 HTTP；后端是 mineflayer。它不提供 `/command`、`/host` 或任意路径，也不含人格、记忆与审批——那些仍在 Python 控制面与 Fabric 模组。

当前状态：**Gate 0 冒烟已在隔离测试服通过（2026-12-19，ADR 0001 §4.1）**：连接、发言、移动 10 秒后 `/stop`、踢出后自动重连、持续行走/空闲、手动退出 65 秒不重连，3 轮逐项通过，证据见 [`docs/features/mono-gameplay/evidence/gate0-2026-12-19/`](../docs/features/mono-gameplay/evidence/gate0-2026-12-19/)。U06/G01/G08 的正式验收证据仍需按 SPEC 单独整理。

后续已落地：L1 原语（`src/capabilities/`）、L2 动作（`src/skills/l2/`）与内置高层任务（`src/tasks/builtins/`）；实机自测与修复记录见 [`dev-log.md`](../docs/features/mono-gameplay/dev-log.md)，`terrain.flatten` v2 的行为说明见 [`TERRAIN-FLATTEN.md`](../docs/features/mono-gameplay/TERRAIN-FLATTEN.md)。

## 路由

| 路由 | 语义 |
|---|---|
| `GET /health` | 进程存活、版本、会话状态 |
| `GET /status` | 连接/角色/坐标/生命/饥饿/游戏模式、在线名单、断线原因、`manual_exit`、`last_exit_at`/`last_exit_reason`、当前移动请求，以及自保状态 `last_self_defense`、`self_defense_paused`、`last_self_defense_resume`、`self_defense_attack` |
| `POST /chat` | `{text, request_id}`，以玩家身份发言 |
| `POST /move` | `{x, y, z, range?, timeout_ms?, request_id?}`，导航到目标附近；到达由 pathfinder 的 `goal_reached` 事件判定，返回到达/被叫停/超时/断线 |
| `POST /stop` | 取消在途导航（`pathfinder.stop()` + `pathfinder.setGoal(null)`，走上游 `fullStop` 清控制状态并归零水平速度），幂等 |
| `POST /quit` | 手动退出：断开且不重连（Gate 0 的“手动退出 60 秒不重连”用；`state` 保持 `quit`，记录 `last_exit_at/last_exit_reason`） |
| `POST /login` | 把手动退出的角色重新上线（仅 `state=quit/manualExit` 可恢复；已在线/连接中幂等；意外断线仍由自动重连处理，返回 `409 not_manual_exit`） |
| `POST /turn`、`/swim`、`/shield`、`/walk_through_door` | 转身、游泳、举盾、过门（L1 原语会话方法） |
| `GET /inventory`、`POST /sort`、`/equip`、`/toss`、`/eat` | 背包读取、整理、装备、丢弃、进食 |
| `POST /interact`、`/follow`、`/flee` | 交互方块/实体、跟随玩家、逃离威胁 |
| `GET /l2/actions`、`POST /l2/run` | L2 动作目录与执行（`{action, params?, scope?, run_id?, timeout_ms?}`；未知动作 `400 unknown_action`） |
| `GET /tasks/catalog`、`GET /tasks/status` | 内置任务目录、任务运行状态（含 `result_data` 与待处理缺料 `needs`） |
| `POST /tasks/run`、`POST /tasks/cancel` | 提交任务 `{task, params, scope?, run_id?}`、取消任务 `{run_id, reason?}` |
| `POST /tasks/restore` | `{run_id}`，按该运行的写前日志倒序恢复方块级改动，逐条返回 `{pos, ok, error}` 与 `{total, restored}` 汇总；任务仍在运行或身体被占用时 `409` |
| `GET /tasks/needs` | 待处理缺料请求列表（`?all=1` 含已确认的）；每项含 `id / task / run_id / items[{item, accepts?, need, have, shortfall}] / summary`，有报价时带 `options / recommended / closest / quote_text` |
| `POST /tasks/needs/ack` | `{id, by?, note?}`，外部采集脚本备料完成或聊天播报后确认该请求（未知 id 返回 `404 not_found`） |
| `POST /tasks/needs/clear` | 清空缺料请求板 |

未知路径一律 `404 unknown_path`；方法不匹配 `405`；请求体上限 8 KB；非回环来源 `403`。

**写入口准入**：12 个 L1 写路由（`/turn`、`/swim`、`/shield`、`/walk_through_door`、`/sort`、`/equip`、`/toss`、`/eat`、`/interact`、`/follow`、`/flee` 等直接改身体或世界的入口）和 `/l2/run` 里的写动作（除 `observe` 外的动作）在执行前先查任务内核：有任务正在跑时返回 `409`，错误体为 `{ error: 'busy', reason, active }` 并带上占用任务名等信息；自保暂停期间同样拒绝并标明是自保占用。空闲时照常执行，单步写不抢占低优先级任务。`/stop`、`/quit`、`/login`、`/tasks/run`、`/tasks/cancel`、`/chat` 不受这道门禁限制。

## 能力（`src/capabilities/`）

- 基础能力（默认启用）：`move, follow, flee, swim, walk_through_door, turn, shield, interact, inventory, sort, equip, toss, eat`。
- 新原语（**默认关闭，fail-closed**）：`scan, dig, place, collect, attack, select_tool, look_at, inspect, craft, smelt, container_open, container_take, container_put, container_close, crop_state, till, plant, entities, feed_animal, shear, craft_plan, give_item`，需通过 `MCAGENT_CAPABILITIES` 显式启用（逗号分隔；未列出的名字忽略）。其中 `smelt` 尚未实机验证；容器存取、农业、畜牧、`craft_plan` 与 `give_item` 已有单测并在 2026-12-26 隔离服冒烟通过。`container_*` 打开后必须显式传 `window_id`；`crop_state` 只读授权区域内作物状态，`till`/`plant` 分别耕地与播种；`entities` 只读授权区域实体，`feed_animal`/`shear` 按 `entity_id` 投喂繁殖与剪羊毛；`craft_plan` 是只读规划能力，用 `mineflayer-crafting-util` 生成多级合成计划，执行仍走 `craft` 能力；`give_item` 只对显式指定的玩家、在 3 格内面向对方丢出并回读自己背包，不读对方背包、不保证对方已拾取。
- **动作契约与失败补救**：全部 18 个写能力已在能力层强制求值前置谓词与写后谓词（封闭谓词表在 `src/capabilities/contract.js`，不成立时映射到现有 reason 码，写后不成立返回 `verification_failed`）；`eat`、`sort`、`feed_animal`、`shear`、`interact` 沿用原语回读确认、未确认只标 `confirmed:false` 不判失败，写后谓词为空。`dig`/`place`/`plant` 按 `run_id` 写方块级写前日志（`src/capabilities/journal.js`，内存），任务失败/阻塞/叫停时结果附带 `changes: {changed, restorable, sample}`。动作失败进入内核的补救表（`src/tasks/remedy.js`）：`no_tool` 先换工具重试、`verification_failed` 重观察重试、`target_occupied`/`not_interactable` 等待后重试，每原因最多一次、总次数默认 2；越权、保护、取消、抢占、超时、断线不补救。离线统计失败原因：`node scripts/aggregate-failures.js <日志或目录> [--json]`。
- **统一回执**：35 个原子能力返回 `{ ok, reason, state }`。动作自己的结果证据（例如挖方块前后的方块名、放置信息、拾取结果）都放在 `state` 里，不再带 `verified` 字段；`ok: true` 时 `reason` 为 `null`。前置条件不满足（越界、缺料、超距等）直接抛错误码；只有 `select_tool` 在 `require_harvest: true` 且选不到合适工具时返回 `ok: false, reason: 'no_tool'`，任务内核遇到 `ok: false` 会把任务判为失败。
- **完成确认与动作成功分开**：`collect`（拾取）、`interact`（交互）、`follow`（跟随）、`eat`（进食）、`sort`（整理）会等一小段物理证据（几百毫秒到 1.5 秒内）并在 `state.confirmed` 如实标注是否观察到预期变化（背包增量、方块属性变化、靠近目标、食物消耗、背包快照变化）。等不到证据时 `confirmed: false`，但 `ok` 仍为 `true`、不抛错——它只表示「做了，但截止时没确认到结果」，调用方决定是否重试。`dig`、`place`、`toss` 本来就做结果核对，不一致仍抛 `verification_failed`。
- `dig` 的触及判定：脚到方块中心 ≤ reach 或眼到方块中心 ≤ reach 任一成立（默认 reach 4.5，树冠高处举眼可挖）。
- `place` 必须显式给 `item` 并与主手一致；`select_tool` 参数为方块坐标与可选 `require_harvest`；`attack` 参数为目标实体编号 `entity_id` 与可选 `timeout_ms`（只打防御半径内敌对生物；底层用 `@nxg-org/mineflayer-custom-pvp` 的 `bot.swordpvp` 走位/跳劈/连击/受击后撤，插件不可用时退回内置 `bot.attack` 轮询；没有 `use_pvp` 参数）。
- 权限范围 `scope`：`regions`、`places`、`allowedBlocks`、`protectedBlocks`、`allowDiscard`、`discardItems`、`attackRange`；写动作前校验，越界/受保护返回 `out_of_scope` / `protected_block` / `block_not_allowed`。

## L2 基本动作与参数约定（`/l2/run`）

- **容器窗口显式编号**：`open` 返回 `window_id`；`take`/`put`/`close` 必须传同一个 `window_id`。不传 `window_id` 报 `invalid_params`，编号不符或窗口已关闭/失效报 `no_open_window`（不再默认操作“最近打开过的窗口”）。
- **放置显式物品**：L1 `place` 与 L2 `place_block` 都必须显式传 `item`（且与主手已装备物品一致），不再默认取主手。L1 能力层返回统一为 `{ ok, reason, state }`，证据在 `state` 里，不带 `verified`。
- **合成显式工作台**：需要 3×3 工作台的配方必须显式传 `station`（工作台坐标）或 `station_radius`（搜索半径 0–16，`>0` 才搜索附近工作台），两者都不传时不再隐式找附近 4 格工作台，而是报 `station_required`；2×2 手搓配方（如木板、木棍）不需要传，照常合成。
- **进食的明确例外**：`eat` 不传 `item` 时会自选背包里第一种食物，这是有意保留的便捷行为，已在动作目录说明中写明。

## 内置任务（`src/tasks/builtins/`）

| 任务 | 参数 | 说明 |
|---|---|---|
| `move.to` | `place` | 走到已登记地点 |
| `inventory.unload` | — | 背包满时按 `discard_items` 清出空位 |
| `woodcut.gather` | `region`、`species?`、`count?` | 找树、逐棵砍、拾取、背包管理（已知问题，2026-12-26 实机记录：移动目标取原木自身 y 且 range=2，高出地面脚底 2 格的直树干原木可能站位不可达报 `no_path`；且收工不检查 `collect` 是否确认，不保证掉落全部拾入包） |
| `terrain.flatten` | `region`、`height?`、`fill?`、`option?`、`dry_run?` | 整平（观察报价 → 砍树 → 围堤 → 挖高 → 排水 → 填低 → 复核），详见 [TERRAIN-FLATTEN.md](../docs/features/mono-gameplay/TERRAIN-FLATTEN.md) |
| `build.structure` | `region`、`shape`、`width`、`height`、`length`、`material?`、`anchor?` | 房间/墙/塔/金字塔 |
| `craft.item` | `item`、`count?`、`region?` | 合成，缺料自动补木板/木棍或返回缺料清单；3×3 配方传 `region` 以定位授权区域内工作台，不传 `region` 时不再隐式找附近工作台 |
| `smelt.item` | `region`、`item`、`count?`、`fuel?` | 在授权区域内找最近熔炉、靠近后烧炼，回读背包核对产物增量；未实机。产物名称映射只覆盖 `primitives/smelt.js` 的 `SMELT_OUTPUT` 常见项，未覆盖的物品会因无法核对而报 `verification_failed`；区域内没有熔炉时阻塞 `station_not_found`；缺原料/燃料阻塞 `missing_materials` 并带备货请求 |
| `mine.collect` | `region`、`block`、`count?` | 在授权区域内扫描目标方块、靠近、选工具、挖掘、拾取，并回读方块消失与背包掉落物增量，区分 `mined` 与 `picked`；未实机。掉落物名称映射只覆盖常见方块（`stone`→`cobblestone`、矿石→粗矿等），未列出的按同名统计；背包满时阻塞 `inventory_full`，不自动卸货 |
| `storage.deposit` | `region`、`item`、`count?` | 在授权区域内扫描容器、靠近后经容器能力存入指定数量，并回读容器与背包变化；2026-12-26 隔离服冒烟通过。支持跨多个容器多趟累计：容器容量不足时按剩余容量补存并换下一个，回执带累计 `deposited` 与逐容器明细 `containers`；物品不足阻塞 `missing_materials`，所有容器都放不下仍不足阻塞 `inventory_full` 并带 `deposited/remaining/trips` |
| `storage.withdraw` | `region`、`item`、`count?` | 在授权区域内扫描容器、靠近后经容器能力取出指定数量，并回读容器与背包变化；2026-12-26 隔离服冒烟通过。支持跨多个容器多趟累计，回执 `containers` 列出每个容器的取出来源；数量不足阻塞 `missing_materials` 并带 `withdrawn/needed/remaining/containers`，背包满阻塞 `inventory_full` |
| `farm.harvest` | `region`、`crop`、`count?`、`replant?` | 在授权农田区域内收割成熟作物（`wheat`/`carrots`/`potatoes`/`beetroots`/`nether_wart`），默认按需补种，回读作物方块消失与产物入包增量；2026-12-26 隔离服冒烟通过。`till` 能力未接入本任务流程 |
| `breed.animals` | `region`、`animal`、`count?`、`item?` | 在授权区域内找可繁殖动物、靠近后投喂并等待幼崽出现，回读背包食物消耗与幼崽数量；2026-12-26 隔离服冒烟通过。26.3 数据缺 `metadataKeys` 时按实测索引识别幼年与羊剪毛状态；等待时间可用 `MCAGENT_BREED_WAIT_MS` 调整 |
| `shear.sheep` | `region`、`count?` | 在授权区域内找未剪毛的成年羊、靠近后剪毛，回读背包羊毛增量与羊的剪毛状态；2026-12-26 隔离服冒烟通过。需要剪刀，缺工具阻塞 `no_tool` |
| `ensure.item` | `item`、`count?`、`region?` | 把背包内物品补到指定数量：`craft_plan` 规划多级合成链，逐步经 `craft` 能力执行并回读总数；已有足够数量直接成功；缺基础材料阻塞 `missing_materials` 并带基础材料清单与备货请求；需要工作台时必须传 `region`（区域内找最近工作台），否则阻塞 `station_required`；2026-12-26 隔离服冒烟通过 |
| `item.give` | `player`、`item`、`count?`、`region?` | 把背包里的指定物品交给任务显式指定的玩家：靠近玩家到 3 格内后经 `give_item` 能力面向对方丢出，并回读自己背包核对减少量；显式玩家名即视为授权（不走丢弃授权）；`count` 默认 1、上限 64；物品不足阻塞 `missing_materials`，玩家不可见阻塞 `player_not_found`，给了 `region` 但玩家不在区域内阻塞 `out_of_scope`；不读对方背包、不保证对方已拾取；2026-12-26 隔离服冒烟通过 |

## 缺料请求接口（`material_request`）

任务因缺料 `blocked missing_materials` 时不再只报状态，结果 `data.material_request` 统一带：

- `kind: 'material_request'`、`task`、`run_id`、`region?`、`option?`、`reason: 'missing_materials'`
- `items: [{ item, accepts?, need, have, shortfall }]`（`accepts` 表示这些方块任一种都算，如 `dirt` 可用 `cobblestone` 等替代）
- 有报价时附 `options / recommended / closest / quote_text`（同 `terrain.flatten` 备货报价）
- `summary`：一行可直接发到游戏/群聊让人备货的文本，如 `缺料（terrain.flatten）：dirt 需 64 有 12 缺 52；可换方案 sponge（缺口 8）或备货后重试`

对接方式：

- **任务内核事件**：任务结束时内核发出 `materials_needed` 事件（先于 `task_done`），`event.request` 即补上 `run_id/task/at` 的请求；`createTaskRuntime()` 返回的 `runtime.needs` 请求板自动收集。
- **HTTP（给将来的采集/备货脚本）**：轮询 `GET /tasks/needs` 取 `items` → 备料 → `POST /tasks/needs/ack {id, by?}`；也可在 `GET /tasks/status` 的 `needs` 里看到。
- **聊天播报**：读 `summary`（或 `quote_text`）发到游戏/群里，由人或 LLM 决定备货或换 `option`。

## 运行

```bash
cd E:/mcagent/mcagent-body
npm install            # 首次；已带 .npmrc 指向官方源
node --test test/<相关>.test.js   # 定向单测，替身会话，不连服务器；全量 `npm test` 由服主决定
npm start              # 默认连 127.0.0.1:25575，角色 Mono_official，协议版本 26.3
```

环境变量：`BODY_PORT`（默认 8765）、`BODY_HOST`（只允许回环）、`MC_HOST`、`MC_PORT`、`MC_USERNAME`、`MC_AUTH`（`offline`）、`MC_VERSION`（默认 `26.3`；实测 `version: false` 自动探测会直接断线）、`MC_RECONNECT`、`MCAGENT_CAPABILITIES`（逗号分隔，默认仅基础能力；要跑任务需按需显式启用 `scan,dig,place,collect,attack,select_tool,look_at,inspect,craft,smelt,container_open,container_take,container_put,container_close,crop_state,till,plant,entities,feed_animal,shear,craft_plan` 中所需项，例如 `move,follow,flee,swim,walk_through_door,turn,shield,interact,inventory,sort,equip,toss,eat,scan,dig,place,collect,attack,select_tool,look_at,inspect,craft,smelt,craft_plan`）。自保相关开关（默认纯撤离、不反击）：`MCAGENT_SELF_DEFENSE_COUNTER_ATTACK`（只有设为 `'true'` 才开启自动反击，且能力集必须含 `attack`）、`MCAGENT_SELF_DEFENSE_ATTACK_TIMEOUT_MS`（单次攻击超时，缺省 5000）、`MCAGENT_SELF_DEFENSE_LEASH_RADIUS`（追击牵引半径，超出即撤离）、`MCAGENT_SELF_DEFENSE_ATTACK_RETRY_MS`（未击杀后的重试冷却）、`MCAGENT_SELF_DEFENSE_WEAPON`（反击前先装备到主手的武器名，装备失败不阻塞反击）。

启动前确认 8765 空闲：MCC 的桥接会占用同一端口，需先停 `Mcc.Cli.exe`。启动前也要确认测试服里没有残留的同名会话（同一时间只允许一个 mono 在线）。

## 依赖

核心连接为 `@wp2508/mineflayer@4.42.10`（自带 26.3/协议 777 修补栈，`testedVersions` 含 `26.3`）与 `mineflayer-pathfinder@2.4.5`。会话启动时还会加载以下生态插件（各自版本锁定见 `package.json`）：`mineflayer-tool`（MIT，自动选工具）、`mineflayer-collectblock`（MIT，掉落物拾取）、`@nxg-org/mineflayer-custom-pvp`（GPL-3.0，近战/弓战斗引擎；走位、跳劈、连击与受击后撤用插件默认配置，会自行加载 `@nxg-org/mineflayer-util-plugin`、`tracker`、`smooth-look` 等依赖，加载时把其旧版攻击发包改走 mineflayer 自带 `bot.attack` 以适配 26.3）、`mineflayer-armor-manager`（MIT，护甲管理）、`mineflayer-auto-eat`（MIT，自动进食）、`mineflayer-crafting-util`（MIT，只用于生成多级合成计划，不调用其 `bot.craftPlan`/`bot.craftItem`）。这些插件加载失败只记日志、不直接让进程崩溃，但对应能力在调用时会报不支持（`attack` 退回内置轮询）。直接依赖还有 `prismarine-world`、`vec3`、`zod`。清单与切回官方包的条件见 [THIRD-PARTY.md](THIRD-PARTY.md)。

**安装注意**：`@wp2508/*` 系列在 `registry.npmmirror.com` 上不全（`minecraft-protocol@1.69.9`、`prismarine-block@1.23.1` 均 404），必须用官方源，仓库已带 `.npmrc`。用镜像源会误报成“版本不存在”。

## 与验收的关系

单测只覆盖路由白名单、参数校验、停止幂等、替身会话与任务/能力逻辑（`test/*.test.js`），**不等于** A 验收。实机证据按 ADR 0001 §4.1 的 Gate 0 与 SPEC U06/G01/G08 记录；实机自测记录见 [`dev-log.md`](../docs/features/mono-gameplay/dev-log.md)。
