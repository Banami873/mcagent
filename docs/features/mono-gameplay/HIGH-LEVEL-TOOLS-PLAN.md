# 高层工具优先计划：先让整体任务能完整做完，再回头补底层

2026-12-20 · 状态：已定案（服主 18:01 决定）· 补充 [ADR 0002](adr/0002-bottom-up-ecosystem-adaptation.md) 与 [TASK-FRAMEWORK.md](TASK-FRAMEWORK.md)

> 本计划取代 17:47 之前的“L2 语义目标（脚边、面前、某类方块、区域）”草案方向（该 ADR 0003 没有写入文件）。17:40 选定的 minecraft-agent-harness 感知函数、18:01 选定的 Blockhead 高层工具方式继续沿用。

## 1. 决定与原则

1. **先不写 L2 语义目标**。`dig_block`、`place_block` 等底层动作保持现有坐标写法，不再让模型用“脚边/面前”去调它们。
2. **按 Blockhead 的方式上高层工具**：模型只选一个目标级工具、填语义参数（区域、地点、物品、数量、尺寸、形状、锚点、分类），由确定性脚本算出坐标、拆步骤、核对结果。模型不写代码、不发命令、不填逐块坐标。
3. **先保证整体任务完成，再回头补全底层**。主线的出口是“真实对话一句话完成整件事”，不是“底层动作齐全”。缺的原语先记进缺口清单（第 6 节），用现有能力绕或阻塞，不阻塞主线。
4. **尽量不自己写工具**：能移植的上游代码直接移植（改语言或改版本），我们只写胶水、权限外壳、任务注册与审计。

**高层工具在我们体系里的位置**

- 不新增 AstrBot 原生工具。高层工具就是 `mcagent-body/src/tasks/builtins/` 里注册的**任务**（`woodcut.gather` 这种带点的名字），通过现有 `mc_actions` 任务目录展示、`mc_do` 提交，LLM 工具数仍是 8 个。
- 任务参数由任务注册表校验（`validate(params, ctx)`），**拒绝原始坐标数组**；坐标由任务脚本从登记区域、锚点、蓝图、扫描结果算出。
- 权限仍由 Python 侧判定：`skills.submit_task` 只按申请的 `region`/`place`/存储点语义参数解析最小 scope 下发给执行层；越界、未登记区域在提交前拒绝；执行层原语再做一次范围检查。

## 2. “整体任务完成”的定义

在隔离测试服里，通过 QQ 真实对话让模型调用现有元工具完成下面四件事，每件都要有执行层写后核对和审计，模型参数里不出现坐标：

| # | 一句话请求 | 走的任务 | 通过标准 |
|---|---|---|---|
| 1 | “去砍 8 个原木，放进家里的箱子” | `woodcut.gather` + `inventory.unload` | 背包增加 8 个原木并存入授权存储点；砍完核对无残留树干 |
| 2 | “把面前这块 4×4 的地铲平” | `terrain.flatten` | 区域内高低方块被挖掉或填平，目标高度一致，流体/保护方块按规则阻塞 |
| 3 | “用木板盖一间 5×5、带门的小屋” | `build.structure` | 墙体、屋顶、门按设计放好并逐块核对；缺料时返回缺料清单不硬放 |
| 4 | “做一把木镐” | `craft.item` | 缺料时自动补木板和木棍，或返回缺料清单；成品进背包并核对 |

四件事里，1 和 4 依赖的底层能力大多已有；2 和 3 是这次新拆 Blockhead 的重点。

## 3. 高层工具清单与来源

Blockhead（MIT，commit `6b5cb37e396e14aa85cf92f7f3da2e34bb11f664`，TS ESM）的 44 个工具已逐个核对。下表只列与 mono 相关的，按阶段排序；“拆借来源”是移植时登记进 `THIRD-PARTY.md` 的文件。

