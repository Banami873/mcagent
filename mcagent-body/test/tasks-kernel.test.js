'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createRegistry, createKernel, TaskError, PRIORITY_BANDS } = require('../src/tasks');

function makeDef(overrides = {}) {
  return {
    name: 'user.walk',
    version: 1,
    title: '测试任务',
    params: {},
    priority: PRIORITY_BANDS.user,
    requires: ['move'],
    async run() {
      return { status: 'succeeded' };
    },
    ...overrides,
  };
}

function createHarness({ tasks, capabilities = ['move', 'dig', 'collect'], act, observe, kernelOptions = {} }) {
  const registry = createRegistry();
  for (const task of tasks) registry.define(task);
  const events = [];
  const kernel = createKernel({
    registry,
    capabilities,
    act: act || (async (name, params) => ({ ok: true, name })),
    observe: observe || (async () => ({ pos: { x: 0, y: 64, z: 0 } })),
    ...kernelOptions,
  });
  kernel.onEvent((ev) => events.push(ev));
  return { registry, kernel, events };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const hasCode = (code) => (err) => err instanceof TaskError && err.code === code;
const coreEvents = (events) =>
  events
    .filter((ev) => ['task_started', 'task_preempted', 'task_resumed', 'task_done'].includes(ev.type))
    .map((ev) => `${ev.type}:${ev.task}:${ev.status || ''}`);

test('submit 运行任务并返回结构化结果，事件顺序与状态正确', async () => {
  const log = [];
  const tasks = [
    makeDef({
      name: 'user.walk',
      params: { region: 'region_id' },
      requires: ['move'],
      async run(ctx, params) {
        const obs = await ctx.observe();
        log.push(['observe', obs.pos.x]);
        const moved = await ctx.act('move', { region: params.region });
        ctx.progress({ step: 'moved' });
        ctx.checkpoint(`at:${moved.to}`);
        return { status: 'succeeded', data: { to: moved.to } };
      },
    }),
  ];
  const act = async (name, params, meta) => {
    log.push(['act', name, meta.run_id, meta.scope, meta.task]);
    return { to: 5 };
  };
  const observe = async (meta) => {
    log.push(['observe-meta', meta.run_id]);
    return { pos: { x: 1, y: 64, z: 2 } };
  };
  const { kernel, events } = createHarness({ tasks, act, observe });
  const scope = { region: 'home_yard' };
  const result = await kernel.submit({ run_id: 'r1', task: 'user.walk', params: { region: 'home_yard' }, scope });

  assert.equal(result.status, 'succeeded');
  assert.equal(result.run_id, 'r1');
  assert.equal(result.task, 'user.walk');
  assert.equal(result.attempts, 1);
  assert.equal(result.preempted, 0);
  assert.deepEqual(result.data, { to: 5 });
  assert.deepEqual(result.progress, { step: 'moved' });

  assert.deepEqual(log.filter((l) => l[0] === 'observe-meta'), [['observe-meta', 'r1']]);
  assert.deepEqual(log.find((l) => l[0] === 'act'), ['act', 'move', 'r1', scope, 'user.walk']);

  assert.deepEqual(events.map((ev) => ev.type), ['task_started', 'task_progress', 'task_checkpoint', 'task_done']);
  for (let i = 1; i < events.length; i += 1) assert.equal(events[i].seq, events[i - 1].seq + 1);
  assert.equal(events[0].run_id, 'r1');
  assert.equal(events[0].task, 'user.walk');
  assert.equal(events[0].priority, 500);
  assert.equal(typeof events[0].at, 'number');
  assert.equal(events.at(-1).status, 'succeeded');

  const status = kernel.status();
  assert.equal(status.lease, null);
  assert.equal(status.active, null);
  assert.equal(status.suspended.length, 0);
  assert.equal(status.runs.length, 1);
  assert.equal(status.runs[0].state, 'finished');
  assert.equal(status.runs[0].result_status, 'succeeded');
});

test('非法提交在进入 run 前拒绝：未知任务/缺能力/实验任务/非法参数/原始坐标/重复 run_id', async () => {
  let runCalls = 0;
  const tasks = [
    makeDef({
      name: 'user.walk',
      params: { region: 'region_id', count: 'int>=1' },
      requires: ['move'],
      async run() {
        runCalls += 1;
        return { status: 'succeeded' };
      },
    }),
    makeDef({
      name: 'fly.elytra',
      experimental: true,
      requires: ['move'],
      params: {},
      async run() {
        runCalls += 1;
      },
    }),
    makeDef({
      name: 'mine.collect',
      requires: ['move', 'dig'],
      params: { region: 'region_id' },
      async run() {
        runCalls += 1;
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks, capabilities: ['move'] });

  await assert.rejects(() => kernel.submit({ run_id: 'a', task: 'nope', params: {} }), hasCode('unknown_task'));
  await assert.rejects(
    () => kernel.submit({ run_id: 'a', task: 'mine.collect', params: { region: 'r' } }),
    (err) => err.code === 'missing_capability' && err.detail.missing[0] === 'dig',
  );
  await assert.rejects(() => kernel.submit({ run_id: 'a', task: 'fly.elytra', params: {} }), hasCode('task_unavailable'));
  await assert.rejects(() => kernel.submit({ run_id: 'a', task: 'user.walk', params: { count: 1 } }), hasCode('invalid_params'));
  await assert.rejects(
    () => kernel.submit({ run_id: 'a', task: 'user.walk', params: { region: 'r', count: 1, coords: [[1, 64, 1]] } }),
    hasCode('raw_coordinates_rejected'),
  );
  await assert.rejects(() => kernel.submit({ run_id: '', task: 'user.walk', params: { region: 'r', count: 1 } }), hasCode('invalid_params'));
  await assert.rejects(
    () => kernel.submit({ run_id: 'a', task: 'user.walk', params: { region: 'r', count: 1 }, priority: 800 }),
    hasCode('invalid_params'),
  );
  await assert.rejects(
    () => kernel.submit({ run_id: 'a', task: 'user.walk', params: { region: 'r', count: 1 }, timeoutMs: -1 }),
    hasCode('invalid_params'),
  );
  assert.equal(runCalls, 0);
  assert.equal(events.length, 0);
  assert.equal(kernel.status().runs.length, 0);

  const ok = await kernel.submit({ run_id: 'a', task: 'user.walk', params: { region: 'r', count: 1 } });
  assert.equal(ok.status, 'succeeded');
  assert.equal(runCalls, 1);
});

test('单身体：第二个根任务返回 busy 且不排队，重复 run_id 拒绝', async () => {
  const started = [];
  const gate = deferred();
  const tasks = [
    makeDef({
      name: 'user.walk',
      params: { region: 'region_id' },
      requires: ['move'],
      async run(ctx) {
        started.push(ctx.run_id);
        await gate.promise;
        return { status: 'succeeded' };
      },
    }),
    makeDef({
      name: 'user.other',
      requires: ['move'],
      params: {},
      async run() {
        started.push('other');
        return { status: 'succeeded' };
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks, capabilities: ['move'] });
  const first = kernel.submit({ run_id: 'r1', task: 'user.walk', params: { region: 'a' } });
  await wait(10);
  assert.equal(kernel.status().lease.run_id, 'r1');
  await assert.rejects(
    () => kernel.submit({ run_id: 'r2', task: 'user.other', params: {} }),
    (err) => err.code === 'busy' && err.detail.active.run_id === 'r1',
  );
  await assert.rejects(() => kernel.submit({ run_id: 'r1', task: 'user.other', params: {} }), hasCode('duplicate_run_id'));
  assert.deepEqual(started, ['r1']);
  gate.resolve();
  const result = await first;
  assert.equal(result.status, 'succeeded');
  assert.equal(events.filter((ev) => ev.type === 'task_started').length, 1);
  assert.equal(events.filter((ev) => ev.type === 'task_done').length, 1);
});

test('防御抢占：取消在途动作、无重叠，抢占结束后原任务重新观察并完成', async () => {
  const timeline = [];
  const rootActStarted = deferred();
  const defenseActStarted = deferred();
  const defenseGate = deferred();
  const attemptCtxs = [];
  let rootMoveCalls = 0;
  let observeCount = 0;
  let activeActs = 0;
  let maxActiveActs = 0;

  const act = async (name, params, meta) => {
    activeActs += 1;
    maxActiveActs = Math.max(maxActiveActs, activeActs);
    timeline.push(`act.start:${meta.task}`);
    try {
      if (meta.task === 'user.walk') {
        rootMoveCalls += 1;
        if (rootMoveCalls === 1) {
          rootActStarted.resolve();
          await new Promise((resolve, reject) => {
            meta.signal.addEventListener(
              'abort',
              () => {
                timeline.push(`act.abort:${meta.task}:${meta.signal.reason}`);
                reject(new Error('aborted by signal'));
              },
              { once: true },
            );
          });
        }
        timeline.push('act.end:user.walk:resumed');
        return { arrived: true };
      }
      if (meta.task === 'defend.fight') {
        defenseActStarted.resolve();
        await defenseGate.promise;
        timeline.push('act.end:defend.fight');
        return { fought: true };
      }
      return { ok: true, name };
    } finally {
      activeActs -= 1;
    }
  };
  const observe = async (meta) => {
    observeCount += 1;
    timeline.push(`observe:${meta.task}#${observeCount}`);
    return { pos: { x: observeCount, y: 64, z: 0 } };
  };
  const tasks = [
    makeDef({
      name: 'user.walk',
      params: { region: 'region_id' },
      preempt: 'restart-step',
      requires: ['move'],
      async run(ctx, params) {
        attemptCtxs.push(ctx);
        return ctx.loop({ maxIterations: 10, noProgressLimit: 5 }, async () => {
          const obs = await ctx.observe();
          await ctx.act('move', { region: params.region });
          ctx.checkpoint(`x:${obs.pos.x}`);
          return { status: 'succeeded', data: { x: obs.pos.x } };
        });
      },
    }),
    makeDef({
      name: 'defend.fight',
      priority: PRIORITY_BANDS.defense,
      params: {},
      requires: ['fight'],
      async run(ctx) {
        await ctx.act('fight', {});
        return { status: 'succeeded', data: { cleared: true } };
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks, capabilities: ['move', 'fight'], act, observe });

  const rootPromise = kernel.submit({ run_id: 'root-1', task: 'user.walk', params: { region: 'yard' }, scope: { region: 'yard' } });
  await rootActStarted.promise;
  const defensePromise = kernel.submit({ run_id: 'def-1', task: 'defend.fight', params: {} });
  await defenseActStarted.promise;

  // 抢占期间：新动作尚未结束、原任务挂起且旧上下文被吊销
  assert.equal(kernel.status().lease.run_id, 'def-1');
  assert.deepEqual(kernel.status().suspended.map((e) => e.run_id), ['root-1']);
  await assert.rejects(() => attemptCtxs[0].act('move', { region: 'yard' }), hasCode('preempted'));
  await assert.rejects(() => attemptCtxs[0].observe(), hasCode('preempted'));

  defenseGate.resolve();
  const [rootRes, defRes] = await Promise.all([rootPromise, defensePromise]);

  assert.equal(rootRes.status, 'succeeded');
  assert.equal(rootRes.attempts, 2);
  assert.equal(rootRes.preempted, 1);
  assert.deepEqual(rootRes.data, { x: 2 }, '恢复后必须重新观察，使用新的世界状态');
  assert.equal(defRes.status, 'succeeded');
  assert.deepEqual(defRes.data, { cleared: true });
  assert.equal(observeCount, 2);
  assert.equal(rootMoveCalls, 2);
  assert.equal(maxActiveActs, 1, '任何时刻只允许一个身体动作');

  const idx = (label) => timeline.indexOf(label);
  assert.ok(idx('act.start:user.walk') < idx('act.abort:user.walk:preempted'));
  assert.ok(idx('act.abort:user.walk:preempted') < idx('act.start:defend.fight'));
  assert.ok(idx('act.start:defend.fight') < idx('act.end:defend.fight'));
  assert.ok(idx('act.end:defend.fight') < idx('observe:user.walk#2'));
  assert.ok(idx('observe:user.walk#2') < idx('act.end:user.walk:resumed'));
  assert.ok(timeline.lastIndexOf('act.start:user.walk') > idx('act.end:defend.fight'));

  assert.deepEqual(coreEvents(events), [
    'task_started:user.walk:',
    'task_preempted:user.walk:',
    'task_started:defend.fight:',
    'task_done:defend.fight:succeeded',
    'task_resumed:user.walk:',
    'task_done:user.walk:succeeded',
  ]);
  const preemptedEvent = events.find((ev) => ev.type === 'task_preempted');
  assert.equal(preemptedEvent.by, 'defend.fight');
  assert.equal(preemptedEvent.by_run_id, 'def-1');
  for (let i = 1; i < events.length; i += 1) assert.equal(events[i].seq, events[i - 1].seq + 1);

  const status = kernel.status();
  assert.equal(status.lease, null);
  const rootView = status.runs.find((r) => r.run_id === 'root-1');
  assert.equal(rootView.attempts, 2);
  assert.equal(rootView.preempted, 1);
});

test('嵌套抢占：安全任务抢占防御，结束后按 LIFO 依次恢复防御与原任务', async () => {
  const timeline = [];
  const rootStarted = deferred();
  const defenseStarted = deferred();
  let rootCalls = 0;
  let defenseCalls = 0;
  let activeActs = 0;
  let maxActiveActs = 0;

  const abortable = (signal, label) =>
    new Promise((resolve, reject) => {
      const onAbort = () => {
        timeline.push(`abort:${label}:${signal.reason}`);
        reject(new Error('aborted'));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });

  const act = async (name, params, meta) => {
    activeActs += 1;
    maxActiveActs = Math.max(maxActiveActs, activeActs);
    timeline.push(`start:${meta.task}`);
    try {
      if (meta.task === 'user.walk') {
        rootCalls += 1;
        if (rootCalls === 1) {
          rootStarted.resolve();
          await abortable(meta.signal, 'root');
        }
        timeline.push('end:user.walk');
        return { resumed: true };
      }
      if (meta.task === 'defend.fight') {
        defenseCalls += 1;
        if (defenseCalls === 1) {
          defenseStarted.resolve();
          await abortable(meta.signal, 'defense');
        }
        timeline.push('end:defend.fight');
        return { fought: true };
      }
      if (meta.task === 'safety.escape') {
        timeline.push('end:safety.escape');
        return { escaped: true };
      }
      return { ok: true, name };
    } finally {
      activeActs -= 1;
    }
  };
  const tasks = [
    makeDef({
      name: 'user.walk',
      params: {},
      requires: ['move'],
      async run(ctx) {
        await ctx.act('move', {});
        return { status: 'succeeded' };
      },
    }),
    makeDef({
      name: 'defend.fight',
      priority: PRIORITY_BANDS.defense,
      params: {},
      requires: ['fight'],
      async run(ctx) {
        await ctx.act('fight', {});
        return { status: 'succeeded' };
      },
    }),
    makeDef({
      name: 'safety.escape',
      priority: PRIORITY_BANDS.safety,
      params: {},
      requires: ['move'],
      async run(ctx) {
        await ctx.act('move', {});
        return { status: 'succeeded' };
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks, capabilities: ['move', 'fight'], act });

  const rootP = kernel.submit({ run_id: 'r-nest', task: 'user.walk', params: {} });
  await rootStarted.promise;
  const defP = kernel.submit({ run_id: 'd-nest', task: 'defend.fight', params: {} });
  await defenseStarted.promise;
  const safetyP = kernel.submit({ run_id: 's-nest', task: 'safety.escape', params: {} });
  const [rootRes, defRes, safetyRes] = await Promise.all([rootP, defP, safetyP]);

  assert.equal(rootRes.status, 'succeeded');
  assert.equal(defRes.status, 'succeeded');
  assert.equal(safetyRes.status, 'succeeded');
  assert.equal(rootRes.attempts, 2);
  assert.equal(defRes.attempts, 2);
  assert.equal(safetyRes.attempts, 1);
  assert.equal(rootCalls, 2);
  assert.equal(defenseCalls, 2);
  assert.equal(maxActiveActs, 1);

  assert.deepEqual(coreEvents(events), [
    'task_started:user.walk:',
    'task_preempted:user.walk:',
    'task_started:defend.fight:',
    'task_preempted:defend.fight:',
    'task_started:safety.escape:',
    'task_done:safety.escape:succeeded',
    'task_resumed:defend.fight:',
    'task_done:defend.fight:succeeded',
    'task_resumed:user.walk:',
    'task_done:user.walk:succeeded',
  ]);
  const preempts = events.filter((ev) => ev.type === 'task_preempted');
  assert.equal(preempts[0].by, 'defend.fight');
  assert.equal(preempts[1].by, 'safety.escape');
  const order = [
    timeline.indexOf('abort:root:preempted'),
    timeline.indexOf('start:defend.fight'),
    timeline.indexOf('abort:defense:preempted'),
    timeline.indexOf('end:safety.escape'),
    timeline.indexOf('end:defend.fight'),
    timeline.lastIndexOf('end:user.walk'),
  ];
  for (let i = 1; i < order.length; i += 1) assert.ok(order[i - 1] < order[i], `顺序异常: ${order}`);
  assert.equal(kernel.status().lease, null);
});

test('取消传播：取消根任务递归中止子任务动作，之后上下文不得再发起动作', async () => {
  const actStarted = deferred();
  let capturedCtx = null;
  let actCalls = 0;
  const act = async (name, params, meta) => {
    actCalls += 1;
    actStarted.resolve();
    await new Promise((resolve, reject) => {
      const onAbort = () => reject(new Error('aborted'));
      if (meta.signal.aborted) onAbort();
      else meta.signal.addEventListener('abort', onAbort, { once: true });
    });
  };
  const tasks = [
    makeDef({
      name: 'cut.tree',
      params: {},
      requires: ['move', 'dig'],
      async run(ctx) {
        return ctx.loop({ maxIterations: 5, noProgressLimit: 5 }, async () => {
          await ctx.act('dig', {});
          return { status: 'succeeded' };
        });
      },
    }),
    makeDef({
      name: 'woodcut.gather',
      params: {},
      requires: ['move', 'dig'],
      async run(ctx) {
        capturedCtx = ctx;
        return ctx.loop({ maxIterations: 5, noProgressLimit: 5 }, async () => {
          const res = await ctx.task('cut.tree', {});
          if (res.status === 'succeeded') return { status: 'succeeded' };
          return undefined;
        });
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks, act });

  const rootP = kernel.submit({ run_id: 'run-cut', task: 'woodcut.gather', params: {} });
  await actStarted.promise;
  assert.equal(actCalls, 1);
  const cancelRes = await kernel.cancel('run-cut', 'user_stop');
  assert.deepEqual(cancelRes, { cancelled: true, run_id: 'run-cut', status: 'cancelled' });
  const rootRes = await rootP;
  assert.equal(rootRes.status, 'cancelled');
  assert.equal(rootRes.reason, 'user_stop');
  assert.equal(rootRes.attempts, 1);

  await assert.rejects(() => capturedCtx.act('dig', {}), hasCode('cancelled'));
  await assert.rejects(() => capturedCtx.observe(), hasCode('cancelled'));
  await wait(20);
  assert.equal(actCalls, 1, '取消后不得再发起任何动作');
  assert.equal(kernel.status().lease, null);
  assert.equal(kernel.status().active, null);

  const done = events.find((ev) => ev.type === 'task_done' && ev.run_id === 'run-cut');
  assert.equal(done.status, 'cancelled');
  assert.equal(done.reason, 'user_stop');
  assert.ok(events.some((ev) => ev.type === 'subtask_started' && ev.task === 'cut.tree'));
  assert.ok(events.some((ev) => ev.type === 'subtask_done' && ev.task === 'cut.tree' && ev.status === 'cancelled'));

  const again = await kernel.cancel('run-cut', 'user_stop');
  assert.equal(again.cancelled, false);
  assert.equal(again.status, 'already_finished');
  await assert.rejects(() => kernel.cancel('never-seen', 'x'), hasCode('not_found'));
});

test('挂起的根任务被取消后不再恢复，正在执行的抢占任务继续完成', async () => {
  const rootStarted = deferred();
  const defenseStarted = deferred();
  const defenseGate = deferred();
  let rootCalls = 0;
  const act = async (name, params, meta) => {
    if (meta.task === 'user.walk') {
      rootCalls += 1;
      if (rootCalls === 1) {
        rootStarted.resolve();
        await new Promise((resolve, reject) => {
          meta.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return { resumed: true };
    }
    if (meta.task === 'defend.fight') {
      defenseStarted.resolve();
      await defenseGate.promise;
      return { fought: true };
    }
    return { ok: true };
  };
  const tasks = [
    makeDef({
      name: 'user.walk',
      params: {},
      requires: ['move'],
      async run(ctx) {
        await ctx.act('move', {});
        return { status: 'succeeded' };
      },
    }),
    makeDef({
      name: 'defend.fight',
      priority: PRIORITY_BANDS.defense,
      params: {},
      requires: ['fight'],
      async run(ctx) {
        await ctx.act('fight', {});
        return { status: 'succeeded' };
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks, capabilities: ['move', 'fight'], act });

  const rootP = kernel.submit({ run_id: 'root-x', task: 'user.walk', params: {} });
  await rootStarted.promise;
  const defP = kernel.submit({ run_id: 'def-x', task: 'defend.fight', params: {} });
  await defenseStarted.promise;

  await assert.rejects(
    () => kernel.submit({ run_id: 'root-y', task: 'user.walk', params: {} }),
    (err) => err.code === 'busy' && err.detail.active.run_id === 'def-x',
  );
  assert.deepEqual(kernel.status().suspended.map((e) => e.run_id), ['root-x']);

  const cancelRes = await kernel.cancel('root-x', 'user_stop');
  assert.equal(cancelRes.cancelled, true);
  const rootRes = await rootP;
  assert.equal(rootRes.status, 'cancelled');
  assert.equal(rootRes.reason, 'user_stop');
  assert.equal(kernel.status().suspended.length, 0);
  assert.equal(kernel.status().lease.run_id, 'def-x');

  defenseGate.resolve();
  const defRes = await defP;
  assert.equal(defRes.status, 'succeeded');
  await wait(10);
  assert.equal(rootCalls, 1, '已取消的挂起根任务不得被重入');
  assert.equal(events.filter((ev) => ev.type === 'task_resumed' && ev.run_id === 'root-x').length, 0);
});

test('任务超时：中止在途动作并收口为 blocked/timeout', async () => {
  let seenReason = null;
  const act = async (name, params, meta) => {
    await new Promise((resolve, reject) => {
      meta.signal.addEventListener(
        'abort',
        () => {
          seenReason = meta.signal.reason;
          reject(new Error('aborted'));
        },
        { once: true },
      );
    });
  };
  const tasks = [
    makeDef({
      name: 'user.slow',
      timeoutMs: 30,
      requires: ['move'],
      async run(ctx) {
        return ctx.loop({ maxIterations: 10, noProgressLimit: 10 }, async () => {
          await ctx.act('move', {});
          return { status: 'succeeded' };
        });
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks, capabilities: ['move'], act });
  const startedAt = Date.now();
  const result = await kernel.submit({ run_id: 'slow-1', task: 'user.slow', params: {} });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'timeout');
  assert.ok(Date.now() - startedAt < 500);
  assert.equal(seenReason, 'timeout');
  assert.equal(kernel.status().lease, null);
  assert.equal(events.filter((ev) => ev.type === 'task_done' && ev.run_id === 'slow-1').length, 1);
  assert.equal(events.at(-1).status, 'blocked');
});

test('任务超时不等待不配合的任务：立即释放身体，迟到结算不重复发事件', async () => {
  const tasks = [
    makeDef({
      name: 'user.zombie',
      timeoutMs: 25,
      requires: ['move'],
      async run() {
        await new Promise((resolve) => setTimeout(resolve, 120));
        return { status: 'succeeded' };
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks, capabilities: ['move'] });
  const startedAt = Date.now();
  const result = await kernel.submit({ run_id: 'z1', task: 'user.zombie', params: {} });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'timeout');
  assert.ok(Date.now() - startedAt < 100, `应在超时后立即收口，实际 ${Date.now() - startedAt}ms`);
  assert.equal(kernel.status().lease, null);
  await wait(150);
  assert.equal(events.filter((ev) => ev.type === 'task_done' && ev.run_id === 'z1').length, 1);
  assert.equal(events.at(-1).status, 'blocked');
  assert.equal(kernel.status().runs.find((r) => r.run_id === 'z1').result_status, 'blocked');
});

test('单步动作超时：只中止当前动作并抛 timeout，不终止整任务', async () => {
  let actSignal = null;
  const tasks = [
    makeDef({
      name: 'user.probe',
      requires: ['move'],
      async run(ctx) {
        return ctx.loop({ maxIterations: 3, noProgressLimit: 3 }, async () => {
          try {
            await ctx.act('move', {}, { timeoutMs: 20 });
            return { status: 'succeeded' };
          } catch (err) {
            return { status: 'blocked', reason: err.code };
          }
        });
      },
    }),
  ];
  const { kernel } = createHarness({
    tasks,
    capabilities: ['move'],
    act: async (name, params, meta) => {
      actSignal = meta.signal;
      await new Promise(() => {});
    },
  });
  const result = await kernel.submit({ run_id: 'probe-1', task: 'user.probe', params: {} });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'timeout');
  assert.equal(actSignal.aborted, true);
  assert.equal(actSignal.reason, 'timeout');
  assert.equal(kernel.status().lease, null);
});

test('子任务返回统一结构；未知/越权/未授权参数在进入子任务前拒绝', async () => {
  let rawRunCalls = 0;
  const tasks = [
    makeDef({
      name: 'child.ok',
      params: { region: 'region_id' },
      requires: ['move'],
      async run(ctx, params) {
        assert.equal(params.region, 'yard');
        return { status: 'succeeded', data: { cut: 2 } };
      },
    }),
    makeDef({
      name: 'child.blocked',
      params: {},
      requires: ['move'],
      async run() {
        return { status: 'blocked', reason: 'no_storage' };
      },
    }),
    makeDef({
      name: 'child.boom',
      params: {},
      requires: ['move'],
      async run() {
        throw new Error('boom');
      },
    }),
    makeDef({
      name: 'child.raw',
      params: { region: 'region_id' },
      requires: ['move'],
      async run() {
        rawRunCalls += 1;
        return { status: 'succeeded' };
      },
    }),
    makeDef({
      name: 'child.needs_place',
      params: {},
      requires: ['move', 'place'],
      async run() {
        return { status: 'succeeded' };
      },
    }),
    makeDef({
      name: 'parent.mix',
      params: {},
      requires: ['move'],
      async run(ctx) {
        const ok = await ctx.task('child.ok', { region: 'yard' });
        const blocked = await ctx.task('child.blocked', {});
        const failed = await ctx.task('child.boom', {});
        const errs = {};
        try {
          await ctx.task('nope.child', {});
        } catch (err) {
          errs.missing = err.code;
        }
        try {
          await ctx.task('child.raw', { coords: [[1, 64, 2]] });
        } catch (err) {
          errs.raw = err.code;
        }
        try {
          await ctx.task('child.raw', { region: 'bad id' });
        } catch (err) {
          errs.badParam = err.code;
        }
        try {
          await ctx.task('child.needs_place', {});
        } catch (err) {
          errs.capability = err.code;
        }
        try {
          await ctx.act('place', {});
        } catch (err) {
          errs.actCapability = err.code;
        }
        return { status: 'succeeded', data: { ok, blocked, failed, errs } };
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks, capabilities: ['move'] });
  const result = await kernel.submit({ run_id: 'mix-1', task: 'parent.mix', params: {} });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(result.data.ok, { status: 'succeeded', data: { cut: 2 } });
  assert.deepEqual(result.data.blocked, { status: 'blocked', reason: 'no_storage' });
  assert.deepEqual(result.data.failed, { status: 'failed', reason: 'boom' });
  assert.deepEqual(result.data.errs, {
    missing: 'unknown_task',
    raw: 'raw_coordinates_rejected',
    badParam: 'invalid_params',
    capability: 'missing_capability',
    actCapability: 'capability_unavailable',
  });
  assert.equal(rawRunCalls, 0);

  const subtaskEvents = events
    .filter((ev) => ev.type === 'subtask_started' || ev.type === 'subtask_done')
    .slice(0, 6)
    .map((ev) => `${ev.type}:${ev.task}:${ev.status || ''}`);
  assert.deepEqual(subtaskEvents, [
    'subtask_started:child.ok:',
    'subtask_done:child.ok:succeeded',
    'subtask_started:child.blocked:',
    'subtask_done:child.blocked:blocked',
    'subtask_started:child.boom:',
    'subtask_done:child.boom:failed',
  ]);
  assert.equal(events.filter((ev) => ev.type === 'subtask_started').length, 3, '被拒绝的子任务不应发出 subtask_started');
});

test('子任务嵌套超过 maxDepth 时拒绝并逐层返回 blocked', async () => {
  const depthErrors = [];
  const tasks = [
    makeDef({
      name: 'nest.recurse',
      params: {},
      requires: ['move'],
      async run(ctx) {
        try {
          return await ctx.task('nest.recurse', {});
        } catch (err) {
          depthErrors.push(err.code);
          if (err.code === 'max_depth') {
            return { status: 'blocked', reason: 'max_depth', data: { depth: ctx.depth } };
          }
          throw err;
        }
      },
    }),
  ];
  const { kernel } = createHarness({ tasks, capabilities: ['move'], kernelOptions: { maxDepth: 3 } });
  const result = await kernel.submit({ run_id: 'nest-1', task: 'nest.recurse', params: {} });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'max_depth');
  assert.deepEqual(result.data, { depth: 3 });
  assert.deepEqual(depthErrors, ['max_depth']);
  assert.equal(kernel.status().lease, null);
});

test('抢占重入：restart-step 保留 shared，restart-task 重置 shared', async () => {
  for (const mode of ['restart-step', 'restart-task']) {
    let rootActCalls = 0;
    const rootActStarted = deferred();
    const defenseStarted = deferred();
    const defenseGate = deferred();
    const sharedSeen = [];
    const act = async (name, params, meta) => {
      if (meta.task === 'mode.task') {
        rootActCalls += 1;
        if (rootActCalls === 1) {
          rootActStarted.resolve();
          await new Promise((resolve, reject) => {
            meta.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return { ok: true };
      }
      if (meta.task === 'defend.fight') {
        defenseStarted.resolve();
        await defenseGate.promise;
        return { fought: true };
      }
      return { ok: true };
    };
    const tasks = [
      makeDef({
        name: 'mode.task',
        params: {},
        preempt: mode,
        requires: ['move'],
        async run(ctx) {
          sharedSeen.push(ctx.shared.marker === undefined ? 'undefined' : ctx.shared.marker);
          if (ctx.shared.marker === undefined) ctx.shared.marker = `set-${mode}`;
          await ctx.act('move', {});
          return { status: 'succeeded', data: { marker: ctx.shared.marker } };
        },
      }),
      makeDef({
        name: 'defend.fight',
        priority: PRIORITY_BANDS.defense,
        params: {},
        requires: ['fight'],
        async run(ctx) {
          await ctx.act('fight', {});
          return { status: 'succeeded' };
        },
      }),
    ];
    const { kernel } = createHarness({ tasks, capabilities: ['move', 'fight'], act });
    const runP = kernel.submit({ run_id: `mode-${mode}`, task: 'mode.task', params: {} });
    await rootActStarted.promise;
    const defP = kernel.submit({ run_id: `def-${mode}`, task: 'defend.fight', params: {} });
    await defenseStarted.promise;
    defenseGate.resolve();
    const [res, defRes] = await Promise.all([runP, defP]);
    assert.equal(res.status, 'succeeded', mode);
    assert.equal(res.attempts, 2, mode);
    assert.equal(res.preempted, 1, mode);
    assert.equal(defRes.status, 'succeeded', mode);
    if (mode === 'restart-step') {
      assert.deepEqual(sharedSeen, ['undefined', 'set-restart-step']);
      assert.equal(res.data.marker, 'set-restart-step');
    } else {
      assert.deepEqual(sharedSeen, ['undefined', 'undefined']);
      assert.equal(res.data.marker, 'set-restart-task');
    }
  }
});

test('stopAll 取消活动任务与挂起任务，传播取消信号且不再恢复', async () => {
  const reasons = [];
  const rootStarted = deferred();
  const defenseStarted = deferred();
  let rootActs = 0;
  let defenseActs = 0;
  const act = async (name, params, meta) => {
    if (meta.task === 'user.walk') {
      rootActs += 1;
      rootStarted.resolve();
    } else {
      defenseActs += 1;
      defenseStarted.resolve();
    }
    await new Promise((resolve, reject) => {
      meta.signal.addEventListener(
        'abort',
        () => {
          reasons.push([meta.task, meta.signal.reason]);
          reject(new Error('aborted'));
        },
        { once: true },
      );
    });
  };
  const tasks = [
    makeDef({
      name: 'user.walk',
      params: {},
      requires: ['move'],
      async run(ctx) {
        await ctx.act('move', {});
        return { status: 'succeeded' };
      },
    }),
    makeDef({
      name: 'defend.fight',
      priority: PRIORITY_BANDS.defense,
      params: {},
      requires: ['fight'],
      async run(ctx) {
        await ctx.act('fight', {});
        return { status: 'succeeded' };
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks, capabilities: ['move', 'fight'], act });
  const rootP = kernel.submit({ run_id: 'root-s', task: 'user.walk', params: {} });
  await rootStarted.promise;
  const defP = kernel.submit({ run_id: 'def-s', task: 'defend.fight', params: {} });
  await defenseStarted.promise;

  const stopped = await kernel.stopAll('server_quit');
  assert.equal(stopped.count, 2);
  assert.deepEqual([...stopped.stopped].sort(), ['def-s', 'root-s']);
  const [rootRes, defRes] = await Promise.all([rootP, defP]);
  assert.equal(rootRes.status, 'cancelled');
  assert.equal(rootRes.reason, 'server_quit');
  assert.equal(defRes.status, 'cancelled');
  assert.equal(defRes.reason, 'server_quit');
  assert.deepEqual(reasons.sort(), [
    ['defend.fight', 'cancelled'],
    ['user.walk', 'preempted'],
  ]);
  const status = kernel.status();
  assert.equal(status.lease, null);
  assert.equal(status.active, null);
  assert.equal(status.suspended.length, 0);
  await wait(10);
  assert.equal(rootActs, 1);
  assert.equal(defenseActs, 1);
  assert.equal(events.filter((ev) => ev.type === 'task_done' && ev.status === 'cancelled').length, 2);
  assert.equal(events.filter((ev) => ev.type === 'task_resumed').length, 0);
});

test('catalog 按已启用能力过滤，任务失败/阻塞以结构化结果返回', async () => {
  const tasks = [
    makeDef({ name: 'move.to', params: { place: 'place_id' }, requires: ['move'], catalog: true }),
    makeDef({
      name: 'user.blocked',
      params: {},
      requires: ['move'],
      async run() {
        return { status: 'blocked', reason: 'no_storage' };
      },
    }),
    makeDef({
      name: 'user.throws',
      params: {},
      requires: ['move'],
      async run() {
        throw new TaskError('blocked_path', '前方无路');
      },
    }),
  ];
  const { kernel } = createHarness({ tasks, capabilities: ['move'] });
  const catalog = kernel.catalog();
  assert.deepEqual(catalog.map((t) => t.name), ['move.to', 'user.blocked', 'user.throws']);

  const blocked = await kernel.submit({ run_id: 'b1', task: 'user.blocked', params: {} });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.reason, 'no_storage');
  const failed = await kernel.submit({ run_id: 'b2', task: 'user.throws', params: {} });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reason, 'blocked_path');
  assert.equal(kernel.status().lease, null);
});

test('能力返回 ok:false 时内核按失败收口并透传 reason', async () => {
  const tasks = [
    makeDef({
      name: 'user.select_tool_check',
      requires: ['select_tool'],
      async run(ctx) {
        await ctx.act('select_tool', { x: 1, y: 64, z: 0, require_harvest: true });
        return { status: 'succeeded' };
      },
    }),
  ];
  const act = async () => ({ ok: false, reason: 'no_tool', state: { tool: null, changed: false, block: 'stone' } });
  const { kernel } = createHarness({ tasks, capabilities: ['select_tool'], act });
  const failed = await kernel.submit({ run_id: 'r-no-tool', task: 'user.select_tool_check', params: {} });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reason, 'no_tool');
});

test('pause 挂起活动任务不取消，暂停期间拒绝新提交，resume 重新观察后恢复', async () => {
  const timeline = [];
  const started = deferred();
  let observeCount = 0;
  let actCalls = 0;
  const abortable = (signal) => new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('aborted')); return; }
    started.resolve();
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  const observe = async (meta) => {
    observeCount += 1;
    timeline.push(`observe:${meta.task}#${observeCount}`);
    return { pos: { x: observeCount, y: 64, z: 0 } };
  };
  const act = async (name, params, meta) => {
    actCalls += 1;
    timeline.push(`act:${meta.task}#${actCalls}`);
    if (actCalls === 1) await abortable(meta.signal);
    return { moved: true };
  };
  const tasks = [
    makeDef({
      name: 'user.walk',
      params: { region: 'region_id' },
      preempt: 'restart-step',
      requires: ['move'],
      async run(ctx, params) {
        return ctx.loop({ maxIterations: 10, noProgressLimit: 5 }, async () => {
          const obs = await ctx.observe();
          await ctx.act('move', { region: params.region });
          ctx.checkpoint(`x:${obs.pos.x}`);
          return { status: 'succeeded', data: { x: obs.pos.x } };
        });
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks, capabilities: ['move'], act, observe });
  const runPromise = kernel.submit({ run_id: 'root-1', task: 'user.walk', params: { region: 'yard' } });
  await started.promise;

  const paused = await kernel.pause('self_defense');
  assert.deepEqual(paused, { paused: true, run_id: 'root-1', task: 'user.walk' });
  assert.equal(kernel.status().lease, null);
  assert.deepEqual(kernel.status().suspended.map((e) => [e.run_id, e.state]), [['root-1', 'suspended']]);

  await assert.rejects(
    () => kernel.submit({ run_id: 'x-1', task: 'user.walk', params: { region: 'yard' } }),
    (err) => err instanceof TaskError && err.code === 'busy' && err.detail.reason === 'self_defense_paused',
  );

  const resumed = await kernel.resume('self_defense');
  assert.deepEqual(resumed, { resumed: true, run_id: 'root-1', task: 'user.walk' });
  const res = await runPromise;
  assert.equal(res.status, 'succeeded');
  assert.equal(res.attempts, 2);
  assert.equal(res.preempted, 1);
  assert.deepEqual(res.data, { x: 2 }, '恢复后必须重新观察，使用新的世界状态');
  assert.equal(observeCount, 2);
  assert.equal(actCalls, 2);
  assert.equal(kernel.status().suspended.length, 0);

  assert.deepEqual(coreEvents(events), [
    'task_started:user.walk:',
    'task_preempted:user.walk:',
    'task_resumed:user.walk:',
    'task_done:user.walk:succeeded',
  ]);
  const preemptedEvent = events.find((ev) => ev.type === 'task_preempted');
  assert.equal(preemptedEvent.by, 'self_defense');
  assert.equal(preemptedEvent.by_run_id, null);
  const resumedEvent = events.find((ev) => ev.type === 'task_resumed');
  assert.equal(resumedEvent.attempt, 2);
  for (let i = 1; i < events.length; i += 1) assert.equal(events[i].seq, events[i - 1].seq + 1);
});

test('pause/resume 空内核幂等：无活动任务 paused:false，无可恢复任务 resumed:false', async () => {
  const { kernel } = createHarness({ tasks: [makeDef()] });
  assert.deepEqual(await kernel.pause('self_defense'), { paused: false, run_id: null });
  assert.deepEqual(await kernel.resume('self_defense'), { resumed: false, run_id: null });
});

test('暂停中的任务可被 cancel 或 stopAll 取消，取消后 resume 不再恢复', async () => {
  const tasks = [
    makeDef({
      name: 'user.walk',
      params: { region: 'region_id' },
      requires: ['move'],
      async run(ctx, params) {
        await ctx.act('move', { region: params.region });
        return { status: 'succeeded' };
      },
    }),
  ];
  const makeBlockingAct = () => {
    const started = deferred();
    const act = async (name, params, meta) => {
      started.resolve();
      await new Promise((resolve, reject) => {
        if (meta.signal.aborted) { reject(new Error('aborted')); return; }
        meta.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      return { moved: true };
    };
    return { started, act };
  };

  const h1 = makeBlockingAct();
  const k1 = createHarness({ tasks, capabilities: ['move'], act: h1.act }).kernel;
  const p1 = k1.submit({ run_id: 'c-1', task: 'user.walk', params: { region: 'yard' } });
  await h1.started.promise;
  await k1.pause('self_defense');
  const cancelled = await k1.cancel('c-1', 'user_stop');
  assert.equal(cancelled.cancelled, true);
  assert.equal((await p1).status, 'cancelled');
  assert.equal(k1.status().suspended.length, 0);
  assert.deepEqual(await k1.resume('self_defense'), { resumed: false, run_id: null });

  const h2 = makeBlockingAct();
  const k2 = createHarness({ tasks, capabilities: ['move'], act: h2.act }).kernel;
  const p2 = k2.submit({ run_id: 's-1', task: 'user.walk', params: { region: 'yard' } });
  await h2.started.promise;
  await k2.pause('self_defense');
  const stopped = await k2.stopAll('server_quit');
  assert.deepEqual(stopped, { stopped: ['s-1'], count: 1 });
  assert.equal((await p2).status, 'cancelled');
  assert.equal(k2.status().suspended.length, 0);
  assert.deepEqual(await k2.resume('self_defense'), { resumed: false, run_id: null });
});

test('resume 在已有活动任务时不抢占恢复，返回 resumed:false', async () => {
  const rootStarted = deferred();
  const defenseStarted = deferred();
  const defenseGate = deferred();
  const tasks = [
    makeDef({
      name: 'user.walk',
      params: { region: 'region_id' },
      requires: ['move'],
      async run(ctx, params) {
        await ctx.act('move', { region: params.region });
        return { status: 'succeeded' };
      },
    }),
    makeDef({
      name: 'defend.fight',
      priority: PRIORITY_BANDS.defense,
      params: {},
      requires: ['fight'],
      async run(ctx) {
        await ctx.act('fight', {});
        return { status: 'succeeded' };
      },
    }),
  ];
  const abortable = (signal) => new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('aborted')); return; }
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  let rootCalls = 0;
  const act = async (name, params, meta) => {
    if (meta.task === 'user.walk') {
      rootCalls += 1;
      if (rootCalls === 1) {
        rootStarted.resolve();
        await abortable(meta.signal);
      }
      return { moved: true };
    }
    defenseStarted.resolve();
    await defenseGate.promise;
    return { fought: true };
  };
  const { kernel } = createHarness({ tasks, capabilities: ['move', 'fight'], act });
  const rootPromise = kernel.submit({ run_id: 'root-1', task: 'user.walk', params: { region: 'yard' } });
  await rootStarted.promise;
  const defensePromise = kernel.submit({ run_id: 'def-1', task: 'defend.fight', params: {} });
  await defenseStarted.promise;
  assert.deepEqual(await kernel.resume('self_defense'), { resumed: false, run_id: null });
  assert.equal(kernel.status().lease.run_id, 'def-1');
  defenseGate.resolve();
  const [rootRes, defRes] = await Promise.all([rootPromise, defensePromise]);
  assert.equal(defRes.status, 'succeeded');
  assert.equal(rootRes.status, 'succeeded');
});

test('准入判断：空闲时单步写放行', async () => {
  const { kernel } = createHarness({ tasks: [makeDef()], capabilities: ['move'] });
  assert.deepEqual(kernel.admit('write'), { allowed: true, reason: null, active: null });
});

test('准入判断：有活动任务时单步写被拒并带占用者，任务提交同级仍 busy', async () => {
  const gate = deferred();
  const tasks = [
    makeDef({
      name: 'user.walk',
      params: { region: 'region_id' },
      requires: ['move'],
      async run() {
        await gate.promise;
        return { status: 'succeeded' };
      },
    }),
    makeDef({ name: 'user.other', params: {}, requires: ['move'] }),
  ];
  const { kernel } = createHarness({ tasks, capabilities: ['move'] });
  const running = kernel.submit({ run_id: 'r1', task: 'user.walk', params: { region: 'a' } });
  await wait(10);
  assert.equal(kernel.status().lease.run_id, 'r1');

  const denied = kernel.admit('write');
  assert.equal(denied.allowed, false);
  assert.equal(denied.code, 'busy');
  assert.equal(denied.reason, 'busy');
  assert.deepEqual(denied.active, { run_id: 'r1', task: 'user.walk', priority: PRIORITY_BANDS.user });

  const taskDenied = kernel.admit('task', { priority: PRIORITY_BANDS.user });
  assert.equal(taskDenied.allowed, false);
  assert.equal(taskDenied.reason, 'busy');
  await assert.rejects(
    () => kernel.start({ run_id: 'r2', task: 'user.other', params: {} }),
    (err) => err.code === 'busy' && err.detail.active.run_id === 'r1',
  );

  gate.resolve();
  await running;
  assert.deepEqual(kernel.admit('write'), { allowed: true, reason: null, active: null });
});

test('准入判断：自保暂停时单步写与任务提交均拒绝并标 self_defense_paused', async () => {
  const started = deferred();
  const tasks = [
    makeDef({
      name: 'user.walk',
      params: {},
      requires: ['move'],
      async run(ctx) {
        started.resolve();
        await new Promise((resolve) => {
          if (ctx.signal.aborted) resolve();
          else ctx.signal.addEventListener('abort', resolve, { once: true });
        });
        return { status: 'cancelled' };
      },
    }),
  ];
  const { kernel } = createHarness({ tasks, capabilities: ['move'] });
  const running = kernel.submit({ run_id: 'p-1', task: 'user.walk', params: {} });
  await started.promise;
  await kernel.pause('self_defense');
  assert.equal(kernel.status().lease, null);
  assert.equal(kernel.status().suspended.length, 1);

  for (const [mode, opts] of [['write', undefined], ['task', { priority: PRIORITY_BANDS.defense }]]) {
    const denied = kernel.admit(mode, opts);
    assert.equal(denied.allowed, false);
    assert.equal(denied.code, 'busy');
    assert.equal(denied.reason, 'self_defense_paused');
    assert.deepEqual(denied.active, { run_id: 'p-1', task: 'user.walk', priority: PRIORITY_BANDS.user });
  }
  await assert.rejects(
    () => kernel.start({ run_id: 'x-1', task: 'user.walk', params: {} }),
    (err) => err.code === 'busy' && err.detail.reason === 'self_defense_paused' && err.detail.active.run_id === 'p-1',
  );

  await kernel.stopAll('test');
  await running;
  assert.deepEqual(kernel.admit('write'), { allowed: true, reason: null, active: null });
});

test('任务提交准入保持原规则：高优先级仍可抢占低优先级活动任务', async () => {
  const userStarted = deferred();
  let userRuns = 0;
  const tasks = [
    makeDef({
      name: 'user.walk',
      params: {},
      requires: ['move'],
      async run(ctx) {
        userRuns += 1;
        if (userRuns === 1) {
          userStarted.resolve();
          await new Promise((resolve) => {
            if (ctx.signal.aborted) resolve();
            else ctx.signal.addEventListener('abort', resolve, { once: true });
          });
          return { status: 'cancelled' };
        }
        return { status: 'succeeded' };
      },
    }),
    makeDef({ name: 'defend.fight', params: {}, priority: PRIORITY_BANDS.defense, requires: ['move'] }),
  ];
  const { kernel } = createHarness({ tasks, capabilities: ['move'] });
  const first = kernel.submit({ run_id: 'u-1', task: 'user.walk', params: {} });
  await userStarted.promise;
  assert.equal(kernel.admit('task', { priority: PRIORITY_BANDS.defense }).allowed, true);
  const second = kernel.submit({ run_id: 'd-1', task: 'defend.fight', params: {} });
  const [firstRes, secondRes] = await Promise.all([first, second]);
  assert.equal(secondRes.status, 'succeeded');
  assert.equal(firstRes.status, 'succeeded');
  assert.equal(firstRes.preempted, 1);
  assert.equal(userRuns, 2);
});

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
