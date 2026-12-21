# 移植任务与提示词（可派发给小模型）

2026-12-20 · 配合 [HIGH-LEVEL-TOOLS-PLAN.md](HIGH-LEVEL-TOOLS-PLAN.md) 使用

## 1. 分工总览

**主负责人（我）负责的复杂任务**

| 编号 | 任务 | 内容 |
|---|---|---|
| C1 | P0 基线 | `/l2/run` 的 `timeout_ms` 传进 `meta`、`go_to` 对齐 `nav_timeout_seconds`；`paused` 不占根任务槽；加 `zod` 依赖；跑基线测试（执行层 142、插件 317） |
| C2 | P1 观察 | 集成 S1；扩展 L2 `observe`（脚边、可见方块摘要、可见实体过滤、截断、`block` 参数、地标行）；插件 `skills.observe` 文本与字符上限；测试 |
| C3 | P2 任务层 | `terrain.flatten` 任务（集成 S2–S5 并适配我们的 capabilities/scope/审计/取消）、`build.structure` 任务（集成 S6–S7 与 simpleStructureDesign）、`craft.item`、`woodcut.gather` + `inventory.unload` 隔离服验证；Python `submit_task` 语义 scope 解析 |
| C4 | 审查与提交 | 审查小模型产出、补测试、`THIRD-PARTY.md` 登记、提交与 `dev-log` |

**可派发给小模型的机械移植任务**

| 编号 | 任务 | 批次 | 依赖 | 产出文件 | 难度 |
|---|---|---|---|---|---|
| S1 | 移植 harness `perception.js` | 第一批（已交付） | 无 | `mcagent-body/src/skills/l2/perception.js` | 低 |
| S2 | 移植 Blockhead `terrain/classification.ts` + 测试 | 第一批（已交付） | 无 | `mcagent-body/src/terrain/classification.js`、`test/terrain-classification.test.js` | 低 |
| S3 | 移植 Blockhead `terrain/geometry.ts` + 部分测试 | 第一批（已交付） | 无 | `mcagent-body/src/terrain/geometry.js`、`test/terrain-geometry.test.js` | 低 |
| S5 | 移植 Blockhead `terrain/schema.ts` + 测试 | 第二批（S4–S7 合并） | 已装 `zod`、`dimension.js`、S3 | `mcagent-body/src/terrain/schema.js`、`test/terrain-schema.test.js` | 中 |
| S6 | 移植 Blockhead `building/schema.ts` + `validation.ts` + 测试 | 第二批（S4–S7 合并） | 已装 `zod` | `mcagent-body/src/building/schema.js`、`validation.js`、`test/building-schema.test.js` | 中低 |
| S4 | 移植 Blockhead `terrain/verification.ts` + 测试 | 第二批（S4–S7 合并） | S5（另需 S2、S3） | `mcagent-body/src/terrain/verification.js`、`test/terrain-verification.test.js` | 中低 |
| S7 | 移植 Blockhead `building/compiler.ts` + 测试 | 第二批（S4–S7 合并） | 已装 `zod`、S6 | `mcagent-body/src/building/compiler.js`、`test/building-compiler.test.js` | 中 |
| S8 | 补 `building/compiler.js` 测试（上游无可移植用例） | 第三批（已由主负责人完成，不再派发） | S7 | `mcagent-body/test/building-compiler.test.js` | 低 |
| S9 | C3 新增能力与任务测试（执行层 + 插件） | 第四批（已由主负责人完成，不再派发） | C3 源码（已落地） | `mcagent-body/test/capabilities-inspect-craft.test.js`、`tasks-terrain.test.js`、`tasks-build.test.js`、`tasks-craft.test.js`、`test/tasks-builtins.test.js`（追加）、`astrbot-plugin/tests/test_skills.py`（追加） | 中 |

**派发顺序**

1. 第一批 S1、S2、S3 已交付（产出见上表；S2/S3 的 9 项测试已随 `npm test` 通过）。
2. 第二批 S4–S7 合并为一个提示词（见第 6 节），由同一个模型按 S5 → S6 → S4 → S7 的顺序完成；派发前提是 `zod` 已装好（C1 已装 `zod@3.25.76`）。
3. 产出交回主负责人审查后再提交。
4. 审查发现 S7 交付的 `test/building-compiler.test.js` 没有用例（上游 `building.test.ts` 的 9 个用例全部依赖 `templates.ts`，按提示词不移植），编译器目前零测试覆盖；补测提示词见第 7 节，可单独派发，不依赖服务重启。
5. C3 源码（`inspect`/`craft` 能力、`terrain.flatten`、`build.structure`、`craft.item`、插件 anchor 解析与审计字段）已落地，对应测试提示词见第 8 节，可单独派发，不依赖服务重启。
6. **2026-12-20 19:45 更新**：服主改为“你自己写 S9”，S8、S9 均由主负责人本人完成，第 7、8 节提示词保留作记录，不再派发给小模型。产出与测试数字见 `dev-log.md` 的“S8/S9 由主负责人补写”一节。

**主负责人已创建、小模型不要改的文件**：`mcagent-body/src/terrain/dimension.js`。

## 2. 派发须知

- 小模型拿到提示词后应直接读写本机仓库 `E:/mcagent`；如果它没有文件读写能力，只让它输出文件内容，由你贴回。
- 不要让它 `npm install`、不要让它改 `package.json`、不要让它 `git commit`。
- 收回产出时看三样：报告里的自检输出、导出的符号列表、有没有动到别的文件。

---

## 3. S1 提示词：移植 harness `perception.js`

```text
【任务】把 minecraft-agent-harness 的 perception.js 从 ESM 原样移植为 CommonJS（只改语言，不改逻辑）。

背景：我们在 E:/mcagent 开发 Minecraft AI 角色执行层 mcagent-body（Node 22，CommonJS）。上游是 MIT 许可，只做机械移植，接入和测试由主负责人完成。

源文件（锁定 commit 775d558689f5e4eaa0f1d0d7a320035190b1fce6）：
https://raw.githubusercontent.com/yc-software/minecraft-agent-harness/775d558689f5e4eaa0f1d0d7a320035190b1fce6/src/skills/perception.js

目标文件（只允许新建这一个文件）：
E:/mcagent/mcagent-body/src/skills/l2/perception.js

硬性规则：
1. 只新建上面这个文件；不要动仓库里其它文件；不要改 package.json / package-lock.json；不要 npm install；不要 git 操作；不要启动服务或连接 Minecraft。
2. 只做 ESM → CommonJS 转换：
   - import { Vec3 } from 'vec3'; 改成 const { Vec3 } = require('vec3');
   - import iterators from 'prismarine-world/src/iterators.js'; 改成 const iterators = require('prismarine-world/src/iterators.js'); 下一行 const { RaycastIterator } = iterators; 照抄
   - 去掉所有 export 关键字；私有函数 finiteVector、sightRay、常量 FACES 不导出
   - 文件末尾：module.exports = { SIGHT_RANGE, eyePosition, isBlockVisible, blockSight, isBlockFaceVisible, isEntityVisible, supportFaceSight, placementReach, faceUsable };
   - 逻辑、数值（64、0.001、0.499 等）、分支、注释一律不改；不要“优化”或重命名。
3. 文件第一行必须是这个文件头（逐字，2026-12-20 是今天）：
// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from minecraft-agent-harness (https://github.com/yc-software/minecraft-agent-harness)
// Commit: 775d558689f5e4eaa0f1d0d7a320035190b1fce6
// Copyright (c) 2026 Y Combinator — licensed under MIT
// Adapted for MC Agent (2026-12-20): ESM → CommonJS; logic unchanged.
4. 不新增任何依赖，只能 require 'vec3' 和 'prismarine-world/src/iterators.js'。
5. 代码用 ASCII 引号；不要写 emoji；不要改上游注释。
6. 完成后运行自检，把原始输出贴进汇报；失败就修到通过，修不动如实说明，不要假装通过。

自检命令（在 E:/mcagent/mcagent-body 下运行）：
node --check src/skills/l2/perception.js
node -e "const p=require('./src/skills/l2/perception.js'); console.log(Object.keys(p).sort().join(','))"
期望第二行输出正好是：
SIGHT_RANGE,blockSight,eyePosition,faceUsable,isBlockFaceVisible,isBlockVisible,isEntityVisible,placementReach,supportFaceSight

汇报格式（中文）：
- 新建/修改的文件路径
- 导出的符号列表
- 删掉或改名的符号及原因（没有就写“无”）
- 两条自检命令的原始输出
- 未解决/需要确认的问题
```

