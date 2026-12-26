# 实机完整闭环复测证据：MC 消息入口、任务完成通知、自主活动（2026-12-26）

- **环境**：AstrBot 4.30.5（20:47:28 完整重启，PID 34456/33568），隔离测试服 `127.0.0.1:25575`（26.3、survival、Easy），角色 `Mono_official`，测试玩家 `Tester`（临时脚本 `E:/tmp/mcagent-testkit/chat-tester.js` / `chat-fast.js`），sidecar HTTP `127.0.0.1:8765`、WS 18765，测试区域 `test_yard`（`8,108,9..18,116,19`）。
- **被测代码**：插件仓 `94e5cf7`（主流程接线）、`ab4d247`（自主 MC 会话串行化）、`a05b3c3`（平台缺失宽限期）、`9990cfd`（通知改走角色发言并延后释锁）、`13b48e6`（热重载重绑平台实例）；根仓 `f83a308`（woodcut 按树干底部站位）。
- **测试期配置（非默认）**：`autonomy={enabled:true, require_players:true, idle_minutes:1, allowed_tasks:["woodcut.gather"], speak_mc:true, speak_qq:false}`；`budget.daily_autonomous_tokens` 500000→2000000（仅测试期，备份 `E:/tmp/mcagent-testkit/astrbot_plugin_mcagent_config.backup-before-budget.json`）；`mc_chat={bot_names:["mono"], allowed_players:[]}`。
- **总判定入口**：`summary.json`（通过 / 失败 / 未验证清单与关键证据）。

## 通过

| 场景 | 关键证据 |
| --- | --- |
| 完整重启加载 | 20:47:45 插件加载、20:47:46 WS 连接、20:47:55 `Loading IM platform adapter mcagent_mc(mcagent_mc)`；重启后无 `Mono_official/Mono_official` 假入站消息、`Conversation changed` 0 次、`Wakeup agent failed` 0 次 |
| MC 公屏点名进模型 | 多条 `mc_chat.enter_llm player=Tester published=true`（20:50:33 起），模型经 `mc_chat.reply` 在公屏回复 |
| 任务完成通知（成功，用户发起） | 20:22:35 `task.notify.sent char-task-257983b4 origin=mc status=completed run_status=succeeded`；公屏 `woodcut.gather已完成（任务 char-task-257983b4）` |
| 任务完成通知（成功，自主发起） | 20:20:35 `char-task-068b44eb`、20:51:25 `char-task-7520593d`、20:52:47 `char-task-bd65e46a`、21:09:45 `char-task-2b0bfcad` 等 `origin=autonomous status=completed`，公屏模板播报 |
| 任务完成通知（失败 / 缺料暂停） | 20:24:31 `char-task-4dfa4f5d origin=mc status=paused run_status=blocked`（无树 `no_targets`）；21:04:33 `char-task-c81079b3 origin=mc status=failed`，公屏 `woodcut.gather失败：没有可行路径` |
| 玩家点名提交任务（origin=mc） | 公屏 `mono 用 woodcut.gather 任务砍 test_yard 的树` → `char-task-257983b4`（`source=user, requester=Tester, origin_kind=mc, notified=1, status=completed`），砍净 3 根原木 |
| 自主回合提交任务（origin=autonomous） | `autonomy.turn trigger=idle` 与 `trigger=task_finished` → `autonomy.action action=task` → `char-task-068b44eb` 等 `priority=100`，砍净原木并公屏通知 |
| 主动下线与点名叫醒 | 20:32:31 `character.offline ok=true`（`last_exit_reason=manual_exit`）→ 20:32:45 `character.wake.started` → 20:32:46 `character.wake ok=true` 与 `mc_chat.enter_llm woke=true` |
| 不指定任务号叫停（仅用户任务） | 20:33:32 `character.stop {task_id: char-task-a739ff9e, ok: true}` → sidecar run `cancelled`（cut=2、tree_remaining=2） |
| 不指定任务号叫停（仅自主任务） | 20:50:00 `character.stop {task_id: char-task-3813480b, ok: true}` → sidecar run `cancelled`；随后 `move.to` 用户任务成功 |
| 执行层抢占与自动恢复 | sidecar 模拟用户任务 `test-preempt-user2`（priority=500）抢占自主 `char-task-2560c6f6`：20:59:03 `character.task.suspended` → 用户任务砍 4 根成功 → 20:59:28 `character.task.resumed` → 20:59:39 自主 `succeeded`（`attempts=2, preempted=1`），公屏通知 |
| 单步动作先取消自主任务 | 21:01:16 `character.autonomous.cancelled_for_action {task_id: char-task-4717f7e4, action: go_to}` → sidecar run `cancelled`（cut=1、tree_remaining=4）→ `char-do-18572c1f go_to` 完成 |
| 自然公屏抢占（窗口短） | 21:04:19 自主 `char-task-f019811c` 运行中，公屏指令让模型提交用户任务 `char-task-c81079b3`（origin=mc）；sidecar 抢占（`attempts=2, preempted=1`），用户任务 5 秒内 `no_path` 失败，自主任务自动恢复并砍完 3 根原木；挂起窗口 5.2 秒小于 5 秒轮询周期，插件未记 `suspended/resumed` 审计，任务表终态正确 |
| 两任务并存时不指定任务号叫停优先用户任务 | 21:09:12 自主 `char-task-2b0bfcad`（6 格高树）→ 21:09:20 用户 `char-task-637e5baf` 抢占（`preempted=1`）→ 21:09:23 `character.stop {task_id: char-task-637e5baf, ok: true}` → 用户任务 `cancelled`（cut=1、tree_remaining=4），自主任务自动恢复 `succeeded`（`attempts=2, preempted=1, cut=5`），21:09:45 公屏通知 |
| 热重载后重绑平台实例（`13b48e6`） | 21:23:39 热重载：`Removed platform adapter mcagent_mc from plugin` → 插件重新加载 → 21:23:39.909 WS 重连；21:24:04 公屏点名 `mc_chat.enter_llm published=true`，21:24:11 模型公屏回复（`publish_mc_chat` 依赖重绑后的平台实例）；21:25:57（重载后 138 秒，超过 120 秒宽限期）无平台实例缺失告警。注：当日自主额度在重载前 21:21:25 已耗尽（用量 2,002,110 输入 + 3,208 输出 / 限额 2,000,000），重载后自主回合未再触发属额度耗尽，不是重载导致 |