| Blockhead 工具 | 我们的任务名 | 阶段 | 拆借来源（MIT） | 说明 |
|---|---|---|---|---|
| `flatten_area` | `terrain.flatten` | P2 | `src/terrain/*`、`src/skills/terrain-project.ts`、`src/tools/terrain.ts` | 先做这个；锚点用我们已登记的 `regions`，不用 Blockhead 的 `owner/current` |
| `clear_area` | `terrain.clear` | P3 | 同上 | 与平地共用几何与核对代码 |
| `excavate_volume`、`dig_mineshaft` | `terrain.excavate`、`terrain.mineshaft` | P4 | 同上 | 体积上限 8192 格沿用 |
| `build_structure` | `build.structure` | P2 | `src/building/*`、`src/tools/base.ts` 的 `planSimpleStructure` | 形状 `room/wall/tower/pyramid`；尺寸上限沿用 15×12×15；材料先只收木板族 |
| `build_design` | `build.design` | P5 | `src/building/templates.ts`、`schema.ts`、`validation.ts` | 8 种地标模板后置 |
| `craft_item` | `craft.item` | P2 | `src/skills/ensure-item.ts` 的缺料/前置思路；配方用 mineflayer 内置 | 复用现有 L2 `craft` 原语；只做工作台合成 |
| `ensure_item`、`smelt_item` | `ensure.item`、`smelt.item` | P4 | `src/skills/ensure-item.ts`、`field-craft.ts`；mc_claw 配方树 | 生产链和熔炼后置 |
| `collect_resource` | `collect.resource` | P3 | `src/skills/collect-resource.ts`、`skill-library.ts` | 先把现有 `woodcut.gather` 在隔离服跑通，再泛化成任意资源 |
| `store_items`、`retrieve_items` | `item.store`、`item.retrieve` | P3 | `src/skills/delivery.ts`、`src/tools/delivery.ts` | 配 `inventory.unload` 用；只支持授权存储点 |
| `give_item` | `item.give` | P4 | 同上 | 给指定玩家丢物品 |
| `organize_storage`、`create_storage`、`register_storage` | `storage.organize`、`storage.create`、`storage.register` | P4 | `src/skills/organize-storage.ts`、`src/tools/storage.ts` | 依赖存储点授权规则，后置 |
| `travel_to` | `move.to`（已有） | — | `src/tools/navigation.ts` 参考 | 已支持 `place` 与坐标；保持 |
| `explore` | `explore` | P5 | `src/tools/navigation.ts` | 按方向与距离探索后回家 |
| `gather_food`、`hunt`、`hunt_target` | `food.gather`、`hunt` | P4 | `src/skills/gather-food.ts`、`src/tools/food.ts` | 生物名用枚举，拒绝玩家目标 |
| `defend_self`、`defend_player` | `combat.defend`（不注册任务） | — | `src/skills/defense.ts`、`src/tools/combat.ts` | 决定不任务化：由常驻自保反射承担（默认撤离，自动反击默认关闭） |
| `sleep`、`eat`、`equip_best`、`replace_equipment`、`recover_death_items` | `utility.sleep`、`utility.eat`、`equip.best`、`recover.death` | P4 | `src/skills/sleep.ts`、`armor.ts`、`death-recovery.ts`、`src/tools/utility.ts` | 低优先 |
| `start_goal`、`cancel_goal`、`resolve_blocker` | 多步目标（Python 侧根任务扩展） | P5 | `src/agent/goals.ts`、`goal-criteria.ts` | 第一版只有单根任务，不做目标队列 |
| `inspect_area` | `observe` 文本里的“附近地标”行 | P1 | `src/skills/utility.ts` 的 `inspectArea` | 改成过可见性过滤，不透视 |
| `remember_location`、`forget_location`、`find_location` | 跳过 | — | — | 我们已有 `places` 配置与 `mc_place` |
| `run_bootstrap`、`bootstrap_status` | 不做 | — | — | mono 有人格和家，不需要固定开局流程 |

