# L1 路由快速冒烟（testkit 首跑，2026-12-19）

> 本目录是测试基建的实测产物，不是验收结论。被测代码为工作区未提交版本（根 `134ad06` 工作区 + 插件 `0856b62` 工作区）；本次只新增测试脚本/用例，未改 `src` 业务逻辑、未改验收文档、未提交插件仓库。

## 复跑

```bash
node testkit/cli.js smoke --out docs/features/mono-gameplay/evidence/l1-smoke-toolkit-2026-12-19
```

冒烟默认 **1 次/路由**；3 轮与硬等待只在正式验收开启：

```bash
node testkit/cli.js accept --full-wait   # 3 轮 + 10 分钟在线/60 秒不重连/30 秒超时
```

## 环境与隔离

- 隔离测试服：`E:/mcagent/tools/testserver`（26.3 Fabric，`127.0.0.1:25575`），控制台经 `127.0.0.1:25576` 回环 HTTP。
- sidecar：`E:/mcagent/mcagent-body`，`127.0.0.1:8765`，**一个会话跑完 24 条检查后停止**。
- 辅助角色 `TestFollower`（非 mono）仅为 `/follow` 成功路径提供在线目标，不发言、不发命令。
- 未连接正式服；未触碰 AstrBot（PID 45248）与真实 MC 客户端 java；同一时间只一个 `Mono_official`。
- 脱敏：证据只含本机回环地址、测试合成坐标/物品与错误码；不含真实 QQ、令牌、OpenID 或会话内容。
- 临时日志：`E:/tmp/mcagent-testkit/`（server.log、sidecar.log、smoke-run.log）。

## 结果（本次最终记录）

`results.jsonl` 24 行：**21 通过 / 3 失败 / 0 阻塞 / 0 未验证**；`summary.json` 含逐路由汇总。

| 路由 | 用例 | 结果 |
|---|---|---|
| GET /inventory | 空背包、有物品、405 方法白名单 | 3/3 通过 |
| POST /equip | hand 成功、404 缺物品、400 非法目标、400 空物品 | 4/4 通过 |
| POST /toss | 成功抛掷、400 数量、404 缺物品 | **成功抛掷失败**（500 `ERR_ASSERTION: Invalid itemType`），错误码 2/2 通过 |
| POST /eat | 进食、404 无食物 | **进食失败**（500 `Food is full`），404 通过 |
| POST /interact | 拉杆成功、400 非交互方块、400 缺坐标、404 未加载方块 | 4/4 通过 |
| POST /follow | 启动+忙 409+叫停、400 空玩家、404 玩家不存在 | 3/3 通过 |
| POST /flee | 无威胁、404 未知路径 | 2/2 通过；**有岩浆用例失败**（sidecar 崩溃，见下） |
| 跨路由 | 未连接 409、死亡 409、死亡状态记录 | 3/3 通过 |

### 3 项失败的性质（均为被测代码缺陷，本任务未修）

1. `POST /toss` 成功路径 → HTTP 500 `ERR_ASSERTION: Invalid itemType`（`session.toss` 把 `item.id` 传给 mineflayer 的 `bot.toss`）。此前工作区冒烟同样失败，非本次基建引入。
2. `POST /eat` 成功路径 → HTTP 500 `Food is full`（饱食度满时 `bot.consume` 抛错，未转为用户可读的 4xx）。用例已用控制台把饥饿降到 14，但当前 26.3 测试服的 `data merge entity ... {foodLevel:14}` 未生效，状态仍为 20；错误响应本身是被测代码问题。
3. `POST /flee` 有危险块 → sidecar 进程崩溃。栈：`prismarine-world/src/worldsync.js:102 pos.floored is not a function`，调用来自 `mcagent-body/src/session.js:212` 的危险监测把普通 `{x,y,z}` 传给 `bot.blockAt`（需要 `Vec3`）。该缺陷随运动状态偶发触发；测试基建已加固为“崩溃后剩余用例记阻塞”，并把需要真实 motion 的用例排到最后，避免一个缺陷掩盖其余路由的验证。

## 耗时对比

| 方式 | 行数/路由 | 总耗时 | 备注 |
|---|---:|---:|---|
| 旧方式（每轮冷启服 + 每轮 sidecar + 每项单独准备 + 子代理重读文档） | 33 行 | 约 35 分钟 | 见 handoff-2026-12-19-2141 |
| 本次 testkit 冒烟 | 24 行（7 路由 + 错误码/状态） | **30.8 秒** | 含测试服冷启 16.5s、runner 6.3s、起停 ~1.7s；单会话批量跑完 |

## 环境恢复

冒烟结束后 sidecar 已停、测试服已 `stop` 退出，8765/25575/25576/18765 均无监听；AstrBot 与真实 MC 客户端 java 未触碰。
