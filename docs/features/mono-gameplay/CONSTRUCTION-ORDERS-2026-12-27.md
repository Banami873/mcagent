# 施工工单（2026-12-27 批）

对应审查：`CODE-AUDIT-2026-12-27.md`。本批只修与“智能/高效”无关的正确性、一致性、文案与文档问题。
**低价 AI 只做 C1–C3；M1–M5 不要派给低价 AI。**

## 一、派工说明（给服主看）

### 1. 能派和不能派

| 工单 | 内容 | 谁做 | 依赖 | 结果 |
|---|---|---|---|---|
| C1 | 写入口双向占用（内核 + HTTP 路由 + 测试） | 低价 AI 可做 | 无 | 单步写执行中，任务提交与第二个单步写都被拒 |
| C2 | 中文任务名与失败原因补全（插件） | 低价 AI 可做 | 无 | `place.station` 有中文名，11 个英文 reason 有中文 |
| C3 | 元数据、文档、配置描述清理（纯文字） | 低价 AI 可做 | 无 | 过期描述全部更正 |
| M1 | `woodcut.gather` 消费 `collect` 的 `confirmed` | 中等模型 | 无 | 拾取未确认不再算成功 |
| M2 | 12 个 L1 HTTP 写路由回执统一（跨仓库） | 中等模型 | 无 | 三条通道回执形状统一 |
| M3 | `features.knowledge`、两个 `limits` 参数接入实现 | 需先有设计稿，标准模型 | 无 | 死开关变成真功能 |
| M4 | 删除 `mc_character` 并迁移旧动作 | 标准模型 | M2 | 旧工具移除、动作并入现有工具 |
| M5 | 拆 `main.py`（4500 行）与 `skills.py`（3255 行） | 标准模型 | 无 | 大文件按职责拆回 `mcagent/` |

M1–M5 的原因：涉及跨文件语义判断、跨仓库契约或测试替身行为，低价 AI 容易“改到全绿但改错”。

### 2. 派工顺序与并行

1. 先派 **C1** 一个（改 `mcagent-body`）。
2. C2（`astrbot-plugin`）与 C3（三个仓库只有文字）可以和 C1 **同时**派，互不改同一个文件。
3. 三张都回报、验收通过后，再开下一批。

### 3. 每次派工怎么发

开一个新对话，把下面两段原样贴给施工 AI：第一段是通用规则，第二段是整张工单。

```
你只负责完成下面这一张施工工单。
规则：
1. 只允许修改工单里"允许修改的文件"；其它文件一个字都不要改，不要新建文件（工单要求新建的除外）。
2. 不安装依赖、不运行 npm install、不跑全量测试；只运行工单里写的验收命令。
3. 不提交（git commit）、不推送（git push）、不改 git 配置。
4. 工单里的代码片段按原样使用；锚点文字找不到、或文件与描述不一致时：停下，回报你看到的实际内容，不要猜。
5. 验收命令失败时：停下，回报完整报错原文，不要自己发挥去改别的文件。
6. 完成后按这个格式回报：
   - 改了哪些文件（路径 + 一句话）
   - 验收命令的完整输出（最后 30 行即可）
   - 与工单不一致、你不确定的地方（没有就写"无"）
```

### 4. 验收要看的（服主自检）

- 回报里的测试输出必须是 `pass` 且 `fail 0`（或 pytest 的 `passed`），不是施工 AI 口头说通过。
- 自己跑一次：`git -C E:/mcagent status --short`，只应出现工单列出的文件（以及原有的 `?? data/`）；`git -C astrbot-plugin status --short` 同理。
- 施工 AI 不改测试断言来迁就代码（C1、C2 只允许新增测试，不允许改已有测试）。

---

## 二、通用背景（施工 AI 只用知道这些）

- 仓库：`E:/mcagent`（根仓，含 `mcagent-body/`、`docs/`）、`E:/mcagent/astrbot-plugin`、`E:/mcagent/fabric-mod`（后两个是独立 git 仓库）。
- 项目最高依据：`E:/mcagent/docs/features/mono-gameplay/REQUIREMENTS-BASELINE.md`；本次工单与它一致。
- Windows 环境用 Git Bash 跑命令；Node 测试在 `E:/mcagent/mcagent-body` 下运行；插件测试用 `E:/miniforge3/python.exe`。
- 插件仓库提交会自动同步文件到本机 AstrBot 插件目录并生效，所以**更不许**施工 AI 提交。