## 失败

- 无判定项失败。21:04 用户任务 `no_path` 属任务自身失败场景，插件已按模板如实播报；同一站位直接跑 `woodcut.gather` 可成功砍完 5 根原木，未复现。

## 未验证

- QQ 发起任务回原 QQ 会话、`autonomy.speak_qq` 私聊、角色离线时跳过通知、通知发送失败的记录。
- `mc_chat.allowed_players` 非空时名单外玩家消息丢弃；`a05b3c3` 宽限期后真实平台实例缺失的告警。
- 自主 `GO` 地点动作、自主回合的静默/放弃分支细节。
- 热重载后自主回合触发：重载前当日额度已耗尽，未能单独观察；平台重绑与公屏链路已由点名进模型验证。
- 每日自主额度耗尽：20:25 实测耗尽后停止触发（`budget_exhausted`，不写审计），测试期调高额度后恢复。

## 已知小问题

- 被 `stop` 叫停的任务在插件任务表里 `status=stopped` 而 `run_status` 仍为 `running`（`task_status` 会显示“后端 running”），因为后台轮询只回写活跃任务；不影响取消与恢复。已修复（插件仓 `c391d09`）：轮询与 `task_status` 会把已叫停任务的后端状态同步为 `cancelled`，未实机复验。

## 环境收尾

- 已按服主选择：清理 `test_yard` 测试树与掉落物（`fill 10 111 10 10 121 10 air` 无残留、`kill @e[type=item]` 无掉落物）；停止测试 sidecar（`node src/server.js` 后台任务已结束）。
- 保留测试期插件配置（`budget.daily_autonomous_tokens=2000000`、`autonomy.enabled=true`、`idle_minutes=1`、`allowed_tasks=["woodcut.gather"]`），恢复测试前配置的备份为 `astrbot_plugin_mcagent_config.backup-20261226.json`。
