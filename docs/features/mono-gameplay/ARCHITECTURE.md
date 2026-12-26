# MC Agent A 版文件级架构

2026-12-19 · 1.0 · 给 Harness 内的 DeepSeek（DS）。这是实现设计，不是已安装功能清单。

**先读 [AGENT.md](../../../AGENT.md) 确认权限，再读 [PRD](PRD.md)、[SPEC](SPEC.md)、本文和 [PLAN](PLAN.md)。** AGENT 管授权，PRD 管范围，SPEC 管结果与次数，本文管代码位置和调用关系，PLAN 管阶段。不得用本文降低验收要求。与旧版 [需求 §6](../../requirements-v0.2.md) 不同：保留现有扁平 Python 文件，不照旧图创建同名包；玩家使用真实客户端，不在 Fabric 实现假人。

基线：根仓库 `2b8c207`、插件 `b357866`、模组 `b4f5434`。文档在根仓库，代码在两个独立子仓库；从 `E:/mcagent` 启动，不能假设只复制一个子仓库就能看到这些文档。以下路径均相对项目根目录；表头另有说明时先加表头前缀。

- **改**：基线已有，按 A 版缺口就地扩展。**用**：沿用，不为结构美观而重写。**新**：目标文件名，基线不存在。**条件**：技术验证通过后才允许在相应阶段添加。不要预建空文件。
- 新增前先按 AGENT 记录可复用代码与许可证。已有模块能完整承担职责时，优先复用，在工程记录写出“计划路径、实际路径、依据、对应测试”。改变权限、执行通道、数据归属或验收条件不是文件调整，须暂停该项并报告。

## 1. 进程与调用方向

现有默认连接如下。箭头表示请求、事件或调用方向，不代表已经通过实机测试。旧连接方向仅用于兼容，不同时启动两条连接。

```mermaid
flowchart LR
  QQ[QQ 适配器] --> P[main.py]
  P --> R[ingress.py / identity.py]
  P --> B[bridge.py]
  P --> D[pipeline.py]
  D --> A[approval.py]
  P --> W[link/outbound.py]
  B --> W
  W -->|WebSocket| L[LinkServer.java]
  L --> E[McAgentMod.java]
  E --> Q[McQueryService.java]
  E --> C[CommandRunner.java]
  C --> G[CommandGuard.java]
  H[EventHooks.java] --> L
  L -->|事件| W
  W -->|回调| P
```

**A 版目标：两个运行通道，各做一类事。**

| 通道 | 调用方向 | 唯一用途 | 不可替代的行为 |
|---|---|---|---|
| 管理与查询 | 本机 AstrBot 插件主动连接 Fabric 的 WebSocket；Fabric 沿原连接回送事件 | 查服、在线状态、规则检查、本服数据、审批、人工 QQ 消息转发 | `chat.send` 是转发广播，不能证明 mono 发言。`command.exec` 不能完成玩家任务 |
| 真实玩家 | 本机 AstrBot 受限技能入口调用本机客户端适配器；唯一无 OP 角色通过游戏协议进入 26.3 | 真实移动、玩家发言、背包、生存、基础交互和当次观察 | 不允许借控制台、传送、第二角色、模拟截图补能力。客户端下线不影响第一条通道 |

正式目标是本机 Windows 加远端 Fabric。开发只允许隔离测试服、合成身份、独立数据目录和测试群。Harness 是离线开发环境，不是第三条游戏通道。

> **执行层现状补充（2026-12-26，以代码为准）**：本文是 A 版文件级设计快照，其中「真实玩家」通道后来落地为 `mcagent-body`（Node 22 + mineflayer sidecar，监听 `127.0.0.1`），不再以早期 MCC 桥接作为默认执行后端（旧 MCC 桥接与 sidecar 同用 8765 端口时不能同时运行）。当前模型侧通过插件元工具 `mc_actions` / `mc_do` / `mc_observe` / `mc_task` 调用 L2 基本动作与内置任务，`mc_character` 作为过渡兼容入口保留；插件内 `player_client.py` 直接对 `mcagent-body` 的白名单 HTTP 路由。Fabric 模组只承担管理查询、命令守卫、审批与事件源，不运行假人执行器。具体动作契约、内核准入与自保行为见 [`TASK-FRAMEWORK.md`](TASK-FRAMEWORK.md) 与 [`mcagent-body/README.md`](../../../mcagent-body/README.md)。文中关于「禁提交、禁推送」的早期权限限制已被 2026-12-26 重写的 `AGENT.md` 取代，以 `AGENT.md` 为准。

