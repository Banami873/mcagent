'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createRegistry, createKernel, runLoop, TaskError, PRIORITY_BANDS } = require('../src/tasks');

function makeDef(overrides = {}) {
  return {
    name: 'user.loop',
    version: 1,
    title: '回路测试',
    params: {},
    priority: PRIORITY_BANDS.user,
    requires: ['move'],
    async run() {
      return { status: 'succeeded' };
    },
    ...overrides,
  };
}

function createHarness({ tasks, capabilities = ['move'], act, observe }) {
  const registry = createRegistry();
  for (const task of tasks) registry.define(task);
  const events = [];
  const kernel = createKernel({
    registry,
    capabilities,
    act: act || (async () => ({ ok: true })),
    observe: observe || (async () => ({ pos: { x: 0, y: 64, z: 0 } })),
  });
  kernel.onEvent((ev) => events.push(ev));
  return { kernel, events };
}

const signalled = () => new AbortController().signal;

test('无进展：从未 checkpoint，达到 noProgressLimit 后 blocked/no_progress', async () => {
  let calls = 0;
  const res = await runLoop({ signal: signalled() }, { maxIterations: 10, noProgressLimit: 3 }, async () => {
    calls += 1;
    return undefined;
  });
  assert.deepEqual(res, { status: 'blocked', reason: 'no_progress', iterations: 3 });
  assert.equal(calls, 3);
});

test('重复相同 checkpoint 签名不算新进展', async () => {
  let calls = 0;
  const res = await runLoop({ signal: signalled() }, { maxIterations: 10, noProgressLimit: 2 }, async ({ guard }) => {
    calls += 1;
    guard.checkpoint('same-state');
    return undefined;
  });
  // 第 1 次是新签名（算进展），随后两次同签名连续停滞，达到 noProgressLimit=2
  assert.deepEqual(res, { status: 'blocked', reason: 'no_progress', iterations: 3 });
  assert.equal(calls, 3);
});

test('新 checkpoint 重置停滞计数并可正常完成', async () => {
  const res = await runLoop({ signal: signalled() }, { maxIterations: 10, noProgressLimit: 2 }, async ({ iteration, guard }) => {
    guard.checkpoint(`progress:${iteration}`);
    if (iteration === 4) return { status: 'succeeded', data: { iteration } };
    return undefined;
  });
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(res.data, { iteration: 4 });
});

test('同一失败连续超过重试上限返回 repeated_failure；不同失败与成功会重置计数', async () => {
  let calls = 0;
  const res = await runLoop(
    { signal: signalled() },
    { maxIterations: 10, noProgressLimit: 5, maxConsecutiveFailures: 2 },
    async () => {
      calls += 1;
      throw new TaskError('no_path', '无路');
    },
  );
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'repeated_failure');
  assert.deepEqual(res.detail, { code: 'no_path', attempts: 3 });
  assert.equal(res.iterations, 3);
  assert.equal(calls, 3);

  let mixedCalls = 0;
  const mixed = await runLoop(
    { signal: signalled() },
    { maxIterations: 10, noProgressLimit: 10, maxConsecutiveFailures: 2 },
    async ({ iteration }) => {
      mixedCalls += 1;
      if (iteration === 1 || iteration === 2) throw new TaskError('flaky', '偶发');
      if (iteration === 3) throw new TaskError('other', '另一类');
      return { status: 'succeeded', data: { iteration } };
    },
  );
  assert.equal(mixed.status, 'succeeded');
  assert.equal(mixed.data.iteration, 4);
  assert.equal(mixedCalls, 4);

  let errorCalls = 0;
  const generic = await runLoop(
    { signal: signalled() },
    { maxIterations: 10, noProgressLimit: 10, maxConsecutiveFailures: 0 },
    async () => {
      errorCalls += 1;
      throw new Error('boom');
    },
  );
  assert.equal(generic.status, 'blocked');
  assert.equal(generic.reason, 'repeated_failure');
  assert.equal(errorCalls, 1, 'maxConsecutiveFailures=0 表示不允许重试');
});

