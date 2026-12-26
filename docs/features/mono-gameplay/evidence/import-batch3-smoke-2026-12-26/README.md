# 第三批导入实机冒烟证据（2026-12-26）

- **环境与范围**：隔离测试服 `127.0.0.1:25575`（26.3、survival、Easy），控制台桥接 `127.0.0.1:25576`；仅直连 sidecar HTTP，未启动或重载 AstrBot，未走 QQ 对话端到端链路。收件人为第二个离线测试号 `Mono_probe_pal`（用 `@wp2508/mineflayer` 登录，只负责站在附近并在掉落物出现时走过去拾取）。
- **被测代码**：本地 main `f8eaa2a`（`item.give` 任务与 `give_item` 原子能力）、`0146452`（`storage.deposit` 跨容器多趟累计与 `storage.withdraw` 回执累计），以及此前第二批导入与修复提交。
- **能力启用**：sidecar 通过 `MCAGENT_CAPABILITIES` 显式启用 `give_item` 与全部已冒烟新增能力（默认关闭未改）。

## 文件说明

- `results-batch3.json`：任务目录检查与 6 个任务场景原始结果（跨两箱存入、跨两箱取出、取出不足、交付成功、交付缺料、交付玩家不可见）。

## 关键结论

- **任务目录 15 个**：含新注册的 `item.give`，仓储两项仍在目录中。
- **跨容器存入**：先把 `(-395,90,-231)` 箱子从 60 个苹果补到 64（容量只剩 4），换到 `(-393,90,-231)` 空箱存入剩余 6 个；结果 `succeeded`，`deposited=10`、`containers` 两条明细（4 与 6）、`containers_checked=2`，背包苹果 10→0。
- **跨容器取出**：依次从 `(-393,90,-231)` 取 6、`(-395,90,-231)` 取 4，结果 `succeeded`、`withdrawn=10`、`containers` 两条明细，背包苹果 0→10。
- **取出不足**：请求 100 个，扫完两箱只取到 60 个后 `blocked missing_materials`，回执带 `withdrawn=60`、`needed=100`、`remaining=40` 与已取容器明细。
- **交付物品**：收件人初始在约 3.08 格外，任务先靠近再面向对方丢出 2 个苹果；结果 `succeeded`，交付方背包苹果 5→3、`verified=true`、`recipient` 带收件人名字与坐标、交付时距离 1.22；收件人随后自动走近掉落物并实际拾到 2 个苹果（`pal_auto_picked=true`、`pal_apple_after=2`）。
- **交付负例**：背包没有目标物品 → `blocked missing_materials`；玩家不在线/不可见 → `blocked player_not_found`。
- **已知限制**：`item.give` 只回读交付方自己的背包，不读取对方背包，也不保证对方已拾取（本次由收件人自动拾取验证实际送达）；单次交付上限 64；`storage.deposit` 成功回执的 `containers` 只列实际存入的容器，跳过的满箱记录在阻塞回执的 `trips`/`last_error`；全部容器都满且仍不足的阻塞场景由单测覆盖，本次实机未单独构造。
- **环境收尾**：测试区掉落物已清理，`(-395,90,-231)` 恢复为空箱子，临时新增的 `(-393,90,-231)` 箱子已移除，两个测试号背包已清空，收件人与 sidecar 已停止；服主客户端 `Banami873` 全程未动。
