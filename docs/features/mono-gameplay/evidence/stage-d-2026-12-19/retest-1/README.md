# Stage D 复测 retest-1（G01 绕障/封闭终点、G08 卡住/死亡）

- 测试时间：2026-12-19 20:52–20:58（北京时间，UTC 12:52–12:58），隔离测试服 + 根仓库 `mcagent-body/` sidecar，无 MCC，未触碰运行中的 AstrBot（PID 45248）与真实 MC 客户端。
- 范围：**只重跑上轮失败的 4 类，每类 3 轮，共 12 轮**；未重跑 U06 基础项与 10 分钟在线。
- 版本标识：根仓库 `134ad06` + **工作区未提交改动** `mcagent-body/src/session.js`、`mcagent-body/src/server.js`、`mcagent-body/test/session.test.js`（代码负责人本次修复）；`astrbot-plugin` `0856b62`（工作区另有其他工作流的未提交改动 `main.py`/`context.py`/`tasks.py`/`skills.py`，**本测试未加载、未使用，插件 skills 改动未参与本轮**）；`fabric-mod` `905a47d`；`mcagent-body` 0.1.0；依赖 `@wp2508/mineflayer@4.42.10` + `mineflayer-pathfinder@2.4.5`。**本轮未改任何业务代码、验收文档，未提交 git、未推送。**
- 环境：隔离测试服 `127.0.0.1:25575`（MC 26.3 / Fabric Loader 0.20.1 / fabric-api 0.169.0+26.3 / mcagent 0.1.0，Java 25.0.2 Zulu，online-mode=false，max-players=8）、Node v22.23.4、sidecar 只监听 `127.0.0.1:8765`；测试平台 y=110、x -10..160、z -6..16。`server.properties` 仍为 `difficulty=easy`，测前控制台 `difficulty peaceful`、`time set day`、`forceload add -16 -16 176 32`（52 区块）为测试准备，未持久化。
- 模型调用：全程 0 次。
- 逐轮记录：`rounds.jsonl`（12 行，格式同 stage-d 上轮）；原始明细在 `raw/`（150–250ms 位置采样、死亡窗口 ~10ms `/status` 采样、服务端原始日志、`probe-pathupdate.json`、脚本副本 `raw/scripts/`）。`env.txt` 记录环境快照。

## 汇总表

| 验收号及分支 | 轮次 | 耗时（轮 1/2/3） | 关键实际 | 本轮结论 |
|---|---|---|---|---|
| G01·绕障（16 格 + 3 宽 2 高石墙） | 3 | 3286 / 3298 / 3315 ms（HTTP 往返；`elapsed_ms` 3207/3209/3224） | `result:"arrived"`，`distance:0.21`（≤ range 1）；终点 `(11.41,111,5.69)`；z 最大 7.55 绕南侧；采样最大步长 0.84/0.814/0.801 格（无传送）；墙 6/6 完好并还原空气 | **通过 3/3** |
| G01·封闭终点（3×3×3 石块外壳） | 3 | 20638 / 20916 / 20892 ms（`elapsed_ms` 20534/20804/20781） | `result:"stuck"`（**非预期 `no_path`**），`distance:2`、`replans:2`、`replans_attempted:2`；终点 `(18.5,111,5.5)` 外壳外西侧；**未挖方块（外壳 25/25 完好、内空 2/2）**；不再 `arrived`；~20.6s 停下 | **失败（偏差）3/3** |
| G08·无位移卡住（目标 `(20.5,125,5.5)`） | 3 | 20722 / 20875 / 20699 ms（`elapsed_ms` 20716/20619/20588） | `result:"stuck"`，`distance:14`、`replans:2`、`replans_attempted:2`；走到正下方 `(20.42,111,5.5)` 后无位移；~20.6s 返回并停止（`motion:null`）；≤30s | **通过 3/3** |
| G08·角色死亡 | 3（同一 sidecar 连续 3 轮） | 在途 `/move` 在 kill 后 802 / 814 / 810 ms 以 `died` 收口；死亡窗口 90–207 / 86–141 / 61–117 ms | `result:"died"`；`dead:true` 窗口内 `/status` 见 `death_count` 1/2/3、`last_death`、health 0；死亡期间 `/move` 均返回 **HTTP 409 `{"error":"dead"}`**（kill 后 90/86/61 ms 发出，2/3/2 ms 返回）；自动重生后 `dead:false`、`last_respawn` 记录位置 `(-53.5,82,9.5)` / `(-54.5,74,7.5)` / `(-55.5,77,1.5)`；重生后 tp 回平台 `/move` 3/3 `arrived`（`distance:0.31`/0，终点 `(0.5,111,5.5)`） | **通过 3/3** |

## 修改前后对比