## 2. Python 现有文件：`astrbot-plugin/`

> 2026-12-26 现状注：下表是 A 版设计分工，实际插件代码在 `mcagent/` 子包内持续演进。角色动作与任务桥接集中在 `mcagent/player_client.py`（对接 `mcagent-body`）与 `mcagent/skills.py`（`mc_do`/`mc_actions`/`mc_observe`/`mc_task` 等元工具），入口 `main.py` 暴露工具说明与授权检查；审批通道由 QQ 私聊与 MC 内审批两个通道一起投递。配置中不再保留未实现的假人/MCC 相关选项。

| 类型 | 文件 | 负责什么及应改位置 |
|---|---|---|
| 改 | `main.py` | `MCAgentPlugin._build` 组装依赖；`initialize`、`terminate` 启停并回收任务。`on_ops_traffic`、`on_mcagent_command`、`_on_mc_event` 和现有四个工具只做输入转换、调用、结果投递。保留 `_run_command` 为唯一管理 RPC 发送点，`_execute_approved` 只接收已取得执行资格的决定。禁止在入口自行判断处罚或直接编排寻路 |
| 改 | `_conf_schema.json` | 仅声明 A 所需配置；与下行默认值一致。不把测试角色、地址和凭据写成正式值 |
| 改 | `mcagent/config.py` | `load_config` 校验管理名单、群和前缀、预算、角色标识、能力开关与本机客户端限制。自主默认每天 `500000` Token，北京时间零点换日。新能力未就绪时关闭，不能阻断旧查询 |
| 改 | `mcagent/ingress.py` | 保留 `TrafficRouter.classify` 的 `llm`、`ops`、`drop` 分类。审批、绑定、授权、明确转发先由程序消费；不能让 ops 回复进入普通模型。未指定群和未知适配器不得因此获得权限 |
| 改 | `mcagent/identity.py` | `IdentityService` 唯一拥有 QQ 与角色关联；保持 `resolve` 和 `map_user` 的旧调用兼容。区分绑定、管理名单、当前在线状态。接收进退服与重连名单；仅唯一在线角色可作为操作对象 |
| 改 | `mcagent/bridge.py` | `Bridge` 处理方向、`#mc`、去重、离线署名、清洗和限速。人工转发与 mono 任务回报分开；同一来源消息只转发一次。不要仅凭文本相同删除正常重复发言 |
| 用 | `mcagent/ratelimit.py` | 继续用 `RateLimiter`，不为每个入口另做限速器 |
| 改 | `mcagent/rules.py` | `CommandPolicy` 解析和规范化指令，按共享策略判断影响类别。未识别的管理操作拒绝，拒绝项不能经审批变为可用 |
| 改 | `mcagent/pipeline.py` | `PolicyEngine.evaluate` 统一产生执行、拒绝或待批决定。改 `_need_approval`：申请人、代办者、服主审批人分别记录，不能沿用请求人的 `ops_identity` 作为默认批准人。普通玩家只可提出受限申请，不冒充管理员 |
| 改 | `mcagent/approval.py` | `ApprovalManager` 是唯一审批状态所有者。保留 `verify_reply` 的 QQ 解析，两端核验后进入同一次持久决定。先记录再执行；不得把独立的内存字典当重启依据 |
| 改 | `mcagent/channels.py` | 保留 `QQPrivateApprovalChannel`，按既有 `ApprovalChannel` 增加 MC 私有投递。任一渠道可达就保留同一申请，只有单端失败不能取消另一端。渠道不决定批准、不执行命令 |
| 用 | `mcagent/small_ai.py` | 仅保留兼容。现有 T1 分支可能调用模型；A 的明确指令、权限判断和审批必须由程序完成。无法确定时按策略拒绝或转服主，不让模型决定放行 |
| 改 | `mcagent/audit.py` | 记录脱敏的申请号、决定、执行与错误类别。不得记录审批凭据、私人内容或令牌，不向人格记忆提供审计数据 |
| 改 | `mcagent/protocol.py` | 统一信封、能力和错误解释。新增方法须完成第 5 节的双端变更；不得另建 `mcagent/link/protocol.py` |
| 用 | `mcagent/link/outbound.py` | 默认 `OutboundLink.request` 和事件回调。核验事件标识能否完整传给上层；缺失时只补传播，不把业务决策写进传输层 |
| 用 | `mcagent/link/server.py` | 保留旧 `LinkServer` 方向及既有连接异常。与默认方向遵守相同的消息和超时语义 |
| 用 | `mcagent/link/client.py` | 保留既有 `LinkClient`；它不是 MCC 玩家客户端，不以它另建默认连接 |
| 用 | `requirements.txt` | 先用当前依赖；确需新增时记录版本、许可、用途及隔离安装结果，不能假设开发机已有依赖等于插件声明了依赖 |

