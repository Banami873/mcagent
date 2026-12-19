# MC Agent：Harness 中 DeepSeek 的工作说明

**2026-12-19 · A 版开发只读限制已解除。** 服主授权 Harness 中的 DS 修改 `astrbot-plugin/` 和 `fabric-mod/` 内 A 版业务代码、配套协议与测试，允许在隔离环境构建、运行测试和修复。进入两个子仓库也须遵守本文件。

**2026-12-19 追加（ADR 0001）：** 授权范围同时包括根仓库组件 `mcagent-body/`（Node 22 sidecar，只监听 `127.0.0.1:8765`，白名单 HTTP 接口，不提供通用命令或任意路径）。它是根仓库子目录，不是新仓库。执行层按 ADR 0001 采用 mineflayer 生态；控制面（审批、隐私、身份、对话、预算、知识、任务、桥接）与 Fabric 模组职责不变。

授权不包括修改验收标准、提交、推送、同步或正式部署。由需求与验收助手独立复核，只有服主能批准正式启用。

## 开始前

1. 从 `E:/mcagent` 阅读本文件、[PRD](docs/features/mono-gameplay/PRD.md)、[SPEC](docs/features/mono-gameplay/SPEC.md) 第 2、3、4、4.1、5、6 节。旧版需求、README 和上游默认设置不能覆盖已确认决定。互相矛盾时停止相关工作，列出冲突原文与选项。
2. 分别记录根仓库、`astrbot-plugin`、`fabric-mod` 的 HEAD 和工作区差异。核验时的短提交号依次为 `2b8c207`、`b357866`、`b4f5434`。未跟踪的需求稿也是输入，不能清理。不得修改验收文档、既有测试预期、钩子或用户改动。插件提交会自动同步到真实 AstrBot，未经批准不得提交、推送、重载或手动同步。不要跳过钩子。
3. 按 [实施计划](docs/features/mono-gameplay/PLAN.md) 开始。只用独立存档、测试身份、合成数据和隔离配置。不得调用正式 mono、读取真实会话、私人记忆或密钥、写入运行目录、接入正式服或调用其他工程代理。不得把 `.workbuddy`、运行目录或数据目录纳入提交。已有环境执行限制继续有效；MCC 运行检查曾被拦截，限制解除前不得重试或换方式运行，先做不依赖它的工作。

## 四项最终决定

- **处罚先审批。** mono 可按授权调查、整理证据、提建议。所有处罚均须服主事前批准，包括短时限制和以保护为名的处罚。其他管理员的处罚同样先审。仅服主本人在 MC 直输保留 M01 豁免，委托 mono 不享受豁免。拒绝、超时或未获批一律不执行。独立控制台保留应急能力。
- **自主预算。** 默认每天 `500000` Token，可配置，北京时间零点换日。包括系统提示词、其他输入、输出、重试、视觉和总结。`10000` 只作模拟测试。用户交互和工程另计。
- **私人内容逐项授权。** 本人可在 QQ 或 MC 任一端明确指定单项内容和受众。绑定不代表同意。先过滤再交给模型，MC 公屏的受众包括转发群。不能确认时只用公开信息。
- **分工。** DS 只开发和自测 A 版，mono 不编程。验收助手独立复核，只有服主能批准正式启用。

## 范围

按 D 规划，只做 A：文字查询、知识、聊天与绑定、管理审批、L1。目标部署为 Windows 本机的 AstrBot 和唯一游戏客户端连接远端 26.3 Fabric；开发测试只能连接隔离测试服。验收依据为 SPEC 第 4.1 节 A 首装判定。B、C 不启用，不引入额外平台、后台轮询、制图或开服器。禁止用管理命令、系统广播、模拟画面替代真实角色动作、发言或截图。mono 不编程，工程输入只使用合成或脱敏数据。

## 复用检查顺序

以下为相对各仓库的定位信息。先找到调用方和现有测试，再考虑改动。上游版本与许可见 SPEC 4.1。每项拟新增逻辑必须先写明：已有实现、可复用符号、不能直接使用的证据、最小改动、对应验收号。不得以方便为由重写整套功能。

| 验收 | 先用什么 | 只补什么或先验证什么 |
|---|---|---|
| U01、G02 | Fabric `McQueryService`、`EventHooks`；Python `main.py` 的 `_on_mc_event`、`on_ops_traffic` 和 `mcagent/bridge.py` 的 `Bridge` | 原查询、转发和限速保留。检查机器人识别固定为假、QQ 前缀过滤与重复投递。先测 `tests/test_bridge.py`，不另建聊天桥。|
| G02a、G02b | 本地 `astrbot_plugin_private_companion` 的群参与及话题筛选、`astrbot_plugin_livingmemory` 的召回流程；Railgun `core/platform.py` 的 `MinecraftPlatform.publish`、`deliver` | 先验证 MC 事件兼容和输入前受众筛选。避免同时注册两个 minecraft 平台。未证明私密数据不会进入公屏模型输入前，不接入相应召回。|
| G02c、G02d | `astrbot_plugin_unified_id/api.py` 公开的 `to_uid`、`to_raw`；现有 `IdentityService` 与 `tests/test_identity.py` | QQ 标识转换不等于多角色绑定。保留旧关联，补一对多、冲突和在线选择；最近登录只供离线署名。昵称不授权。|
| M01–M03 | `ApprovalManager`、`ApprovalChannel`、`QQPrivateApprovalChannel`、原命令策略和 Fabric `CommandGuard`、`CommandRunner` | 当前待批记录在内存中。MC 与 QQ 共用一份决定，验证并发、超时和重启。`command.exec` 受检不证明真人直输受检。不能另建独立审批或另开 RCON。|
| G03、U03 | MineAstr `knowledge.py` 的 `KnowledgeCoordinator.recipes`、快照和来源规则；Xc-Star `utils/wiki/main.py` 的查询和清洗 | 优先核对许可、版本、数据及现有 AstrBot 检索接口。AGPL 代码未获许可处理决定前不复制。不得重建共享知识库，不照搬两次模型调用。NeoForge 模组不装入 Fabric。|
| G01、G04–G08、G12 | 根仓库 `mcagent-body/`（`@wp2508/mineflayer@4.42.10` + `mineflayer-pathfinder@2.4.5`，MIT，以包内 LICENSE 复核为准）；MCC 桥接 1.0.4 仅作降级通道 | 先验证 26.3 登录、真实发言、移动、停止、重连、主动退出（ADR 0001 Gate 0）。停止能力来自 `pathfinder.setGoal(null)`；未实机验证前不得宣告可用。禁止开放 `/command`、`/host` 或任意路径，不能把 HTTP 接口当成已实现的 MCP。L1 插件逐项冒烟后才启用。|