### 落地状态核对（2026-12-31，以代码为准）

- **已注册的内置任务（17 个）**：`terrain.flatten`（v2：勘察报价 → 砍树 → 围堤 → 挖高 → 排水 → 填低 → 复核，缺料返回备货报价）、`build.structure`（支持房间/墙/塔/金字塔，材料限木板族：`planks` 或具体木种如 `oak_planks`）、`build.design`（按蓝图模板建造）、`craft.item`（工作台合成并自动补木板/木棍；3×3 配方依赖显式定位工作台）、`place.station`（放置并定位工作台或熔炉）、`woodcut.gather`（伐木，内部用拾取与选工具原语）、`move.to`（去已登记地点）、`inventory.unload`（按丢弃授权丢弃腾位，**不是**把物品存进箱子）、`smelt.item`、`mine.collect`、`storage.deposit`/`storage.withdraw`（支持跨容器多趟累计）、`farm.harvest`、`breed.animals`、`shear.sheep`、`ensure.item`、`item.give`（交付给显式指定玩家）。
- **计划中但未注册的任务**：`collect.resource`、`terrain.clear`、`terrain.excavate`、`item.store`、`item.retrieve`、`storage.organize`/`storage.create`/`storage.register`、`explore`、`food.gather`、`hunt`、`equip.best`、`utility.sleep`、`utility.eat`、`recover.death` 等均未注册，不要当作可用任务提交。
- **防御与熔炼的边界**：`combat.defend` 不注册成任务，由常驻自保反射承担（默认撤离，自动反击默认关闭）；熔炼底层能力 `smelt` 已写好但默认关闭、尚未实机验证；`smelt.item` 任务已实现并注册，但尚未在隔离服实机冒烟。P4 里「容器/拾取/放置/熔炼未封装」等早期缺口说法，除 `smelt.item` 的实机证据与存储授权规则外，底层原语与任务大多已具备。

**不拆借**（ADR 0002 已排除，这里再确认）：Blockhead 的 `src/agent/*`（调度器、任务租约、看门狗）、`src/llm/*`、`src/memory/*`（SQLite 记忆）、`src/tools/registry.ts`（工具注册用我们的任务注册表）、`src/dashboard`、`src/tui`、`src/policy/*`（只对照，判定权在我们）。移植时统一 TS ESM 改 CommonJS，zod 校验改成任务注册表的 `validate`。

## 4. 感知（P1，仍要做，但不做语义目标）

模型没有观察就不知道任务做没做成，所以观察照做，只是不再给底层动作加语义目标：

1. **移植 harness 感知函数**：`minecraft-agent-harness` 的 `src/skills/perception.js`（commit `775d558689f5e4eaa0f1d0d7a320035190b1fce6`，Copyright (c) 2026 Y Combinator，MIT）→ `mcagent-body/src/skills/l2/perception.js`，ESM 改 CommonJS，逻辑不改。`vec3@0.1.10`、`prismarine-world@3.7.0` 显式写进 `mcagent-body/package.json`（现在已在依赖树里）。
2. **`observe` 扩展**：在现有状态、背包、实体之外增加：
   - `near`：脚下、腿、头三格方块名；
   - `visible_blocks`：半径内、视线可见、非空气方块按名称去重，带数量与最近距离，最多 16 种；
   - `entities`：只保留视线可见的实体，最多 32 个；
   - `truncated`：是否因上限截断；
   - 可选参数 `block`：按方块名过滤。
3. **附近地标行**（照 Blockhead `inspectArea`）：32 格内是否看到树、铁矿、煤矿、水、工作台、熔炉、床、箱子，一句话，只报存在性；树按全部原木类型匹配（Blockhead 只认 `oak_log`，这里改泛化）。所有判定都过 `isBlockVisible`。
4. **文本上限**（插件拼装，测试断言）：任意输入不超过 1200 字符、22 行；默认调用空背包不超过 500 字符、满背包 12 种不超过 700 字符；方块最多列 8 种、实体最多列 8 个、背包最多列 12 种，超出写“…共 N 种”。观察文本不放绝对坐标。
5. **不做**：L2 语义目标（`foot/front/block/region`）、区域扫描 ASCII 图、世界记忆、FOV 与听觉、截图视觉。

