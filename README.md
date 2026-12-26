# MC Agent（AstrBot × Minecraft 26.3）

两个独立仓库，同机/跨机均可部署（默认按跨机设计）：

- [`astrbot-plugin/`](https://github.com/Banami873/mcagent-astrbot-plugin) — AstrBot 插件（Python，独立仓库）：LLM、工具、规则/小 AI 审查、审批、QQ 互通、知识。
- [`fabric-mod/`](https://github.com/Banami873/mcagent-fabric-mod) — Fabric 服务端模组（Java 25，独立仓库）：数据、命令守卫、假人执行器、注册表导出。
- [`mcagent-body/`](mcagent-body/) — 根仓库组件（Node 22 sidecar，只监听 `127.0.0.1`）：mono 的游戏角色执行层，mineflayer 后端（ADR 0001；不是独立仓库）。
- [`docs/`](docs/) — 需求文档、跨机设计、里程碑计划、进度记录。

## 当前状态（2026-12-19 更新）

- 设计：`docs/requirements-v0.2.md` + `docs/cross-machine.md`（跨机修订）。
- 插件：核心 + AstrBot 入口 + 协议 v1 已完成，**68 个测试通过**；新增 `link.mode=client`（默认，插件主动连模组，与 `astrbot_plugin_minecraft_adapter` 同方向）与旧 `mode=server` 并存；`astrbot-plugin` 已配置 `post-commit` 钩子，每次提交自动同步到 `E:\Githubs\AstrBot\data\plugins\astrbot_plugin_mcagent`。
- 模组：已用本机 JDK 25 + Gradle 9.8.2 对齐 Fabric 26.3 官方模板并**编译打包通过**（**30 个单测**，产物 `fabric-mod/build/libs/mcagent-0.1.0.jar`）；新增 Netty WS 服务端 `LinkServer`（默认 `link.mode=server`，模组监听、插件拨入），旧 `LinkClient` 保留为 `mode=client`；尚未在真实服务端启动验证。
- 部署：`docs/deploy-minekuai.md` 已按新方向重写（面板服需多分配一个 TCP 端口）。
- 需要人工验收的事项见 `docs/progress-2026-12-18.md` 第 2 节。

## 快速入口

- 跨机部署说明：`docs/cross-machine.md`
- 协议规范：[astrbot-plugin/protocol/PROTOCOL.md](https://github.com/Banami873/mcagent-astrbot-plugin/blob/main/protocol/PROTOCOL.md)（副本在 [fabric-mod/protocol/](https://github.com/Banami873/mcagent-fabric-mod/tree/main/protocol)）
- 命令分级表：[astrbot-plugin/protocol/command-policy.json](https://github.com/Banami873/mcagent-astrbot-plugin/blob/main/protocol/command-policy.json)
