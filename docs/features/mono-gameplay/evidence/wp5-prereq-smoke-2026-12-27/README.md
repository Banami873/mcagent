# WP5 前置任务实机冒烟证据（2026-12-27）

- **环境**：隔离测试服 `127.0.0.1:25575`（控制台 HTTP `127.0.0.1:25576`、模组 WS `127.0.0.1:18765`）；sidecar 临时端口 `8766`（`MCAGENT_CAPABILITIES` 含全部 35 项能力，角色 `Mono_official`，连接 `127.0.0.1:25575`）；AstrBot 仍为 12:06 前运行中的进程（已加载插件 `ac4818b`，内存配置指向 `8766`），本轮未重载、未改运行配置，插件链路在测试服启动后自动重连。
- **被测代码**：根仓 `0725eb4`（执行层 `mcagent-body`），任务内核与三个内置任务 `mine.collect`、`smelt.item`、`storage.deposit`、`storage.withdraw` 均未改动。
- **测试方式**：直连 sidecar HTTP `POST /tasks/run`，显式传入授权范围 `scope.regions=[{id:"smoke_zone",min:{x:7,y:120,z:7},max:{x:17,y:123,z:15}}]`；用测试服控制台在 `(8..16,120,8..14)` 搭石头平台并放置箱子 `(8,121,10)`（16 个苹果）、熔炉 `(12,121,10)`、铁矿 `(14,121,10)`，给角色 `stone_pickaxe` 1 把、`coal` 8 个，角色 tp 到 `(10.5,121,10.5)`。结果明细见 `results.json`。

## 通过

| 场景 | 请求 | 关键结果 |
| --- | --- | --- |
| `mine.collect` 采矿并核对入包 | `{region:"smoke_zone",block:"iron_ore",count:1}` | `succeeded`：`mined=1`、`picked=1`、`verified=true`；站点 `(14,121,10)` 回读 `after_block="air"`、`inventory_before=0`→`inventory_after=1`、`collect_confirmed=true`、`picked_delta=1` |
| `smelt.item` 找熔炉烧炼并核对产物 | `{region:"smoke_zone",item:"raw_iron",count:1,fuel:"coal"}` | `succeeded`：找到熔炉 `(12,121,10)`，`smelted=1`、`fuel="coal"`、`fuel_used=1`，`before.input=1/output=0` → `after.input=0/output=1`，`output="iron_ingot"`、`output_increased=1`、`verified=true` |
| `storage.deposit` 存入并回读 | `{region:"smoke_zone",item:"iron_ingot",count:1}` | `succeeded`：箱子 `(8,121,10)`，`deposited=1`，`before.inventory=1/container=0` → `after.inventory=0/container=1`，`inventory_delta=-1`、`container_delta=1`、`containers_checked=1` |
| `storage.withdraw` 取出并回读 | `{region:"smoke_zone",item:"iron_ingot",count:1}` | `succeeded`：箱子 `(8,121,10)`，`withdrawn=1`，`before=0` → `after=1`、`increment=1`、`verified=true`、`containers_checked=1` |

## 未验证

- 跨容器多趟存取、缺料/满箱阻塞、找不到熔炉/箱子等负例本轮未重跑（上一批导入冒烟已覆盖，见 `evidence/import-batch3-smoke-2026-12-26/README.md`）。
- 经插件对话端到端提交这三个任务（本轮只直连 sidecar HTTP，未经过模型工具与插件任务表）。

## 环境收尾

- 测试平台与放置的箱子/熔炉/铁矿已用 `fill ... air` 清除，掉落物 `kill @e[type=item]` 清理，角色背包 `clear` 清空并 tp 回 `(-44.5,72,10.5)`；测试服与临时 sidecar 在后续收尾中停止。
