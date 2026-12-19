# Stage D 复测 retest-2（仅 G01 封闭终点，3 轮）

- 测试时间：2026-12-19 21:03:05–21:04:33（北京时间，UTC 13:03:05–13:04:33）；隔离测试服主测运行 21:02:13–21:05:35，收尾复核 21:06:08–21:06:50。
- 范围：**只重跑 G01 封闭终点 3 轮**；未重跑 G01 绕障、G08、U06、10 分钟在线等其他项。
- 版本标识：根仓库 `134ad06` + **工作区未提交改动** `mcagent-body/src/session.js`、`mcagent-body/src/server.js`（代码负责人本次修复，未提交；同一工作区另有未提交 `mcagent-body/test/session.test.js`、`docs/features/mono-gameplay/dev-log.md`，本轮未修改）。`astrbot-plugin` `0856b62`（插件 skills 改动未参与本轮）；`fabric-mod` `905a47d`；`mcagent-body` 0.1.0；依赖 `@wp2508/mineflayer@4.42.10` + `mineflayer-pathfinder@2.4.5`。**本轮未改任何业务代码、测试、验收文档，未提交 git、未推送。**
- 环境：隔离测试服 `127.0.0.1:25575`（MC 26.3 / Fabric Loader 0.20.1 / fabric-api 0.169.0+26.3 / mcagent 0.1.0，Java 25.0.2 Zulu，online-mode=false，max-players=8）、Node v22.23.4、sidecar 仅监听 `127.0.0.1:8765`；测试平台 y=110、x -10..160、z -6..16。`server.properties` 未修改（仍 `difficulty=easy`、`pause-when-empty-seconds=60`）；测前控制台 `difficulty peaceful`、`time set day`、`forceload add -16 -16 176 32` 为测试准备，每轮后清除并在下一轮重新加入。
- AstrBot（PID 45248，6185）与真实 MC 客户端未触碰；与 retest-1 一样，AstrBot 的插件按既有配置自动连上测试服 18765 WS，本轮未使用插件能力。
- 模型调用：全程 0 次。
- 逐轮记录：`rounds.jsonl`（3 行，每轮 1 行）；逐轮明细 `raw/retest2-detail.jsonl`（含 150ms `/status` 位置采样、sidecar 日志、回执与逐块核对）；环境快照 `env.txt`；原始服务端日志与脚本副本在 `raw/`。

## 汇总表

| 轮次 | `result` | `reason` | `distance` | `elapsed_ms` | HTTP 往返 | 终点 | 测后外壳 / 内空 | 清理 27/27 | 每轮 forceload / 8765 | 判定 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `no_path` | `path_timeout` | 2 | 20502 | 20590 ms | `(18.5,111,5.5)` | 25/25 · 2/2 | 27/27 空气 | Unmarked 52 / 已释放 | **通过** |
| 2 | `no_path` | `path_timeout` | 2 | 25233 | 25289 ms | `(18.5,111,5.5)` | 25/25 · 2/2 | 27/27 空气 | Unmarked 52 / 已释放 | **通过** |
| 3 | `no_path` | `path_timeout` | 2 | 20359 | 20390 ms | `(18.5,111,5.5)` | 25/25 · 2/2 | 27/27 空气 | Unmarked 52 / 已释放 | **通过** |

三轮回执原文：

```json
{"request_id":"rt2-closed-r1","result":"no_path","target":{"x":20.5,"y":111,"z":5.5,"range":1},"elapsed_ms":20502,"distance":2,"reason":"path_timeout"}
{"request_id":"rt2-closed-r2","result":"no_path","target":{"x":20.5,"y":111,"z":5.5,"range":1},"elapsed_ms":25233,"distance":2,"reason":"path_timeout"}
{"request_id":"rt2-closed-r3","result":"no_path","target":{"x":20.5,"y":111,"z":5.5,"range":1},"elapsed_ms":20359,"distance":2,"reason":"path_timeout"}
```

## 逐轮要点

- **每轮独立**：冷启 sidecar（登录等待 2606 / 1871 / 1637 ms，sidecar 日志均有 `listening on ...8765` 与 `spawn as Mono_official`）→ 控制台 `tp Mono_official -4.5 111 5.5`，确认起点 `(-4.5,111,5.5)`、`health=20`、`state=connected`、`motion=null` → `/fill` 重建 3×3×3 石盒并内部 2 格空气 → 核对测前外壳 25/25 石头、内空 2/2 空气。
- **请求**：`POST /move {"x":20.5,"y":111,"z":5.5,"range":1,"timeout_ms":30000,"request_id":"rt2-closed-rN"}`；返回均为 HTTP 200，`result:"no_path"`、`reason:"path_timeout"`、`distance:2`。
- **过程**：三轮回执前，角色均在约 4.25–4.31s 走到外壳西侧 `(18.5,111,5.5)` 后静止；采样数 124 / 157 / 124（150ms 间隔），末段 `motion` 仍为该请求号，约 20.4–25.2s 返回 `no_path` 后 `motion_after:null`、`health=20`、`state=connected`。
- **未挖方块**：测后逐块 `execute if block` 核对外壳 25/25 石头、内空 2/2 空气；随后 `fill ... air` 还原并核对 27/27 空气（未用 `arrived` 结束）。
- **每轮清理**：控制台 `forceload remove -16 -16 176 32` 均返回 `Unmarked 52 chunks`；停止 sidecar 后 `netstat` 确认 8765 无监听，下一轮可冷启成功。

## 与 retest-1 对比