---

## 4. S2 提示词：移植 Blockhead `terrain/classification.ts`

```text
【任务】把 Blockhead 的 src/terrain/classification.ts 及其测试从 TypeScript/ESM 原样移植为 CommonJS（只改语言，不改逻辑）。

背景：我们在 E:/mcagent 开发 Minecraft AI 角色执行层 mcagent-body（Node 22，CommonJS）。上游是 MIT 许可，只做机械移植，接入由主负责人完成。

源文件（锁定 commit 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664）：
https://raw.githubusercontent.com/hollowc2/Blockhead/6b5cb37e396e14aa85cf92f7f3da2e34bb11f664/src/terrain/classification.ts
https://raw.githubusercontent.com/hollowc2/Blockhead/6b5cb37e396e14aa85cf92f7f3da2e34bb11f664/src/terrain/classification.test.ts

目标文件（只允许新建这两个文件）：
E:/mcagent/mcagent-body/src/terrain/classification.js
E:/mcagent/mcagent-body/test/terrain-classification.test.js

硬性规则：
1. 只新建上面两个文件；不要动仓库里其它文件；不要改 package.json / package-lock.json；不要 npm install；不要 git 操作；不要启动服务或连接 Minecraft。
2. classification.js 只做 TypeScript → CommonJS 转换：
   - 删掉 import type { Block } from "prismarine-block";（纯类型，不需要运行时依赖）
   - 删掉类型注解、type 别名、类型断言
   - 保留三个 Set（FLUIDS、UNBREAKABLE、FIXTURES）的内容与顺序，保留 bareName、isFallingBlockName、isProtectedFixtureName、classifyObservedBlock 的全部逻辑和注释
   - 文件末尾：module.exports = { isFallingBlockName, isProtectedFixtureName, classifyObservedBlock, classifyBlockState };
   - 逻辑、常量、分支、注释一律不改。
3. classification.js 文件头（逐字）：
// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-20): TypeScript → CommonJS; types stripped; logic unchanged.
4. 测试文件：用 node:test 和 node:assert/strict；把 import 改成 require("../src/terrain/classification.js")；block 辅助函数返回普通对象 { name, boundingBox, diggable }；保留 4 个 test 的名称和断言，不增不减。
5. 不新增任何依赖；代码用 ASCII 引号；不要写 emoji；不要改上游注释。
6. 完成后运行自检，把原始输出贴进汇报；失败就修到通过，修不动如实说明，不要假装通过。

自检命令（在 E:/mcagent/mcagent-body 下运行）：
node --check src/terrain/classification.js
node --test test/terrain-classification.test.js
期望：4 个测试全部通过，0 失败。

汇报格式（中文）：
- 新建/修改的文件路径
- 导出的符号列表
- 删掉或改名的符号及原因（没有就写“无”）
- 自检命令的原始输出（包含 pass/fail 数字）
- 未解决/需要确认的问题
```

---

## 5. S3 提示词：移植 Blockhead `terrain/geometry.ts`

```text
【任务】把 Blockhead 的 src/terrain/geometry.ts 中我们需要的纯函数移植为 CommonJS，并移植对应测试（只改语言，不改逻辑）。

背景：我们在 E:/mcagent 开发 Minecraft AI 角色执行层 mcagent-body（Node 22，CommonJS）。上游是 MIT 许可。我们的地形任务用“已登记区域”当锚点，不用上游的 owner / owner_front 锚点，所以只保留区域和蛇形遍历相关的函数。

源文件（锁定 commit 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664）：
https://raw.githubusercontent.com/hollowc2/Blockhead/6b5cb37e396e14aa85cf92f7f3da2e34bb11f664/src/terrain/geometry.ts
https://raw.githubusercontent.com/hollowc2/Blockhead/6b5cb37e396e14aa85cf92f7f3da2e34bb11f664/src/terrain/geometry.test.ts

目标文件（只允许新建这两个文件）：
E:/mcagent/mcagent-body/src/terrain/geometry.js
E:/mcagent/mcagent-body/test/terrain-geometry.test.js

硬性规则：
1. 只新建上面两个文件；不要动仓库里其它文件；不要改 package.json / package-lock.json；不要 npm install；不要 git 操作；不要启动服务或连接 Minecraft。
2. geometry.js 的范围：
   - 删掉 VisibleOwner、resolveOwnerFrontAnchor、resolveOwnerFrontBounds，以及 import type ... from "../minecraft/movement.js"、import { normalizeDimension } from "../minecraft/protection.js"、import type ... from "./schema.js"
   - 保留并导出：resolveFootprintBounds、resolveExcavationBounds、snapCardinalYaw、mineshaftSegment、deterministicSerpentine、deterministicFootprint、iterateSerpentine
   - 内部辅助函数 integer 保留为私有
   - 逻辑、整数检查、错误文案、注释一律不改
   - 文件末尾：module.exports = { resolveFootprintBounds, resolveExcavationBounds, snapCardinalYaw, mineshaftSegment, deterministicSerpentine, deterministicFootprint, iterateSerpentine };
3. geometry.js 文件头（逐字）：
// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-20): TypeScript → CommonJS; types stripped; dropped owner/owner_front anchor helpers (we anchor on registered regions); logic otherwise unchanged.
4. 测试文件：用 node:test 和 node:assert/strict；只移植不依赖 schema.js、不依赖 owner_front 函数的用例，共 5 个：
   - "footprints use the existing negative bias for even dimensions"
   - "excavation bounds are an explicit range below the anchor"
   - "cardinal yaw snapping follows Mineflayer's 0=north convention (yaw = PI - notchian yaw)"
   - "mineshaft segments descend one walking level per forward segment"
   - "serpentine traversal is deterministic and reverses each row"
   另外 4 个用例（两个 owner-front、一个 schema、一个 hash）不移植，在汇报里列出名字。
   require("../src/terrain/geometry.js")；如果原测试里的 rejects(...) 写法在 node:test 下跑不通，可最小改成 throws(...)，并在汇报里写明。
5. 不新增任何依赖；代码用 ASCII 引号；不要写 emoji；不要改上游注释。
6. 完成后运行自检，把原始输出贴进汇报；失败就修到通过，修不动如实说明，不要假装通过。

自检命令（在 E:/mcagent/mcagent-body 下运行）：
node --check src/terrain/geometry.js
node --test test/terrain-geometry.test.js
期望：5 个测试全部通过，0 失败。

汇报格式（中文）：
- 新建/修改的文件路径
- 导出的符号列表
- 删掉或改名的符号及原因
- 未移植的测试用例名称
- 自检命令的原始输出（包含 pass/fail 数字）
- 未解决/需要确认的问题
```

