# ADR 0001：角色执行层采用 mineflayer 生态，控制面保留自研

2026-12-19 · 状态：已定案（方案敲定，未开始实施与实测；验收文档同步需服主确认）

> 本文只记录工程选型与边界，不改变 SPEC 的验收标准与次数，也不改变 AGENT.md 的授权边界。与验收文档字面冲突处（见第 8 节），在服主确认修订前以现文档为准，不得据此开工。

## 1. 背景

1. 团队目前不具备大规模自研 Minecraft 机器人的能力。动作、寻路、物理、背包、截图应由成熟上游承担，自研只保留“权限与记忆”和必要的粘合层。
2. 现执行层为 MCC 2.0 EA13 + `mcc-remote-bridge` 1.0.4。阶段 2 首步实测：登录/重连 3/3、发言 3/3、移动 4 次有位移均通过；**停止未通过**（桥接无取消导航路由，`/move off` 不是叫停）。桥接同时缺装备/整理背包、真实截图接口，阻塞 G08、U06、G01/G04–G08 与阶段 6。
3. 目标服为 26.3（协议 777）。mineflayer 官方发布止于 26.1（协议 775）；26.3 起服务端要求每客户端 tick 一个位置包并由 `client_tick_end` 重置计数，mineflayer 不发该包会在进服约 1.5 秒被踢（`PrismarineJS/mineflayer#4189`）。社区已有 fork 与实测记录证明补齐后可在 26.3 稳定运行（登录、配置、区块解码、持续行走、挖掘、拾取数小时无掉线），但官方原生支持仍未合入。
4. 现有控制面（审批 `approval*`/`pipeline`/`rules`、隐私 `privacy`、身份 `identity`、对话 `conversation`/`hooks`、预算 `budget`、知识 `knowledge`、任务 `tasks`、桥接 `bridge`）是项目价值所在，上游不提供，也不该交给 LLM 决定；Fabric 模组的真人直输拦截、审批与查服只有服务端能做。

## 2. 决定

**整块采用上游的“身体/手脚”，保留自研的“规则与记忆”，两者之间只做薄胶水。**

### 2.1 执行层：采用 mineflayer 生态（npm 依赖，不复制上游仓库）

| 组件 | 锁定版本 | 许可 | 用途 | 说明 |
|---|---|---|---|---|
| `@wp2508/mineflayer` | `4.42.10` | MIT（以包内 LICENSE 复核为准） | 协议级 bot 框架；自带打补丁的 `@wp2508/*` 协议栈（`minecraft-protocol` 1.69.9、`minecraft-data` 3.111.x、`prismarine-physics`、`prismarine-chunk`） | 26.3/协议 777 过渡依赖（仓库 `wupengabc/mineflayer`，2026-11-23 更新）。上游原生支持 26.3 后切回官方 `mineflayer` 并删除本条 |
| `mineflayer-pathfinder` | `2.4.5` | MIT | A* 寻路、`goto`、`follow`、`setGoal(null)`/`stop()` | 停止能力的直接来源 |
| `mineflayer-collectblock` / `mineflayer-pvp` / `mineflayer-tool` / `mineflayer-auto-eat` / `mineflayer-armor-manager` / `prismarine-viewer` | 实施时锁定 | MIT | 采集、战斗、自动选工具、进食、穿甲、首人称渲染截图 | L1 阶段逐项验证后才启用；不预先写入依赖 |

约束：

- 只用 npm 依赖方式引入，不把上游仓库整份复制进本仓库；提交 `package.json`、`package-lock.json`、许可清单与必要补丁脚本，`node_modules` 不入库。
- 不在 26.3 官方支持落地前自行升级未锁定依赖。
- 不复制 AGPL-3.0 代码（MineAstr 只参考架构）。后续若复用 `yxengram/minecraft-mcp-server` 的 Autopilot/instinct 模块（Apache-2.0，待复核），按 AGENT 复用清单逐模块登记许可与改动后再并入。

### 2.2 新增根仓库组件 `mcagent-body/`：唯一“身体”进程

- Node.js 22（开发机已有 `v22.23.4` / npm `10.9.9`）编写的 sidecar，占用原 `player_client.base_url`（默认 `http://127.0.0.1:8765`），只监听回环地址，无通用命令接口。
- 版本化白名单 HTTP 接口，按验收项逐步增加，未验证的接口不得宣告为可用：

| 阶段 | 路由 | 语义 |
|---|---|---|
| Phase 2 最小集 | `GET /health`、`GET /status` | 连接/角色/坐标/生命/饥饿/游戏模式；手动退出与异常断线可区分 |
| Phase 2 最小集 | `POST /chat` | 以玩家身份发言，返回是否被服务端接受 |
| Phase 2 最小集 | `POST /move` | 导航到坐标/半径，返回到达/被叫停/失败；带请求号与超时 |
| Phase 2 最小集 | `POST /stop` | 取消全部进行中的导航/跟随（`pathfinder.setGoal(null)`）；1 秒内不再产生原任务位移，幂等 |
| L1 阶段按项增加 | `/inventory`、`/follow`、`/flee`、`/eat`、`/equip`、`/collect`、`/interact`、`/screenshot` | 仅在对应验收项实机验证后开放；视觉是否满足“真实截图/当次观察”单独认定 |