---

## 三、C1：写入口双向占用

### 目标

单步写（12 个 L1 写路由与 `/l2/run` 的非 observe 动作）执行期间，内核要记得“身体被单步写占着”：

- 执行中提交任务 → 409 `busy`，不启动任务；
- 执行中再来一个单步写（L1 路由或 `/l2/run` 写动作）→ 409 `busy`、`reason: "write_in_progress"`、`active: {run_id: null, task: "<动作名>", priority: null}`；
- 单步写结束（成功、报错、超时都算）→ 释放占用，恢复可写；
- 原有“任务占用时写被拒”和“自保暂停时被拒”的行为不变。

### 允许修改的文件（只有这 4 个）

1. `E:/mcagent/mcagent-body/src/tasks/kernel.js`
2. `E:/mcagent/mcagent-body/src/server.js`
3. `E:/mcagent/mcagent-body/test/tasks-kernel.test.js`
4. `E:/mcagent/mcagent-body/test/server.test.js`

### 改法（按顺序做，锚点文字必须逐字匹配）

#### 第 1 处：kernel.js 增加占用状态

找到这段（约 47–51 行）：

```js
  let active = null;
  const suspended = [];
  const runs = new Map();
  let lock = Promise.resolve();
```

在 `let lock = Promise.resolve();` 后面另起一行加入：

```js
  let writeClaim = null;
  let writeSeq = 0;
```

#### 第 2 处：kernel.js 增加三个函数

找到这一行：

```js
  function admissionDeny(entry, reason) {
```

在它前面插入下面三个函数（保持缩进两格）：

```js
  function writeBusyDecision() {
    return {
      allowed: false,
      code: 'busy',
      reason: 'write_in_progress',
      active: { run_id: null, task: writeClaim ? writeClaim.name : null, priority: null },
      detail: `身体正被单步动作 ${writeClaim ? writeClaim.name : '写入'} 占用`,
    };
  }

  function beginWrite(name) {
    if (active) return admissionDeny(active, 'busy');
    if (suspended.length > 0) return admissionDeny(suspended[suspended.length - 1], 'self_defense_paused');
    if (writeClaim) return writeBusyDecision();
    writeSeq += 1;
    writeClaim = { token: writeSeq, name: String(name || 'write'), started_at: now() };
    return { allowed: true, reason: null, active: null, token: writeSeq };
  }

  function endWrite(token) {
    if (writeClaim && writeClaim.token === token) writeClaim = null;
  }
```

#### 第 3 处：kernel.js 的 admit 函数整体替换

找到 `function admit(mode = 'task', opts = {}) {` 到它的结束大括号（紧跟在 `throw new TaskError('invalid_params', ...)` 后面的 `}`），整段替换为：

```js
  function admit(mode = 'task', opts = {}) {
    if (mode === 'write') {
      if (active) return admissionDeny(active, 'busy');
      if (writeClaim) return writeBusyDecision();
      if (suspended.length > 0) return admissionDeny(suspended[suspended.length - 1], 'self_defense_paused');
      return { allowed: true, reason: null, active: null };
    }
    if (mode === 'task') {
      const priority = opts && opts.priority;
      if (active && active.priority >= priority) return admissionDeny(active, 'busy');
      if (writeClaim) return writeBusyDecision();
      if (!active && suspended.length > 0) return admissionDeny(suspended[suspended.length - 1], 'self_defense_paused');
      return { allowed: true, reason: null, active: null };
    }
    throw new TaskError('invalid_params', `未知准入模式: ${String(mode)}`);
  }
```

#### 第 4 处：kernel.js 的 launch 把 reason 带进错误详情

找到：

```js
        const detail = { active: admission.active };
        if (admission.reason === 'self_defense_paused') detail.reason = 'self_defense_paused';
```

整段替换为：

```js
        const detail = { active: admission.active };
        if (admission.reason && admission.reason !== 'busy') detail.reason = admission.reason;
```

#### 第 5 处：kernel.js 导出新函数

找到这一行：

```js
  return { submit, start, cancel, stopAll, pause, resume, admit, status, events, onEvent, catalog };
```

