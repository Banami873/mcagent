# 实机复测证据：世界事件、唤醒排队、连续对话窗口与统一接地快照（2026-12-27）

- **环境**：AstrBot 4.30.5（11:49:30 管理页重载插件，加载 `ac4818b` 后同步的插件代码）；隔离测试服 `127.0.0.1:25575`（控制台 HTTP `127.0.0.1:25576`，模组 WS `127.0.0.1:18765`）；sidecar 本次临时端口 `8766`（完整 35 项能力，角色 `Mono_official`）；测试玩家 `Tester`、`Tester2`、`Tester3`、`VisitorX`、`VisitorY`（临时脚本 `E:/tmp/mcagent-testkit/player-script.js`，不入库）。
- **被测代码**：插件仓 `ac4818b`（WP1 世界事件与唤醒排队 + WP3 统一接地快照），根仓 `b1a27ad`/`1bea046`（WP2 寻路预防性优化，已在前一轮实机验证）。
- **测试期配置（临时，测试后恢复）**：`autonomy.enabled=false`；`player_client.base_url="http://127.0.0.1:8766"`。测试前备份 `E:/tmp/mcagent-testkit/astrbot_plugin_mcagent_config.backup-20261227-before-realtest.json`。
- **审计日志**：`E:/Githubs/AstrBot/data/plugin_data/astrbot_plugin_mcagent/audit/audit-2026-12-27.jsonl`；测试服输出经 `127.0.0.1:25576/tail` 读取。

## 通过

| 场景 | 关键证据 |
| --- | --- |
| 未点名公屏发言丢弃并记为最近动态 | 11:49:53 Tester 说「我没叫你，只是路过」→ 审计 `mc_chat.dropped {reason: not_mentioned, player: Tester, in_window: false}` |
| 连续对话窗口 open / renew / close(leave) | 11:49:54 点名 → `mc_chat.window {action: open, remaining: 90.0}`、`mc_chat.enter_llm {followup: false, in_window: false}`；25 秒后「今天天气不错」→ `window {action: renew, remaining: 90.0}`、`enter_llm {followup: true, in_window: true}`；Tester 退出 → `window {action: close, reason: leave, remaining: 64.8}` |
| 窗口切换 close(switch) | 11:54:26 Tester2 点名时 `window {action: close, reason: switch, player: Tester}` 紧跟 `window {action: open, player: Tester2}` |
| 角色自己死亡唤醒（空闲） | 11:51:15 控制台 `kill Mono_official` → 审计 `mc_chat.death_wake {source: death, published: true, queued: false, merged: false}`；sidecar 日志 `died at 121.31,71,-178.53` / `respawned at -46.5,78,10.5`；模型 11:51:29–11:51:31 在公屏以角色身份说「死了一次 / 在 -178 那边 / 回来的时候已经在 (-46, 78, 10) 了 / 那边有点不太平」 |
| 忙时排队与合并（死亡事件） | 11:53:21 起 Tester 对话进行中，连续两次 `kill Mono_official` → 两条 `mc_chat.death_wake {published: false, queued: true, merged: false, reason: busy}`；回合结束后两条 `mc_chat.death_wake {published: true, merged: true}`；模型公屏说「跳了 / 死了两回 / 现在又回复活点了 / 在 -50, 74, 5 / 树上真不结实」 |
| 任务事件唤醒忙时排队与合并 | 11:54:13 Tester 让模型提交 `woodcut.gather`（sidecar `/tasks/status` 出现 `char-task-7e0d015c`）；11:54:26 Tester2 发起对话占住会话；任务先 failed 后 completed → 两条 `mc_chat.event_wake {source: task, queued: true, merged: false, reason: busy}`，回合结束后两条 `mc_chat.event_wake {published: true, merged: true}`；模型公屏说「砍得一块原木 / 先前卡在树叶上下不来 / 挪了个位置才砍成」，与合并事件内容一致 |
| 统一接地快照注入（自身/随身/周围） | 11:52:21 Tester 问「你周围有什么，手里拿着什么」→ 模型公屏答「周围全是丛林树和藤蔓 / 脚下踩着树叶 / 背包空了 / 手里也没东西 / 死了之后全掉了」；11:51:53 问「现在在哪」→ 答「现在在 -46, 78, 10 / 复活点这边」 |
| 最近动态进入快照 | 11:59:34 请模型「把收到的最近动态照原样说」→ 模型逐条念出带时间戳的行「11:56 玩家 Tester3 进入了服务器 / 11:56 玩家 Tester3 离开了服务器 / 11:58 玩家 Tester 离开了服务器 / 11:58 玩家 VisitorX 进入了服务器 …」；这些行只存在于快照【最近动态】段，证明注入生效（模型个别名字/时间有口误） |
| 寻路预防性优化（前一轮，同一测试服） | 正常 `go_to` 5.5 格 928ms 到达；树冠区域 `go_to` 124/138 成功；连续 3 次服务端拉回触发 sidecar `move aborted: server pullback x3 within 2500ms`、`go_to` 返回 `failed/no_path` 且 `extra.outcome="stuck"`；路径上放一行仙人掌后 `go_to` 仍成功到达且 health=20 |

## 未验证

- 角色死亡唤醒 / 任务事件唤醒在不可用时的回退固定文案（需要让链路或角色处于离线/自保暂停状态，未在本轮制造）。
- 链路重连或事件序号跳号后的断线缺口提示（`GAP_HINT_TEXT`）：需要断开模组 WS 再重连，未重启测试服。
- 自主回合携带统一快照：按测试期安排关闭了自主活动（`autonomy.enabled=false`），未观察。
- QQ 会话回合的统一快照注入与 QQ 回复路径：本轮只测 MC 公屏。
- 公屏最近动态对模型回答的实际影响不稳定：两次直接询问新玩家是否来过（Tester3、VisitorX、VisitorY）时模型口头否认或漏说，但随后要求复述快照时又能念出这些行，属模型采纳问题而非注入链路问题。

## 备注

- 测试期间 `woodcut.gather` 任务先 failed 后 completed，模型依据合并事件如实解释，未出现重复通知刷屏。
- 任务结束后测试服仍有少量残留掉落物与角色位置变化，未清理测试树（本轮未放置测试方块；仙人掌已在上一轮清理）。
- 测试后已恢复插件配置备份、停止本次临时 sidecar（8766）与隔离测试服，并停止相关测试脚本。