## 3. Python 新职责：`astrbot-plugin/mcagent/`

下表为设计路径，不声称存在同名类或接口。除 `main.py` 外，业务文件不得反向导入插件入口。由入口注入已有限定调用，禁止把整个 AstrBot 上下文传给玩家技能。

| 类型 | 文件 | 输入、输出与限制 | 验收 |
|---|---|---|---|
| 新 | `state.py` | 只负责本地 SQLite 建表、版本迁移、事务和关闭。各业务模块拥有各自记录的读写规则。不得以数据库可读为由共享私人内容 | G02b、G08、G09、M03 |
| 新 | `privacy.py` | 输入发令身份、有效绑定、事项引用、授权对象和实际受众；输出允许检索的范围与可见字段。授权和撤销后即时重算。受众不明只返回公开范围 | G02b、G02c、G11 |
| 新 | `conversation.py` | 接收去重后的真实事件，先调用隐私过滤，再复用陪伴插件和 LivingMemory。输出至原会话或玩家发言。不能过滤时关闭私密召回，不建立第二个人格或全量复制历史 | G02、G02a、G02b、G10 |
| 新 | `queries.py` | 统一查服、名单、本人详情和授权调查读请求。按请求人和用途裁剪返回字段。重连后刷新在线状态；没有可信新数据就标未知 | U01、G02d、G11 |
| 新 | `knowledge.py` | 适配本服清单、版本、来源和快照。精确查询优先，资料不足才查原生知识库和允许的公开来源。维护待核实、已验证、待复核状态；知识不得产生工程指令 | G03a、G03b、U03 |
| 条件 | `recipes.py` | 在许可与数据核对后封装可复用的配方匹配；若已有接口足够，仅由 `knowledge.py` 调用，不另建文件。只算正反查、替代材料、数量与缺料，不执行生产 | G03、U03 |
| 新 | `budget.py` | 仅管理自主、用户、工程三个计量类别与自主额度。按北京时间日期原子预留全部输入和最大输出，结算、跨日及未知用量见第 6 节。不读取工程上下文 | G09、G10 |
| 新 | `autonomy.py` | 使用已有生命周期和事件。由玩家活动、危险、任务、预算决定是否提出目标。安静且无变化时不轮询模型。委托和自主目标进入同一个任务执行器 | G05、G09、G12 |
| 新 | `tasks.py` | 唯一玩家任务状态机。保管任务号、来源、动作范围、停止信号和结果；先检查能力与授权再执行。允许同时查进度与叫停，拒绝第二个改变世界的任务。动作不确定时暂停写入并回查 | G01、G08、G10–G12 |
| 新 | `skills.py` | 声明受限技能、版本、参数、所需权限和可用条件。只能调用已批准的运行版本，候选版本只在隔离环境可用。按任务执行移动、跟随、避险、进食、自身背包和交互。不得直接调用管理 RPC | G01、G04–G08、G10 |
| 新 | `player_client.py` | 本机唯一受限客户端适配器。将受限动作转换为已实测的执行后端能力，回报位移、物品、动作结果和连接状态。按 ADR 0001，后端为根仓库 `mcagent-body/` 的 mineflayer sidecar，MCC 桥接仅作降级通道；后端由配置项选择。区分主动退出与意外断线。不得让上层传任意 HTTP 路径或原始命令 | G01–G08、U06 |
| 条件 | `player_mcp.py` | 按 ADR 0001 暂缓，不作阶段 2 或阶段 6 的依赖。需要时再核对 AstrBot 当前 MCP 注册及调用方向，仅将受限技能接到同一 `tasks.py`，优先以少量高层工具封装 `mcagent-body`，不引入第二套控制面。未完成实际 MCP 工具发现、调用和拒绝试验时该项未通过。2026-12-26 补充：外部 MCP 工具接入走 AstrBot 原生 MCP 客户端加插件侧白名单门，见 [`EXTERNAL-MCP-TOOLS.md`](EXTERNAL-MCP-TOOLS.md)，不改变本项暂缓结论 | G10、G12、U06 |
| 条件 | `vision.py` | 仅对经验证、经授权的当前角色画面做按需采集，返回时间、角色、视角和证据引用。没有真实图像源则报告阻塞；不可把其他人的画面、近似渲染或旧截图当作当次观察 | G03、U06 |

