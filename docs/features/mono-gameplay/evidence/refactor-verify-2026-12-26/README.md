# 架构重构实机复测证据（2026-12-26）

- **环境与范围**：隔离测试服 `127.0.0.1:25575`（26.3、survival、难度 Easy），仅直连 sidecar HTTP 与能力执行器探针，以及 Python 直接调用插件 `PlayerClient`。未启动或重载 AstrBot，未走 QQ 对话端到端链路。
- **被测代码**：根仓 `cb2493d`（返回形状统一）、`d38b430`（隐式依赖显式化）、`76cb977`（文档），以及复测前补修的 `f3198da`（`craft.item` 结果改读 `state`）和文档修正 `8f923c1`。
- **总判定入口**：`summary.json`（各场景通过/失败/未验证、回执摘录与未覆盖清单）。

## 文件说明

- `results-tasks.json`：内置任务首轮结果（含伐木高树干失败与短树补测、建造首轮北缘失败、合成首轮通过、整平首轮圈入基岩失败）。
- `results-retry.json`：容器关窗后背包核对、建造平台中央复测通过、整平避开基岩（区域 `min.y=89`）复测通过。
- `results-l2-admission.json` 与 `plugin-busy.json`：L2 容器窗口编号负例与正例、显式工作台/放置参数、忙时 409 准入及插件 `PlayerClientError` 中文消息原文。
- `results-capability-probe.json`：直连 `Session` + `createCapabilityExecutor` 的 `sort`/`interact`/`select_tool`/`collect`/`eat`/`follow` 完整回执与外壳校验。

## 关键结论速览

- **通过**：`craft.item`（`crafted=1`）、`build.structure`（8 块全放并核对）、`terrain.flatten`（挖 10 填 24、复核 49 列）、容器窗口编号全契约（含关窗后背包数量核对）、显式工作台与显式放置、忙时写准入 409 与插件中文提示（只读 `observe` 不受影响）、7 类原子能力的 `confirmed` 与统一回执形状。
- **未通过（非本轮回执重构引起）**：`woodcut.gather` 对单棵 4 格高直树干在第 3 格报 `no_path`（移动目标 y 取原木自身高度、range=2 导致地面站位三维距离 >2）；两棵两格高树场景虽 `succeeded`，但当刻背包只入包 2/4 根原木，收工未保证全部掉落拾取。
- **环境收尾**：`spawn_mobs`、`spawn_phantoms` 已恢复为 `true`，forceload 已移除，测试用角色均已下线，测试 sidecar 已停止；测试平台保留在 x=-400..-340、z=-262..-214（石顶 y=89）供服主查看。
