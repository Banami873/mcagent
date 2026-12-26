# terrain.flatten 功能说明（v2）

> 实现：`mcagent-body/src/tasks/builtins/terrain.js`（任务壳）+ `mcagent-body/src/terrain/survey.js`（纯勘察）+ `mcagent-body/src/tasks/provision.js`（报价）。
> 本文件是功能与行为说明，不是验收标准；验收仍以 [SPEC.md](SPEC.md) 与独立复核为准。

## 1. 做什么

把已登记区域 `region` 整平到基准步行面 `walking_y`（脚所在格，地面在 `walking_y - 1`）。按固定阶段推进，**每一步都通过原子能力 `ctx.act` 完成**，不直接改世界：

```
P0 观察勘察与报价（只读，可 dry_run）
  → P0.2 trees  砍区域内的树（原木→树叶）
  → P0.5 dike   外围有水时沿边界筑堤
  → P1  dig     按层自上而下挖高
  → P2  drain   排水 / 堵源
  → P3  fill    二次挖 + 填低
  → P4  verify  复核（围堤模式核对堤身 + 内部整平）
```

## 2. 参数

| 参数 | 类型 | 说明 |
|---|---|---|
| `region` | `region_id` | 必填，必须在 `scope.regions` 内，宽/长 ≤ 32，否则 `region_too_large` |
| `height` | `int?` | 基准步行面 y。省略时取各列最高实心方块上一格的**最小值**（纯挖不填，不抬高地形） |
| `fill` | `block_id?` | 指定填充方块（不能是流体）。省略时按 `FILL_PREFERENCE`（`dirt / cobblestone / stone / netherrack` 等）在允许方块里取 |
| `option` | `auto\|gravel\|sponge\|hand?` | 排水方案，默认 `auto`（按 gravel → sponge → hand 取第一个材料已满足的方案） |
| `dry_run` | `bool?` | 只勘察报价，不动方块；`status: succeeded` 且 `data.dry_run: true` |

`validateFlatten` 校验 `fill`（方块 ID 正则、非流体）、`height`（整数）、`option`（枚举）、`dry_run`（布尔），不合法返回 `invalid_params`。

**能力要求**：`move, inspect, dig, place, select_tool, collect, equip, inventory`（`MCAGENT_CAPABILITIES` 需全部启用，缺任一项内核返回 `missing_capability`）。
**超时 / 抢占**：`timeoutMs: 600000`、`priority: 500`、`preempt: 'restart-step'`；每次写后 `guard.checkpoint`，被抢占或重启后从检查点继续；每次进入 `run()`（首次 / 抢占恢复 / 重启步）都先整区重新 `inspect`，不沿用上次的方块快照（`ctx.shared` 跨尝试保留计数与阶段，方块表 `grid` 每次新建）。

## 3. 基准面与几何

- `height` 省略：逐列 `columnSurface` 取最低表面作为 `walking_y`，不填高。
- 边界要求：`walking_y - 1 >= bounds.minY`（支撑在区域内）、`walking_y + 2 <= bounds.maxY`（头两格净空在区域内），否则 `unsafe_geometry`。
- 生成冻结几何计划 `createFrozenTerrainPlan`（`src/terrain/schema.js`），`geometry_hash` 写入结果。

## 4. 阶段细节

### P0 勘察与报价（`survey`）

- `inspectBox` 整区读取进可变方块表 `grid`；`surveyArea(grid, bounds, W)` 输出：
  - `cut`：`W` 及以上的实心待挖格；`orderCutByLayer` 按层（y 从高到低）排序；
  - `fill`：`W - 1` 以下的空位（自下而上）；
  - `waterRuns` / `waterCells`：连续水段与水格（`y >= W` 记为 `aboveW`，`y < W` 记为 `belowW`）；`source: true` 表示水源格；
  - 危险项：`LAVA_HAZARD`、`UNBREAKABLE_BLOCK`、`PROTECTED_FIXTURE`、`FALLING_BLOCKS_UNSTABLE`、`UNSAFE_GEOMETRY`、`WATER_HAZARD`、`WORLD_NOT_OBSERVED`。