替换为：

```js
  return { submit, start, cancel, stopAll, pause, resume, admit, beginWrite, endWrite, status, events, onEvent, catalog };
```

#### 第 6 处：server.js 的准入函数替换

找到 `// 单步写入口准入：内核空闲才放行，占用返回 409（error=busy、reason、active）。` 开始、到它下面 `function assertWriteAdmission() { ... }` 的结束大括号，整段（含注释）替换为：

```js
  // 单步写入口准入并占位：内核空闲才放行，占用返回 409；动作结束（含报错、超时）后在 finally 释放。
  async function withWriteClaim(name, fn) {
    if (!kernel || typeof kernel.beginWrite !== 'function') return fn();
    const decision = kernel.beginWrite(name);
    if (!decision || decision.allowed === false) {
      throw new HttpError(409, (decision && decision.code) || 'busy', (decision && decision.detail) || '身体正被占用', {
        reason: decision && decision.reason,
        active: decision && decision.active,
      });
    }
    try {
      return await fn();
    } finally {
      kernel.endWrite(decision.token);
    }
  }
```

#### 第 7 处：server.js 的 12 个写路由逐个替换

把每个路由里的 `assertWriteAdmission();` 连同后面的 `return ...;` 一起改。逐个如下（左列是找到的原文，右列是替换后的整段）：

1. 找到 `'POST /turn': async (req) => {` 到它的 `},`：

```js
    'POST /turn': async (req) => {
      const body = await readJson(req);
      assertWriteAdmission();
      return session.turn(body);
    },
```

替换为：

```js
    'POST /turn': async (req) => {
      const body = await readJson(req);
      return withWriteClaim('turn', () => session.turn(body));
    },
```

2. `/move`：把

```js
      assertWriteAdmission();
      return session.move(body);
```

替换为：

```js
      return withWriteClaim('move', () => session.move(body));
```

3. `/swim`：

```js
      assertWriteAdmission();
      return session.swim(body);
```

改为：

```js
      return withWriteClaim('swim', () => session.swim(body));
```

4. `/shield`：

```js
      assertWriteAdmission();
      return session.shield(body);
```

改为：

```js
      return withWriteClaim('shield', () => session.shield(body));
```

5. `/walk_through_door`：

```js
      assertWriteAdmission();
      return session.walkThroughDoor(body);
```

改为：

```js
      return withWriteClaim('walk_through_door', () => session.walkThroughDoor(body));
```

6. `/sort`：

```js
    'POST /sort': async (req) => {
      await readJson(req);
      assertWriteAdmission();
      return session.sortInventory();
    },
```

改为：

```js
    'POST /sort': async (req) => {
      await readJson(req);
      return withWriteClaim('sort', () => session.sortInventory());
    },
```

7. `/equip`：

```js
      assertWriteAdmission();
      return session.equip(body.item, body.destination);
```

改为：

```js
      return withWriteClaim('equip', () => session.equip(body.item, body.destination));
```

8. `/toss`：

```js
      assertWriteAdmission();
      return session.toss(body.item, body.count);
```

改为：

```js
      return withWriteClaim('toss', () => session.toss(body.item, body.count));
```

9. `/eat`：

```js
      assertWriteAdmission();
      return session.eat(body.item);
```

改为：

```js
      return withWriteClaim('eat', () => session.eat(body.item));
```

10. `/interact`：

```js
      assertWriteAdmission();
      return session.interact(body.x, body.y, body.z);
```

改为：

```js
      return withWriteClaim('interact', () => session.interact(body.x, body.y, body.z));
```

11. `/follow`：

```js
      assertWriteAdmission();
      return session.follow(body.player, body);
```

改为：

```js
      return withWriteClaim('follow', () => session.follow(body.player, body));
```

12. `/flee`：

```js
      assertWriteAdmission();
      return session.flee(body);
```

改为：

```js
      return withWriteClaim('flee', () => session.flee(body));
```

#### 第 8 处：server.js 的 `/l2/run`

找到 `if (action !== 'observe') assertWriteAdmission();` 起，到它下面 `return await l2.run(...)` 所在 `try/finally` 的结束 `};`（这一段就是 `/l2/run` 路由的结尾，紧接在 timeout_ms 校验之后），整体替换为：

