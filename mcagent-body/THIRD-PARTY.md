# 直接依赖与许可

`mcagent-body` 通过 npm 依赖使用上游库；移植的上游源码文件（Blockhead、minecraft-agent-harness，均 MIT）保留原版权与文件头，逐文件登记见根仓 `THIRD-PARTY.md` §2.1、§2.7。`node_modules` 不入库。

| 包 | 锁定版本 | 许可 | 用途 | 说明 |
|---|---|---|---|---|
| `@wp2508/mineflayer` | `4.42.10` | MIT | 协议级 bot 框架（登录、移动、背包、事件）；自带 26.3/协议 777 修补栈 | 官方 mineflayer 发布止于 26.1（协议 775），26.3 需 `client_tick_end` 补丁（`PrismarineJS/mineflayer#4189`）。上游原生支持 26.3 后切回官方包并删除本条 |
| `mineflayer-pathfinder` | `2.4.5` | MIT | A* 寻路、`goto`、`follow`、`setGoal(null)` | 停止能力的直接来源 |
| `mineflayer-tool` | `1.2.0` | MIT | 自动选最佳工具（`bot.tool.equipForBlock`） | L1 `select_tool` 优先实现，失败/不可用回退 `bestHarvestTool` |
| `mineflayer-collectblock` | `1.6.0` | MIT | 接近→挖掘/拾取（`bot.collectBlock.collect`） | L1 `collect` 优先实现；`woodcut` 底层后续迁移 |
| `mineflayer-pvp` | `1.3.2` | MIT | 跟随攻击（`bot.pvp.attack/stop`） | L1 `attack` 优先实现；敌对名单/范围仍由 scope 校验 |
| `mineflayer-auto-eat` | `5.0.3` | MIT | 自动进食（`bot.autoEat.enableAuto/eat`） | spawn 后开启后台反射；L1 `eat` 优先实现 |
| `mineflayer-armor-manager` | `2.0.1` | MIT | 自动穿甲（`bot.armorManager.equipAll`） | L2 `equip` 未指定物品时的护甲槽实现 |
| `mineflayer-crafting-util` | `0.5.0` | MIT | 多级合成链规划（`bot.craftingUtil` 规划合成依赖树） | 任务 `ensure.item` 的配方规划；只读取其规划结果，执行仍走现有 `craft` 能力 |
| `zod` | `3.25.76` | MIT | 运行时 schema 校验 | `src/terrain/schema.js`、`src/building/schema.js` |
| `vec3` | `0.1.10` | BSD-3-Clause | 向量类型 | mineflayer 与 `src/skills/l2/perception.js`、`src/terrain/verification.js` 直接使用 |
| `prismarine-world` | `3.7.0` | MIT | 世界射线迭代器 | `src/skills/l2/perception.js` 的 `RaycastIterator` |

- `prismarine-viewer` 未安装（视觉项未启用，验收另认定）。
- 安装核对（2026-12-20）：`npm view` 显示上述 5 包 `license = MIT`，版本按 ADR 0002 §3 基线锁定并写入 `package.json` / `package-lock.json`。
- 兼容要求：`@wp2508/mineflayer` 依赖 `engines.node >= 22`（开发机 Node `v22.23.4`）；`mineflayer-auto-eat@5.0.3` 为 ESM（`type: module`），在 Node 22 下由 `require()` 加载，内部 `loader` 会加载其 `@nxg-org/mineflayer-util-plugin` 依赖。
- 加载时机：`session._connect()` 先加载 pathfinder；其余插件依赖 `bot.version/registry`，在 `inject_allowed`（或首次 `spawn`）后再加载，避免连接前构造失败。

许可与保留声明：上述包随 `node_modules` 分发的 `LICENSE` 文件保持原样，不在本仓库内改写或删除；移植文件（Blockhead、minecraft-agent-harness）保留原版权声明与 SPDX 文件头，逐文件清单见根仓 `THIRD-PARTY.md` §2.1、§2.7。