- 语义约束：写动作携带 task/request 号；超时后只通过 `/status` 回查，不盲目重发；手动退出后不自动重连（60 秒内不得重连）；同一时间只允许一个 mono 在线（启动前检查 `/health` 与目标服在线名单）；不得开放 `/command`、`/host`、任意脚本或任意路径。
- 进程只服务本机 AstrBot，不对外网/非回环网卡开放。

### 2.3 Python 控制面：职责不变，只换执行后端

- `mcagent/player_client.py` 保持唯一受限适配器与回环+白名单校验；客户端后端从 MCC 切换/扩展到 mineflayer sidecar（配置项选择后端，默认在新底盘通过验收后切换）。上层永远不传任意路径或原始命令。
- `tasks.py` 仍是唯一任务状态机与停止信号所有者；`/stop` 由任务停止信号直接调用，不排在模型请求之后。
- `skills.py` 只组合 `player_client` 动作；LLM 只看高层工具，原子工具不进人格。
- `approval*`/`pipeline`/`rules`/`identity`/`privacy`/`conversation`/`hooks`/`budget`/`knowledge`/`bridge`/`ingress`/`state` 全部保留自研。
- Fabric 模组不动：继续负责真人直输拦截、审批记录、查服与事件。

### 2.4 MCP 暂缓

- 不把上游 MCP server 作为 Phase 2/阶段 6 的依赖。`player_mcp.py` 继续按 ARCHITECTURE 的“条件”项后置。
- 理由：上游 MCP server 提供的是原子工具（123 工具/约 11k token 描述，或 23 个基础工具），没有本项目的 `submit_task`/`cancel_task` 语义；整块接入会绕过 `tasks.py` 并浪费预算。等确有“AstrBot 工具发现/调用/拒绝”需求时，再以薄封装把 `mcagent-body` 暴露为少量高层工具；必要时直接调用 sidecar，不引入第二套控制面。

### 2.5 MCC 冻结为降级通道

- 不修改 `RemoteBridge.cs`，不再为 MCC 桥接补停止、装备、截图路由。
- 新底盘通过阶段 2 实机验收前保留 MCC 现场作为降级通道；通过后停用，不同时登录两个 mono。
- AGENT.md 中“不改桥接”的约定相应改为“MCC 桥接冻结、只读保留、不再维护”，待服主确认后生效。

### 2.6 明确不并入的内容

不并入整块 Agent 产品：`mindcraft-bots/mindcraft`（自带完整人格，会和 mono 抢身份）、`MineAstr`（AGPL-3.0 且为 NeoForge 1.21.1）、`Voyager`（协议过旧）、全量原子工具 MCP。它们要么绕过本项目的审批/隐私/身份/预算，要么许可或版本不符。

## 3. 目录与交付物

```
mcagent-body/                   # 根仓库新组件（不是新仓库）
  package.json                  # 锁定依赖与 Node engines
  package-lock.json
  src/                          # sidecar 入口、白名单路由、mineflayer 会话、寻路/停止
  test/                         # Node 侧单元测试（路由白名单、参数校验、停止幂等）
  THIRD-PARTY.md                # 直接依赖版本与许可清单
```

- Python 侧改动集中在 `astrbot-plugin/mcagent/player_client.py`（后端选择/新路由客户端）、`config.py`/`_conf_schema.json`（后端开关）及对应测试；`tasks.py`/`skills.py` 在阶段 6 才接线。
- 所有运行和实测只在隔离测试服（`127.0.0.1:25575`、离线、独立数据目录）进行；不接正式服。

## 4. 实施顺序与门禁

1. **Gate 0 冒烟（30–60 分钟，尚未开始）**：停掉 MCC，保证单角色；隔离 26.3 测试服上跑 `连接 → 移动 10 秒 → /stop → 1 秒内无新位移 → 发言 → 断线重连 → 手动退出 60 秒不重连`，每项 3 次，移动途中叫停 3 次均 1 秒内生效且原任务无后续位移；记录 PLAN 规定的逐行证据。另测连续行走/掉线（回应 `#4189` 的 tick_end 与写缓冲问题）。不通过先诊断并停下报告，不自动改 MCC 桥接；需要 MCC 本地停止补丁时另行请服主批准。
2. **Stage C 接入**：实现 `mcagent-body` 最小路由与 `player_client` 后端，补替身单测；`tasks.py` 停止信号直连 `/stop`。
3. **Stage D 阶段 2 重验**：在 mineflayer 底盘上按 SPEC 重新取得登录/发言/移动/停止/重连与主动退出证据（U06、G01、G08）；旧 MCC 证据保留为历史，不作新底盘通过依据。
4. **Stage E L1 能力**：按 G04–G08/G10/G12 逐项启用寻路 follow/flee、auto-eat、armor-manager、collectblock、截图等；视觉源先实机认定是否满足“真实截图/当次观察”，未通过前视觉项保持阻塞。
5. **文档回填**：见第 8 节。