```js
      const execute = async () => {
        const controller = new AbortController();
        const timer = timeoutMs === null ? null : setTimeout(() => controller.abort('timeout'), timeoutMs);
        try {
          return await l2.run(action, params, {
            scope: body.scope,
            signal: controller.signal,
            run_id: body.run_id,
            ...(timeoutMs === null ? {} : { timeout_ms: timeoutMs }),
          });
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      if (action === 'observe') return execute();
      return withWriteClaim(`l2:${action}`, execute);
    };
```

注意：替换后 `withWriteClaim` 的 `return` 就是路由返回值，不要再留原来的 `};` 重复。

#### 第 9 处：测试（只允许在文件末尾追加，不许改已有测试）

在 `test/tasks-kernel.test.js` 文件末尾追加：

```js
test('写占用：beginWrite 期间单步写与任务提交均被拒，endWrite 后恢复', async () => {
  const { kernel } = createHarness({ tasks: [makeDef()], capabilities: ['move'] });
  const claim = kernel.beginWrite('move');
  assert.equal(claim.allowed, true);
  assert.ok(claim.token !== undefined);

  const secondWrite = kernel.beginWrite('dig_block');
  assert.equal(secondWrite.allowed, false);
  assert.equal(secondWrite.code, 'busy');
  assert.equal(secondWrite.reason, 'write_in_progress');
  assert.deepEqual(secondWrite.active, { run_id: null, task: 'move', priority: null });

  const admitWrite = kernel.admit('write');
  assert.equal(admitWrite.allowed, false);
  assert.equal(admitWrite.reason, 'write_in_progress');

  const admitTask = kernel.admit('task', { priority: PRIORITY_BANDS.defense });
  assert.equal(admitTask.allowed, false);
  assert.equal(admitTask.reason, 'write_in_progress');

  await assert.rejects(
    () => kernel.start({ run_id: 'blocked-1', task: 'user.walk', params: {} }),
    (err) => err instanceof TaskError && err.code === 'busy' && err.detail.reason === 'write_in_progress',
  );

  kernel.endWrite('wrong-token');
  assert.equal(kernel.admit('write').allowed, false, '错误 token 不得释放占用');
  kernel.endWrite(claim.token);
  assert.deepEqual(kernel.admit('write'), { allowed: true, reason: null, active: null });
  assert.deepEqual(kernel.admit('task', { priority: PRIORITY_BANDS.user }), { allowed: true, reason: null, active: null });
});
```

在 `test/server.test.js` 文件末尾追加：

```js
test('写占用：单步写执行期间第二个写路由与任务提交都返回 409，结束后恢复', async () => {
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  let releaseMove;
  const gate = new Promise((resolve) => { releaseMove = resolve; });
  const session = writeSession({
    move: async () => {
      markStarted();
      await gate;
      return { result: 'arrived' };
    },
  });
  const { kernel } = blockingKernel();
  await withKernelServer(session, { kernel }, async (base) => {
    const first = postJson(base, '/move', { x: 1, y: 64, z: 1 });
    await started;

    const second = await postJson(base, '/turn', { yaw: 0, pitch: 0 });
    assert.equal(second.status, 409);
    assert.equal(second.body.error, 'busy');
    assert.equal(second.body.reason, 'write_in_progress');
    assert.deepEqual(second.body.active, { run_id: null, task: 'move', priority: null });

    const task = await postJson(base, '/tasks/run', { run_id: 'w-1', task: 'demo.block', params: {} });
    assert.equal(task.status, 409);
    assert.equal(task.body.error, 'busy');
    assert.match(String(task.body.detail || ''), /move/);

    releaseMove();
    assert.equal((await first).status, 200);
    assert.equal((await postJson(base, '/turn', { yaw: 0, pitch: 0 })).status, 200);
  });
});
```

### 验收命令与通过标准

```sh
cd E:/mcagent/mcagent-body && node --test test/tasks-kernel.test.js test/server.test.js
```

- 输出末尾 `# fail 0`；原有测试全部保持通过，另外新增的 2 个测试也通过（两个文件合计比改动前多 2 个 pass）。
- 若失败：按通用规则第 5 条停下回报，不要自己改别的。

### 禁止