test('振荡检测：A→B→A→B 阻塞为 oscillation；A→B→C→A 不误判', async () => {
  const seq = ['A', 'B', 'A', 'B', 'A', 'B'];
  const osc = await runLoop({ signal: signalled() }, { maxIterations: 10, noProgressLimit: 10 }, async ({ iteration, guard }) => {
    guard.checkpoint(seq[iteration - 1]);
    return undefined;
  });
  assert.equal(osc.status, 'blocked');
  assert.equal(osc.reason, 'oscillation');
  assert.equal(osc.iterations, 4);
  assert.deepEqual(osc.detail, { states: ['A', 'B', 'A', 'B'] });

  const fine = await runLoop({ signal: signalled() }, { maxIterations: 10, noProgressLimit: 10 }, async ({ iteration, guard }) => {
    const values = ['A', 'B', 'C', 'A'];
    if (iteration <= values.length) guard.checkpoint(values[iteration - 1]);
    if (iteration === 5) return { status: 'succeeded', data: { iteration } };
    return undefined;
  });
  assert.equal(fine.status, 'succeeded');
  assert.deepEqual(fine.data, { iteration: 5 });
});

test('达到 maxIterations 上限返回 blocked/max_iterations', async () => {
  const res = await runLoop({ signal: signalled() }, { maxIterations: 3, noProgressLimit: 10 }, async ({ iteration, guard }) => {
    guard.checkpoint(`sig:${iteration}`);
    return undefined;
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'max_iterations');
  assert.equal(res.iterations, 3);
});

test('信号中止与取消/抢占错误立即收口，不再执行下一轮', async () => {
  for (const [reason, expected] of [
    ['cancelled', { status: 'cancelled', reason: 'cancelled' }],
    ['preempted', { status: 'preempted', reason: 'preempted' }],
    ['timeout', { status: 'blocked', reason: 'timeout' }],
  ]) {
    let calls = 0;
    const controller = new AbortController();
    const res = await runLoop({ signal: controller.signal }, { maxIterations: 5, noProgressLimit: 5 }, async () => {
      calls += 1;
      controller.abort(reason);
      return undefined;
    });
    assert.deepEqual(res, expected, reason);
    assert.equal(calls, 1, reason);
  }

  let thrownCalls = 0;
  const cancelled = await runLoop({ signal: signalled() }, { maxIterations: 5 }, async () => {
    thrownCalls += 1;
    throw new TaskError('cancelled', '已取消');
  });
  assert.deepEqual(cancelled, { status: 'cancelled', reason: 'cancelled' });
  assert.equal(thrownCalls, 1);

  let preemptedCalls = 0;
  const preempted = await runLoop({ signal: signalled() }, { maxIterations: 5 }, async () => {
    preemptedCalls += 1;
    throw new TaskError('preempted', '被抢占');
  });
  assert.deepEqual(preempted, { status: 'preempted', reason: 'preempted' });
  assert.equal(preemptedCalls, 1);
});

test('非法 loop 选项与非法 checkpoint 签名报错', async () => {
  await assert.rejects(() => runLoop({ signal: signalled() }, { maxIterations: 0 }, async () => undefined), (e) => e.code === 'invalid_params');
  await assert.rejects(() => runLoop({ signal: signalled() }, { noProgressLimit: -1 }, async () => undefined), (e) => e.code === 'invalid_params');
  await assert.rejects(() => runLoop({ signal: signalled() }, { maxConsecutiveFailures: 1.5 }, async () => undefined), (e) => e.code === 'invalid_params');
  await assert.rejects(() => runLoop({ signal: signalled() }, {}, 'not-a-function'), (e) => e.code === 'invalid_params');
  await assert.rejects(() => runLoop({ signal: signalled() }, null, 'not-a-function'), (e) => e.code === 'invalid_params');

  const badSigCtx = createHarness({
    tasks: [
      makeDef({
        name: 'user.badcheckpoint',
        async run(ctx) {
          try {
            ctx.checkpoint(undefined);
          } catch (err) {
            return { status: 'failed', reason: err.code };
          }
          return { status: 'succeeded' };
        },
      }),
    ],
  });
  const res = await badSigCtx.kernel.submit({ run_id: 'bad-sig', task: 'user.badcheckpoint', params: {} });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'invalid_params');
});