## 实施与交付

每次只处理计划内一组相关验收编号。动手前在工程会话记录：验收号、现有调用方和测试、上游版本与许可、选择直接调用或适配或复制修改或新写、理由和最小改动。优先用现有代码，其次用已安装插件的公开接口，再用许可相符的上游实现。选择新写须给出具体不兼容证据。许可未明确时不复制，不能仅因未核对许可就重写整套功能。

先给出复现或缺失能力的测试，再做最小修改，按 SPEC 第 5 节回归。两端协议副本必须一致，不得把未实现能力写成可用。缺环境、权限、真实截图或证据时暂停该项，记录解除条件，继续独立工作。工程待验证项见 SPEC 第 6 节，不得降低标准或把测试时长、角色、额度写成正式默认值。

每项回报：编号、三仓版本、变更路径、上游版本与许可、复用或新写的理由、复跑命令、逐次预期和实际、耗时与模型用量、脱敏证据位置、回退方法、未解决项。状态只用通过、失败、未验证、阻塞。基础单测不等于 A 验收。DS 只能提交证据，不能修改标准、自行批准上线或代替独立复核。

## 已知不改动项与注意事项（2026-12-19 服主确认）

**不改动，不另开补丁；按“未验证/阻塞/不支持”记录，等服主另行安排：**

- **停止寻路（2026-12-19 按 ADR 0001 修订）**：MCC 桥接 1.0.4 没有取消导航接口，`/move off` 是关闭 Terrain/Movements 特性，不是叫停；`RemoteBridge.cs` 仍不修改、不加 `/stop`。MCC 桥接自此**冻结、只读保留、不再维护**，仅作降级通道。执行层按 ADR 0001 改用 mineflayer 生态，停止能力在根仓库 `mcagent-body/` 的 `/stop`（`pathfinder.setGoal(null)`）上验证。G08/U06 的“叫停后 1 秒内不再发起原任务动作”在 MCC 通道上记不支持；新底盘未取得实机证据前仍按未通过记录。
- **玩家紧急自救免审批**（非服主/非 mono 急速下坠且血量低于一半时 `/gamemode` 免审批）：仅记录在 dev-log（`a97925c`），暂不实施。
- **命令分区单一来源**（`policy.sync`，插件侧为唯一来源）：仅设计定案，暂不实施。
- **已回滚的抢跑实现**：`character.py`、`mc_character_*` 原生 LLM 工具、`/respawn` 白名单与 `a57e4d4`/`8664de8` 已回滚（`b76cfd1`、`5c73ce9`），不恢复。玩家技能按 Phase 6 的 `skills.py` + `tasks.py` + `player_mcp.py` 与 G08 事件重做，不回到“HTTP 直挂 LLM 工具”的做法。
- **真实视觉、装备、游泳、受限 MCP**：桥接无截屏路由（无真实图像源）、无穿戴/整理接口，游泳与 MCP 发现/调用/拒绝试验未做。按阻塞/未验证记录，不用近似渲染、系统广播或“HTTP 存在”代替；不改桥接寻找替代源。按 ADR 0001，这些能力改在 `mcagent-body/` 上逐项实机认定（截图是否算“真实截图/当次观察”单独认定），认定通过前仍记阻塞；MCP 按 ADR 0001 暂缓，`player_mcp.py` 保持条件项。

**注意事项：**

- **禁止经桥接 `/host` 发任意输入**（2026-12-19 15:54 实机事故：`/move off` 关闭 Terrain/Movements 致后续 `/nav` 失败；`/stop` 被当作服务器命令 `SentToServer`；`/reload` 后 8765 停止监听）。测试只用 README 中已列出的路由；需要恢复时重启 MCC 并 `/connect 127.0.0.1:25575`。
- 测试服 `ops.json` 中 `Mono_official` 仍是 level 4 op，`Banami873` 也在名单内；Phase 6 需要无 OP 生存角色，测试前先处理。
- 运行配置 `link` 仍指向隔离测试服 `127.0.0.1:18765`；正式服原值备份在 `E:/Githubs/AstrBot/data/config/astrbot_plugin_mcagent_config.json.prod-link.bak`。测试完恢复并重载插件。测试服运行时难度已被此前审批测试设为 Peaceful（`server.properties` 为 easy），做生存/饥饿类测试前注意。
- 桥接 8765 仅绑定 `127.0.0.1`、无令牌（`AllowNonLoopback=false`），不得外绑、转发给模型或开放给非本机。
- 同一时间只允许一个 mono 在线；重启 MCC 前确认测试服里没有残留的 `Mono_official` 会话。
- 提交 `astrbot-plugin` 会经 post-commit 钩子同步到 AstrBot 插件目录；回滚或改代码后，运行中的 AstrBot 需重载插件才生效。
