# MC Agent（AstrBot × Minecraft 26.3）

两个独立仓库，同机/跨机均可部署（默认按跨机设计）：

- [`astrbot-plugin/`](https://github.com/Banami873/mcagent-astrbot-plugin) — AstrBot 插件（Python，独立仓库）：LLM、工具、规则/小 AI 审查、审批、QQ 互通、知识。
- [`fabric-mod/`](https://github.com/Banami873/mcagent-fabric-mod) — Fabric 服务端模组（Java 25，独立仓库）：数据与状态守卫、命令守卫、审计、事件上报与只读查询、QQ/审批链路和注册表导出。模组不执行假人，mono 角色由 `mcagent-body` 扮演。
- [`mcagent-body/`](mcagent-body/) — 根仓库组件（Node 22 sidecar，只监听 `127.0.0.1`）：mono 的游戏角色执行层，mineflayer 后端（ADR 0001/0002，当前默认执行后端，不再是早期 MCC 桥接方案）。
- [`docs/`](docs/) — 需求文档、跨机设计、里程碑计划、进度记录。

## 当前状态（2026-12-27 更新）

- 三个代码仓库各自独立：`astrbot-plugin`（AstrBot 插件）、`fabric-mod`（Fabric 模组）、根仓（含 `mcagent-body` 执行层与文档）。`astrbot-plugin` 配置了 post-commit 钩子，每次提交（不分分支）都会把改动同步到本机 AstrBot 插件目录（只同步文件、不重载插件）。
- **执行层已落地**：`mcagent-body` 实现了 35 个 L1 原子能力、11 个 L2 基本动作、18 个内置任务（`move.to`、`inventory.unload`、`woodcut.gather`、`terrain.flatten`、`build.structure`、`build.design`、`place.station`、`craft.item`、`smelt.item`、`mine.collect`、`storage.deposit`、`storage.withdraw`、`storage.organize`、`farm.harvest`、`breed.animals`、`shear.sheep`、`ensure.item`、`item.give`）和任务内核；另有常驻自保反射（默认撤离，自动反击需显式开启）。模型主入口是 `mc_actions` / `mc_do` / `mc_observe` / `mc_task` / `mc_place` / `mc_status`；`mc_character` 已从模型工具表移除，原角色动作并入 `mc_do`，长期目标设置/暂停/恢复并入 `mc_focus_end`；专注/自主发言另有 `mc_tell_user`，开启 `features.knowledge` 时另有 `mc_knowledge`（本地配方与缺料、经验记录查询）。
- **并发与契约约束**：任务在跑或被自保占用时，模型直接发的单步写动作会被拒绝并告知占用者；容器操作要先 `open` 拿窗口编号再取放关闭；需要工作台的 3×3 配方要显式指定工作台位置或搜索半径，2×2 手搓不受限。
- **验证口径**：各包单测与实机记录持续更新，具体最近验证结果看 [`docs/features/mono-gameplay/dev-log.md`](docs/features/mono-gameplay/dev-log.md) 与 [`TODO.md`](docs/features/mono-gameplay/TODO.md)，不写死容易过期的测试计数。架构审查与重构记录见 `docs/features/mono-gameplay/ARCH-REFACTOR-REPORT-2026-12-26.md` 和 `ARCH-REFACTOR-PLAN-2026-12-26.md`。
- **日志位置**：sidecar 日志默认写 `mcagent-body/logs/body.log`（相对启动目录，可用环境变量 `MCAGENT_LOG_FILE` 改路径，单文件超 5MB 轮转到 `.1`）；插件审计写 AstrBot 的 `data/plugin_data/astrbot_plugin_mcagent/audit/audit-YYYY-MM-DD.jsonl`；AstrBot 自身日志在 `data/logs/`。
- 部署：`docs/deploy-minekuai.md`；早期基线验收要求见 `docs/progress-2026-12-18.md`（历史快照，其中测试数字与状态不代表当前代码）。

## 快速入口

- [需求基线（最高依据）](docs/features/mono-gameplay/REQUIREMENTS-BASELINE.md)：服主访谈定稿的需求、边界、优先级与防漂移规则；其它文档与它冲突时以它为准
- [镜像实机测试对照表（2026-12-27）](docs/features/mono-gameplay/MIRROR-TEST-CHECKLIST-2026-12-27.md)：先回归本轮改动，再跑智能高效端到端
- [流程经验教训（2026-12-27）](docs/features/mono-gameplay/LESSONS-2026-12-27.md)：核对版本、场景化问需求、并行施工与测试退出码、插件提交同步工作树、文档防漂移
- [战斗引擎切换（2026-12-27）](docs/features/mono-gameplay/PVP-ENGINE.md)：接入 `@nxg-org/mineflayer-custom-pvp`（跳劈/侧移/受击后撤），26.3 攻击包补丁与回退行为
- 总体设计（主线与模块归位）：`docs/features/mono-gameplay/UNIFIED-DESIGN-2026-12-27.md`
- 本机部署与调试手册（端口、启动、日志、排障）：`docs/deploy-debug.md`
- 跨机部署说明：`docs/cross-machine.md`
- 协议规范：[astrbot-plugin/protocol/PROTOCOL.md](https://github.com/Banami873/mcagent-astrbot-plugin/blob/main/protocol/PROTOCOL.md)（副本在 [fabric-mod/protocol/](https://github.com/Banami873/mcagent-fabric-mod/tree/main/protocol)）
- 命令分级表：[astrbot-plugin/protocol/command-policy.json](https://github.com/Banami873/mcagent-astrbot-plugin/blob/main/protocol/command-policy.json)
