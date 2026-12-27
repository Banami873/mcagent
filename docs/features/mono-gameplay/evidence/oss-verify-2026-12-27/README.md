# 实机验证证据：环境扫描、身体韧性、进程监督、专注模式、唤醒落库与工具隐藏（2026-12-27）

- **环境**：隔离测试服 `127.0.0.1:25575`（控制台 HTTP `127.0.0.1:25576`，模组 WS `127.0.0.1:18765`）；sidecar `127.0.0.1:8765`（重启后加载根仓 `88b034e`，完整 35 项能力，角色 `Mono_official`）；AstrBot 4.30.5（14:15:02 同步插件仓 `b4a0c56` 后热重载，此后按测试需要再重载数次）；临时角色 `Mono_probe_sup`（监督演练，端口 8799）；测试玩家 `Tester`（`E:/tmp/mcagent-testkit/player-script.js`，不入库）。
- **被测代码**：插件仓 `b4a0c56`（Cogito 语义的专注模式、唤醒落库重试、工具隐藏、目标追加说明）；根仓 `88b034e`（Embark 语义的身体韧性、周期性环境扫描），文档提交 `f8a2d79`。
- **测试期配置**：测试开始前备份 `E:/tmp/mcagent-testkit/astrbot_plugin_mcagent_config.backup-20261227-before-oss-verify.json`。专注验证期间临时开 `autonomy.enabled=true`、`allowed_tasks` 加 `move.to`；结束后已恢复备份（`autonomy.enabled=false`、`allowed_tasks=["woodcut.gather"]`）并重载，测试产生的 `data/focus.json` 已备份后删除。
- **审计日志**：`E:/Githubs/AstrBot/data/plugin_data/astrbot_plugin_mcagent/audit/audit-2026-12-27.jsonl`；sidecar 验收见 `results.jsonl`、`supervisor.log`、`focus-test-final.json`（均在证据目录）。

## 通过

| 场景 | 关键证据 |
| --- | --- |
| 环境扫描基线 | `/status` 含 `environment.enabled=true`、`interval_ms=3000`、`radius=6`、`scanned_at` 约每 3 秒刷新；基线 `hazardSummary=clear`、四面 `walkable`、`standingOn=smooth_stone`、`locomotionRisk=0`；`liveness=LIVE_VALID`、`damage.damage_state=safe`、恢复类 `TASK/STUCK/DESYNC/MOVEMENT/...` 初始化 |
| 水方块识别与清除恢复 | 在 (-44,150,5) 放水 → 扫描 `hazardSummary="water 4m N"`、hazards 为 liquid severity 1（dx=0,dz=-4..-6）、`waterNearby`；清除后回到 `clear`，角色未被冲走（health 20） |
| 封闭空间识别与解除 | 角色四周放 2 格高黑曜石墙 → 四面 `blocked`、`isEnclosed=true`、`locomotionRisk=2`、`stuckClass=collision_deadlock`、`escapeVector {N, score 7}`；清墙后恢复 `walkable`、risk 0 |
| 悬崖识别 | 把角色 tp 到平台最西缘 (-51.5,150,9.5) → `cliffNearby=true`、`cliffDirection=west`、`traversability.W=fall_risk`、`locomotionRisk=2`；回原位后恢复 |
| 环境危险与自保联动 | 在角色旁 1 格 (-44,150,8) 放火 → 扫描 `hazardSummary="fire 1m N"`、hazards fatal severity 3、`locomotionRisk=8`、`stuckClass=terrain_deadlock`、`lavaNearby=true`（fire 属 FATAL 组）；约 1.2 秒内 `last_self_defense {level:safety, priority:1000, reason:environment_hazard, target:{via:move, x:-44, y:150, z:...}}`，角色从 (-43.69,9.35) 撤离到 (-43.5,15.5)，health 仍 20；清火后恢复 `clear`，自保租约释放 |
| 伤害管线记录 | `/damage Mono_official 2 minecraft:generic` → `attack_count=1`、`last_attack {attacker:null, health:20}`、`recent_attacks` 1 条、`damage_state=reacting`，随后回 `safe` |
| 生命完整性看门狗 + 恢复仲裁 + 原始控制脱困 | `/attribute Mono_official minecraft:max_health base set 8` 使生命 20→8（无伤害事件）→ 日志 `silent_damage_detected`、恢复类 `CRITICAL_HP {failures:1, level:1}`（onBlindSurvival）→ 日志 `escape_attempt method=sequence_start/jump/strafe_left/strafe_right/reverse/perturb label=blind_survival`、`escape_oriented direction=N label=north score=0`、`escape_success method=sequence_complete`；同时自保以 `low_health`（priority 900）接管并 move 到 (-37.5,150,5.5)；恢复 max_health 20 并回血后 health 20、租约释放 |
| 踢出后自动重连与存活状态 | 控制台 `kick Mono_official` → `/status` 立刻 `state=disconnected`、`watchdog.state=offline`、`last_exit_reason="error:write ECONNABORTED"`、`reconnect_attempt=1`；约 0.3 秒后重新 spawn，`state=connected`、`watchdog.state=alive`、`liveness=LIVE_VALID` |
| 进程监督退避重启 | `BODY_PORT=8799 MC_USERNAME=Mono_probe_sup node src/supervisor.js` 启动；杀掉 child（pid 42352）后日志 `child exited reason=unknown_dirty code=4294967295 signal=none ran=21031ms; restart #1 in 30000ms`；30 秒后重新监听 8799 并 `spawn as Mono_probe_sup`，`/status` connected；演练后已停 |
| 专注模式创建与状态落盘 | 14:23:14 `Tester` 公屏请模型 `focus_set` → 14:23:25 审计 `focus.created {goal:"在脚下这个平台上走一圈看看周围", max_turns:5, max_minutes:10}`；`focus.json` 含 `objective/paused/fails/note/nudged/run_turns/run_since` 新字段；模型公屏确认「五轮十分钟」 |
| 专注自主回合与 `NOTE`/`TASK` 解析 | 14:24:39 自主回合 `trigger=idle, ran=true` 带专注上下文：模型输出 `NOTE ...` + `TASK move.to {...}` → 审计 `focus.note {turn:1}`；TASK 走自主提交被白名单拦下 `autonomy.action abandon "任务 move.to 不在自主白名单"`，计入 `focus.failure {count:1}`；第二轮 14:25:33 同样的失败 |
| 连续失败达上限自动暂停并唤醒 | 14:25:33 第 2 次失败（`focus_failure_limit=2`）→ `focus.paused {reason:"连续失败 2 次", trigger:"failure_limit"}`、`focus.reminder` 文本在公屏显示、`focus.wake {queued:true}` → `mc_chat.event_wake {source:"focus", published:true, merged:true}` → 模型公屏解释「专注停了 / 连续失败两回 / ... 想继续的话把专注恢复一下」 |
| 专注恢复 | 14:30:05 `Tester` 请模型恢复 → 审计 `focus.resumed`，`focus.json` 中 `turns/run_turns/fails` 重置 0、`status=active`；模型公屏「恢复好了 / 失败次数也重新算了」 |
| 专注自主结束 | 14:32:32 模型在自主专注回合主动结束目标 → 审计 `focus.stopped` 与 `focus.ended`（带模型给出的原因）→ `focus.json status=stopped`；对应只读工具裁剪后的自主结束路径可用 |
| 唤醒落库、过期丢弃、重载续投 | 14:26:49 重载前向 `wake` 表插入 3 条记录：过期一条（created_at-90000）→ 14:26:55 `mc_chat.wake_dropped {reason:"undeliverable_for_a_day", attempts:1}` 并删除；到期一条 → 14:26:55 `mc_chat.event_wake {published:true, merged:true}`，14:27:03 模型公屏「收到 / 这是落库唤醒测试 / 莫诺在线」并删除；未到期一条重载后保留在表中，把 `retry_at` 改为到期后 14:27:30 被维护循环投递（`event_wake published=true`）并删除；最终 `wake` 表为空 |

