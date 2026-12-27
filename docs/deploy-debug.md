# 本机部署与调试手册（mcagent / mono）

> 写给以后接手的人：隔离测试服、sidecar、AstrBot 插件、端口、日志、测试命令和常见故障都在这里查。只描述本机开发与隔离测试环境，正式服部署见 [deploy-minekuai.md](deploy-minekuai.md) 与 [cross-machine.md](cross-machine.md)。

## 1. 目录与仓库

| 位置 | 作用 |
|---|---|
| `E:/mcagent` | 根仓：`docs/`、`testkit/`、`mcagent-body/`；`astrbot-plugin/`、`fabric-mod/`、`tools/` 在根仓被忽略，各自独立 |
| `E:/mcagent/mcagent-body` | 执行层 sidecar（Node + mineflayer），操作角色 |
| `E:/mcagent/astrbot-plugin` | AstrBot 插件（控制面：对话、任务表、审批、通知、自主活动） |
| `E:/mcagent/fabric-mod` | 服务端模组（守门、审计、事件上报、只读查询） |
| `E:/mcagent/tools/testserver` | 隔离测试服运行目录（Fabric 26.3，Java 25） |
| `E:/Githubs/AstrBot` | 本机 AstrBot 4.30.5 运行目录（`.venv`、`data/`、`main.py`） |
| `E:/Githubs/AstrBot/data/plugins/astrbot_plugin_mcagent` | 插件运行目录，由插件仓 post-commit 钩子同步 |
| `E:/Githubs/AstrBot/data/config/astrbot_plugin_mcagent_config.json` | 插件运行配置（不入库，改动前先备份） |
| `E:/Githubs/AstrBot/data/plugin_data/astrbot_plugin_mcagent/audit/audit-YYYY-MM-DD.jsonl` | 插件审计日志（按天） |
| `E:/Githubs/AstrBot/data/logs/astrbot.log` | AstrBot 主日志 |
| `E:/mcagent/mcagent-body/logs/body.log` | sidecar 落盘日志（超过 5MB 轮转到 `.1`，`MCAGENT_LOG_FILE` 可覆盖） |
| `E:/mcagent/tools/testserver/logs/latest.log` | 隔离测试服日志；同目录 `mcagent-audit.jsonl` 是模组审计 |
| `E:/tmp/mcagent-testkit/` | 临时测试脚本、配置备份、测试服/sidecar 日志（不入库） |

工作树规则见 `AGENT.md`：主模型直接改 `main`；子代理用 `git worktree` 在独立分支工作，由主模型合并。根仓工作树没有 `mcagent-body/node_modules`，跑测试前需要建目录联接：

```powershell
New-Item -ItemType Junction -Path "E:\mcagent-worktrees\<name>\mcagent-body\node_modules" -Target "E:\mcagent\mcagent-body\node_modules"
```

插件仓提交会触发 `githooks/post-commit`，把 `git HEAD` 镜像同步到 AstrBot 插件目录（只同步文件，不重载）。在 worktree 提交时用环境变量把同步引到沙箱，避免未合并分支覆盖运行目录：

```bash
MCAGENT_PLUGIN_SYNC_DIR=E:/tmp/mcagent-sync-sandbox/plugins git commit ...
```

## 2. 端口一览

| 端口 | 归属 | 说明 |
|---|---|---|
| `25575` | 隔离测试服 | MC 游戏端口，角色 `Mono_official` 连这里 |
| `25576` | 隔离测试服控制台 HTTP | 仅回环：`POST /cmd` 发命令，`GET /tail` 看最近日志 |
| `18765` | 模组 WS 链路 | 路径 `/mcagent`，测试 token `isolated-test-token` |
| `8765` | sidecar HTTP | 仅回环；`/health`、`/status`、`/inventory`、`/tasks/*`、`/l2/*` |
| `6185` | AstrBot 管理页 | 浏览器打开看插件与日志 |

只读检查端口与进程：

```powershell
Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -in 8765,18765,25575,25576,6185 } | Select-Object LocalPort,OwningProcess
```

## 3. 启动与停止

### 3.1 隔离测试服