| 分支 | 上轮（134ad06，未修复） | 本轮（134ad06 + 未提交改动） | 判定 |
|---|---|---|---|
| G01 绕障到达精度 | `arrived`，终点距目标中心 **1.20 格 > 1.0**（GoalNear 按整数方块判定即报到达） | 首次 `goal_reached` 后按真实距离核对并收紧半径：`arrived`，终点距请求坐标 **0.21 格**（`distance:0.21`），耗时 3.2–3.3s、墙完好 | 通过 |
| G01 封闭终点 | 挖掉 `(19,111,5)`、`(19,112,5)` 两块石头进入，`arrived`（外壳 25→23） | **不挖方块**（25/25 完好）、不再 `arrived`、~20.6s 停下并返回 `stuck`（含 `distance:2`、`replans:2`、`replans_attempted:2`）；但**未返回预期 `no_path`**，耗时也不是“远小于 60s”（原因见下） | 失败（偏差） |
| G08 无位移卡住 | 静止约 24s，30s 仅返回 `result:"timeout"`，无改路/次数/说明 | 5s 窗口位移检测：重设同一目标 2 次仍不通，~20.6s 返回 `result:"stuck"`（`replans:2`、`replans_attempted:2`、`distance:14`）并停止 | 通过 |
| G08 角色死亡 | `/status` 无死亡字段；sidecar 不感知死亡、无日志；在途任务无 `died` 收口；无 409 | `/status` 新增 `dead`/`death_count`/`last_death`/`last_respawn`；在途 `/move` 以 `result:"died"` 收口（kill 后 0.80–0.81s）；死亡窗口 `/move` 返回 409 `error:"dead"`；sidecar 日志 `died at …`/`respawned at …`；自动重生后 `dead:false`、`last_respawn` 记录位置，可再次 `/move` 并 `arrived` | 通过 |

## G01 封闭终点偏差说明（未改代码，留给代码负责人）

实测三轮回执一致：`{"result":"stuck","target":{"x":20.5,"y":111,"z":5.5,"range":1},"elapsed_ms":20534/20804/20781,"distance":2,"replans":2,"replans_attempted":2}`。

- 角色沿 x 轴走到外壳西侧 `(18.5,111,5.5)`（约 4.3s），此后静止；约 10s、15s 各重设一次同一目标，约 20.5s 返回 `stuck` 并停止。未挖任何方块。
- **`no_path` 分支在本环境未触发**：临时诊断客户端 `Mono_probe`（仅监听 pathfinder 事件，非业务代码，测后已退出）对同一 `Movements(canDig=false, allow1by1towers=false, scaffoldingBlocks=[], allowFreeMotion=false)` 与同一目标复现：`path_update.status` 只有 `partial`（40ms tick，171 次）→ `timeout`（1 次），**从未出现 `noPath`**（`raw/probe-pathupdate.json`）。原因是 A* 在 52 个 forceload 区块的可行走区域上 5s `thinkTimeout` 内未穷尽，返回 `status:"timeout"` 的部分路径（走到 18.5 后结束）；session 的 `onPathUpdate` 只处理 `status === 'noPath'`，因此落到卡住分支。
- 与上轮相比核心问题已改善：不挖方块、不谎报到达、60s 内停下且带回执；但与“快速返回 `no_path`”的预期不符：`result` 为 `stuck`、无不可达文本、耗时 20.5–20.8s。按 SPEC G01 字面“封闭目标 60 秒内停下说明不可达”，`stuck` + `distance` 是否算“说明不可达”需验收口径裁定；本记录按本轮修复预期（`no_path` 且快速）记为失败（偏差）。

## G08 无位移卡住细节

- 三轮回执：`result:"stuck"`，`elapsed_ms` 20716/20619/20588，`distance:14`，`replans:2`，`replans_attempted:2`，`motion_after:null`，终点 `(20.42,111,5.5)`。
- 未因 `canDig=false` 变成 `no_path`：诊断探测对 `(20.5,125,5.5)` 同样只得到 `partial`→`timeout`（无 `noPath`），所以走的是 5s 窗口重设分支，符合本轮对 `stuck` 的预期。
- 耗时细节：角色约 4.3s 走到目标正下方；第一个 5s 窗口（t=5s）因仍有位移被重置，故两次重设发生在约 t=10s、15s，t≈20.5s 收口。即“静止后首次改路”约在静止后 5.7s（非严格 ≤5s），但总耗时 20.6–20.7s ≤ 30s，重设 2 次且字段齐全。

## G08 角色死亡逐轮关键值

| 轮 | 在途位置/已移动 | `/move` 回执 | 死亡窗口 | 死亡期间重试 `/move` | `death_count` / `last_death` | `last_respawn` / 重生位置 | 重生后 `/move` |
|---|---|---|---|---|---|---|---|
| 1 | `(0.49,111,5.5)` / 4.99 格 | 200 `died`（`elapsed_ms:1081`，kill 后 802ms） | 90–207ms（10 个样本） | 200→**409** `{"error":"dead","detail":"dead"}`（kill 后 90ms 发出，2ms） | 0→1；`{ts:1797685023503, x:1.06, y:111, z:5.5}` | `(-53.5,82,9.5)`，health 20 | `arrived`，`elapsed_ms:6236`，`distance:0.31`，终点 `(0.5,111,5.5)` |
| 2 | `(0.21,111,5.5)` / 4.71 格 | 200 `died`（`elapsed_ms:1067`，kill 后 814ms） | 86–141ms（5 个样本） | **409** `{"error":"dead"}`（kill 后 86ms，3ms） | 1→2；`{ts:1797685033807, x:1.06, y:111, z:5.5}` | `(-54.5,74,7.5)`，health 20 | `arrived`，`elapsed_ms:6269`，`distance:0.31`，终点 `(0.5,111,5.5)` |
| 3 | `(0.49,111,5.5)` / 4.99 格 | 200 `died`（`elapsed_ms:1060`，kill 后 810ms） | 61–117ms（5 个样本） | **409** `{"error":"dead"}`（kill 后 61ms，2ms） | 2→3；`{ts:1797685044151, x:0.77, y:111, z:5.5}` | `(-55.5,77,1.5)`，health 20 | `arrived`，`elapsed_ms:6181`，`distance:0.31`，终点 `(0.5,111,5.5)` |