- 不要改 `kernel.js` 的 `status()` 返回结构；不要改任何已有测试；不要在 `server.js` 里新增路由；不要动 `mcagent-body` 的其他文件。

---

## 四、C2：中文任务名与失败原因补全

### 目标

- `labels.py` 的 `TASK_LABELS` 补上 `place.station` 的中文名。
- `notifications.py` 的 `_REASON_LABELS` 补上 11 个缺失的失败原因中文。
- 新增测试覆盖这两点。

### 允许修改的文件（只有这 4 个）

1. `E:/mcagent/astrbot-plugin/mcagent/labels.py`
2. `E:/mcagent/astrbot-plugin/mcagent/notifications.py`
3. `E:/mcagent/astrbot-plugin/tests/test_labels.py`
4. `E:/mcagent/astrbot-plugin/tests/test_task_notifications.py`

### 改法

1. `mcagent/labels.py`：找到

```python
    "build.design": "按图建造",
```

在它下面一行加入：

```python
    "place.station": "放置工作站",
```

2. `mcagent/notifications.py`：找到 `_REASON_LABELS` 字典里的最后一行：

```python
    "busy": "角色正忙",
```

在它下面一行加入：

```python
    "block_not_allowed": "这种方块不允许操作",
    "capability_unavailable": "该能力当前不可用",
    "food_full": "现在不饿",
    "no_held_item": "主手没有拿物品",
    "no_open_window": "没有打开的容器窗口",
    "not_connected": "角色未连接",
    "not_food": "这不是食物",
    "not_found": "找不到目标",
    "not_interactable": "这个方块不能交互",
    "target_occupied": "目标位置被占用",
    "unsupported_target": "不支持这种目标",
```

3. `tests/test_labels.py` 文件末尾追加：

```python
def test_place_station_label_and_core_reasons_translated():
    assert task_label("place.station") == "放置工作站"
```

4. `tests/test_task_notifications.py` 文件末尾追加（`translate_reason` 已在该文件顶部导入）：

```python
REQUIRED_REASON_LABELS = [
    "block_not_allowed", "capability_unavailable", "food_full", "no_held_item",
    "no_open_window", "not_connected", "not_food", "not_found", "not_interactable",
    "target_occupied", "unsupported_target",
]


def test_core_reasons_have_chinese_labels():
    for reason in REQUIRED_REASON_LABELS:
        out = translate_reason(reason)
        assert out and out != "执行失败" and out != reason, reason
```

### 验收命令与通过标准

```sh
cd E:/mcagent/astrbot-plugin && E:/miniforge3/python.exe -m pytest -p no:cacheprovider tests/test_labels.py tests/test_task_notifications.py
```

- 输出最后一行含 `passed` 且没有 `failed`。

### 禁止

- 不要改 `_REASON_LABELS` 已有的键；不要改 `translate_reason` 函数；不要动其它测试文件。

---

## 五、C3：元数据、文档与配置描述清理（纯文字）

### 目标

把审查文档 D 类里已确认的过期文字按下面逐条替换。**这是纯文本替换，不改任何代码逻辑、不改测试。**

### 允许修改的文件（只有这 6 个）

1. `E:/mcagent/astrbot-plugin/metadata.yaml`
2. `E:/mcagent/astrbot-plugin/_conf_schema.json`
3. `E:/mcagent/fabric-mod/src/main/resources/fabric.mod.json`
4. `E:/mcagent/fabric-mod/README.md`
5. `E:/mcagent/README.md`
6. `E:/mcagent/docs/features/mono-gameplay/TODO.md`

### 逐条替换（“原文”必须逐字匹配；先 grep 确认只剩一处）

#### 1. 插件元数据描述

文件：`astrbot-plugin/metadata.yaml`

- 原文：`desc: "AstrBot × Minecraft 受控管理插件：LLM 与非 LLM 流量分流、受控指令白名单、QQ 私聊审批、双向聊天桥接与审计。"`
- 改为：`desc: "AstrBot × Minecraft 角色与受控管理插件：mono 在 QQ 与 MC 共用同一人格与记忆，可自主活动、执行任务与聊天；并提供命令守卫、审批、聊天桥接与审计。"`

（`version`、其它字段不动。）

#### 2. 模组描述

文件：`fabric-mod/src/main/resources/fabric.mod.json`