---

---

## 6. S4–S7 合并提示词（一个模型按 S5 → S6 → S4 → S7 顺序完成）

> 派发前提：`E:/mcagent/mcagent-body/node_modules/zod` 已存在（C1 已装 `zod@3.25.76`）；`src/terrain/dimension.js`、`classification.js`、`geometry.js` 已存在。先让执行者确认，缺任何一个就停手汇报。四项按依赖排序：S5 产出 `terrain/schema.js`，S4 要用；S6 产出 `building/schema.js` 与 `validation.js`，S7 要用。每项做完先跑该项自检，通过再做下一项。

```text
【任务】在 E:/mcagent 按顺序完成四个机械移植（只改语言，不改逻辑）：
一、S5 把 Blockhead 的 src/terrain/schema.ts 从 TypeScript/ESM 移植为 CommonJS，并移植 2 个测试；
二、S6 把 Blockhead 的 src/building/schema.ts 与 src/building/validation.ts 从 TypeScript/ESM 移植为 CommonJS，并写 3 个断言的小测试；
三、S4 把 Blockhead 的 src/terrain/verification.ts 及其测试从 TypeScript/ESM 移植为 CommonJS；
四、S7 把 Blockhead 的 src/building/compiler.ts 及其测试从 TypeScript/ESM 移植为 CommonJS。

背景：我们在 E:/mcagent 开发 Minecraft AI 角色执行层 mcagent-body（Node 22，CommonJS，已安装 zod 3.25.76）。上游是 MIT 许可，只做机械移植，接入和最终测试由主负责人完成。

开工前先检查（缺任何一个就停手并汇报，不要自己补）：
- E:/mcagent/mcagent-body/node_modules/zod 存在（node -e "console.log(require.resolve('zod'))" 有输出）
- E:/mcagent/mcagent-body/src/terrain/dimension.js 存在
- E:/mcagent/mcagent-body/src/terrain/classification.js 存在
- E:/mcagent/mcagent-body/src/terrain/geometry.js 存在

通用硬性规则（四项都适用）：
1. 只新建下面列出的文件；不要动仓库里其它文件；不要改 package.json / package-lock.json；不要 npm install；不要 git 操作；不要启动服务或连接 Minecraft。
2. 每项做完先运行该项自检命令，通过后再做下一项；某一项自检失败就修到通过，修不动如实说明并停掉依赖它的后续项（S4 依赖 S5，S7 依赖 S6）。
3. 只做类型与模块语法转换：删掉类型注解、type / interface / 泛型 / 类型断言、type-only 导入；逻辑、常量、数值、分支、排序规则、错误文案、上游注释一律不改；不要“优化”或重命名。
4. 代码用 ASCII 引号；不要写 emoji；不新增任何依赖（每项允许 require 的模块见该项）。
5. 每个新建文件第一行起加该项指定的文件头（逐字，2026-12-20 是今天）。

──────────────────────────────
一、S5：移植 terrain/schema.ts

源文件（锁定 commit 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664）：
https://raw.githubusercontent.com/hollowc2/Blockhead/6b5cb37e396e14aa85cf92f7f3da2e34bb11f664/src/terrain/schema.ts
（测试用例来自同目录的 geometry.test.ts 最后两个用例，可参考：
https://raw.githubusercontent.com/hollowc2/Blockhead/6b5cb37e396e14aa85cf92f7f3da2e34bb11f664/src/terrain/geometry.test.ts）

目标文件（只允许新建这两个文件）：
E:/mcagent/mcagent-body/src/terrain/schema.js
E:/mcagent/mcagent-body/test/terrain-schema.test.js

转换要点：
- import { createHash } from "node:crypto"; 改成 const { createHash } = require("node:crypto");
- import { z } from "zod"; 改成 const { z } = require("zod");
- import { normalizeDimension } from "../minecraft/protection.js"; 改成 const { normalizeDimension } = require("./dimension");
- 删掉 import type { HomeLocation } from "../minecraft/movement.js"; 与所有 type / interface / 泛型 / 类型注解
- zod schema 定义逐字保留：TerrainAnchorSchema、ClearAreaSpecSchema、FlattenAreaSpecSchema、ExcavateVolumeSpecSchema（含 8192 校验与路径）、MineshaftSpecSchema（含 exactly one 文案）、TerrainSpecSchema；不要改写文案或上下限
- 保留并导出：ClearAreaSpecSchema、FlattenAreaSpecSchema、ExcavateVolumeSpecSchema、MineshaftSpecSchema、TerrainSpecSchema、assertBlockBounds、canonicalTerrainPlanInput、terrainGeometryHash、createFrozenTerrainPlan
- 私有函数 assertInteger、canonicalize 保留为私有
- 文件末尾：module.exports = { ClearAreaSpecSchema, FlattenAreaSpecSchema, ExcavateVolumeSpecSchema, MineshaftSpecSchema, TerrainSpecSchema, assertBlockBounds, canonicalTerrainPlanInput, terrainGeometryHash, createFrozenTerrainPlan };

文件头（逐字）：
// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-20): TypeScript → CommonJS; types stripped; normalizeDimension imported from local dimension.js; logic unchanged.

测试文件：用 node:test 和 node:assert/strict；require("../src/terrain/schema.js") 和 require("../src/terrain/geometry.js")（resolveExcavationBounds）；移植这 2 个用例，去掉 TS 的 as const：
- "terrain schemas enforce volume and mineshaft XOR limits"
- "geometry hashes use canonical frozen fields and ignore runtime fields"

允许 require：node:crypto、zod、./dimension。

S5 自检（在 E:/mcagent/mcagent-body 下运行）：
node --check src/terrain/schema.js
node --test test/terrain-schema.test.js
期望：2 个测试全部通过，0 失败。

──────────────────────────────
二、S6：移植 building/schema.ts 与 building/validation.ts

源文件（锁定 commit 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664）：
https://raw.githubusercontent.com/hollowc2/Blockhead/6b5cb37e396e14aa85cf92f7f3da2e34bb11f664/src/building/schema.ts
https://raw.githubusercontent.com/hollowc2/Blockhead/6b5cb37e396e14aa85cf92f7f3da2e34bb11f664/src/building/validation.ts

目标文件（只允许新建这三个文件）：
E:/mcagent/mcagent-body/src/building/schema.js
E:/mcagent/mcagent-body/src/building/validation.js
E:/mcagent/mcagent-body/test/building-schema.test.js

转换要点（schema.js）：
- import { z } from "zod"; 改成 const { z } = require("zod");
- 删掉所有 type 导出与 z.infer / z.output 类型别名（JS 不需要）
- 保留全部 zod schema 与常量：BuildingAnchorSchema、PaletteSchema、PointSchema（私有）、TransformSchema（私有）、MaterialSchema（私有）、Common（私有）、Footprint（私有）、BuildingComponentSchema、BuildingDesignSchema（含 .transform 生成 component-001 这类 id 的逻辑）、BUILDING_SCHEMA_VERSION
- 导出：module.exports = { BuildingAnchorSchema, PaletteSchema, BuildingComponentSchema, BuildingDesignSchema, BUILDING_SCHEMA_VERSION };

转换要点（validation.js）：
- import { BuildingDesignSchema } from "./schema.js"; 改成 const { BuildingDesignSchema } = require("./schema");
- 删掉 interface BuildingLimits、type-only 导入与类型注解
- 保留 DEFAULT_BUILDING_LIMITS（数组内容逐项照抄）与 validateBuildingDesign 的逻辑和错误文案
- 导出：module.exports = { DEFAULT_BUILDING_LIMITS, validateBuildingDesign };

文件头（逐字；validation.js 的说明换成 validation 部分）：
// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-20): TypeScript → CommonJS; types stripped; logic unchanged.

测试文件：用 node:test 和 node:assert/strict；require("../src/building/schema.js") 和 require("../src/building/validation.js")；写 3 个断言：
- 一个最小合法 design（1 个 cuboid 组件，palette 用 DEFAULT_BUILDING_LIMITS 允许的材料，如 oak_planks / stone_bricks / glass / torch / bookshelf / chest / crafting_table / furnace / oak_door）能通过 validateBuildingDesign，且组件的 id 被自动补成 "component-001"
- palette 里放一个不在允许清单的材料（如 diamond_block）时 validateBuildingDesign 抛错，错误信息匹配 /not approved/
- components 为空数组时 BuildingDesignSchema.parse 抛错
测试名称用中文或英文都行，但要能看出测的是什么。

允许 require：zod、./schema。

S6 自检（在 E:/mcagent/mcagent-body 下运行）：
node --check src/building/schema.js
node --check src/building/validation.js
node --test test/building-schema.test.js
期望：3 个测试全部通过，0 失败。

──────────────────────────────
三、S4：移植 terrain/verification.ts

源文件（锁定 commit 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664）：
https://raw.githubusercontent.com/hollowc2/Blockhead/6b5cb37e396e14aa85cf92f7f3da2e34bb11f664/src/terrain/verification.ts
https://raw.githubusercontent.com/hollowc2/Blockhead/6b5cb37e396e14aa85cf92f7f3da2e34bb11f664/src/terrain/verification.test.ts

目标文件（只允许新建这两个文件）：
E:/mcagent/mcagent-body/src/terrain/verification.js
E:/mcagent/mcagent-body/test/terrain-verification.test.js

转换要点：
- 删掉 import type { Bot } from "mineflayer"、import type { Block } ...、import type { ... } from "./classification.js"、import type { ... } from "./schema.js"、import type { SkillErrorCode, SkillResult } from "../skills/skill-library.js"（全是类型）
- import { Vec3 } from "vec3"; 改成 const { Vec3 } = require("vec3");
- import { classifyObservedBlock, ... } from "./classification.js"; 改成 const { classifyObservedBlock } = require("./classification");
- import { mineshaftSegment } from "./geometry.js"; 改成 const { mineshaftSegment } = require("./geometry");
- 保留并导出：verifyExcavationVolume、verifyClearArea、verifyFlattenArea、verifyMineshaft；内部辅助 errorCodeFor、isWater、mismatch、mineshaftDirection、routeCells 保持私有
- 返回对象的字段名和形状保持不变：{ ok, status, errorCode, message, data, retryable }；不要改接我们的 TaskError 或 reasons.js
- 逻辑、错误文案、数值（64、1.5 等）、注释一律不改
- 文件末尾：module.exports = { verifyExcavationVolume, verifyClearArea, verifyFlattenArea, verifyMineshaft };

文件头（逐字）：
// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-20): TypeScript → CommonJS; type-only imports removed; return object shape unchanged; logic otherwise unchanged.

测试文件：用 node:test 和 node:assert/strict；require("../src/terrain/verification.js") 与 require("../src/terrain/schema.js")；把 block / botAt 两个辅助函数改成普通 JS 对象（去掉 as unknown as Block 等断言）；保留 7 个 test 的名称和断言，不增不减。

允许 require：vec3、./classification、./geometry（测试另可 require ./schema）。

S4 自检（在 E:/mcagent/mcagent-body 下运行）：
node --check src/terrain/verification.js
node --test test/terrain-verification.test.js
期望：7 个测试全部通过，0 失败。

──────────────────────────────
四、S7：移植 building/compiler.ts

源文件（锁定 commit 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664）：
https://raw.githubusercontent.com/hollowc2/Blockhead/6b5cb37e396e14aa85cf92f7f3da2e34bb11f664/src/building/compiler.ts
https://raw.githubusercontent.com/hollowc2/Blockhead/6b5cb37e396e14aa85cf92f7f3da2e34bb11f664/src/building/building.test.ts

目标文件（只允许新建这两个文件）：
E:/mcagent/mcagent-body/src/building/compiler.js
E:/mcagent/mcagent-body/test/building-compiler.test.js

转换要点：
- import { createHash } from "node:crypto"; 改成 const { createHash } = require("node:crypto");
- import { BUILDING_SCHEMA_VERSION, BuildingDesignSchema, ... } from "./schema.js"; 改成 const { BUILDING_SCHEMA_VERSION, BuildingDesignSchema } = require("./schema");
- import { DEFAULT_BUILDING_LIMITS, ... } from "./validation.js"; 改成 const { DEFAULT_BUILDING_LIMITS } = require("./validation");
- 删掉所有 export interface / type 声明与类型注解；保留内部辅助函数 key、rotate、materialFor
- 保留并导出：BUILDING_COMPILER_VERSION、DEFAULT_BLUEPRINT_CHUNK_SIZE、compileBuildingDesign、createBlueprintPhases
- 逻辑、数值（50、1.5 等）、排序规则、错误文案、注释一律不改
- 文件末尾：module.exports = { BUILDING_COMPILER_VERSION, DEFAULT_BLUEPRINT_CHUNK_SIZE, compileBuildingDesign, createBlueprintPhases };

文件头（逐字）：
// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-20): TypeScript → CommonJS; types stripped; logic unchanged.

测试文件：先读 building.test.ts 的 import；只移植不依赖 templates.ts、village.ts、saved-plan.ts 的用例（也就是只用 schema / validation / compiler 的用例），用 node:test 和 node:assert/strict，require("../src/building/compiler.js") 等；依赖被排除文件的用例不要移植，在汇报里列出它们的名称。

允许 require：node:crypto、./schema、./validation。

S7 自检（在 E:/mcagent/mcagent-body 下运行）：
node --check src/building/compiler.js
node --test test/building-compiler.test.js
期望：移植过来的测试全部通过，0 失败。

──────────────────────────────
全部完成后的总自检（在 E:/mcagent/mcagent-body 下运行）：
node --check src/terrain/schema.js
node --check src/building/schema.js
node --check src/building/validation.js
node --check src/terrain/verification.js
node --check src/building/compiler.js
node --test test/terrain-schema.test.js test/building-schema.test.js test/terrain-verification.test.js test/building-compiler.test.js
期望：4 个测试文件全部通过，0 失败（用例数：S5 2 项、S6 3 项、S4 7 项、S7 为实际移植过来的用例数）。

汇报格式（中文）：
- 新建/修改的文件路径（按 S5、S6、S4、S7 分组）
- 每项导出的符号列表
- 删掉或改名的符号及原因（没有就写“无”）
- 未移植的测试用例名称（S7 必填；其它没有写“无”）
- 每项自检命令的原始输出（包含 pass/fail 数字），以及最后总自检的原始输出
- 未解决/需要确认的问题
```

