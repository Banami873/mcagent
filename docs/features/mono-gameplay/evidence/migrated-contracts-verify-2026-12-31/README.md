# 动作契约迁移 14 个写能力实机验证证据（2026-12-31）

- **环境与范围**：隔离测试服 `127.0.0.1:25575`（26.3、survival）与本机直接建立的 mineflayer 会话（未启动 sidecar、未启动或重载 AstrBot、未走 QQ 对话链路、未连正式服）；只用控制台在专用平台 `x297..303 / z297..303 / y=120..124` 布置场景，辅助角色 `TestFollower` 仅用于 `give_item` 成功路径。
- **被测代码**：根仓 `6e5a015`（动作契约迁移剩余 14 个写能力、`LEGACY_PENDING` 清空）。
- **脚本**：`scripts/verify-migrated-contracts.js`（实机驱动脚本，直接建会话与能力执行器，逐项调用 `executor.act`）；原始结果见 `results.json`。
- **环境收尾**：测试平台已清空并移除 forceload，实体与掉落物已清理；测试服已停止。

## 结论

43 项检查全部通过，覆盖 14 个能力的成功路径与前置拒绝：

| 能力 | 验证项（均通过） |
|---|---|
| `till` | 越权 `out_of_scope`；不可耕方块 `unsupported_target`；泥土→耕地成功且回读 `farmland` |
| `plant` | 越权 `out_of_scope`；土壤不符 `invalid_support`；非种子 `invalid_params`；缺种子 `missing_materials`；播种成功回读 `wheat`；写前日志 `air→wheat`；按运行恢复挖回空气 1/1 |
| `interact` | 越权 `out_of_scope`；拉杆交互成功且状态 `powered:false→true`、`confirmed:true` |
| `toss` | 未授权 `discard_not_allowed`；授权后丢出 1 个泥土且背包减少 |
| `equip` | 缺物品 `item_not_found`；非法 destination `invalid_params`；主手装备铁剑成功 |
| `eat` | 饱食度已满 `food_full`；背包无指定食物 `item_not_found`；金苹果进食成功 `confirmed:true` |
| `sort` | 整理背包成功且回读 `confirmed:true` |
| `craft` | 指定非工作台 `station_not_found`；手搓木板成功 `produced:4`；带工作台合成成功 `produced:4` |
| `smelt` | 非熔炉 `invalid_support`；缺燃料 `missing_fuel`（指定 charcoal）；沙子→玻璃成功 `verified`、背包玻璃增加 |
| `container_take` / `container_put` | 无窗口 `no_open_window`；开箱→放入 1 个泥土→取出 1 个泥土→关窗均成功 |
| `feed_animal` | 实体不存在 `target_not_found`；喂牛小麦成功 `consumed:1`、`confirmed:true` |
| `shear` | 缺剪刀 `no_tool`；剪羊毛成功 `sheared_after:true`、`confirmed:true`；已剪再剪 `unsupported_target` |
| `give_item` | 玩家不存在 `player_not_found`；面向 `TestFollower` 丢出泥土成功且背包减少 |

## 未验证 / 限制

- `eat` 的面包成功路径未触发：角色初始饱食度已满（`food_full` 已拒绝），控制台 `effect give hunger` 在 10 秒内未降低饱食度，改用 `golden_apple`（`ALWAYS_CONSUMABLES`，不依赖饱食度）验证成功路径与 `confirmed:true`。
- 首次 `till` 目标放在角色侧下方未耕成（`verification_failed`，`before/after` 均为 dirt），换到角色正前方一格后成功；属场景选点问题，未改代码。
- 写前日志仍为内存实现，不跨 sidecar 重启；`till`、交互与物品/容器类改动不承诺恢复（只验证了 `plant` 的日志与恢复）。
- 未跑全量测试（相关测试 244 项通过，见 `dev-log.md`）。