### 复用位置和不能假设的能力

- QQ 标识转换：本机 `astrbot_plugin_unified_id/api.py` 的 `to_uid`、`to_raw`。只有 OpenID 时不能猜数字 QQ 号，也不能把转换成功当作 MC 所有权证明。
- 对话：先验证 `astrbot_plugin_private_companion/companion_v2/conversation/participation.py`、`astrbot_plugin_livingmemory/core/external_api.py` 和 Railgun `core/platform.py` 的 `MinecraftPlatform.publish`、`deliver`。只保留一个 `minecraft` 平台和一个 `/mc` 命令归属；上游不能过滤受众时不送私人数据。
- 知识：先对照 MineAstr `knowledge.py` 的 `KnowledgeCoordinator.recipes` 和 Xc-Star `utils/wiki/main.py`。两者的 AGPL 义务未确认前不复制。上游提交和版本限制见 SPEC 第 4.1 节。不得用上游的 NeoForge 或旧 Fabric 配套模组替换本项目模组。
- 客户端（2026-12-19 按 ADR 0001 修订）：执行后端为根仓库子目录组件 `mcagent-body/`（Node 22 sidecar，只监听 `127.0.0.1:8765`，版本化白名单 HTTP，无通用命令、无任意路径），依赖 `@wp2508/mineflayer@4.42.10` 与 `mineflayer-pathfinder@2.4.5`（MIT，复核包内 LICENSE）。它是根仓库组件，不是另开客户端仓库，也不复制上游仓库代码；提交 `package.json`、`package-lock.json` 与许可清单，`node_modules` 不入库。MCC 候选源文件 `.workbuddy/mono-a/mcc/plugins/mcc-remote-bridge/RemoteBridge.cs` 冻结为降级通道，只读保留、不修改、不提交。已有 `/nav` 不能证明能停止，`/inventory` 不能证明能整理，HTTP 不等于 MCP。

## 4. Fabric：`fabric-mod/src/main/java/com/mcagent/`

