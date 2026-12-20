# MC Agent 待办清单（2026-12-20）

> 状态说明：以下项目均未完成；`[ ]` 表示待办。最近提交：根仓 `118b60b`、插件仓 `6a14792`（已同步到 `E:/Githubs/AstrBot/data/plugins/astrbot_plugin_mcagent`，未重载）、执行层随根仓 `59bfac3`。

## A. 需要服主决定或操作（当前阻塞）

- [ ] **重载 AstrBot 插件**：运行目录已同步到 `6a14792`（阶段二工具整合 + 主动下线叫醒），重载前不会真实生效。
- [ ] **批准启隔离测试服 + sidecar**：用于主动下线/叫醒、阶段二工具、L1 路由的实机探针。
- [ ] **补齐正式运行配置**：`interact_targets` 练习区坐标、`places` 登记地点、`features.embodiment`、`player_client` 指向；确认是否开启 `features.conversation` / `features.privacy`。
- [ ] **MCC 停止能力拍板**：是否放开“不改桥接”约定，为桥接加请求级取消路由。不放开的结论是 G08「叫停后 1 秒内不再发起动作」记不支持、Phase 2 首步止步。
- [ ] **`testkit/cases/l1.js` 遗留改动**：`follow_arrives_and_stops` 用例是否保留并提交（当前未提交、未实机）。
- [ ] **真实 QQ 端到端与本人目视验收**：群聊桥接、两个审批入口（独立 QQ 管理账号私聊 + MC 审批入口）、叫醒链路、MC 公屏发言真人可见确认。
- [ ] **低优先确认**：`E:/tmp` 临时下载（`fabric-installer.jar`、`mcc-src`）是否删除；`POST /quit` 去留是否已定；正式服是否启用 `ownerpass` 口令。

## B. 重载后助手可立即做的验证

- [ ] 核对真实模型请求工具列表：普通成员仅 `mc_status` + `mc_character`；无角色控制时仅 `mc_status`；管理员才有 `mc_command_exec`；`features.tools` 关闭时三者都隐藏。
- [ ] 观察真实模型对 `mc_character(action, args)` 的调用质量：`args` 为对象还是 JSON 字符串、参数校验拒绝频率、是否比旧 21 工具更省上下文。
- [ ] 验证 `CharacterWakeFilter` 真实链路：`is_at_or_wake_command`、`set_extra("mcagent_wake")` 跨 `on_llm_request` 注入是否生效。
- [ ] 验证“主动下线 → 60 秒不重连 → QQ 呼叫上线”的真实会话行为。
- [ ] 记录阶段二前后每轮系统提示与工具 schema 的 Token 占用对比。

## C. 实机与验收缺口

- [ ] 实机未冒烟：`/eat` 成功进食路径、`/follow`（新用例）、装备/整理点击序列在 26.3 服务端的实测。
- [ ] G02c / G02d 实机：群内/游戏内绑定、冲突、重启、在线选角、离线署名。
- [ ] G12 开放场地绕墙组合与弯路线路（过门落点目前按直线推算，弯路线路需扩展路线点配置）。
- [ ] 正式验收由验收助手独立复核；当前仅“已实现 + 单测通过（插件 278 / 执行层 68）+ 未实机验证”，不自行宣布通过。

## D. 后续功能候选（对照 MineAstr 差距，按建议优先级）

- [ ] **P1 任务观测/取消**：补 `mc_task` 类高层工具（查看排队/进行中任务、取消任务）；取消是否免审批需服主确认。
- [ ] **P2 工具按场景再裁剪**：评估启用 AstrBot `skills_like` 或按“是否有在线角色/管理员/场景”拆分工具描述；涉及运行配置时先报服主。
- [ ] **P3 多步任务/任务图**：把固定 `action` 扩展为可验证的多步计划（较大，属后续阶段）。
- [ ] **后续按需**：截图异步审批、临时保护区、地区活动摘要、主动聊天独立循环、寻路挂起恢复。
- [ ] **明确不做**：WorldMind 示范学习 DSL（mono 不生成技能）、复制 AGPL 的 MineAstr 代码、NeoForge 结构。