## 5. 分阶段计划与门禁

### P0 基线与环境（先做，不改产品逻辑）

- 修两个 M3 暴露的胶水问题：
  1. `/l2/run` 的 `timeout_ms` 传进 `meta`，`go_to` 用满 `nav_timeout_seconds`（不再 30 秒中止）；
  2. `paused` 任务不占唯一根任务槽（`pending/running/unknown_result` 才占槽；`paused` 仍可查询、可取消）。
- 向服主申请批准启隔离测试服与 sidecar；确认运行配置里 `regions` 至少登记一块练习区、`places` 登记至少一个存储点。
- 记录测试基线：执行层 142 项、插件 317 项。

**门禁**：两项修复的单测通过；隔离服可连；基线数字记录在 `dev-log.md`。

### P1 观察与可见性

- 按第 4 节完成 `perception.js` 移植、`observe` 扩展、地标行、文本上限。

**门禁**：墙后矿石、箱子、实体不可见（单测 + 隔离服墙后放箱子确认）；输出字符与行数上限单测；隔离服真实对话 `mc_observe` 一次，能看到脚边、周围方块和地标。

### P2 第一批高层任务（最小闭环）

按顺序落地，每个任务单独提交、单独冒烟：

1. **`terrain.flatten`**（T5）：语义参数 `region`、可选 `height`（默认取区域内地面中位数）；脚本一次算出区域各列与目标高度 → 循环重扫剩余高低方块 → 按方块选工具 → 挖高填低 → 清理掉落 → 全区域核对；水、岩浆、基岩、保护方块、他人建筑按规则阻塞。移植 Blockhead `src/terrain/*` 与 `terrain-project.ts`。
2. **`build.structure`**（T8 第一步）：语义参数 `region`、`shape`、`width/height/length`、`material`、`anchor`（区域内锚点或 `place`）；移植 Blockhead `src/building/*` 与 `planSimpleStructure`；编译出的坐标表只在校验后内部使用；缺料返回 `missing_materials`。
3. **`craft.item`**：语义参数 `item`、`count`；复用现有 L2 `craft` 原语，缺料时先尝试补木板/木棍，不行返回缺料清单；工作台从已登记区域或附近可见方块里找。
4. **`woodcut.gather` + `inventory.unload`**：代码已有，隔离服跑通闭环（T4 未验证项）；`inventory.unload` 无授权存储点时返回 `blocked`。

每个任务都要：注册表定义（`name/version/title/params/validate/priority/requires/run`）、拒绝坐标数组的参数校验、Python `submit_task` 的语义 scope 解析、写前意图与写后核对、审计事件、取消与超时响应。

**门禁**：四个任务单测全过；隔离服逐个闭环并留证据（`docs/features/mono-gameplay/evidence/`）；模型真实对话各跑通一次。

### P3 任务编排与模型调控（T7）

- `mc_actions` 的任务目录只展示已实现、所需原语已启用且隔离冒烟通过的任务，参数说明写语义参数与取值。
- `mc_do` 提交任务；失败、阻塞、结果未知按现有映射原样转述；预算与调用次数记录。
- 可选：`terrain.clear`、`collect.resource`、`item.store`/`item.retrieve` 补进目录。

**门禁**：循环内模型调用次数为 0；非法任务、坐标数组、越权区域被拒；第 2 节的四个验收任务在隔离服经真实对话全部完成。

### P4 回头补底层