- `waterStats(survey, bounds)` → `{ total, runs, columns, deep, hand, below_w, above_w, max_depth, boundary }`。材料只按基准面以下的水计（`hand/deep/max_depth` 取 `belowW`）。
- **围堤判定**：`waterCells` 里存在 `y >= W` 且落在区域边界列（`isBoundaryColumn`）的水 → 自动围堤，`state.dike = { base: W, top: max(贴边水 y) }`；`top + 2 > bounds.maxY` 报 `unsafe_geometry`。只在内部的水不围堤，交给排水阶段堵源。
- **树判定**：`cutCells` 里 `isTreeBlockName` 的格（`*_log / *_wood / *_stem / *_hyphae / *_leaves`）计入 `trees`，决定先走 `trees` 阶段。
- 报价 `buildOptions(survey, stats, ordinaryAccepts, gravelAccepts, { dikeNeed, plugNeed })`：
  - `hand` 方案普通方块需求 = `stats.hand + fillCount + dikeNeed + plugNeed`
  - `gravel` 方案 = `stats.deep` 砂砾/沙子 + 同上普通方块
  - `sponge` 方案 = `ceil(stats.total / 45)`（至少 1）+ 普通方块 `fillCount + stats.below_w + dikeNeed`
  - `hand` 方案在 `max_depth > 4` 时 `applicable: false`
  - `dikeNeed` = 围堤圈需要补的方块数（`dikeRingCells` 里非实心的格）；`plugNeed` = 内部 `y >= W` 水源格数（临时堵源用）。
- 方案选择：`option=auto` 取第一个 `satisfied` 的 `gravel → sponge → hand`；都不满足 → `blocked missing_materials`，带 `missing`、`options`、`recommended`、`closest`、`quote_text`；指定方案不适用 → `option_not_applicable`；材料不足 → `missing_materials`。所有带 `options` 的结果都附 `quote_text`（`formatQuote`，每个方案一行，标 `[可开工]` 或缺口）。
- `dry_run: true` 直接返回 `succeeded`，`data` 含 `walking_y / bounds / cut_cells / fill_cells / water / dike{top,cells,blocks_needed,plug_cells} / trees（树方块数）/ options / recommended / closest / quote_text / geometry_hash`。

### P0.2 砍树（`trees`）

- 目标 = `cutOf(survey)` 中的树方块，排序：原木优先、低 y 优先。
- 每轮取眼距 ≤ `DIG_EYE_REACH` 的当前可达目标；不可达的用 `treeStandSpot` 在周围找站位（脚底实心、脚 passable/water、头 passable、眼距 ≤ `DIG_EYE_REACH`，排除已站格），`approachTarget` 走过去。
- 所有目标都无站位 → `blocked no_work_pose`（`detail: 'tree block is out of reach and has no reachable stand spot'`）。
- `digTarget` 挖后 `treesCut += 1`；掉落进 `pendingDrops`，累计 ≥ `COLLECT_BATCH`（8）时 `collectBatch` 捡回。
- 没有树目标时直接进入 `dike`（有缺口）或 `dig`。

### P0.5 围堤（`dike`）

- 围堤圈 = 边界列 × `y ∈ [W, top]`（`dikeRingCells`）。已有实心保留、不计 cut；水/空补普通方块，**永久保留**（计入 `placed.hand`，水格同时计入 `drained`，另计 `dike.placed`）。
- 放置前若角色正站在待筑堤格上先让开；够不到时用 `placeStandSpot`（目标 2 格内、脚底实心、脚 passable/water、头 passable、眼距 ≤ `REACH - 0.6`）找站位。
- 围堤未闭合时 P1 挖阶段退回 `dike`；缺料 → `blocked missing_materials`。
- 围堤完成后进入 `dig`。

### P1 挖高（`dig`）

- 按 `orderCutByLayer`（层从高到低）取待挖格；`digTarget` 处理站位、让开、触及与写后核对。
- **触及**：脚到方块中心 ≤ `DIG_REACH`（4.2）**或** 眼到方块中心 ≤ `DIG_EYE_REACH`（4.5）任一成立即可挖（树冠高处举眼可挖；`capabilities/index.js` 的 `dig` 同规则）。
- 正站在待挖方块上（它是脚底支撑）先让开，避免掉进水洞/坑。
- 挖开含水方块或紧邻水的方块 → 标 `state.stale`，下一轮整区重查；若重查发现 `y >= W` 水格 → 转 `drain`；若出现围堤缺口 → 转 `dike`。
- 挖后掉落物进 `pendingDrops`，攒批 `collectBatch`（普通掉落物捡不到不阻塞；只有 `cancelled/preempted` 上抛）。
- 每 `REFRESH_EVERY`（24）次动作强制整区重查。

### P2 排水（`drain`）

- 基准面以上（`y >= W`）的水：
  - 多个水源且贴边（开放水域，堵不住）→ `blocked water_above_plane`；
  - 否则对每个 `source` 格用普通方块堵源（`mode: plug`，计入 `drained/hand`，记入 `state.plugs`）；角色正站在水源格先挪到旁边干燥站位；堵后等 400ms 整区重查；
  - 流水无水源：最多等 5 轮退去，仍不退 → `blocked water_inflow`。