| 类型 | 文件 | 职责及限制 |
|---|---|---|
| 改 | `McAgentMod.java` | 继续由 `onInitializeServer` 装配和管理生命周期，`handleRequest` 用 `srv.execute` 进入服务端线程，`dispatch` 只分发已协商方法。不可在游戏线程等待 QQ 批准、网络下载或模型 |
| 改 | `config/ModConfig.java` | 管理测试角色、服主名单、启用条件和配置校验。角色名单不能从聊天绑定推导。同步 `fabric-mod/config/mcagent.example.json` 的非敏感示例 |
| 改 | `mc/McCompat.java` | 隔离 26.3 版本相关调用，统一识别真实 mono，不再固定返回非机器人。身份以服务端角色和预设名单为准，不声称可防同名冒用 |
| 改 | `mc/EventHooks.java` | 保留聊天、进入、离开、死亡事件；使用同一角色识别和稳定事件标识。审批、绑定和授权不作为普通聊天事件发布 |
| 改 | `mc/McQueryService.java` | 沿用状态、在线名单、玩家详情和广播；依据允许范围返回字段。找不到在线玩家不等于有离线快照。查询不能转移物品 |
| 改 | `guard/CommandPolicy.java` | 与 Python 读取一致的命令分级和参数限制。启动时核对实际加载的策略版本，不能只比较源码副本 |
| 改 | `guard/CommandGuard.java` | 统一判断真人直输和委托命令的允许范围，检查来源、目标、参数、有效期与批准关联。现有证明格式检查不能替代真实决定。无许可不执行 |
| 改 | `mc/CommandRunner.java` | 管理委托的唯一命令执行器。保留 Brigadier 解析和结果捕获。按固定操作号去重；同号不同请求拒绝。复查执行主体，不能借服主代办提升权限 |
| 新 | `mc/PlayerCommandGate.java` | 只管真人发起的管理指令。区分服主直输、其他管理员与普通玩家；允许的原生命令放行一次，待批的在生效前取消原执行并形成申请。批准后不得同时重放原输入和另发一次 RPC |
| 新 | `mc/PrivateCommands.java` | 注册 MC 绑定、逐项授权和服主专用审批入口，按服务端发令角色产生私有事件并作私有回应。不在这里另建审批状态机 |
| 新 | `mc/RegistrySnapshot.java` | 提取本服模组、物品、标签和配方版本及分页快照。游戏线程只读取必要状态，离开游戏线程后只用不可变副本。不得处理 QQ、RAG 或缺料对话 |
| 新 | `mc/ScopedObservation.java` | 校验家园和调查的对象、动作、区域、有效期及撤销。仅返回已授权的实际数据，不把未加载区域报告为空，不赋予移动物品或处罚权 |
| 改 | `protocol/Protocol.java` | 只宣告可用能力。旧端未协商的新能力返回不可用；不能按文档示例推定已经支持 |
| 用 | `protocol/Capabilities.java`、`protocol/Envelope.java`、`protocol/RpcException.java` | 复用版本协商、信封与错误表达。只在协议变更需要时补充相应用例 |
| 用 | `link/Link.java`、`link/LinkServer.java`、`link/LinkClient.java`、`link/TlsSupport.java` | 传输、生命周期和兼容方向，不承载审批决定或模拟玩家动作 |
| 用 | `audit/ModAuditLog.java` | 保留服务端实际拒绝和执行记录，脱敏后与插件操作号对应，不保存私聊和审批凭据 |

**真人直输验证先于实现承诺。** 先查本地 26.3 依赖是否给出能在执行前取消的入口，并用隔离服验证原生权限不变。若没有，先报告可选接入点及兼容性，不预设某个 Fabric 事件一定存在。确需 Mixin 时，条件路径为 `fabric-mod/src/main/java/com/mcagent/mixin/PlayerCommandMixin.java` 和 `fabric-mod/src/main/resources/mcagent.mixins.json`，在已有 `fabric-mod/src/main/resources/fabric.mod.json` 登记；仅把来源和取消决定交给 `PlayerCommandGate.java`。禁止全局改写控制台、模组内部、命令方块或数据包的独立执行路径。

## 5. 协议文件与跨端约定

两个仓库各有 `protocol/PROTOCOL.md`、`protocol/command-policy.json`、`protocol/fixtures/envelopes.json`。任何协议变化须同时更新两份说明和对应样例。策略另有打包资源 `fabric-mod/src/main/resources/mcagent/command-policy.json`。三份策略要一致；`McAgentMod.loadPolicy` 优先加载外部配置，测试要核对实际加载内容，不能覆盖正式服策略。

| 状态 | 方法或事件 | 所属文件与最少语义 |
|---|---|---|
| 已有 | `status.get`、`players.list`、`player.get`、`chat.send`、`command.exec` | `McAgentMod.java` 分发给查询或命令执行器。前三项只读；后两项写操作超时后不得自动重发 |
| 已有 | `chat`、`player.join`、`player.leave`、`player.death` | `EventHooks.java` 发送，`main.py` 分流。补事件号、服务器、连接代次和角色标识；断线后旧状态不能充当新在线证据 |
| 协议预留 | `approval.prompt`、`approval.reply` | `channels.py` 与 `PrivateCommands.java`。提示含申请号、申请人、对象、动作、参数、到期时间；回复关联同一申请号与决定。发令身份来自服务端，不从正文读取 |
| 协议预留 | `registry.manifest`、`recipe.get`、`world.query` | `RegistrySnapshot.java`、`ScopedObservation.java` 与 `knowledge.py`、`queries.py`。快照含服务端、版本、来源；调查含授权引用、范围与有效期。仅从实际检查过的授权取回数据 |
| A 版拟新增，非现有 API | `registry.page`、`admin.request`、`identity.bind`、`privacy.grant` | 分别用于固定版本的分页读取、已拦截的真人申请、MC 单端绑定、指定事项和受众的授权。后三者由 Fabric 发私有事件给插件；需回复时增加定向私有结果，禁止复用公屏广播 |

