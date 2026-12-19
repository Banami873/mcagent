# G12 综合委托实机探针（2026-12-19 23:29）

环境：`testkit` 隔离测试服（127.0.0.1:25576）+ 单 sidecar 会话（8765），单次冷启动；由探针脚本直接以 `CharacterSkills.commission_to_place` 驱动（即插件技能层真实调用 sidecar HTTP）。准备（tp/forceload/fill/setblock）不算被测动作；结束后停 sidecar 与测试服，走廊墙/门已 `fill ... air` 还原，`forceload remove`。

走廊：封闭走廊（x -8..40，宽 3，墙 y111..113），x=16 处整面石墙只留 `(16,111,0)` 一扇关闭橡木门（facing=east, hinge=right），起点 (0.5,111,0.3)，登记地点「松林站」目标 (32,111,0.3, range=2, stay=10s, open_doors=[[16,111,0]])。测试准备 tp 后机器人不得挖、放、传送。

## 结果（原始输出摘录）

```
PY_OUT RESULT {"ok": true, "arrived": true, "duplicate": false, "notify_qq": true, "place": "松林站", "task_id": "g12-probe", "stayed_seconds": 10.4, "said": true, "qq_text": "我到松林站了，已经在这里等。", "message": "已到达松林站并停留 10 秒，已在游戏公屏说了一次"}
AGAIN {"ok": true, "arrived": false, "duplicate": true, "notify_qq": false, "message": "任务 g12-probe 已存在（状态 completed），不重复执行、不重复汇报"}
END_POS [30.5,111,0.5,false]
CHAT_LINES 1 ["[23:29:59] [Server thread/INFO]: [Not Secure] <Mono_official> 我到松林站了，在这里等。"]
DOOR_FINAL_OPEN true
```

- 执行顺序（插件技能内确定性脚本，动作与核对 0 次模型调用）：走到门前落点 → `POST /walk_through_door` 打开授权门并直线穿过门洞 → 再 `POST /move` 走到站点 2 格内 → 每 0.5s 核对位置原地停留满 10 秒 → 游戏内公屏说一次 → 返回 `notify_qq=true` 由工具向原 QQ 会话发一次。
- 结果：到达（终点 30.5 距站点 32 为 1.5 格，≤2）、停留 10.4 秒、公屏消息正好 1 条、门服务端状态 `open=true`、重复提交同任务号返回 duplicate 且不再移动/发言/报 QQ。
- 关闭：sidecar stop ok、server stop ok。

## 未完成 / 限制

- 本目录是 1 次能力探针，**不是正式验收**；G12 正式验收要求独立跑 5 次、含真实 QQ 会话落地与原会话只报 1 次（程序 `_notify_origin` 路径已接好并有技能层单测，真实 QQ 端到端待服主真实会话）。
- 技能层过门落点按「起点→目标」方向直线推算门前/门后各 1.9 格，适用于 G12 这类近似直线路线；复杂绕弯路线仍需验证或补路线点配置。
- 「绕可绕行的墙」在本探针里由封闭走廊强制必须过门；开放场地绕墙此前 Stage D/G01 已验。
