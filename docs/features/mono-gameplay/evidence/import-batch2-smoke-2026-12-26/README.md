# 第二批导入实机冒烟证据（2026-12-26）

- **环境与范围**：隔离测试服 `127.0.0.1:25575`（26.3、survival、Easy），控制台桥接 `127.0.0.1:25576`；仅直连 sidecar HTTP 与能力执行器探针，未启动或重载 AstrBot，未走 QQ 对话端到端链路。农田三格耕地外围有服主放置的石圈。
- **被测代码**：本地 main `19a9d88`（畜牧元数据兜底）、`12646ca`（`collect` 开捡前等待掉落物实体）、`ccf629d`（`move` 已到范围直接到达、空路径非成功状态收口）、`6d43b4b`（`farm.harvest` 产物入包增量轮询），以及第二批导入提交 `ec3fa56`/`b337f3f`/`473d719`/`14b1166`/`472b15a`。
- **能力启用**：sidecar 与探针均通过 `MCAGENT_CAPABILITIES` 显式启用 `container_open/take/put/close`、`crop_state/till/plant`、`entities/feed_animal/shear`、`craft_plan`（默认关闭未改）。

## 文件说明

- `results-tasks.json`：13 个任务场景原始结果（目录、仓储 3 项、农业 2 项、畜牧 3 项、补齐物品 4 项）。
- `results-caps.json`：18 个新增能力探针结果（统一回执外壳、容器窗口编号正负例、作物读取、耕地播种、合成规划、实体读取）。

## 关键结论

- **任务场景 13/13 通过**：目录 14 个任务齐全；`storage.deposit`（苹果 5→2）、`storage.withdraw`（2→4）、取不足 `blocked missing_materials`；`farm.harvest` 三格全部收割并补种（每格 `product_delta=1`）、无成熟作物 `blocked target_not_found`；`shear.sheep` 剪毛成功（羊毛 +1）、无剪刀 `blocked no_tool`；`breed.animals` 喂一对牛后幼崽 +1（`baby_delta=1`）；`ensure.item` 合成链 `oak_planks → stick → stone_pickaxe` 用工作台成功、已有物品 `already_satisfied`、缺料 `blocked missing_materials` 带基础材料清单、未给区域且需工作台 `blocked station_required`。
- **能力探针 18/18 通过**：全部回执满足 `{ok, reason, state}` 且 `state` 不含 `ok/reason/verified`；`container_open` 返回 `window_id`，缺 `window_id` 报 `invalid_params`、编号不符与关窗后旧编号报 `no_open_window`、无授权区域报 `out_of_scope`；`crop_state` 读到 3 株成熟小麦；`till` 把泥土耕成耕地、`plant` 播种成功；`craft_plan` 返回 `status=complete`、3 步、`requires_crafting_table=true`，未知物品报 `item_not_found`；`entities` 读到 5 个实体，无授权区域报 `out_of_scope`。
- **冒烟发现并修复的问题**：
  - 26.3 实体元数据缺 `metadataKeys` 导致幼崽统计为 0、已剪毛羊误判可剪 → `primitives/livestock.js` 增加实测索引兜底（幼年 16、羊羊毛/剪毛位 18），补单测。
  - `dig` 后立刻 `collect` 时掉落物实体尚未进入客户端实体表，`collect` 返回空列表导致 `farm.harvest` 误判无产物增量并永久跳过该格 → `collect` 在视野无掉落物时短暂等待（上限 600ms）。
  - 角色站在耕地（0.9375 格高）上后脚底 `floor(y)` 落在方块内，pathfinder 无法从该节点寻路导致 `stuck` → `session.move` 在目标已在范围内时直接到达，空路径非成功状态重试一次后收口 `no_path`；`farm.harvest` 另对产物入包增量做 800ms 内轮询。
- **已知限制**：`plant` 仍要求“作物方块出现且种子数减少 1”，实机若播种瞬间捡到种子可能误报（本次干净场景 3 次复跑未复现）；`breed.animals` 等待幼崽时间固定 12000ms；未覆盖 `smelt.item`、`mine.collect` 与自动反击实机验证。
- **环境收尾**：测试用动物、掉落物与箱子内容已清理，测试角色已下线，sidecar 已停止；服主石圈、耕地、箱子、工作台与测试平台保留。
