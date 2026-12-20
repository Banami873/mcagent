# L2 核心动作实机批量冒烟（2026-12-20 15:54，testkit）

> 本目录是能力冒烟证据，不是正式验收结论。被测代码：根仓库 `c571a53` + 本轮未提交的排障修复（随后同提交入库）。只连隔离测试服 `127.0.0.1:25575`（控制台回环 `25576`）与本地 sidecar `8765`；未触碰正式服与运行中的 AstrBot。

## 结论

`results.jsonl` **42 行：37 通过 / 1 失败 / 0 阻塞 / 4 未验证**；`results.jsonl.summary.json` 为汇总。最终结果以第三轮（run_id 唯一）为准，前两轮失败均为测试脚本自身问题（普通方块 `data get block` 不适用、箱内无物品判空、固定 run_id 重跑冲突），已修正脚本，未改产品源码、单测或预期。

| 分组 | 用例数 | 通过 |
|---|---|---|
| observe | 1 | 1 |
| go_to | 5 | 5 |
| dig_block / place_block（block） | 5 | 5 |
| open / take / put / close（container） | 6 | 6 |
| craft（含 2x2/3x3、工作台、缺料） | 8 | 8 |
| equip（含一键穿甲） | 4 | 4 |
| eat | 3 | 2 |
| HTTP 错误路径（error） | 3 | 3 |
| tasks（move.to / inventory.unload） | 2 | 2 |
| attack / collect / select_tool / look_at | 4 | 未验证（接口未暴露） |

## 唯一失败：`eat_success`

- 首轮现象：`eat {"item":"bread"}` 返回 `ok:false, reason:food_full`（`food=20`），背包 bread=2 未消耗。
- 原因（2026-12-20 16:02 复测确认）：**测试前置条件未真正达成**。满饱食度 + 满饱和度（20）时，短时/低等级 `hunger` 效果只消耗饱和度，饱食度不会立刻下降；`/data merge` 对玩家返回 `Unable to modify player data`。测试在施加饥饿效果后立即进食，此时 `foodLevel` 仍为 20，`food_full` 回执是正确行为。
- 复测（饱食度真正未满时）：`saturation 40` 回满后切 `difficulty normal`，`effect give Mono_official hunger 20 255` 把饱食度降到 18 并立刻停效果、恢复 Peaceful，然后 `POST /l2/run {"action":"eat","params":{"item":"bread"}}`：

  ```json
  {"ok":true,"action":"eat","status":"succeeded","summary":"已进食 bread","reason":null,
   "data":{"ate":{"name":"bread","count":1},"via":"auto-eat","food_before":19,"food_after":20}}
  ```

  背包 bread 2 → 1，`/inventory` food 20；证据见 `eat-retest.json`。
- 结论：`eat` 成功路径已实机通过；`results.jsonl` 中该条按约定保留原始判定（未改预期/未放宽），不重写历史记录。
- 备注：复测过程中（Normal 难度）Mono_official 曾被幻翼杀死一次，服主已切回 Peaceful；随后已清理背包、效果与血量，角色恢复到饱食度 20、和平难度、空背包。

## 未验证 4 项（接口未暴露）

`attack / collect / select_tool / look_at` 属 L1 capabilities，只在 sidecar 内部由任务调用，没有 HTTP 路由，`/l2/actions` 11 个动作与 `/tasks/catalog` 默认目录也都不直接暴露它们（`woodcut.gather` 需 `MCAGENT_CAPABILITIES` 显式启用 `scan/dig/select_tool/collect` 才出现）。本轮未新增路由；后续通过启用能力的 `woodcut.gather` / 战斗任务做任务级实机覆盖。

## 本轮排障修复（随提交入库，均单测覆盖）

- `l2/run` 传入普通 `{x,y,z}` 导致 `bot.blockAt` 报 `pos.floored is not a function`：`l2/index.js`、`craft.js` 统一用 `Vec3` 包装。
- 容器打开期间 `bot.inventory` 不刷新、`session.inventory()` 条目无 `type`：`container.js` 改读当前窗口背包区并轮询核对，`deposit` 用窗口内原始物品对象。
- 26.3 组件物品（带耐久）被 fork 误挂 legacy nbt，点击报 `Cannot hash legacy item NBT as a modern component patch`：新增 `primitives/item_compat.js`，在打开/点击/装备前清理带 `components` 物品的 `nbt`。
- `craft` 连续 `bot.craft` 出现原料被扣、产物丢失：`craft.js` 改为逐次窗口点击合成，每次与服务器同步窗口并核对数量（`via=window-clicks`），支持 2x2 背包与 3x3 工作台、缺料清单与 `signal` 中止。
- `eat` 指定食物不存在/非食物/满饱食度时 auto-eat 会改吃别的食物或干等 3 秒：`food.js` 先校验并显式传物品对象，进食后核对数量减少；`ALWAYS_CONSUMABLES`（药水/牛奶/金苹果）不受满饱食限制。
- `equip` 目标槽位写后核对，服务端拒绝（如 apple→head）返回 `wrong_item`；`offhand/off-hand` 两种写法兼容；`l2/index.js` 新增 `close` 动作。`npm test` → **141 passed**。

## 复跑

```bash
# 先确保隔离测试服与 sidecar 在运行（sidecar 需显式启用新原语）
cd E:/mcagent/mcagent-body && MCAGENT_CAPABILITIES="move,follow,flee,swim,walk_through_door,turn,shield,interact,inventory,sort,equip,toss,eat,scan,dig,place,collect,attack,select_tool,look_at" node src/server.js
node E:/mcagent/testkit/cases/l2.js
```

脚本默认写回本目录 `results.jsonl`；运行前清空旧文件或换目录，避免追加混淆。