- L1/L2 基础原语大多已补齐（放置面与支撑、容器开/取/放、装备、进食、选工具、攻击、拾取、熔炼 `smelt`），`ensure.item`、`smelt.item`、`mine.collect`、`item.give` 与存储搬运任务也已注册；本阶段重点转为补**尚未注册的任务**（`collect.resource`、`item.store/retrieve` 等）与已注册任务的实机验收证据（`smelt.item` 等尚未实机冒烟）。
- 按需继续移植 Blockhead 的 storage、delivery、food、combat、utility 技能。
- 此时再评估是否还需要 L2 语义目标；如果高层任务内部已统一解析锚点与目标，L2 语义目标可以永远不做。

**门禁**：缺口清单关闭；测试回归；证据补齐。

### P5 扩展（可选）

- `build.design` 模板扩充、`smelt.item` 实机冒烟、`explore`、多步目标队列（`start_goal` 式，带完成条件）、MineAstr `knowledge.py` 接入；`ensure.item` 与 `mine.collect` 已注册，后者已有 12-31 实机闭环证据。

## 6. 缺口登记（先记下，不阻塞主线）

| 缺口 | 影响任务 | 当前绕法 | 计划 |
|---|---|---|---|
| 容器 `open/take/put` 未在任务里实机用过 | `inventory.unload`、`item.store` | 调现有 L2 `open/take/put` 原语 | P2 隔离服验证，不行在 P4 补 |
| 熔炼任务已实现但未实机（`smelt` 原语默认关闭） | `smelt.item`、`ensure.item` | `craft.item` 只做工作台与手搓合成；`smelt.item` 已有任务，但尚未跑过隔离服闭环 | P4 补实机证据与授权规则 |
| 掉落物拾取 `collect` 未在任务里用过 | `woodcut.gather`、`terrain.flatten` 清理 | 调现有 `collect` 原语（collectblock） | P2 验证 |
| 放置面与支撑判断分散在 L2 `place_block` 里 | `build.structure` | 移植 Blockhead 的放置面检查与 `faceUsable` | P2 |
| 方块扫描没有统一可见性过滤 | `terrain.flatten`、`collect.resource` | 用 harness `perception.js` 的 `isBlockVisible` 加 `bot.findBlocks` | P1/P2 |
| 存储点与箱子授权规则未定 | `inventory.unload`、`item.store` | 用 `regions` 加已登记存储点；缺授权返回 `blocked` | P0 请服主给规则 |
| 坐标式 L2 写动作在无区域时被拒 | 调试用 | 保持现状，不作为模型主路径 | 不变 |

## 7. 验收标准（整体）

| # | 项 | 标准 | 怎么验 |
|---|---|---|---|
| 1 | 整体任务完成 | 第 2 节四个任务在隔离服经真实对话完成，模型参数不含坐标 | 隔离服实机记录与审计日志 |
| 2 | 模型不填坐标 | 任务参数校验拒绝坐标数组；对话日志中 `mc_do` 的 `params` 只有语义字段 | 单测 + 实机日志 |
| 3 | 观察上限 | 任意输入 ≤1200 字符、≤22 行；默认调用空背包 ≤500、满背包 ≤700；超出有截断提示 | 单测断言 + 实机取真实输出 |
| 4 | 隔墙不可见 | 墙后矿石、箱子、实体不出现在 `observe` 结果里 | 单测 + 隔离服墙后放箱子确认 |
| 5 | 不增加 LLM 工具数量 | 重载后仍是 8 个工具；`mc_observe` 只多可选 `block` 参数 | `tests/test_tools.py` 断言 + 重载日志 |
| 6 | 审计完整 | 任务开始/完成/失败/阻塞/中断事件带任务名、语义参数摘要、核对结果、原因；`observe` 带半径、方块种类数、是否截断 | 单测 + 实机日志 |
| 7 | fail-closed | 未登记区域、越界、缺授权存储点一律拒绝或 `blocked`；旧坐标写法保留但非主路径 | 单测 + 隔离服抽测 |
| 8 | 超时与槽位 | `go_to` 用 `nav_timeout_seconds`；`paused` 不占槽 | 单测 + 隔离服长距离移动 |
| 9 | 回归 | 执行层 `npm test` 全过（基线 142 + 新增）；插件 `pytest tests` 全过（基线 317 + 新增） | 两仓全量 |