---

## 7. S8 提示词：补 `building/compiler.js` 测试

> 派发前提：S7 已交付 `E:/mcagent/mcagent-body/src/building/compiler.js`（及同目录 `schema.js`、`validation.js`）。上游 `building.test.ts` 的 9 个用例全部依赖 `templates.ts`（不在移植范围），所以 `test/building-compiler.test.js` 目前只有注释没有用例。本提示词只让小模型写测试，不改任何源文件。

```text
【任务】给 E:/mcagent/mcagent-body/src/building/compiler.js 补写测试，只改测试文件，不改任何源文件。

背景：我们在 E:/mcagent 开发 Minecraft AI 角色执行层 mcagent-body（Node 22，CommonJS，已装 zod 3.25.76）。building/schema.js、building/validation.js、building/compiler.js 刚从 Blockhead 移植过来；上游的 building.test.ts 全部依赖未移植的 templates.ts，所以现有 test/building-compiler.test.js 没有用例。现在需要你根据源文件的实际行为写一组测试。

先读这三个文件（只读，不要改）：
- E:/mcagent/mcagent-body/src/building/schema.js
- E:/mcagent/mcagent-body/src/building/validation.js
- E:/mcagent/mcagent-body/src/building/compiler.js
再读现有测试文件，保留它的文件头和“No upstream cases were portable ...”那段注释：
- E:/mcagent/mcagent-body/test/building-compiler.test.js

只允许修改这一个文件：
E:/mcagent/mcagent-body/test/building-compiler.test.js

硬性规则：
1. 只改上面这个测试文件；不要改 src 下任何文件；不要改 package.json / package-lock.json；不要 npm install；不要 git 操作；不要启动服务或连接 Minecraft。
2. 用 node:test 和 node:assert/strict；不要引入新依赖；不要 require templates.js / village.js / saved-plan.js 等不存在的文件；只用 schema / validation / compiler 三个模块。
3. 测试用自己手写的最小 design（不要依赖任何模板函数）。建议用一个 origin 如 { x: 10, y: 64, z: -4, dimension: "overworld" }，palette 用默认材料（cobblestone、stone_bricks、smooth_stone、dark_oak_planks、glass、oak_planks、cyan_concrete、torch、bookshelf 都在允许清单里），组件可用 { type: "cuboid", width: 4, depth: 4, height: 3, mode: "hollow" } 加 { type: "door", width: 1, height: 2 }。
4. 断言必须基于源文件真实行为；先跑 node 试算再写期望值，不要凭猜。如果发现源文件行为像 bug，不要修，写进汇报的“需要确认的问题”。
5. 覆盖下面这些点（每点至少一个 test，测试名能看出测什么，中英文都行）：
   - 同一 design、同一 origin 编译两次：operations 与 hash、phases 完全一致；每阶段内坐标不重复；op id 形如 op-00000 且连续；absolute = origin + 相对坐标；compilerVersion 等于 BUILDING_COMPILER_VERSION，schemaVersion 为 "1.0.0"；footprint、estimates.blocks、estimates.materials 与手算一致。
   - phases：每个分块 operationEnd - operationStart 不超过 DEFAULT_BLUEPRINT_CHUNK_SIZE；每个分块内所有 operation 属于同一 phase。
   - 门替换：doors_windows 的操作 structural 为 false、replaceExisting 为 true、material 为 oak_door；同一坐标在 structural_shell 里存在更早的操作（下标更小）。
   - 旧设计补 id：components 不带 id 时，经 BuildingDesignSchema.parse 后得到 component-001、component-002。
   - createBlueprintPhases：同样的 operations 和 chunkSize 调两次结果 deepEqual；chunkSize 为 0、-1、1.5 时抛错（错误信息含 positive integer）。
   - fail closed：palette 或组件 material 放不在允许清单的材料（如 diamond_block、tnt）时 validateBuildingDesign 抛错（信息含 not approved）；给 compileBuildingDesign 传很小的 limits（如 maxWidth: 4、maxOperations: 10）时抛错（信息含 exceeds configured building limits）；两个同坐标不同材料的 cuboid 抛错（信息含 conflicting components）；components 里放 { type: "javascript" } 时 BuildingDesignSchema.safeParse 返回 success: false。
6. 不要删除文件头和注释；用例写在注释后面。

自检（在 E:/mcagent/mcagent-body 下运行）：
node --test test/building-compiler.test.js
期望：全部通过，0 失败。

汇报格式（中文）：
- 修改的文件路径
- 每个 test 的名称和它验证的点
- 自检命令的原始输出（含 tests / pass / fail 数字）
- 需要确认的问题（没有写“无”）
```