- 流水退去后先挖回堵块（`digTarget countCut:false`，不计 cut）并 `collectBatch` 补回材料，再排基准面以下的水。
- 基准面以下（`y < W`）的水段：按 `option` 用砂砾/海绵/手填逐格填实；重力方块（砂砾/沙子）放在水柱最上层落到底并等 200ms + `refreshColumn` 复核（最多 4 次）；普通方块浅水从底往上、深水/围堰从上往下；海绵必捡回（`collectSponge`，最多 3 次，失败 `sponge_not_collected`）；无支撑 → `no_support_for_fill`。
- 含水植物（`seagrass / tall_seagrass / kelp / kelp_plant`）：`survey.js` 视为水格且 `source: true`，`terrain.js` 视为 `water`，避免挖回堵块后重新渗水。
- 报价随阶段重算（`phaseDrain` 的 `extras` 带 `dikeNeed / plugNeed`），缺料即 `missing_materials` 并附 `quote_text`。

### P3 填低（`fill`）

- 填 `survey.fill`（`y < W` 的空位，自下而上），`placeCell` 放方块（`against: down` 等按眼距排序），写后核对并 `refreshColumn`。
- 填完后若仍有 `cut`/水/待填，回 `dig`/`drain`/`fill` 继续；否则进 `verify`。

### P4 复核（`verify`）

- 非围堤：`verifyFlattenArea(grid, bounds, W)`。
- 围堤：`verifyDikeArea(W)` —— 内部列 `W-1` 实心、`W..W+2` 可通行；边界列 `W..dikeTop` 实心、`dikeTop+1..dikeTop+2` 可通行。
- 复核不过 → `blocked verification_failed`（带 `detail`、`mismatches` 前 5 条、`inspected`、`verified`）；有残留水/待挖/待填则先回相应阶段返工。
- 通过 → `succeeded`，`verified_result: 'flatten_area_verified'`。

## 5. 结果字段

成功（`status: succeeded`）：

```json
{
  "region": "…", "walking_y": 62, "bounds": {…}, "option": "gravel",
  "cut": 121, "filled": 0, "drained": 53,
  "placed": { "gravel": 0, "hand": 54, "sponge": 0 },
  "wet_sponge": 0,
  "dike": { "top": 62, "placed": 27 },
  "trees_cut": 0,
  "columns": 225, "inspected": 2925, "verified": 225,
  "geometry_hash": "…",
  "verified_result": "flatten_area_verified",
  "stock_delta": { "dirt": -54, "oak_log": 12 }
}
```

- `dike` 仅围堤模式出现；`trees_cut` 始终出现；`verified` / `inspected` 按列计数（15×15 区域为 225；围堤模式一列需同时满足堤身/内部净空才算通过）。
- `dry_run` 结果字段见 §4 P0。
- 过程数据（`progress`、`dataOf()`）含 `phase / cut / filled / drained / placed / wet_sponge / dike{top,placed}`。
- 插件侧 `task_status` 通过内核 `result_data` 渲染勘察摘要、缺口、报价与施工结果。

## 6. 阻塞 / 失败原因

| 原因 | 触发 |
|---|---|
| `region_not_authorized` | `region` 不在 `scope.regions` |
| `region_too_large` | 宽或长 > 32 |
| `invalid_params` | 参数类型/枚举/方块 ID 不合法 |
| `unsafe_geometry` | 基准面越界或缺少支撑/净空；围堤顶 `top+2` 超出 `bounds.maxY`；几何计划无效；某列无支撑 |
| `block_not_allowed` / `protected_block` | 填充物或海绵不在 `scope.allowedBlocks` / 在 `protectedBlocks` |
| `missing_materials` | 方案材料不足（带 `missing / options / quote_text` 与 `material_request`），或装备/放置时 `item_not_found`；任何阶段缺料都带 `material_request`，不静默 |
| `option_not_applicable` / `invalid_option` | 指定方案不适用 / 不存在 |
| `no_work_pose` | 找不到挖/放/砍树站位（带 `at`/`spot`/`self`/`detail`） |
| `no_support_for_fill` | 待填格无可用支撑面 |
| `sponge_not_collected` | 湿/干海绵 3 次仍没捡回 |
| `water_above_plane` | 排水阶段发现开放水域（多水源贴边）在基准面以上且无围堤可用 |
| `water_inflow` | 基准面以上有水但区域内没有水源（外部流入），等 5 轮不退 |
| `drowning_risk` | 氧气 < 80 |
| `inventory_full` | 背包已满（`INVENTORY_SLOTS`） |
| `wrong_item` | 装备结果与请求物品不一致 |
| `dead`（failed） | 角色死亡 |
| `verification_failed` | 复核不通过（带 `mismatches`） |
| `lava_hazard / unbreakable_block / protected_fixture / falling_blocks_unstable / world_not_observed` | 勘察危险项（小写原因，`data.error_code` 为原大写码） |
| `invalid_state` | 未知 `phase`（内部错误兜底） |
| `cancelled` / `preempted` | 外部取消或抢占（任务终态） |

