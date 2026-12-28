'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createRegistry, createKernel, createRemedyPolicy, TaskError, PRIORITY_BANDS } = require('../src/tasks');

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

function createHarness({ tasks, capabilities = ['move', 'dig', 'select_tool'], act, observe, kernelOptions = {} }) {
  const registry = createRegistry();
  for (const task of tasks) registry.define(task);
  const events = [];
  const kernel = createKernel({
    registry,
    capabilities,
    act: act || (async (name) => ({ ok: true, name })),
    observe: observe || (async () => ({ pos: { x: 0, y: 64, z: 0 } })),
    ...kernelOptions,
  });
  kernel.onEvent((ev) => events.push(ev));
  return { registry, kernel, events };
}

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const remedyEvents = (events) => events.filter((ev) => ev.type === 'act_remedy');

test('no_tool：select_tool 换工具后原动作重试成功，并记录事件与补救次数', async () => {
  const calls = [];
  let digCalls = 0;
  const act = async (name, params, meta) => {
    calls.push([name, params, meta.run_id, meta.task]);
    if (name === 'dig') {
      digCalls += 1;
      if (digCalls === 1) return { ok: false, reason: 'no_tool' };
      return { dug: true };
    }
    if (name === 'select_tool') return { ok: true, tool: 'iron_pickaxe' };
    return { ok: true };
  };
  const tasks = [
    makeDef({
      name: 'user.dig',
      requires: ['dig', 'select_tool'],
      async run(ctx) {
        const res = await ctx.act('dig', { x: 3, y: 64, z: 4 });
        return { status: 'succeeded', data: res };
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks, capabilities: ['dig', 'select_tool'], act });
  const result = await kernel.submit({ run_id: 'r-no-tool', task: 'user.dig', params: {} });

  assert.equal(result.status, 'succeeded');
  assert.deepEqual(result.data, { dug: true });
  assert.equal(result.remedies, 1);
  assert.equal(digCalls, 2);
  assert.deepEqual(calls.map((c) => c[0]), ['dig', 'select_tool', 'dig']);
  assert.deepEqual(calls[1][1], { x: 3, y: 64, z: 4 });
  assert.equal(calls[1][2], 'r-no-tool');
  assert.equal(calls[1][3], 'user.dig');

  const remedies = remedyEvents(events);
  assert.equal(remedies.length, 1);
  assert.equal(remedies[0].run_id, 'r-no-tool');
  assert.equal(remedies[0].task, 'user.dig');
  assert.equal(remedies[0].action, 'dig');
  assert.equal(remedies[0].reason, 'no_tool');
  assert.equal(remedies[0].remedy, 'select_tool');
  assert.equal(remedies[0].outcome, 'retry');
  assert.equal(kernel.status().runs.find((r) => r.run_id === 'r-no-tool').remedies, 1);
});

test('同一 reason 在一个任务运行内不重复补救', async () => {
  let selectCalls = 0;
  let digCalls = 0;
  const act = async (name) => {
    if (name === 'select_tool') {
      selectCalls += 1;
      return { ok: true };
    }
    if (name === 'dig') {
      digCalls += 1;
      return { ok: false, reason: 'no_tool' };
    }
    return { ok: true };
  };
  const tasks = [
    makeDef({
      name: 'user.dig_twice',
      requires: ['dig', 'select_tool'],
      async run(ctx) {
        const codes = [];
        for (let i = 0; i < 2; i += 1) {
          try {
            await ctx.act('dig', { x: 1, y: 64, z: 2 });
          } catch (err) {
            codes.push(err.code);
          }
        }
        return { status: 'failed', reason: codes.join(','), data: { codes } };
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks, capabilities: ['dig', 'select_tool'], act });
  const result = await kernel.submit({ run_id: 'r-once', task: 'user.dig_twice', params: {} });

  assert.equal(result.status, 'failed');
  assert.deepEqual(result.data.codes, ['no_tool', 'no_tool']);
  assert.equal(selectCalls, 1, '同一 reason 只补救一次');
  assert.equal(digCalls, 3, '第一次补救后重试一次，第二次直接失败');
  assert.equal(remedyEvents(events).length, 1);
  assert.equal(result.remedies, 1);
});

test('out_of_scope 不补救直接失败，结果不带 remedies 字段', async () => {
  let actCalls = 0;
  const act = async () => {
    actCalls += 1;
    return { ok: false, reason: 'out_of_scope' };
  };
  const tasks = [
    makeDef({
      name: 'user.dig',
      requires: ['dig'],
      async run(ctx) {
        await ctx.act('dig', { x: 1, y: 64, z: 2 });
        return { status: 'succeeded' };
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks, capabilities: ['dig'], act });
  const result = await kernel.submit({ run_id: 'r-scope', task: 'user.dig', params: {} });

  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'out_of_scope');
  assert.equal(result.remedies, undefined);
  assert.equal(actCalls, 1);
  assert.equal(remedyEvents(events).length, 0);
});

test('任务取消路径不补救', async () => {
  const started = deferred();
  let actCalls = 0;
  const act = async (name, params, meta) => {
    actCalls += 1;
    started.resolve();
    await new Promise((resolve, reject) => {
      const onAbort = () => reject(new Error('aborted'));
      if (meta.signal.aborted) onAbort();
      else meta.signal.addEventListener('abort', onAbort, { once: true });
    });
  };
  const tasks = [
    makeDef({
      name: 'user.dig',
      requires: ['dig'],
      async run(ctx) {
        await ctx.act('dig', { x: 1, y: 64, z: 2 });
        return { status: 'succeeded' };
      },
    }),
    makeDef({
      name: 'defend.fight',
      priority: PRIORITY_BANDS.defense,
      requires: ['fight'],
      async run(ctx) {
        await ctx.act('fight', {});
        return { status: 'succeeded' };
      },
    }),
  ];
  const { kernel, events } = createHarness({
    tasks,
    capabilities: ['dig', 'fight'],
    act: async (name, params, meta) => {
      if (name === 'fight') return { ok: true };
      return act(name, params, meta);
    },
  });
  const runP = kernel.submit({ run_id: 'r-cancel', task: 'user.dig', params: {} });
  await started.promise;
  await kernel.cancel('r-cancel', 'user_stop');
  const result = await runP;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.reason, 'user_stop');
  assert.equal(actCalls, 1);
  assert.equal(remedyEvents(events).length, 0);
});

test('补救等待期间被取消：放弃补救且不发重试', async () => {
  let actCalls = 0;
  const act = async () => {
    actCalls += 1;
    return { ok: false, reason: 'target_occupied' };
  };
  const tasks = [
    makeDef({
      name: 'user.place',
      requires: ['place'],
      async run(ctx) {
        await ctx.act('place', { x: 1, y: 64, z: 2 });
        return { status: 'succeeded' };
      },
    }),
  ];
  const { kernel, events } = createHarness({
    tasks,
    capabilities: ['place'],
    act,
    kernelOptions: { remedy: createRemedyPolicy({ waitMs: 500 }) },
  });
  const runP = kernel.submit({ run_id: 'r-wait-cancel', task: 'user.place', params: {} });
  await wait(20);
  await kernel.cancel('r-wait-cancel', 'user_stop');
  const result = await runP;
  assert.equal(result.status, 'cancelled');
  assert.equal(actCalls, 1, '取消后不得重试原动作');
  const remedies = remedyEvents(events);
  assert.equal(remedies.length, 1);
  assert.equal(remedies[0].remedy, 'wait');
  assert.equal(remedies[0].outcome, 'cancelled');
});

test('补救执行抛错时放弃补救并保留原始失败原因', async () => {
  let digCalls = 0;
  const act = async (name) => {
    if (name === 'dig') {
      digCalls += 1;
      return { ok: false, reason: 'no_tool' };
    }
    if (name === 'select_tool') throw new Error('select_tool boom');
    return { ok: true };
  };
  const tasks = [
    makeDef({
      name: 'user.dig',
      requires: ['dig', 'select_tool'],
      async run(ctx) {
        await ctx.act('dig', { x: 1, y: 64, z: 2 });
        return { status: 'succeeded' };
      },
    }),
  ];
  const { kernel, events } = createHarness({ tasks, capabilities: ['dig', 'select_tool'], act });
  const result = await kernel.submit({ run_id: 'r-throw', task: 'user.dig', params: {} });

  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'no_tool');
  assert.equal(digCalls, 1, '补救失败不得重试原动作');
  const remedies = remedyEvents(events);
  assert.equal(remedies.length, 1);
  assert.equal(remedies[0].outcome, 'error');
});

test('no_tool 缺目标坐标时不补救；verification_failed 观察后重试成功', async () => {
  let observeCalls = 0;
  const act = async (name, params) => {
    if (name === 'dig') return { ok: false, reason: 'no_tool' };
    if (name === 'place') return { ok: false, reason: 'verification_failed' };
    return { ok: true };
  };
  const observe = async () => {
    observeCalls += 1;
    return { pos: { x: 0, y: 64, z: 0 } };
  };
  let placeActCalls = 0;
  const tasks = [
    makeDef({
      name: 'user.no_coords',
      requires: ['dig', 'select_tool'],
      async run(ctx) {
        await ctx.act('dig', {});
        return { status: 'succeeded' };
      },
    }),
    makeDef({
      name: 'user.verify',
      requires: ['place'],
      async run(ctx) {
        const res = await ctx.act('place', { x: 2, y: 64, z: 2 });
        return { status: 'succeeded', data: res };
      },
    }),
  ];
  const actWithPlace = async (name, params, meta) => {
    if (name === 'place') {
      placeActCalls += 1;
      if (placeActCalls === 1) return { ok: false, reason: 'verification_failed' };
      return { placed: true };
    }
    return act(name, params, meta);
  };
  const h1 = createHarness({ tasks, capabilities: ['dig', 'select_tool'], act });
  const noCoords = await h1.kernel.submit({ run_id: 'r-no-coords', task: 'user.no_coords', params: {} });
  assert.equal(noCoords.status, 'failed');
  assert.equal(noCoords.reason, 'no_tool');
  assert.equal(noCoords.remedies, undefined);
  assert.equal(remedyEvents(h1.events).length, 0);

  const h2 = createHarness({
    tasks: [tasks[1]],
    capabilities: ['place'],
    act: actWithPlace,
    observe,
  });
  const verified = await h2.kernel.submit({ run_id: 'r-verify', task: 'user.verify', params: {} });
  assert.equal(verified.status, 'succeeded');
  assert.deepEqual(verified.data, { placed: true });
  assert.equal(verified.remedies, 1);
  assert.equal(observeCalls, 1);
  const evs = remedyEvents(h2.events);
  assert.equal(evs.length, 1);
  assert.equal(evs[0].reason, 'verification_failed');
  assert.equal(evs[0].remedy, 'observe');
  assert.equal(evs[0].outcome, 'retry');
});

test('内核接受外部注入补救策略，且补救动作不触发递归补救', async () => {
  let remedyRuns = 0;
  let actCalls = 0;
  const injected = {
    resolve(reason, info) {
      if (reason !== 'no_tool') return null;
      return {
        name: 'custom_select',
        async run(ctx, runInfo) {
          remedyRuns += 1;
          // 补救内的动作失败不得再次进入补救
          await ctx.act('select_tool', { x: 1, y: 64, z: 2 });
          return { retry: true };
        },
      };
    },
  };
  const act = async (name) => {
    actCalls += 1;
    if (name === 'select_tool') return { ok: false, reason: 'no_tool' };
    return { ok: false, reason: 'no_tool' };
  };
  const tasks = [
    makeDef({
      name: 'user.dig',
      requires: ['dig', 'select_tool'],
      async run(ctx) {
        await ctx.act('dig', { x: 1, y: 64, z: 2 });
        return { status: 'succeeded' };
      },
    }),
  ];
  const { kernel, events } = createHarness({
    tasks,
    capabilities: ['dig', 'select_tool'],
    act,
    kernelOptions: { remedy: injected },
  });
  const result = await kernel.submit({ run_id: 'r-inject', task: 'user.dig', params: {} });
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'no_tool');
  assert.equal(remedyRuns, 1);
  assert.equal(actCalls, 2, '原动作一次，补救动作一次，不重试');
  assert.equal(remedyEvents(events).length, 1);
  assert.equal(remedyEvents(events)[0].remedy, 'custom_select');
});