新增协议项先在两端规范写清方向、能力版本、必填字段、错误、超时和重放规则，新增两端同名 `protocol/fixtures/mono-a.json` 作为一致性样例，再写对应实现。未完成协商时禁用有关能力，不回退成任意命令。写请求只发一次；同号同内容返回已有状态，同号不同目标或参数拒绝。读请求按旧协议最多重试一次。

## 6. 数据归属和失败恢复

使用 `main.py` 现有 `_resolve_data_dir` 解析插件数据目录。测试必须指向独立临时目录，不得读取或复制真实数据。下表为 A 版设计；新增数据库 `mono-a.sqlite3` 仅在隔离测试或获准启用后由程序创建，不写入源码树。不另装数据库服务。

| 文件或记录 | 唯一写入者 | 一致性与恢复 |
|---|---|---|
| 已有 `mapping_overlay.json`、`pending_mapping.json` | `identity.py` | 旧单值读取为单元素集合，保留其他关联。写入前检查全局冲突；原子替换，迁移失败保留旧文件。测试用合成旧数据。无可靠最近登录记录时不猜署名 |
| 数据库 `consent` | `privacy.py` | 只存本人身份引用、事项引用、授权受众和关联版本，不存私聊正文。失去绑定后不可跨端使用，重绑不得恢复旧授权。MC 公屏实际受众含转发群 |
| 数据库 `approval` | `approval.py` | 申请号唯一。写入规范请求、请求人与代办者、目标、到期时间和决定。两端只允许一次从待批转为批准或拒绝。执行前原子取得执行资格。重启使旧待批失效，已发出未确认的仅核对；不保存明文审批码 |
| 数据库 `task` | `tasks.py` | 任务号唯一，记录技能版本、目标、状态、最后已核实步骤和停止标记。写动作前记意图，成功后记实际结果。断线时不自动重复丢物或拨杆。已停止任务不得自动恢复 |
| 数据库 `usage` | `budget.py` | 按日期、类别和调用号记录预留及实耗。事务内核对余额并预留，含系统提示词、历史、工具说明、视觉和最大输出。未知用量保留预留，重启不重发额度；跨日结算记原预留日。工程用量仅收独立统计，不共享会话 |
| 数据库 `snapshot` | `knowledge.py` | 按服务器与版本写入暂存快照，完整校验后再切换当前版本。失败继续提供有时间标记的旧数据。沿用原生知识库，不重建共享库，不复制 RP 原文 |
| 既有审计目录 | `audit.py`、`ModAuditLog.java` 各写各端 | 以申请号、任务号或操作号关联，不能拿审计日志代替审批状态，也不能让普通人格读取 |

**审批与执行是两件事。** 当前 `_run_command` 每次生成新键，Java `CommandRunner` 仅有进程内缓存。A 版应在第一次执行前固定操作号并持久记录，同一申请不生成第二个执行号。崩溃后若无法判断是否已发出，按结果未知处理，不许靠重发求证。不能承诺网络故障下必定成功一次。正常获批执行一次，异常时最多一次。

## 7. 四条必须跑通的路径