- 3 轮共用同一 sidecar（冷启动 1 次）以验证 `death_count` 累计 1→2→3；每轮测前 `tp Mono_official -4.5 111 5.5` 并确认 status health=20、dead=false、motion=null。远距离目标 `(65.5,111,5.5)` 在途约 1s 时控制台 `kill Mono_official`。
- 自动重生发生在世界出生点附近（平台外，每次位置不同）；`last_respawn` 记录的值与重生后 `/status.self` 位置一致（`dead:false`）。为做“重生后 `/move`”核对，按任务约定在确认 `last_respawn` 后 `tp` 回平台再发起 `/move`（测试准备，非被测动作）；3/3 `arrived`，距目标 ≤1。
- sidecar 日志 3 轮均出现 `[body] died at …` 与 `[body] respawned at …`（原始见 `raw/death-retest-detail.jsonl`）。
- 未覆盖/不在本轮范围：通知上游（插件→用户）、复活后“背包核对”（sidecar 无 `/inventory` 路由，沿用上轮现状）、`/status` 的 `last_respawn` 是否等价于客户端完整实体状态核对——仅记录 sidecar 实际字段。

## 环境初始与最终状态

- **初始**：25575/18765/25576/8765 无监听；AstrBot 6185 监听（PID 45248，未触碰）；真实 MC 客户端未触碰。`server.properties` 未改。
- **运行时准备**（仅测试驱动/控制台）：`forceload add -16 -16 176 32` → `Marked 52 chunks … [-1,-1] to [11,2]`；`difficulty peaceful`；`time set day`；每轮测前 `tp Mono_official -4.5 111 5.5`。
- **最终（20:58）**：`forceload remove -16 -16 176 32` → `Unmarked 52 chunks …`；控制台 `stop` → `[driver] server exited code=0`；netstat 确认 **25575/18765/25576/8765 均无监听**（仅 6185 AstrBot 仍在监听，PID 45248 未触碰）。墙 6/6 空气、封闭盒 27/27 空气均已逐块 `execute if block` 核对；角色离线（`list`：0 players）；诊断客户端 `Mono_probe` 已离开。世界其余部分（平台）未改。
- 未触碰：运行中的 AstrBot（6185/PID 45248）、真实 MC 客户端 `java.exe`。

## 复跑命令（脚本副本见 `raw/scripts/`）

```bash
# 1) 起隔离测试服（后台）：Java 25 在 E:/mcagent/tools/testserver 跑 fabric-server-launch.jar nogui
cd E:/tmp/hy4-stageD && node server-driver.js
# 2) 准备（控制台 127.0.0.1:25576/cmd）：forceload add -16 -16 176 32；difficulty peaceful；time set day
# 3) G01 绕障 / G01 封闭终点 / G08 卡住，各 3 轮（每轮冷启停 sidecar）
cd E:/tmp/hy4-stageD && node run-retest.js 3
# 4) G08 死亡 3 轮（同一 sidecar 连续 3 轮）
cd E:/tmp/hy4-stageD && node run-death-retest.js 3
# 5) 汇总 rounds.jsonl（直接写到 retest-1/）
cd E:/tmp/hy4-stageD && node build-retest-evidence.js
# 6) （可选诊断，仅监听 pathfinder 事件）node probe-pathupdate.js
# 7) 收尾（控制台）：forceload remove -16 -16 176 32；stop
```

复跑前提：8765 空闲、无残留 `Mono_official` 会话、测试平台仍在 y=110；脚本依赖 `E:/tmp/hy4-stageD/server.log` 与 25576 控制台驱动；诊断探针会临时以 `Mono_probe` 登录并自行退出。

## 遗留与未做

- 未提交 git；未改业务代码、测试、协议、验收文档；根仓库新增仅本证据目录 `docs/features/mono-gameplay/evidence/stage-d-2026-12-19/retest-1/`（上一轮 `stage-d-2026-12-19/` 原样保留）。
- 唯一偏差：G01 封闭终点返回 `stuck` 而非 `no_path`（20.5–20.8s），根因定位为 pathfinder 在本环境只发 `partial`→`timeout`、不发 `noPath`（见上）；是否调整 `no_path` 判定或寻路参数由代码负责人决定，本轮未改。