- 原文：`"description": "AstrBot × Minecraft 受控管理模组：WS 链路、命令守卫、查询与聊天事件。",`
- 改为：`"description": "AstrBot × Minecraft 服务端模组：WS 链路、命令守卫、审批与地点登记、只读查询与聊天/事件上报。",`

#### 3. 模组 README 状态段的路径与单测数

文件：`fabric-mod/README.md`，只做下面 5 处逐字替换（每处替换全部出现位置，共 5 个 token）：

| 原文 | 改为 |
|---|---|
| `E:\tmp\mcenv\zulu25.32.21-ca-jdk25.0.2-win_x64` | `E:/tools/mcenv/zulu25.32.21-ca-jdk25.0.2-win_x64` |
| `E:\tmp\mcenv\gradle-9.8.2` | `E:/tools/mcenv/gradle-9.8.2` |
| `E:/tmp/mcenv/gradle-home` | `E:/tools/mcenv/gradle-home` |
| `30 个单测` | `61 个单测` |

注意：`尚未在真实 26.3 服务端启动验证` 这句**不要动**（等服主确认）。

#### 4. 根 README 当前状态段

文件：根 `README.md`

- 原文：`## 当前状态（2026-12-26 更新）`
- 改为：`## 当前状态（2026-12-27 更新）`

- 原文（整行，从 `- **执行层已落地**` 到行尾）：

```
- **执行层已落地**：`mcagent-body` 实现了 L1 原子能力、11 个 L2 基本动作、15 个内置任务（`move.to`、`inventory.unload`、`woodcut.gather`、`terrain.flatten`、`build.structure`、`craft.item`、`smelt.item`、`mine.collect`、`storage.deposit`、`storage.withdraw`、`farm.harvest`、`breed.animals`、`shear.sheep`、`ensure.item`、`item.give`）和任务内核；另有常驻自保反射（默认撤离，自动反击需显式开启）。模型主入口是 `mc_actions` / `mc_do` / `mc_observe` / `mc_task`，`mc_character` 为过渡保留入口。
```

- 改为：

```
- **执行层已落地**：`mcagent-body` 实现了 35 个 L1 原子能力、11 个 L2 基本动作、17 个内置任务（`move.to`、`inventory.unload`、`woodcut.gather`、`terrain.flatten`、`build.structure`、`build.design`、`place.station`、`craft.item`、`smelt.item`、`mine.collect`、`storage.deposit`、`storage.withdraw`、`farm.harvest`、`breed.animals`、`shear.sheep`、`ensure.item`、`item.give`）和任务内核；另有常驻自保反射（默认撤离，自动反击需显式开启）。模型主入口是 `mc_actions` / `mc_do` / `mc_observe` / `mc_task`，`mc_character` 为过渡保留入口（已定删除，待施工）；自主与专注发言另有 `mc_tell_user` / `mc_focus_end`。
```

#### 5. TODO.md

文件：`docs/features/mono-gameplay/TODO.md`

逐条替换：

| 原文 | 改为 |
|---|---|
| `以及 6 个内置任务与 11 个 L2 动作均已落地` | `以及 17 个内置任务与 11 个 L2 动作均已落地` |
| `（\`mc_character\` 过渡保留）` | `（\`mc_character\` 已定删除，待施工移除）` |
| `以下按阶段推进，业务代码尚未开始：` | `以下按阶段推进（部分阶段已实现并有单测，见各条括注与 dev-log）：` |
| `` `src/tasks/builtins/` 注册 `move.to`、`inventory.unload`、`woodcut.gather` 等 6 个内置任务； `` | `` `src/tasks/builtins/` 注册 `move.to`、`inventory.unload`、`woodcut.gather` 等 17 个内置任务； `` |

- 原文（整行）：

```
- [ ] 核对真实模型请求工具列表：普通成员为 `mc_status` + `mc_character` + `mc_place` + `mc_actions/mc_do/mc_observe/mc_task`（无 `mc_command_exec`）；无角色控制时仅 `mc_status`；管理员才有 `mc_command_exec`；`features.tools` 关闭时全部隐藏。
```

- 改为：