## 8. 落位与改动清单（实施时）

**执行层 `mcagent-body`**

- 新增 `src/skills/l2/perception.js`（移植 harness，CJS，带文件头）。
- 新增 `src/terrain/*`、`src/building/*`（移植 Blockhead，CJS，带文件头，只取所需文件）。
- 新增 `src/tasks/builtins/terrain.js`、`build.js`、`craft.js`、`collect.js`，并在 `src/tasks/builtins/index.js` 注册。
- 修改 `src/skills/l2/index.js`：`observe` 增加 `near`、`visible_blocks`、`truncated`、地标、可见性过滤、`block` 参数；`go_to` 带 `timeout_ms`。
- 修改 `src/server.js`：`/l2/run` 把 `timeout_ms` 传进 `meta`。
- 修改 `package.json`：显式加 `vec3@0.1.10`、`prismarine-world@3.7.0`。
- 测试：新增 `test/l2-perception.test.js`、`test/tasks-terrain.test.js`、`test/tasks-build.test.js`、`test/tasks-craft.test.js`；补 `test/l2-actions.test.js`、`test/server.test.js`。

**插件 `astrbot-plugin`**

- `mcagent/skills.py`：`observe` 文本加脚边、周围方块、地标、上限与截断；`submit_task` 对新任务做语义参数校验与最小 scope 解析；审计补字段。
- `main.py`：`mc_observe` 加可选 `block` 参数；`mc_do` 说明补“高层任务”用法；工具仍是 8 个。
- `mcagent/context.py`：提示补“用 `mc_actions` 看已注册任务，用 `mc_do` 提交，只填语义参数（区域、地点、物品、数量、尺寸），不填坐标”。
- `mcagent/tasks.py`：`paused` 不占槽。
- 测试：`tests/test_skills.py`、`tests/test_tools.py`、`tests/test_context.py`、`tests/test_tasks.py` 增补。

**文档**：`THIRD-PARTY.md` 新增 harness 与 Blockhead 已纳入文件登记；`mcagent-body/THIRD-PARTY.md` 加复制代码一节；`TODO.md`、`dev-log.md` 同步；不改 SPEC 验收标准。

## 9. 风险与回退

| 风险 | 应对 |
|---|---|
| Blockhead 技能体量大（`skills/base.ts` 110KB、`bootstrap-survival.ts` 160KB） | 只移植 `terrain/*`、`building/*` 与对应的少量技能代码，不搬它的技能运行时；先做 `terrain.flatten` 与 `build.structure` 两个文件集 |
| TS ESM + zod 改 CommonJS + 我们的校验 | 逐文件改，保留文件头；zod 只保留类型形状，参数校验进任务注册表 |
| Blockhead 面向 1.21 时代，26.3 方块与配方有差异 | 方块名、配方以本服 `minecraft-data` 与知识快照为准；缺项返回 `missing_materials` 或阻塞 |
| Blockhead 的锚点依赖 `owner`/`current`，我们靠登记区域 | 任务参数统一用 `region`/`place`；锚点语义放在区域内部，不引入“主人位置”概念 |
| 观察输出变长挤占上下文 | 硬上限 + 单测断言；超限截断并提示 |
| 语义目标被砍后底层调试不便 | 保留现有 L2 坐标动作与 `/l2/run` 给调试和任务内部用，只是不暴露给模型 |
| 范围膨胀 | 每阶段只做门禁要求的任务；P5 全部可选 |

**回退**：新任务按文件独立注册，未通过冒烟的任务默认不注册、不在目录显示；每阶段单独提交，可整提交 revert；`observe` 新字段向后兼容；坐标式 L2 路径不动。