```bash
# 起服（同时起控制台驱动，保持运行；日志在 E:/tmp/mcagent-testkit/server.log）
cd E:/mcagent && node testkit/cli.js server-start

# 停服
node testkit/cli.js server-stop
# 或经控制台：curl -X POST http://127.0.0.1:25576/cmd -H "Content-Type: application/json" -d '{"line":"stop"}'
```

等价的手工命令（在 `E:/mcagent/tools/testserver` 下）：`E:/tools/mcenv/zulu25.32.21-ca-jdk25.0.2-win_x64/bin/java.exe -Xms1G -Xmx2G -jar fabric-server-launch.jar nogui`。不要用 `testkit` 自动杀进程，端口占用时先确认 PID 归属。

### 3.2 sidecar（执行层）

在 `E:/mcagent/mcagent-body` 下启动，必须显式带上完整能力集，否则任务目录会缺任务：

```bash
MCAGENT_CAPABILITIES="move,follow,flee,swim,walk_through_door,turn,shield,interact,inventory,sort,equip,toss,eat,scan,dig,place,collect,attack,select_tool,look_at,inspect,craft,smelt,container_open,container_take,container_put,container_close,crop_state,till,plant,entities,feed_animal,shear,craft_plan,give_item" node src/server.js
```

默认连 `127.0.0.1:25575`、角色 `Mono_official`、版本 `26.3`、HTTP `127.0.0.1:8765`；可用 `MC_HOST`、`MC_PORT`、`MC_USERNAME`、`BODY_PORT` 等覆盖。需要进程监督时改用 `npm run start:supervised`（`node src/supervisor.js`），异常退出按退避重启，可用 `MCAGENT_SUPERVISOR_DELAYS_MS`、`MCAGENT_SUPERVISOR_STABLE_MS`、`MCAGENT_SUPERVISOR_MAX_RESTARTS` 调整；被玩家攻击默认只记录，设 `MCAGENT_PLAYER_ATTACK_REACTION=evade` 交给自保避让（见 `docs/features/mono-gameplay/BODY-RESILIENCE.md`）。启动后先核对：

```bash
curl -s http://127.0.0.1:8765/health
curl -s http://127.0.0.1:8765/status
curl -s http://127.0.0.1:8765/tasks/catalog
```

### 3.3 AstrBot 与插件

AstrBot 在 `E:/Githubs/AstrBot` 用 `.venv/Scripts/python.exe main.py` 启动，管理页 `http://127.0.0.1:6185`。插件运行配置当前指向隔离测试服（`link.host=127.0.0.1`、`port=18765`、`token=isolated-test-token`）；切回正式服前先备份配置，正式服原值备份是 `data/config/astrbot_plugin_mcagent_config.json.prod-link.bak`。

插件仓提交只会同步文件到 `data/plugins/astrbot_plugin_mcagent`，**不会重载运行中的 AstrBot**。让新代码生效需要重载插件（AstrBot 管理页里重载 `astrbot_plugin_mcagent`，或重启 AstrBot），这一步涉及运行中的 AstrBot，先经服主同意。热重载后平台实例由插件的 `attach_existing_platform` 重新绑定，正常不需要重启 AstrBot。

## 4. 调试命令速查

```bash
# 测试服控制台：看最近日志 / 发命令（只用于隔离测试服）
curl -s http://127.0.0.1:25576/tail
curl -s -X POST http://127.0.0.1:25576/cmd -H "Content-Type: application/json" -d '{"line":"list"}'

# 实时看日志
tail -f E:/Githubs/AstrBot/data/logs/astrbot.log
tail -f E:/Githubs/AstrBot/data/plugin_data/astrbot_plugin_mcagent/audit/audit-$(date +%F).jsonl
tail -f E:/mcagent/mcagent-body/logs/body.log
tail -f E:/mcagent/tools/testserver/logs/latest.log

# 用临时测试玩家在公屏说话（脚本在 E:/tmp/mcagent-testkit；第二个参数是玩家名）
node E:/tmp/mcagent-testkit/chat-tester.js "mono 在吗" Tester
node E:/tmp/mcagent-testkit/chat-fast.js "我没叫你，只是路过" Tester
```

审计里常查的事件：`mc_chat.enter_llm`（进模型，含 `followup`/`in_window`/`woke`）、`mc_chat.window`（连续对话窗口开/续/关）、`mc_chat.death_wake`（角色死亡唤醒）、`mc_chat.event_wake`（任务事件唤醒，含 `queued`/`merged`）、`mc_chat.dropped`、`character.task.progress`、`autonomy.turn`。

