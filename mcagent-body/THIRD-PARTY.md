# 直接依赖与许可

`mcagent-body` 只通过 npm 依赖使用上游，不复制上游仓库代码。`node_modules` 不入库。

| 包 | 锁定版本 | 许可 | 用途 | 说明 |
|---|---|---|---|---|
| `@wp2508/mineflayer` | `4.42.10` | MIT | 协议级 bot 框架（登录、移动、背包、事件）；自带 26.3/协议 777 修补栈 | 官方 mineflayer 发布止于 26.1（协议 775），26.3 需 `client_tick_end` 补丁（`PrismarineJS/mineflayer#4189`）。上游原生支持 26.3 后切回官方包并删除本条 |
| `mineflayer-pathfinder` | `2.4.5` | MIT | A* 寻路、`goto`、`follow`、`setGoal(null)` | 停止能力的直接来源 |

安装前核对（2026-12-19）：`npm view` 显示两者 `license = MIT`，`@wp2508/mineflayer` 声明 `engines.node >= 22`，开发机为 Node `v22.23.4`。

L1 阶段按项增加（逐项冒烟通过后才写入依赖）：`mineflayer-collectblock`、`mineflayer-pvp`、`mineflayer-tool`、`mineflayer-auto-eat`、`mineflayer-armor-manager`、`prismarine-viewer`，均为 MIT，版本在启用时锁定。

许可与保留声明：上述包随 `node_modules` 分发的 `LICENSE` 文件保持原样，不在本仓库内改写或删除；本仓库自身代码不包含上游源码副本。