---

## 8. S9 提示词：C3 新增能力与任务测试（执行层 + 插件）

> 派发前提：C3 源码（`inspect`/`craft` 能力、`terrain.flatten`、`build.structure`、`craft.item`、插件 anchor 解析与审计字段）已落地，现有测试执行层 170 项、插件 322 项全过。本提示词只让小模型写测试，不改任何源文件、不改运行配置、不启动服务。

```text
【任务】给 E:/mcagent 里 C3 新增的原子能力与高层任务补测试，只新建/修改下面列出的测试文件，不改任何源文件。

背景：我们在 E:/mcagent 开发 Minecraft AI 角色执行层 mcagent-body（Node 22，CommonJS，node:test）和 AstrBot 插件 astrbot-plugin（Python，pytest）。C3 新增了：
- 原子能力 inspect（读授权区域内的方块表）与 craft（校验工作台后调 src/primitives/craft.js 的 craftItem）；
- 任务 terrain.flatten（整平）、build.structure（墙/房间/塔/金字塔）、craft.item（合成）；
- 插件 skills.py 对 build.structure 的 anchor 做地点解析与区域检查，任务审计补 params/scope/reason/progress。
这些新代码目前只有临时脚本验证过，没有正式测试。你需要按下面要求补测试。

先读这些文件（只读，不要改）：
- E:/mcagent/mcagent-body/src/capabilities/index.js（重点看 inspect、craft 两个方法，以及 readBox、assertWritable、abortable）
- E:/mcagent/mcagent-body/src/tasks/builtins/common.js
- E:/mcagent/mcagent-body/src/tasks/builtins/terrain.js
- E:/mcagent/mcagent-body/src/tasks/builtins/build.js
- E:/mcagent/mcagent-body/src/tasks/builtins/craft.js
- E:/mcagent/mcagent-body/src/building/simple.js、src/terrain/flatten.js
- E:/mcagent/mcagent-body/test/capabilities.test.js、test/tasks-builtins.test.js（学习它们的替身写法）
- E:/mcagent/astrbot-plugin/mcagent/skills.py 的 _scope_summary、_resolve_task_scope、submit_task、task_status
- E:/mcagent/astrbot-plugin/tests/test_skills.py 的 FakeClient、env 夹具和现有 submit_task/task_status 用例

只允许新建或修改这 6 个测试文件：
1. 新建 E:/mcagent/mcagent-body/test/capabilities-inspect-craft.test.js
2. 新建 E:/mcagent/mcagent-body/test/tasks-terrain.test.js
3. 新建 E:/mcagent/mcagent-body/test/tasks-build.test.js
4. 新建 E:/mcagent/mcagent-body/test/tasks-craft.test.js
5. 修改 E:/mcagent/mcagent-body/test/tasks-builtins.test.js（只在文件末尾新增 1 个 test，不改已有测试和 createWorld）
6. 修改 E:/mcagent/astrbot-plugin/tests/test_skills.py（只在文件末尾追加新的 test 函数，不改已有测试和夹具）

硬性规则：
1. 只改上面 6 个文件；不要改 src 下任何文件；不要改 package.json / package-lock.json；不要 npm install；不要 git 操作；不要启动服务或连接 Minecraft；不要改任何插件源码或配置。
2. 执行层用 node:test 和 node:assert（参照现有测试风格：const test = require('node:test'); const assert = require('node:assert');），不要引入新依赖。
3. 插件用 pytest，复用现有 env 夹具与 run() 辅助，不要新增依赖。
4. 每个新测试文件顶部写 'use strict';，测试名用中文说明测什么；每个用例自己构造最小替身，不要依赖真实 Minecraft。
5. 断言必须基于源码真实行为：先写临时 node -e / python 片段试算，再写期望值；不要凭猜。如果发现源码行为和下面描述不一致，不要改源码，按真实行为写断言并在汇报的“需要确认的问题”里说明。
6. 不要写依赖真实窗口点击的 craft 成功用例（合成成功的窗口替身已在 test/l2-actions.test.js 覆盖）；本提示词的 craft 相关用例只测校验、授权与失败路径。
7. 代码用 ASCII 引号；路径按测试文件位置写相对 require，不要写 Windows 反斜杠。

Part A：执行层测试（E:/mcagent/mcagent-body）

A1. test/capabilities-inspect-craft.test.js（新建）
参照 test/capabilities.test.js 的 makeHarness 写法，自己写一个最小替身（createCapabilityExecutor({ session })，meta 用 { signal, scope, run_id: 'r1' }）。scope 用 { regions: [{ id: 'work', min: { x: -5, y: 60, z: -5 }, max: { x: 5, y: 70, z: 5 } }] }。
inspect 用例（至少覆盖）：
- 授权区域内：设置 (0,63,0) stone、(1,64,0) oak_log、(2,64,0) dirt、(0,64,0) air，并往 blocks Map 放一个 { name: 'bedrock', position: { x: 3, y: 64, z: 0 }, boundingBox: 'block', diggable: false }；对 min(0,63,0) max(3,64,0) 调 inspect：cells 里有 stone、oak_log、dirt 和 bedrock（bedrock 的 diggable === false），air 不出现，未设置的格子（blockAt 返回 null）进 unobserved；count 4、total 8、complete false。把剩余格子设成 air 后再调：unobserved 为空、complete true。
- 越界：盒子任一维超出 work 区域（如 max.x = 6）→ 拒绝码 out_of_scope；scope 传 null 也拒绝 out_of_scope。
- region_too_large：scope 用 huge（min -100,0,-100 / max 100,100,100），盒子 min(-60,60,-60) max(60,70,60) → 拒绝码 region_too_large。
- 参数非法：缺 max → invalid_params。
- 取消：AbortController 先 abort('cancelled')，signal 放进 meta → 拒绝码 cancelled。
craft 用例（在这个文件里另写一个最小 craft 假会话，不要改 capabilities.test.js 的 makeHarness）：
- 假 bot 需要：entity.position、blockAt(p)（返回 { name, boundingBox } 或 null）、registry.itemsByName 与 registry.items（至少 oak_planks、stick、iron_pickaxe、crafting_table）、recipesFor()、recipesAll()、clickWindow()；session 需要 bot、inventory() 返回 { items: [] }、status()。
- 缺 item / count 为 0、65、1.5 → invalid_params。
- station 不是对象（如 'x'）→ invalid_params；station 在 scope 外（如 {x:9,y:64,z:0}）→ out_of_scope；station 在 scope 内但该格是 stone → station_not_found；station_radius 为 17 或 -1 → invalid_params。
- 物品名不在 registry（如 unobtainium），recipesFor/recipesAll 返回 [] → item_not_found。
- recipesFor/recipesAll 都返回 []，item 为 oak_planks → missing_materials，且 err.detail 里 item 为 oak_planks、missing 为 []。
- recipesFor 返回 []、recipesAll 返回 [{ requiresTable: true, delta: [], result: { id: 4, count: 1 } }] → station_required。
- 把 bot.recipesFor 设为 undefined → capability_unavailable。

A2. test/tasks-terrain.test.js（新建）
自己写一个假世界 + createTaskRuntime({ session, capabilities: new Set(['move','inspect','dig','place','select_tool','collect','equip','inventory','scan','craft','toss']), settleMs: 5 })，参考 test/tasks-builtins.test.js 的 createWorld，但必须注意三点：
- bot.blockAt(pos) 对未设置的格子返回空气方块对象 { name: 'air', position: { x, y, z }, boundingBox: 'empty' }，不要返回 null（否则 inspect 会当成未观察）；
- 实现 bot.placeBlock(support, face)：把 (support.position.x + face.x, support.position.y + face.y, support.position.z + face.z) 设为 bot.heldItem.name（face 是 {x,y,z} 偏移）；
- session.move(opts) 把 bot.entity.position 设为 { x: opts.x, y: opts.y, z: opts.z }、删掉 2.5 格内的 item 实体、返回 { result: 'arrived', request_id: opts.request_id || null }；bot.dig(block) 把该格设 air 并在 bot.entities 里加一个 { id, name: 'item', position: { x, y, z } }；session.equip(item, destination) 设置 bot.heldItem 或抛 { code: 'item_not_found' }；session.stop() 返回 { stopped: true }。
地形基线（多数用例共用）：region = { id: 'pad', min: { x: 0, y: 62, z: 0 }, max: { x: 2, y: 67, z: 2 } }，scope = { regions: [region] }；y=62 和 y=63 全部 stone，然后把 (2,63,2) 设为 air（形成一个填坑），(0,64,0) 设为 stone（形成一个挖高），其余 y>=64 保持空气；角色初始位置 { x: 1, y: 64, z: 1 }。
用例（至少覆盖）：
- 挖高填低成功：背包放 3 个 dirt，提交 terrain.flatten { region: 'pad' }（run_id 自定）。期望 status succeeded；data.walking_y === 64、cut === 1、filled === 1、columns === 9、verified === 9、inspected === 36、verified_result === 'flatten_area_verified'、geometry_hash 是非空字符串；世界 (0,64,0) 变 air、(2,63,2) 变 dirt。
- 指定 height：同一世界 params 加 height: 64 仍成功且 walking_y 64；height: 67（walkingY + 2 超出 maxY 67）或 height: 62（支撑层低于 minY）→ blocked 且 reason 为 'unsafe_geometry'。
- 危险/不可破坏方块：在基线世界上把 (1,64,1) 分别改成 water、lava、bedrock、chest，提交后分别 blocked，reason 依次为 'water_hazard'、'lava_hazard'、'unbreakable_block'、'protected_fixture'（可再核对 data.error_code 为对应大写错误码）。
- 缺料：基线世界不放任何填充方块，提交后 blocked reason 'missing_materials'，data.missing 为 [{ item: 'dirt', need: 1, have: 0 }]、data.candidates 为 ['dirt','cobblestone','stone','netherrack']、data.fill_cells === 1；改成 params { region: 'pad', fill: 'cobblestone' } 且背包放 1 个 cobblestone → succeeded，且 (2,63,2) 变 cobblestone。
- 参数校验：直接 require ../src/tasks/builtins/terrain 的 validateFlatten，传 { fill: 'water' } 和 { fill: 'bad name!' } 都抛 code 为 invalid_params 的错。
- region_not_authorized：params region 'ghost' → blocked reason 'region_not_authorized'。
- region_too_large：region x 0..32、y 62..67、z 0..2（宽 33）→ blocked reason 'region_too_large'。
- raw_coordinates_rejected：kernel.submit 时 params 带 cells: [[0, 64, 0]] → 该 Promise 拒绝，err.code === 'raw_coordinates_rejected'。
- 取消：给假世界加一个“下一次 session.move 挂起”的开关（例如 world.gateNextMove = true 时 session.move 返回一个 Promise 并把它存到 world.pendingMove；session.stop() 用 { result: 'stopped' } 解决它）。基线世界开启开关后提交 terrain.flatten，等 world.pendingMove 出现，调用 kernel.cancel(run_id, '玩家取消')，再 await 提交结果：期望 status 'cancelled'，且 calls 里没有任何 dig 记录。

A3. test/tasks-build.test.js（新建）
假世界与 A2 相同，但地形基线换成：region = { id: 'pad', min: { x: 0, y: 63, z: 0 }, max: { x: 6, y: 70, z: 6 } }，scope = { regions: [region] }；y=63 全部 stone，其余为空气；角色初始位置 { x: 1, y: 64, z: 1 }。
用例（至少覆盖）：
- 尺寸与形状校验：直接 require ../src/tasks/builtins/build 的 validateBuild，以下都抛 code 为 invalid_params：shape 'castle'；width 0 或 16；height 0 或 13；length 0 或 16；shape 'wall' 且 length 2；shape 'pyramid' 且 width 4（偶数）；shape 'pyramid' 且 width 5、height 4（超过该底面上限 3）。合法的 pyramid 3/2/3 不抛。
- 墙成功：背包放 64 个 oak_planks，params { region: 'pad', shape: 'wall', width: 3, height: 2, length: 1 }。期望 succeeded；data.origin 为 { x: 2, y: 64, z: 3, dimension: 'overworld' }、material 'oak_planks'、blocks 6、phases 1、placed 6、satisfied 6、verified true；世界 (2,64,3) 和 (4,65,3) 都是 oak_planks。
- 金字塔成功：params { region: 'pad', shape: 'pyramid', width: 3, height: 2, length: 3 } → succeeded，data.origin { x: 2, y: 64, z: 2 }、blocks 10（实心层：底层 9 块 + 顶层中心 1 块）、placed 10；(3,65,3) 是 oak_planks。
- 房间带门成功：背包放 64 个 oak_planks 和 2 个 oak_door，params { region: 'pad', shape: 'room', width: 3, height: 2, length: 3 } → succeeded，data.origin { x: 2, y: 64, z: 2 }、blocks 25、phases 2、placed 25；(3,64,4) 和 (3,65,4) 是 oak_door。
- 房间缺门：同样的世界只放 oak_planks → blocked reason 'missing_materials'，data.missing 为 [{ item: 'oak_door', need: 2, have: 0 }]，data.materials 为 { oak_planks: 23, oak_door: 2 }。
- 地面不平：在基线世界上把 (2,64,2) 设为 stone，提交墙 → blocked reason 'terrain_uneven'，data.surface_min 64、surface_max 65、columns 9。
- 场地被占：在基线世界上把 (2,64,2) 设为 water，提交房间（背包 oak_planks 64 + oak_door 2）→ blocked reason 'site_not_clear'（如果实际首个待放格不是该坐标，以运行结果为准调整断言并在汇报里说明）。
- 缺料：墙 3×2×1 只放 2 个 oak_planks → blocked reason 'missing_materials'，data.missing 为 [{ item: 'oak_planks', need: 6, have: 2 }]、data.materials 为 { oak_planks: 6 }。
- anchor：同一墙参数加 anchor: 'corner' → origin.x 0、origin.z 0；scope 加 places: [{ id: 'station', x: 1, y: 64, z: 2, range: 2 }] 且 anchor: 'station' → origin.x 1、origin.z 2；anchor 'ghost' → blocked reason 'place_not_authorized'；place 在 { x: 5, y: 64, z: 0 } 且 width 3（超出 maxX 6）→ blocked reason 'out_of_scope'。
- region_too_small：width 8（大于区域宽 7）→ blocked reason 'region_too_small'；height 8（originY 64 + 8 > maxY 70）→ blocked reason 'region_too_small' 且 data.origin_y 64。
- region_not_authorized：region 'ghost'。
- raw_coordinates_rejected：params 带 targets: [[2, 64, 3]] 提交时 Promise 拒绝，err.code === 'raw_coordinates_rejected'。
- 取消：角色初始位置改为 { x: 0, y: 64, z: 0 }（到第一个待放格 (2,64,3) 距离大于 4，会先走位），开启 move 挂起开关，提交墙，等挂起后 kernel.cancel，再 await：status 'cancelled'，且 calls 里没有任何 place 记录。

A4. test/tasks-craft.test.js（新建）
可以只写最小假会话（不需要窗口点击），capabilities 用 new Set(['move','scan','craft','inventory'])。假 bot 需要：entity.position、registry.itemsByName/items（至少 oak_planks、stick、torch、coal）、blockAt(p)（默认返回空气方块对象）、inventory.items()、recipesFor、recipesAll、clickWindow（空函数即可）；session 需要 bot、status()、inventory()、move(opts)（更新位置返回 { result: 'arrived' }）、stop()。
用例（至少覆盖）：
- 参数校验：直接 require ../src/tasks/builtins/craft 的 validateCraft，{ item: 'bad name' } 与 { item: 'oak_planks', count: 0 }、count: 65 都抛 invalid_params。
- findLogSource（同一模块导出）：items 为 [{ name: 'oak_log', count: 2 }, { name: 'birch_log', count: 1 }] 且无偏好 → { wood: 'oak', plank: 'oak_planks', count: 2 }；偏好 'birch_planks' 且 items 为 oak_log 2 + stripped_birch_log 1 → { wood: 'birch', plank: 'birch_planks', count: 1 }；只有 oak_planks 时返回 null。
- trySupplement（同一模块导出）：自己写一个假 ctx（act 记录调用并返回 { crafted, produced }；observe 返回当前 inventory；假 ctx 的 act 收到 craft 时要更新 inventory，例如合成木板后往 items 里加 4n 个木板并扣掉对应原木，这样后续 observe 能看到新物品）。
  * missing [{ item: 'stick', need: 2 }]、背包只有 1 个 oak_log → 返回 { ok: true }，act 依次收到 craft { item: 'oak_planks', count: 1 } 和 craft { item: 'stick', count: 1 }；
  * missing [{ item: 'oak_planks', need: 3 }]、背包 1 个 oak_log → ok: true，act 收到 craft { item: 'oak_planks', count: 1 }；
  * missing [{ item: 'oak_planks', need: 5 }]、背包 1 个 oak_log → { ok: false, reason: 'not_enough_logs' } 且 act 没被调用；
  * missing [{ item: 'stick', need: 4 }]、背包只有 1 个 oak_planks → { ok: false, reason: 'no_logs' }；
  * missing [{ item: 'coal', need: 2 }] → { ok: false, reason: 'no_supplement' }。
- 任务错误路径（kernel.submit，scope 用 { regions: [{ id: 'pad', min: { x: -4, y: 63, z: -4 }, max: { x: 4, y: 67, z: 4 } }] }）：
  * region 为 'ghost' → blocked reason 'region_not_authorized'；
  * item 'unobtainium'（不在 registry）→ failed reason 'item_not_found'；
  * recipesFor 与 recipesAll 都返回 []，item 'oak_planks' → blocked reason 'missing_materials'，data.missing 为 []、data.supplements 为 []；
  * recipesFor 返回 []、recipesAll 返回 [{ requiresTable: true, delta: [], result: { id: 4, count: 1 } }] → blocked reason 'station_required'；
  * recipesFor 与 recipesAll 都返回同一个火把配方 [{ requiresTable: false, delta: [{ id: 5, count: -1 }, { id: 6, count: -1 }, { id: 8, count: 4 }], result: { id: 8, name: 'torch', count: 4 } }]（id 5=stick、6=coal、8=torch），背包为空，params { item: 'torch', count: 2 } → blocked reason 'missing_materials'，data.missing 里包含 stick need 2 与 coal need 2，data.supplement 为 'no_logs'，data.supplements 为 []。

A5. test/tasks-builtins.test.js（追加 1 个 test，不改已有内容）
在文件末尾新增 test('catalog 在启用 inspect/place/equip/craft 等能力后暴露全部内置任务', ...)：用现有 createWorld() 和 w.transport({ capabilities: [...] })，capabilities 传 ['move','scan','dig','place','select_tool','collect','inventory','toss','inspect','equip','craft']，断言 kernel.catalog() 的 name 排序后为 ['build.structure','craft.item','inventory.unload','move.to','terrain.flatten','woodcut.gather']。

Part B：插件测试（E:/mcagent/astrbot-plugin/tests/test_skills.py 末尾追加）
复用现有 env 夹具（regions 有 home_yard（x -4..4, y 63..67, z -4..4）与 yard（x -2..2, y 63..67, z -2..2），places 有 station { x: 3.0, y: 64.0, z: 4.0, range: 2 }）和 run()。追加的 test 至少覆盖：
- build.structure + anchor 'station' + region 'home_yard'：run(env.skills.submit_task('build.structure', {'region': 'home_yard', 'shape': 'wall', 'width': 3, 'height': 2, 'length': 1, 'anchor': 'station'}, task_id='b1')) 返回含“已提交任务 build.structure”；env.client.calls 里最后一次 ('task_run', ...) 的 scope 同时含 regions（home_yard 的 min/max）和 places（[{'id': 'station', 'x': 3.0, 'y': 64.0, 'z': 4.0, 'range': 2}]）。
- anchor 'center' 或 'corner'：scope 只有 regions，没有 places 键（例如 run(..., {'region': 'home_yard', 'shape': 'wall', 'width': 3, 'height': 2, 'length': 1, 'anchor': 'center'}, task_id='b2') 后检查最后一次 task_run 的 scope == {'regions': [{'id': 'home_yard', 'min': {'x': -4.0, 'y': 63.0, 'z': -4.0}, 'max': {'x': 4.0, 'y': 67.0, 'z': 4.0}}]}）。
- anchor 未登记：anchor 'ghost' → 返回含“未登记地点 ghost”，不创建任务（env.mgr.get(...) is None，env.client.calls 无新增 task_run）。
- anchor 类型非法：anchor 123 → 返回含“anchor 必须是 center / corner 或登记地点 ID”。
- anchor 地点不在 region 内：region 'yard'（x -2..2）、anchor 'station'（x 3.0）→ 返回含“锚点地点 station 不在区域 yard 内”，不创建任务。
- 审计字段：提交 build.structure（region home_yard、anchor station）后，env.audit.records 中 kind 为 'character.task.started' 与 'character.task.accepted' 的记录都带 params（等于按键排序、无空格的 JSON 字符串，如 '{"anchor":"station","height":2,"length":1,"region":"home_yard","shape":"wall","width":3}'）和 scope（{'regions': ['home_yard'], 'places': ['station']}）。
- task_status 审计：提交一个任务后设置 env.client.task_status_result = {'runs': [{'run_id': 't1', 'state': 'finished', 'result_status': 'blocked', 'result_reason': 'missing_materials', 'cancelled': None, 'progress': {'step': 'intent'}}], 'active': None, 'suspended': []}，调 run(env.skills.task_status('t1'))，检查最后一条 kind 为 'character.task.finished' 的审计记录里 task 为你提交的任务名、status 为 'blocked'、reason 为 'missing_materials'、progress 为 {'step': 'intent'}；再测一次只有 cancelled（如 'player'）且没有 result_reason 的运行，reason 应为 'player'。

自检（全部要跑，把原始输出贴进汇报）：
1. cd E:/mcagent/mcagent-body && node --test test/capabilities-inspect-craft.test.js test/tasks-terrain.test.js test/tasks-build.test.js test/tasks-craft.test.js test/tasks-builtins.test.js
2. cd E:/mcagent/mcagent-body && npm test
3. cd E:/mcagent/astrbot-plugin && E:/miniforge3/python.exe -m pytest -p no:cacheprovider tests/test_skills.py
4. cd E:/mcagent/astrbot-plugin && E:/miniforge3/python.exe -m pytest -p no:cacheprovider tests
期望：全部通过，0 失败；npm test 总数 = 原 170 + 你新增的用例数；插件总数 = 原 322 + 你新增的用例数。

汇报格式（中文）：
- 新建/修改的文件路径
- 每个 test 的名称和它验证的点
- 四条自检命令的原始输出（含 tests / pass / fail 数字）
- 需要确认的问题（没有写“无”）
```
