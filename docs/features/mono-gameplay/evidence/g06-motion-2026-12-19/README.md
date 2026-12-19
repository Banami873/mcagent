# G06 动作专项实机探针（2026-12-19 23:05）

环境：`testkit` 隔离测试服（127.0.0.1:25576）+ 单个 sidecar 会话（8765），单次冷启动。测试准备（tp/forceload/fill/setblock）不算被测动作；结束已停 sidecar 与测试服，水面/围墙用 `setblock ... air` 还原、`forceload remove` 清理。

## 结果（原始输出摘录）

```
SNEAK {"request_id":"probe-sneak","result":"arrived","target":{"x":-3.5,"y":111,"z":25.5,"range":1},"elapsed_ms":8591,"distance":0.3} sneak_seen= true sprint_seen= false after= false
SNEAK samples [{"t":3,...,"sneak":false,"sprint":false},{"t":126,..."sneak":true,"sprint":false},{"t":255,..."sneak":true,"sprint":false},{"t":391,..."sneak":true,"sprint":false}]
SWIM {"request_id":"probe-swim","result":"arrived","target":{"x":2.5,"y":111,"z":28.5,"range":1},"elapsed_ms":6100,"distance":0.74} water_seen= true minY= 111 maxY= 111.78 pos= [1.76,111.03,28.5]
```

- 潜行 5 格（x -8.5 → -3.5，实际停在 0.3 格内）：全程 `sneak=true`、`sprint=false`，到达后潜行释放；耗时 8.6s（明显慢于步行）。
- 游泳：从 x=-7.5 游向 x=2.5，穿过 x=-5..0、3 宽 1 格深水池，途中 `in_water=true`，高度波动 111–111.78，6.1s 到达（距目标 0.74 格）。
- 关闭：`sidecar stop ok`、`server stop ok`。

## 说明

- 本目录是能力探针记录，**不是正式验收**（G06 另含步行/跑步/跳台阶/转向/跟随/回家等项，最终由验收助手独立复核）。
- 潜行修复：潜行期间设置 `movements.allowSprinting=false` 并清 `sprint` 控制，结束后恢复。
- 游泳实现：上游 `mineflayer-pathfinder` 在 1 格深水面实测会走出水池乱跑，改由 sidecar 确定性闭环脚本 `POST /swim`（朝目标水平方向 + 水中按 jump，每 100ms 核对距离，不涉 LLM 微操）。