## 未验证 / 仅部分验证

- **位置守护 NaN 注入**：真实 mineflayer 会话无法制造 `bot.entity.position` 为 NaN；仅单测覆盖。启动瞬间扫描曾报 `cliffNearby=true`（出生位置未稳定），未出现误重连。
- **致命失同步轮询（fatal_desync）与心跳超时重连**：需要持续失同步或冻结测试服 45 秒以上；本轮未冻结测试服（此时服主在线），仅单测覆盖。
- **目标追加 `replan`**：未驱动到模型对带步骤目标的 `mc_task(append)`；仅单测覆盖。
- **专注轮数/时长上限暂停**：本轮以失败上限暂停验证；`focus_max_turns`/`focus_max_minutes` 触发的 `focus.limit_paused` 未实机。
- **空转一轮唤醒、两轮暂停**：未实机（模型每轮都有 `TASK` 决定）。
- **`mc_tell_user` 主动发言**：未观察到模型在自主专注回合调用该工具；该回合公共发言由插件按决定行发出。
- **工具按状态隐藏**：代码层确认 `ToolSet` 每请求新建（`get_full_tool_set()` 返回新实例，`remove_tool` 不污染全局）；在线普通回合行为正常；模型拒绝列举工具名（人设），未直接看到工具清单；自主专注回合模型抱怨「观察接口不可用」间接说明该回合只保留了 `mc_tell_user`/`mc_focus_end`；离线/角色离线/非管理员路径未逐项观测。

## 现象与发现（如实记录）

- **专注回合的 `TASK` 受 `autonomy.allowed_tasks` 白名单约束**：模型在专注回合提交的 `move.to`、`terrain.flatten` 均因白名单只有 `woodcut.gather` 被拒绝并计入失败，两次即自动暂停。这是白名单的既定生效结果，但会让窄白名单下的专注目标寸步难行；是否应对专注目标放宽属设计确认项。
- **非自主回合未解析 `[SILENT]` 占位**：14:28:02 一次唤醒回合中模型输出 `[SILENT]`，被原样发到公屏（自主回合才会解析 `SILENT`）。属于模型输出占位时的可读性问题。
- **模型在专注回合称观察接口不可用**：与工具裁剪一致（自主专注回合只保留 `mc_tell_user`/`mc_focus_end`，其余动作走文本决定行），模型对这条约束的理解不稳定，可能损耗失败次数。

## 收尾

- 实机后收尾（2026-12-27，代码已改、未实机复测）：普通回合 `[SILENT]` 占位改为丢弃并审计 `mc_chat.silent_dropped`；自主专注回合保留只读观察工具 `mc_status`/`mc_observe`；专注块列出 `autonomy.allowed_tasks` 白名单并说明可用工具。见 dev-log 同节。

已恢复插件配置备份并重载，删除测试产生的 `focus.json`（快照见证据目录 `focus-test-final.json`），角色 tp 回 `(-43.69,150,9.35)`，health 20，环境扫描 `clear`，`LIVE_VALID`；临时角色与测试玩家已离线，监督演练进程已停；测试放置的水、火、黑曜石墙均已清除；sidecar（8765）保留运行（供角色在线）。
