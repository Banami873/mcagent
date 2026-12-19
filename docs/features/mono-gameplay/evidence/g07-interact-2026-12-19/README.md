# G07 交互与格挡实机探针（2026-12-19 23:08）

环境：`testkit` 隔离测试服（127.0.0.1:25576）+ 单 sidecar 会话（8765），单次冷启动。准备（tp/forceload/fill/setblock/item replace/clear）不算被测动作；结束已停 sidecar 与测试服，并 `setblock ... air` 还原方块、`forceload remove`、`clear` 清物品。

## 结果（原始输出摘录）

```
BEFORE door_closed= true button_off= true lever_off= true unauth_off= true
DOOR {"interacted":{"name":"oak_door","x":-2,"y":111,"z":40}} open= true
BUTTON {"interacted":{"name":"stone_button","x":2,"y":111,"z":40}} pulse_on= true reset= true
LEVER {"interacted":{"name":"lever","x":4,"y":111,"z":40}} toggled_once= true unauth_untouched= true
EQUIP {"equipped":{"name":"shield","destination":"hand"},...} held= shield
SHIELD {"shield":"shield","offhand":false,"blocking":true,"hold_ms":1401,"observed_ms":1300,"released":true} blocking_samples= 8 / 14 last_blocking_t= 1252 released_at= 1410 after_status_blocking= false
```

- **木门**：交互前 `oak_door[half=lower,open=false]`，`POST /interact` 后服务端方块状态 `open=true`（控制台 `execute if block` 核对）。
- **石按钮**：交互后 120ms 内 `powered=true`（一次脉冲），1.6s 后复位 `powered=false`。
- **拉杆**：授权坐标 `(4,111,40)` 交互后 `powered=true`（切换一次）。
- **未授权拉杆**：相邻的 `(6,111,40)` 交互前后保持 `powered=false`（sidecar 只操作指定坐标；插件技能层另有 `interact_targets` 白名单拒绝非白名单坐标，见单测）。
- **举盾**：`equip` 把盾牌放到主手，`POST /shield {hold_ms:1400}` 期间 `status.self.blocking` 连续为 true 至约 1.25s，`observed_ms=1300`，结束后 `blocking=false`（格挡持续 ≥1 秒）。
- 关闭：sidecar stop ok、server stop ok。

## 说明

- 本记录是能力探针，**不是正式验收**；G07 正式验收由验收助手在真实/约定练习区独立复核。
- 运行配置 `player_client.interact_targets` 需填正式练习区的门/按钮/拉杆坐标后重载 AstrBot 才在正式会话生效（当前 AstrBot 运行配置未改、未重载）。