test('内核 ctx：progress 只是上报，不计为已核对进展；checkpoint 驱动守卫且发出事件', async () => {
  const tasks = [
    makeDef({
      name: 'user.progressonly',
      async run(ctx) {
        return ctx.loop({ maxIterations: 10, noProgressLimit: 2 }, async ({ iteration }) => {
          ctx.progress({ iteration });
          return undefined;
        });
      },
    }),
    makeDef({
      name: 'user.checkpointed',
      async run(ctx) {
        return ctx.loop({ maxIterations: 10, noProgressLimit: 2 }, async ({ iteration }) => {
          ctx.progress({ iteration });
          ctx.checkpoint(`step:${iteration}`);
          if (iteration === 3) return { status: 'succeeded', data: { iteration } };
          return undefined;
        });
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks });

  const blocked = await kernel.submit({ run_id: 'p-only', task: 'user.progressonly', params: {} });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.reason, 'no_progress');
  assert.equal(blocked.progress.iteration, 2);
  assert.deepEqual(
    events.filter((ev) => ev.run_id === 'p-only').map((ev) => ev.type),
    ['task_started', 'task_progress', 'task_progress', 'task_done'],
  );

  const ok = await kernel.submit({ run_id: 'p-ok', task: 'user.checkpointed', params: {} });
  assert.equal(ok.status, 'succeeded');
  assert.deepEqual(ok.data, { iteration: 3 });
  const checkpoints = events.filter((ev) => ev.run_id === 'p-ok' && ev.type === 'task_checkpoint');
  assert.deepEqual(checkpoints.map((ev) => ev.state), ['step:1', 'step:2', 'step:3']);
  assert.ok(checkpoints.every((ev) => ev.run_id === 'p-ok' && ev.task === 'user.checkpointed'));
});

test('escalate 发出紧凑事件并限制选项数量，不调用模型', async () => {
  let captured = null;
  const tasks = [
    makeDef({
      name: 'user.escalate',
      async run(ctx) {
        captured = ctx.escalate('choose_strategy', ['dig', 'fill', 'skip', 'ask', 'extra']);
        return { status: 'blocked', reason: 'needs_decision', data: captured };
      },
    }),
    makeDef({
      name: 'user.bad_escalate',
      async run(ctx) {
        try {
          ctx.escalate('');
        } catch (err) {
          return { status: 'failed', reason: err.code };
        }
        return { status: 'succeeded' };
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks });
  const res = await kernel.submit({ run_id: 'esc-1', task: 'user.escalate', params: {} });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'needs_decision');
  assert.equal(captured.escalated, true);
  assert.equal(captured.reason, 'choose_strategy');
  assert.equal(captured.options.length, 4);
  const ev = events.find((e) => e.type === 'task_escalated');
  assert.deepEqual(ev.options, ['dig', 'fill', 'skip', 'ask']);
  assert.equal(ev.reason, 'choose_strategy');
  assert.equal(ev.run_id, 'esc-1');
  assert.equal(kernel.status().runs.find((r) => r.run_id === 'esc-1').escalations, 1);

  const bad = await kernel.submit({ run_id: 'esc-2', task: 'user.bad_escalate', params: {} });
  assert.equal(bad.status, 'failed');
  assert.equal(bad.reason, 'invalid_params');
});