| 项目 | retest-1（同批修复前） | retest-2（本轮修复后） | 说明 |
|---|---|---|---|
| `result` | `stuck` 3/3 | **`no_path` 3/3** | 符合本轮预期 |
| `reason` | 无 | **`path_timeout` 3/3** | 来自新增的 timeout 且空路径分支，不是卡住检测（卡住分支返回 `stuck`） |
| `distance` | 2 | 2 | 一致 |
| `elapsed_ms` | 20534 / 20804 / 20781 | 20502 / 25233 / 20359 | 均在 `timeout_ms=30000` 与 G01 60s 内；但耗时**未比 retest-1 缩短**，轮 2 比 retest-1 同轮慢约 4.4s |
| 外壳 / 内空 | 25/25 / 2/2 | 25/25 / 2/2 | 均未挖方块 |
| 终点 | `(18.5,111,5.5)` | `(18.5,111,5.5)` | 一致 |

**结论**：按“期望 `result:"no_path"`”判定，3/3 通过；修复分支已生效（`reason:"path_timeout"`）。需留意的实测事实：三次 `no_path` 收口耗时仍在 20.4–25.2s 量级，未体现为“立即”或“早于原卡住检测”；如验收还要求明显早于卡住检测/远小于 30s，应另行按实测耗时裁定。本轮未改代码。

## 每轮执行顺序（脚本 `run-retest2.js`）

1. 控制台 `forceload add -16 -16 176 32`、`difficulty peaceful`、`time set day`，等日志出现 `Marked 52 chunks`。
2. 冷启 `node src/server.js`（cwd `E:/mcagent/mcagent-body`），等 `/status` 为 `connected` 且有 `self`。
3. 控制台 `tp Mono_official -4.5 111 5.5`，等坐标回到起点且 `health=20`。
4. `/fill 19 111 4 21 113 6 minecraft:stone`、`/fill 20 111 5 20 112 5 minecraft:air`；逐块核对 25 块外壳石头 + 2 格内部空气。
5. `POST /move`（目标 `(20.5,111,5.5)`，`range=1`，`timeout_ms=30000`），同时每 150ms 轮询 `/status` 采样至返回。
6. 测后核对 25/25 外壳 + 2/2 内空；`/fill 19 111 4 21 113 6 minecraft:air` 并核对 27/27 空气。
7. 控制台 `forceload remove -16 -16 176 32`，等日志出现 `Unmarked 52 chunks`。
8. 停 sidecar，`netstat` 确认 8765 无 LISTENING。

## 环境初始 / 最终状态与收尾说明

- **初始**：25575 / 18765 / 25576 / 8765 无 LISTENING；仅 AstrBot 6185（PID 45248）LISTENING，未触碰。`server.properties` 未修改。
- **最终（21:07）**：测试服 `stop` → `[driver] server exited code=0 signal=null`；`netstat -ano` 确认 **25575 / 18765 / 25576 / 8765 均无 LISTENING**，仅 6185（PID 45248）仍在监听（未触碰）。`forceload` 已清除；in-game `list` 为 0 players online；封闭盒 27/27 空气。
- **收尾过程中的一次空服暂停**：第 3 轮停 sidecar 后等待超过 60s，测试服在 21:05:32 自动暂停（`Server empty for 60 seconds, pausing`），导致随后第一次收尾脚本的逐块 `execute if block` 检查未执行（`raw/retest2-cleanup.json` 中 `matched:0` 是暂停所致，不是世界状态）；`list`/`stop` 仍生效。为拿到可靠的最终世界状态，重新启动测试服，先 `forceload add -16 -16 176 32` 加载区块，逐块核对 27/27 空气全部命中（`raw/retest2-finalcheck.json`，标签 `RT2_FINAL_BOX`），再 `forceload remove`、`list`（0 人）、`stop`。**最终场地以该复核为准：27/27 空气。**
- **共同前提**：第 3 轮结束（21:04:31）后已有测后核对与清理记录 27/27 空气，此后未再改动世界，复核结果与之相符。

## 复跑命令（脚本副本见 `raw/scripts/`）

```bash
# 1) 起隔离测试服（后台，Java 25 在 E:/mcagent/tools/testserver 跑 fabric-server-launch.jar nogui）
cd E:/tmp/hy4-stageD && node server-driver.js > driver-retest2.out.log 2>&1
# 2) 仅 G01 封闭终点 3 轮（脚本内完成每轮准备、冷启停 sidecar、清 forceload）
cd E:/tmp/hy4-stageD && node run-retest2.js 3 > run-retest2.log 2>&1
# 3) 生成证据到 retest-2/rounds.jsonl
cd E:/tmp/hy4-stageD && node build-retest2-evidence.js
# 4) 收尾（需在空服 60s 暂停前；超出则先重启测试服并复核方块）
cd E:/tmp/hy4-stageD && node cleanup-retest2.js
```

复跑前提：8765 空闲、无残留 `Mono_official` 会话、测试平台仍在 y=110、控制台驱动 25576 可用；脚本依赖 `E:/tmp/hy4-stageD/server.log` 与 25576 控制台。

## 遗留与未做

- 未提交 git；未改业务代码、测试、协议、验收文档；根仓库新增仅证据目录 `docs/features/mono-gameplay/evidence/stage-d-2026-12-19/retest-2/`（上轮 `stage-d-2026-12-19/` 与 `retest-1/` 原样保留）。
- 唯一需关注点：`no_path` 收口耗时 20.4–25.2s，未比 retest-1 的 `stuck` 分支更快；`reason:"path_timeout"` 证明走了新分支，但“快速返回”是否满足验收口径由验收方裁定。
- 其他项（G01 绕障、G08、U06、10 分钟在线）不在本轮范围，未重跑。