## 6.1 缺料请求接口（`material_request`）

所有 `missing_materials` 阻塞（P0 勘察报价、P2 排水、P0.5 围堤、P3 填低，以及运行中装备/放置/手填/砂砾/海绵不足）都在 `data.material_request` 带统一结构：

```json
{
  "kind": "material_request", "task": "terrain.flatten", "run_id": "…", "region": "…",
  "option": "gravel", "reason": "missing_materials",
  "items": [{ "item": "dirt", "accepts": ["dirt", "cobblestone", "…"], "need": 64, "have": 12, "shortfall": 52 }],
  "options": [ "…quoted options…" ], "recommended": null, "closest": "sponge",
  "quote_text": "…", "detail": "…", "summary": "缺料（terrain.flatten，方案 gravel）：dirt 需 64 有 12 缺 52；可换方案 sponge（缺口 8）或备货后重试", "at": 0
}
```

- 运行中缺料的 `need` 取当前剩余工作量（围堤待放格数、手填剩余水格、深水格数、待填格数等），不再固定写 1。
- 内核在 `task_done` 之前发 `materials_needed` 事件；`runtime.needs` 请求板收集，HTTP 接口 `GET /tasks/needs` / `POST /tasks/needs/ack` / `POST /tasks/needs/clear` 供将来的采集备货脚本消费，`summary` 可直接发到聊天让人备货。详见 [`mcagent-body/README.md`](../../../mcagent-body/README.md)。

## 6.2 暂停、恢复与世界重观察

任务执行中可能被打断：一类是高优先级任务提交的内核抢占，另一类是常驻自保反射调用的内核「暂停/恢复」（例如角色低血或遇敌先撤离，脱离危险后再回来干活）。

- **被打断时**：当前正在执行的动作收到取消信号并停止，任务挂起，不直接判失败。
- **恢复时**：内核重新进入任务主流程；每次进入主流程都会先把「世界已变化」标记置上、新建空的世界视图并整区重新检查一遍方块，再决定下一步挖哪里、填哪里、排哪片水。**不会沿用暂停前的方块快照**，因为撤离期间地形或水位可能已经变了。
- **跨尝试保留的只是记账**：已完成的阶段标记、已填/已排计数、临时堵块位置等记在共享状态里；具体某格现在是不是方块、是不是水，一律以重新检查到的结果为准。挖开含水方块、发现围堤缺口、放置结果与预期不符等情况也会触发下一轮重查。

## 7. 已知限制

- 填充物必须**整份已在背包**，不边挖边用；缺料时停下给报价，由 LLM 决定备料或换 `option`。
- `height` 省略时只挖不填；要抬高低洼地需显式给 `height`。
- `height` 比水面低 2 格以上（两格高围堤，如 `top = W + 1`）逻辑上支持，但尚未实机验证。
- 围堤按“区域边界列”一圈，不处理区域外相邻水体的引流路径（只堵边界列 `W..top`）。
- `smelt`（湿海绵烘干）能力已实现但未实机。
- 树方块按名称后缀判断，模组自定义木类方块若不含上述后缀不会被当作树。

## 8. 实机自测记录（摘要）

详见 [dev-log.md](dev-log.md) 2026-12-25 各节：

- 9×9 原生沼泽（`live-dike-9-2`）：`succeeded` 89.7s，dike 18 / drained 47 / cut 20 / verified 81。
- 15×15 清树沼泽（`live-dike-15-2`）：`succeeded` 199.9s，dike 27 / drained 94 / cut 87 / verified 225。
- 15×15 原生含树沼泽（`live-trees-15-4`）：`succeeded` 191.2s，cut 121 / drained 53 / dike 27 / verified 225，探针确认无残留树方块、y=62 边界一圈实心+内部空、y=61 实心、堤外仍是水。
- 早期失败案例（`water_above_plane`、海草渗水、围堤站位 `no_path`/`move_timeout`、树冠够不到、`repeated_failure` 无 detail）与修复过程均记在 dev-log。
