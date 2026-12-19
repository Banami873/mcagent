# testkit：mcagent 测试基建（快、可复用、只碰 tests/）

把 `E:/tmp/hy4-stageD`、`E:/tmp/gate0-*.js` 的临时经验固化为可重复脚本。只连本机回环，**不改 `src` 业务逻辑**，不碰正式服/AstrBot/真实 MC 客户端。临时日志与下载一律在 `E:/tmp/mcagent-testkit/`。

## 文件

| 路径 | 作用 |
|---|---|
| `config.js` | 统一路径/端口/玩家/模式配置（环境变量可覆盖） |
| `lib.js` | 回环 HTTP、控制台、等待、JSONL、脱敏状态快照 |
| `server-driver.js` | 隔离测试服启停 + 控制台 `25576`：`POST /cmd`、`GET /tail` |
| `sidecar.js` | sidecar `8765` 启停；**一个会话批量跑完全部检查** |
| `reset.js` | 快速重置：tp 回起点、clear、kill 掉落物、还原 setblock/fill、forceload 清理 |
| `cases/l1.js` | L1 路由用例（含 400/404/409/405、未连接、死亡 409、忙 409） |
| `runner.js` | 统一 runner：顺序执行、JSONL 字段固定、崩溃检测 |
| `lib/follower.js` | 辅助角色 `TestFollower`（非 mono），只为 `/follow` 成功路径提供在线目标 |
| `cli.js` | 命令入口 |
| `node/l1-contract.test.js` | sidecar HTTP 契约单测（替身 session，9 项） |
| `python/test_skills_additions.py` | 插件技能补充单测（follow 轮询注入 sleep/monotonic、flee、interact 白名单，6 项） |

## 用法

```bash
# 快速冒烟：1 次/路由，无硬等待；起一次服 + 一个 sidecar 会话，批跑完再停
node testkit/cli.js smoke

# 指定证据目录
node testkit/cli.js smoke --out docs/features/mono-gameplay/evidence/<新目录>

# 正式验收：3 轮 + 硬等待（10 分钟在线 / 60 秒不重连 / 30 秒超时）
node testkit/cli.js accept --full-wait

# 其它：只起服 / 只重置（重置后自动停服）
node testkit/cli.js server-start
node testkit/cli.js reset
```

参数：`--rounds N`（覆盖轮数）、`--full-wait`（显式开硬等待）、`--no-follower`（不启辅助角色，`/follow` 成功路径记未验证）、`--out DIR`。

## 分级

- **冒烟（默认）**：每条路由 1 次，验证上游能力真的生效；错误码分支各 1 次；不跑 10 分钟/60 秒/30 秒硬等待。
- **正式验收（`accept`）**：3 轮，且仅在 `--full-wait` 时把 `online_10m`、`quit_60s_no_reconnect`、`timeout_30s` 三条硬等待用例纳入。硬等待不会在冒烟中出现，避免把“快”的测试拖慢。

## JSONL 字段

`route / case / round / input / http_status / response / state_before / state_after / duration_ms / result / notes`

`result` 取值：`通过 / 失败 / 阻塞 / 未验证`。sidecar 崩溃后剩余用例自动记 `阻塞`，不伪造 transport error 为能力失败。

## 单测

```bash
# node：现有 46 项 + 契约 9 项
npm --prefix E:/mcagent/mcagent-body test
node --test testkit/node/l1-contract.test.js

# python：插件全量（白名单断言已补 follow/flee）+ 补充 6 项
(cd E:/mcagent/astrbot-plugin && .venv/Scripts/python.exe -m pytest -q -p no:cacheprovider --basetemp=E:/tmp/mcagent-pytest-<ts> tests)
(cd E:/mcagent/astrbot-plugin && .venv/Scripts/python.exe -m pytest -q -p no:cacheprovider --basetemp=E:/tmp/mcagent-pytest-<ts> <worktree>/testkit/python/test_skills_additions.py)
```

## 约定与已知限制

- 端口被占用时直接报错退出，**不会自动杀进程**（避免误杀 AstrBot/真实客户端）。
- 同一时间只允许一个 mono；测试服 `ops.json` 中 `Mono_official` 仍是 level 4 op，本基建不改它。
- 危险监测在运动中对 `bot.blockAt` 传普通对象会崩（`session.js:212`），属被测代码缺陷，未在本任务修改；见证据 README。
- 插件 `tests/test_player_client.py` 的白名单断言已补 `follow/flee`，但**插件仓库改动未提交**（提交会经 post-commit 同步到运行目录）。
