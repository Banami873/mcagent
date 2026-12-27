# 镜像实机测试对照表（2026-12-27）

适用环境：带完整服务器存档的本地测试服镜像。目的：先回归本轮改动，再跑一次“智能高效”端到端。

## 0. 测试前置（不做这两步，测到的是旧代码）

- [ ] AstrBot 已重载。插件改动只通过 post-commit 同步到 `E:/Githubs/AstrBot/data/plugins/astrbot_plugin_mcagent`，没有自动生效。
- [ ] 重载后日志里没有 `ImportError` / `ModuleNotFoundError`（`skills.py` 新增了 `from .skills_format import (...)` 导入链，加载失败会直接报在这里）。
- [ ] 执行后端进程（`mcagent-body`）已重启，加载新的 `server.js` / `tasks/kernel.js` / `tasks/builtins/woodcut.js`。
- [ ] `mc_status` 显示角色在线、链路正常，确认测的是这个镜像服。

## 1. 本轮改动回归（先做，约十几分钟）

只测能在实机上验证的项。每项记录：实际结果、是否与预期一致、日志/回执原文。

### 1.1 写占用双向闸门（`kernel.js` + `server.js`）

触发：让角色走到较远位置（寻路持续一段时间），在走的过程中从另一端发一个写动作或提交一个任务。

| 时机 | 发送 | 预期 |
| --- | --- | --- |
| 寻路进行中 | 另一个写动作（如 `mc_do go_to` 另一处 / `turn`） | 被挡下，提示“角色正在做单步动作 …，等它结束或叫停后再试”；HTTP 侧为 `409 busy`、`reason: write_in_progress` |
| 寻路进行中 | `mc_task` 提交一个任务 | 同上，被挡下（`admit('task')` 返回 `write_in_progress`） |
| 寻路结束后 | 再发写动作 | 立即恢复正常，不再报忙 |

- 结论：`[ ] 通过` / `[ ] 不通过`（记下原文）

### 1.2 `mc_do` 承接旧角色动作（M4）

`mc_do` 的 `action` 现可填角色动作名，`params` 传参。只测无破坏性动作，破坏性动作见 1.5。

| action | params | 预期 |
| --- | --- | --- |
| `status` | `{}` | 返回角色状态摘要 |
| `inventory` | `{}` | 返回背包摘要 |
| `say` | `{"text":"测试发言"}` | 游戏公屏出现这句话，返回“已说：…” |
| `stop` | `{}` | 返回叫停结果（“已叫停…”样式） |
| `turn` | `{"x":0,"y":0,"z":0}` | 转向成功 |
| `follow` | `{"player":"<在线玩家名>"}` | 开始跟随，返回跟随结果 |
| `sort_inventory` | `{}` | 整理背包结果 |
| 未知 action | — | 返回“拒绝：未知 action …” |

- 结论：`[ ] 通过` / `[ ] 不通过`

### 1.3 `mc_focus_end` 长期目标入口（M4）

| 调用 | 预期 |
| --- | --- |
| `mc_focus_end()` 不带参数 | 默认 `action=end`，与改动前一致：结束当前专注；未处于专注时返回 `was_focused:false` |
| `mc_focus_end(action="set", goal="…")` | “已设置长期目标…”；`status` 能看到“长期目标：…” |
| `mc_focus_end(action="pause", reason="…")` | “已暂停…” |
| `mc_focus_end(action="resume")` | “已恢复…” |
| `mc_focus_end(action="status")` | 显示当前长期目标与最近笔记 |
| `mc_focus_end(action="bogus")` | 返回“action 只能是 end / set / status / pause / resume。” |
| 专注未启用时 | 返回专注未启用提示/JSON，不崩溃 |

- 结论：`[ ] 通过` / `[ ] 不通过`

### 1.4 知识库 fail-closed（M3）

前提：`features.knowledge` 开启，数据目录没有 `knowledge.json`。

- [ ] `mc_knowledge(action="recipe", item="hopper")` → 明确返回“没有…配方（或尚未导入配方快照），无法确认”，不编造。
- [ ] 关闭 `features.knowledge` 时，工具表里不出现 `mc_knowledge`，直接调用返回“知识库未启用。”
- [ ] 如果有条件补一份 `knowledge.json` 再测 `missing`（按背包算缺料）与 `remember`/`experience`（服主记已确认、普通成员记待确认）。

### 1.5 破坏性旧动作（放最后，先确认能恢复）

- [ ] 先看 `online` 是否可用：当前执行后端若不支持 `login()`，`offline` 后无法通过 `mc_do online` 叫醒；确认前不要测 `offline`。
- [ ] `flee` / `toss` / `offline` 仅在确认镜像可回滚后测；记录是否可逆。
- [ ] `woodcut.gather` 拾取未确认（`collect_unconfirmed`）只在掉落物被清走等场景出现，不专门构造；正常砍树能走完、掉落物入包即可。

### 1.6 不需要测

- `limits.event_queue_max`（默认 1000）与 `limits.max_inflight_requests`（默认 8）：默认值下实机不会触发，需验证时临时调到 1–2 再测。
- 模块拆分（`wake_queue.py` / `mc_chat_flow.py` / `tool_args.py` / `tool_output.py` / `skills_format.py`）：零行为变化，由单测兜底。

## 2. 智能高效端到端（回归通过后）

真人通过 QQ 对话驱动模型操控角色，逐条记录卡点。

记录表（每条一行）：

| 序号 | 用户原话 | 模型调用的工具与参数 | 卡在哪（返回/拒绝原因） | 从发话到动作完成耗时 | 备注 |
| --- | --- | --- | --- | --- | --- |
| 1 |  |  |  |  |  |

建议覆盖的场景（日常高频）：

1. “过来一下 / 走到我这儿”（寻路 + 跟随）
2. “把门口那块石头挖了”（需要 observe + dig_block，缺区域/坐标时的提示）
3. “跟着我”（follow）
4. “停 / 别弄了”（stop 能否立即打断在途动作）
5. “帮我开一下箱子 / 拿点东西”（open → 显式 window_id → take）
6. 一个需要脚本的长任务（如整平小块地形 / 砍一棵树），观察任务进行中发新指令的表现
7. 让角色自己设一个短期目标并推进一轮，再叫停

跑完后整理：卡点清单（按频次与严重度排序）→ 对照 `REQUIREMENTS-BASELINE.md` 与 `ARCHITECTURE.md` 决定改哪些。

## 3. 记录口径

- 结果以实际回执和日志为准，不凭记忆写“过了”。
- 失败时保留：工具名、参数、返回原文、时间点、当时角色状态。
- 不通过项不擅自改测试预期；先记录，再对照需求基线决定是代码问题还是预期问题。