## 5. 复用清单（对应 AGENT 复用检查要求）

| 验收号 | 上游/版本 | 许可 | 方式 | 不能直接用/先验证的证据 | 最小改动 |
|---|---|---|---|---|---|
| G01/U06/G08 | `@wp2508/mineflayer` 4.42.10 + `mineflayer-pathfinder` 2.4.5 | MIT（复核包内 LICENSE） | 直接依赖 | 官方 mineflayer 4.39.1 不支持 26.3（协议 777）；fork 单人维护，需冒烟验证稳定与停止 | 仅写 sidecar 胶水，不改上游业务逻辑；上游支持 26.3 后切回官方 |
| G04–G08、G12 | collectblock / pvp / tool / auto-eat / armor-manager / prismarine-viewer | MIT | 直接依赖 | 各插件与 26.3 兼容性、截图是否满足真实观察未验证 | 逐项冒烟后启用 |
| 参考 | `yxengram/minecraft-mcp-server` Autopilot/instinct | Apache-2.0（待复核） | 以后评估按模块复用 | fork 维护度低、26.3 未验证；会绕过任务状态机 | 不整块并入；只参考后台任务与危险反应设计 |
| 不采用 | MineAstr / Mindcraft / Voyager | AGPL-3.0 / MIT / MIT | 不复制 | 许可、版本、人格冲突 | 仅参考架构 |

## 6. 风险与对策

| 风险 | 对策 |
|---|---|
| fork 单人维护、上游原生 26.3 未合入 | 锁定版本 + lockfile；冒烟过才接入；记录切回官方验收条件；不盲升级 |
| 26.3 位置包/`client_tick_end` 写缓冲竞态（#4189 讨论） | Gate 0 必测持续行走、移动中叫停、长时间空闲与重连；掉线即失败 |
| 第三运行栈 Node 的运维复杂度 | 单进程 sidecar、仅回环、`mcagent-body` 自包含脚本、启动顺序与单角色保护写入配置与文档 |
| `prismarine-viewer` 截图能否算“真实截图” | 实机认定，未通过前视觉/截图项记阻塞，不用近似渲染替代 |
| 验收文档与现约定冲突（见第 8 节） | 未获服主确认前不实施；确认后一次性同步文档再开工 |

## 7. 不变量（不变）

- 所有处罚先由服主审批，拒绝/超时/失联执行 0 次（M01–M03、G11）。
- 私人内容逐项授权、先过滤再进模型（G02a–G02d）。
- 自主预算每日 500000 Token、北京时间零点换日（G09）。
- 禁止向角色开放通用宿主/控制台/命令接口（G10）。
- 不接正式服、不改 MCC 桥接、不接群（`bridge.ops_group_id` 留空）；测试服单角色可联网核查。
- 验收次数与判定标准不变；实机证据不可用替身或近似渲染替代。

## 8. 需服主确认后同步的验收文档

| 文档 | 现文 | 拟改 |
|---|---|---|
| `AGENT.md`「已知不改动项」停止寻路条 | “不改 `RemoteBridge.cs`…按未通过记录” | 改为“MCC 桥接冻结、只读保留、不再维护；执行层按 ADR 0001 采用 mineflayer 生态；停止能力在 `mcagent-body` 验证” |
| `AGENT.md` 授权范围与复用表 | 仅授权 `astrbot-plugin/`、`fabric-mod/`；G01/G04–G08/G12 行指 MCC 候选 | 授权范围加入根仓库 `mcagent-body/`；复用表该行上游改为 mineflayer 生态锁定版本 |
| `PLAN.md` Phase 2 | “优先验证 MCC 2.0 EA13 与 `mcc-remote-bridge` 1.0.4。沿用 `RemoteBridge.cs`，不要另写一套客户端” | 改为按 ADR 0001 用 `mcagent-body`（mineflayer）验证 U06；通过条件不变，MCC 仅作降级通道 |
| `ARCHITECTURE.md` §2/§3 | `player_client.py` 描述为 MCC 能力；§3 “此阶段不授权另开客户端仓库”；`player_mcp.py` 条件项 | 描述改为 mineflayer sidecar 后端；注明 `mcagent-body/` 为根仓库子目录组件（非新仓库）；`player_mcp.py` 注明按 ADR 0001 暂缓 |
| `SPEC.md` §4.1 上游版本与许可表 | 未含 mineflayer 生态 | 加入锁定版本、许可、过渡依赖与切回官方条件；验收标准与次数不变 |
| `UPSTREAM-RESEARCH.md` | 调研稿（未定案），§5 写 `player_client.py` 改 MCP 代理 | 标注已定案并指向本文；以本文为准（HTTP 白名单 sidecar 先做，MCP 后置） |

> 上表涉及验收文档的修改不由 DS 单方面执行；待服主确认口径后，由服主/验收负责人修订，或明确授权后执行。
