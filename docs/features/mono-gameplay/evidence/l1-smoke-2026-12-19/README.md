# L1 路由快速冒烟（2026-12-19 22:34，testkit）

> 本目录是能力冒烟证据，不是正式验收结论。被测代码：根仓库 `d3f0581`（mcagent-body 工作区随后无改动）+ 插件工作区（Stage E1/E2，未提交）。只连隔离测试服，未触碰正式服、运行中 AstrBot（PID 45248）与真实 MC 客户端。

## 结论

`results.jsonl` **27 行：27 通过 / 0 失败 / 0 阻塞 / 0 未验证**；`summary.json` 为汇总。单次测试服 + 单 sidecar 会话内顺序跑完。

| 路由 | 用例 | 结果 |
|---|---|---|
| GET /inventory | 空背包、有物品、405 | 3/3 |
| POST /equip | hand 成功、404 缺物品、400 非法目标、400 空物品 | 4/4 |
| POST /toss | 成功丢弃、400 数量、404 缺物品 | 3/3 |
| POST /eat | 满腹 400 food_full、404 无食物 | 2/2 |
| POST /interact | 拉杆成功、400 非交互、400 缺坐标、404 方块缺失 | 4/4 |
| POST /sort | 40+30→64+6 合并、单满叠无操作、405 | 3/3 |
| POST /follow | 启动+忙 409+叫停、400 空名、404 不存在 | 3/3 |
| POST /flee | 无威胁、404 未知路径、岩浆逃离 | 3/3 |
| 跨路由 | `/move` 死窗 409、`/status` 死亡记录 | 2/2 |

## 复跑

```bash
cd E:/mcagent
node testkit/cli.js smoke --out docs/features/mono-gameplay/evidence/l1-smoke-2026-12-19
```

## 本次对 testkit 的修正

- `testkit/server-driver.js`：启动前同步清空 `server.log`，避免读到上一轮 `Done (` 误判就绪（否则 sidecar 早于测试服启动而连不上）。
- `testkit/runner.js`：`prepare` 逐条命令间隔 120ms，再等 `prepareDelayMs`（默认 600ms）。
- `testkit/cases/l1.js`：新增 `/sort` 3 条用例；`dead_409` 在死亡窗口错过时重试 kill+立即 `/move`（最多 3 次）；`flee_with_threat` 在测试服 tick 积压导致 `setblock` 滞后时对无威胁的 `/flee` 重试（无威胁时只读无操作），最多 8 次。

## 说明与未验证

- `/eat` 成功进食路径仍只有 node 单测（26.3 控制台无法可靠降低饥饿）；`/sort` 点击序列已实机 40+30→64+6 通过一次冒烟，未做 G04 的 10 轮正式验收。
- 以上为 1 次/路由冒烟，正式验收（3 轮、10 轮、5 轮、硬等待）未跑，需验收助手独立复核。
- 结束状态：sidecar 已停、测试服已 `stop` 退出，8765/25575/25576 无监听；AstrBot 未重载。