## 5. 测试命令

```bash
# 执行层定向测试（在 mcagent-body 下；只跑相关文件）
node --test test/session.test.js test/l1-motion.test.js test/primitives.test.js test/capabilities.test.js

# 插件定向测试（在 astrbot-plugin 下；只跑相关文件，全量需服主同意）
E:/miniforge3/python.exe -m pytest -p no:cacheprovider tests/test_world_events.py tests/test_context.py tests/test_autonomy.py
```

实机证据统一放 `docs/features/mono-gameplay/evidence/<主题>-<日期>/README.md`，写清环境、被测提交、测试期配置、通过/失败/未验证清单与关键日志。

## 6. 实机复测注意

- 先确认三个服务都在：测试服（25575/25576）、sidecar（8765 且 `/health` 显示 connected）、AstrBot（6185 且链路 `127.0.0.1:18765` 已连）。角色不在线时可用公屏点名触发叫醒，或查 sidecar `/status` 的 `state`（`manual_exit` 需上线）。
- 改运行配置（例如临时关闭自主活动 `autonomy.enabled=false`，避免自主回合消耗最近动态）、重载插件、启停 sidecar 都要先经服主同意，改前备份配置。
- 模拟玩家事件用临时测试玩家脚本；模拟角色死亡用控制台 `/kill Mono_official`；模拟服务端拉回可对正在 `go_to` 的角色连续 `/tp` 回原位，观察 sidecar 是否以 `stuck/server_pullback` 快速收口；测试用 `setblock`/`fill` 后要还原并清理掉落物。
- 连续对话窗口诊断看审计 `mc_chat.window`：点名 `open`、窗口内续 `renew`、超时 `timeout`、另一玩家点名 `switch`、玩家离开 `leave`、插件重载 `reload`。
- 当前运行配置 `player_client.regions`、`places` 为空且 `regions_whitelist=false`（黑名单模式），需要区域的脚本任务要用坐标参数或在配置里登记区域；`autonomy.enabled=true`、`idle_minutes=1`，实机时可能触发自主回合。

## 7. 常见故障

| 现象 | 原因与处理 |
|---|---|
| `testkit server-start` 报端口占用 | 已有测试服或控制台驱动在跑；先查 25575/25576 的 PID，确认归属再处理，不要误杀 AstrBot/真实客户端 |
| sidecar `/health` 不是 connected | 看 `logs/body.log` 与测试服日志；确认 25575 可达、版本 `26.3`；`manual_exit` 时调 `POST /login` 或经插件叫醒 |
| `mc_actions` 看不到某些任务 | sidecar 启动时 `MCAGENT_CAPABILITIES` 没带全；按 3.2 的完整列表重启 |
| 改了插件代码但行为没变 | 只同步了文件，运行中的 AstrBot 还是旧代码；需重载插件 |
| 子代理 worktree 提交后 AstrBot 插件目录被改 | 提交时没设 `MCAGENT_PLUGIN_SYNC_DIR`；用沙箱目录重新提交，或合并 main 后重新同步 |
| 根仓 worktree 跑 node 测试报模块缺失 | 建 `node_modules` 目录联接（见第 1 节） |
| 公屏点名没进模型 | 查审计 `mc_chat.dropped` 的 `reason`：`not_allowed`（放行名单）、`character_<state>`（角色离线）、`not_mentioned`（未点名且不在窗口）；再查 `adapters.llm` 是否包含 `mcagent_mc` |
| 角色自己死亡没有唤醒 | 查模组 `player.death` 是否带 `is_bot=true`、链路是否在线、`mc_chat.death_wake` 审计的 `reason`；离线或发布失败会记入最近动态而不是唤醒 |
| 任务做完没有公屏事件唤醒 | 查 `mc_chat.event_wake` 的 `queued`/`merged`/`reason`；忙时先排队，空闲后合并发出；离线或平台不可用退回固定通知 |
| 测试后环境残留 | 停 sidecar；按需清测试方块与掉落物（`fill ... air`、`kill @e[type=item]`）；恢复备份配置；插件文件保持与 main 一致 |