```
- [ ] 核对真实模型请求工具列表：普通成员为 `mc_status` + `mc_character` + `mc_place` + `mc_actions/mc_do/mc_observe/mc_task`（专注/自主另有 `mc_tell_user`/`mc_focus_end`；无 `mc_command_exec`）；无角色控制时仅 `mc_status`；管理员才有 `mc_command_exec`；`features.tools` 关闭时全部隐藏。
```

（第 51 行那句“等 6 个内置任务”也在替换范围内，改后为 17 个。）

#### 6. 配置描述里的三个预留项改写为如实描述

文件：`astrbot-plugin/_conf_schema.json`

- 原文：`"description": "预留：知识库",` → 改为：`"description": "知识库（尚未接入，开关暂不生效）",`
- 原文：`"hint": "阶段 5 接入；当前先以 knowledge.py 单元测试覆盖，运行开关保持关闭。"` → 改为：`"hint": "knowledge.py 已有实现但尚未接入聊天与任务；接入施工完成后再启用此开关。"`
- 原文 `"hint": "预留背压参数。"` 出现两次，两次都改为：`"hint": "事件队列与并发请求上限（尚未接入，当前不生效）。"`

（只改 `hint`/`description` 的字符串，不改 `type`/`default`；改完确认 JSON 合法。）

### 验收命令与通过标准

```sh
cd E:/mcagent && grep -n "15 个内置任务\|6 个内置任务\|30 个单测\|E:\\\\tmp\\\\mcenv\|业务代码尚未开始" README.md docs/features/mono-gameplay/TODO.md fabric-mod/README.md ; echo "exit=$?"
```

- 结果应为 `exit=1`（grep 没找到，说明旧文字都清掉了）。**注意**：`mc_character` 过渡保留只在 TODO 和 README 按上表改了两处；其它文档里的相同说法不属本工单范围，不要动其它文件。
- JSON 校验：

```sh
E:/miniforge3/python.exe -c "import json;json.load(open('E:/mcagent/astrbot-plugin/_conf_schema.json',encoding='utf-8'));json.load(open('E:/mcagent/fabric-mod/src/main/resources/fabric.mod.json',encoding='utf-8'));print('json ok')"
```

- 输出 `json ok`。

### 禁止

- 不要改任何 `.py`、`.js`、`.java` 代码文件；不要改 `fabric-mod/README.md` 里除表内 5 个 token 外的任何文字；不要改 `尚未在真实 26.3 服务端启动验证` 这句。

---

## 六、M1–M5（不要派给低价 AI）

只列出范围与验收，等施工时另出细则：

- **M1 `woodcut.gather` 消费 `collect` 的 `confirmed`**：`src/tasks/builtins/woodcut.js` 调 `collect` 后读 `state.confirmed`；`false` 时原地重试一次，仍 `false` 则任务返回 `blocked`、`reason: 'collect_unconfirmed'`，数据带 `cut/target/collect_unconfirmed`；同步在两个 `_REASON_LABELS` 和任务文案中文表加 `collect_unconfirmed`。**注意先确认测试替身的拾取是否会入包**（现有替身可能让 `confirmed` 恒为 false），替身要能模拟“拾取成功入包”和“拾取未入包”两种情况；不许为了过测放宽断言。
- **M2 12 个 L1 HTTP 写路由回执统一**：`server.js` 把 12 个路由成功回执包成 `{ok: true, reason: null, state: <原结果>}`；同步改 `server.test.js`、`l1-routes.test.js` 与插件 `mcagent/player_client.py` 的解包（让既有 `skills.py` 逻辑不变）并跑两边相关测试。涉及跨仓库契约，先写设计。
- **M3 `features.knowledge` 与两个 `limits` 参数接入**：知识库接入聊天与任务的具体入口、事件队列上限与并发请求上限的落点都需先定设计稿（知识来源、数据存哪、超限表现），再写代码与测试。本批不动。
- **M4 删除 `mc_character` 并迁移旧动作**：按基线第三节把旧动作并进现有工具（不新开工具），补对应工具测试与提示词；依赖 M2 的回执形状。本批不动。
- **M5 拆 `main.py`、`skills.py`**：按 `CODE-AUDIT-2026-12-27.md` C1/C2，先搬待唤醒队列约 600 行到 `mcagent/`，再搬 MC 公屏回合窗口、工具参数解析、命令回执格式化到各自模块。每次搬一块、单独跑相关 pytest。本批不动。