1. **玩家聊天和绑定。** `ingress.py` 先识别专用消息。指定群 `/mc bind Steve` 或游戏命令由 `identity.py` 直接处理，不需好友、绑定码或对端确认。普通 `#mc` 才走 `bridge.py`。唯一在线角色用于实际操作，全部离线且有记录时仅用最近登录署名。MC 公屏单次转发；副本和 mono 自身发言不触发新对话。私人内容逐项授权，本人可在 QQ 或 MC 任一端发起；只授权一群时不能用于 MC 公屏。
2. **处罚审批。** 服主本人 MC 直输保留原生权限检查。其他管理员直输先经 `PlayerCommandGate.java`；服主委托 mono 也不豁免。所有处罚先审批。`pipeline.py` 形成申请，`approval.py` 建立唯一记录，`channels.py` 双端投递。任何一端有效决定即结束竞态，执行前复核参数、身份和期限。拒绝、超时、无决定均执行 0 次。结果只送授权受众，不向公屏或原普通群回送审批详情。
3. **本服知识。** `knowledge.py` 先检查本服快照，必要时通过现有连接读注册表与配方。查表和算缺料不用模型。再查已验证资料，最后才按需查公开来源。记录来源和适用版本，不能由学习结果启动 DS、增加权限或写程序。
4. **去松林站。** QQ 委托经身份和范围检查后，`tasks.py` 占用唯一写任务；`skills.py` 按允许的已登记地点调用 `player_client.py`。危险和叫停信号直接中止，不排在模型请求之后。到达后核实位置与停留，客户端用玩家身份发言，原 QQ 会话只收到一次回报。游戏动作与核对不调用模型，理解和汇报合计最多 2 次。完整标准见 G12。

## 8. 文件级测试与交付顺序

下表 Python 路径相对 `astrbot-plugin/tests/`，Java 路径相对 `fabric-mod/src/test/java/com/mcagent/`。加号表示拟新增；未标加号的是基线文件。只新增断言，不削弱旧预期。标为“实机”的部分不能用替身代替。（2026-12-26 注：此表为 A 版初始交付顺序快照，部分“拟新增”测试文件后来已建立、路径或有调整，且执行层测试主要在根仓 `mcagent-body/test/*.test.js`。日常只跑相关测试，全量测试需服主批准；最新测试清单与实机证据以 dev-log 为准。）

| PLAN | 验收 | Python 文件 | Java 文件及实机证据 |
|---|---|---|---|
| 1 | 基线、配置和协议 | `test_config.py`、`test_link.py`、`test_outbound.py`、`test_protocol.py`、+`test_state.py` | `EntrypointTest.java`、`config/ModConfigTest.java`、`link/LinkServerTest.java`、`protocol/ProtocolTest.java`；检查三份策略和双端样例 |
| 2 | G01、G08、U06 | +`test_player_client.py` | 实机：登录、发言、移动、停止、重连各 3 次，主动退出后 60 秒不重连 |
| 3 | G02、G02a、G02b、G02c、G02d、U01、U02 | `test_identity.py`、`test_bridge.py`、+`test_privacy.py`、+`test_conversation.py`、+`test_queries.py` | +`mc/EventHooksTest.java`；实机：在线名单、真正的角色发言、转发不重复、检索及模型输入无越权内容 |
| 4 | M01、M02、M03、G11、U05 | `test_rules.py`、`test_pipeline.py`、`test_approval.py`、`test_channels.py`、+`test_approval_recovery.py` | `guard/CommandGuardTest.java`、`guard/CommandPolicyTest.java`、+`mc/PlayerCommandGateTest.java`、+`mc/ScopedObservationTest.java`；实机：真人直输及两类并发各 10 轮，断线不重发 |
| 5 | G03、G03a、G03b、G09、U03 | +`test_knowledge.py`、+`test_budget.py`、+`test_autonomy.py` | +`mc/RegistrySnapshotTest.java`；实机：配方变更和真实截图。`10000` 只作模拟预算，另验默认值与覆盖值 |
| 6 | G04、G05、G06、G07、G08、G10、G12、U06 | +`test_tasks.py`、+`test_skills.py`、+`test_isolation.py`、+`test_player_mcp.py`、+`test_vision.py` | 实机：G04 独立 10 轮，G12 独立 5 轮，每轮 120 秒内完成；其余按 SPEC。保留每轮前后状态和耗时 |
| 7 | 全部 A 版 | 逐项对照 SPEC 第 5 节复跑，标注版本与工作区差异 | 交脱敏证据给验收助手独立复核。U04 和 B、C 的其他部分不计为 A 版完成项 |

**第一批工作：** 先登记三仓差异与复用清单，复核协议和旧测试；检查 MCC 执行限制。仍受限时记为阻塞，不重试，先做阶段 3 的 `test_identity.py`、`identity.py`：用合成旧单角色记录验证新增第二角色、冲突、解绑、换号、全部离线和重启。不要一次性创建全部计划文件。每阶段按 PLAN 交付脱敏证据、改动路径、待验证项和恢复方法。
