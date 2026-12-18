# MC Agent（AstrBot × Minecraft 26.3）

两个独立仓库，同机/跨机均可部署（默认按跨机设计）：

- [`astrbot-plugin/`](astrbot-plugin/) — AstrBot 插件（Python）：LLM、工具、规则/小 AI 审查、审批、QQ 互通、知识。
- [`fabric-mod/`](fabric-mod/) — Fabric 服务端模组（Java 25）：数据、命令守卫、假人执行器、注册表导出。
- [`docs/`](docs/) — 需求文档、跨机设计、里程碑计划、进度记录。

## 当前状态（2026-12-19 晨）

- 设计：`docs/requirements-v0.2.md` + `docs/cross-machine.md`（跨机修订）。
- 插件：核心 + AstrBot 入口 + 协议 v1 已完成，63 个测试通过；`astrbot-plugin` 已配置 `post-commit` 钩子，每次提交自动同步到 `E:\Githubs\AstrBot\data\plugins\astrbot_plugin_mcagent`。
- 模组：已用本机 JDK 25 + Gradle 9.8.2 对齐 Fabric 26.3 官方模板并**编译打包通过**（15 个单测通过，产物 `fabric-mod/build/libs/mcagent-0.1.0.jar`），尚未在真实服务端启动验证。
- 需要人工验收的事项见 `docs/progress-2026-12-18.md` 第 2 节。

## 快速入口

- 跨机部署说明：`docs/cross-machine.md`
- 协议规范：`astrbot-plugin/protocol/PROTOCOL.md`（副本在 `fabric-mod/protocol/`）
- 命令分级表：`astrbot-plugin/protocol/command-policy.json`
