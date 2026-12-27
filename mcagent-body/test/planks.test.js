'use strict';

// 泛化木板名 planks 的定向测试：按背包现有木板/原木自动选木种；
// craft.item 与 ensure.item 接受 planks，原有具体物品名行为不变，需工作台约束不变。

const test = require('node:test');
const assert = require('node:assert');
const { createRegistry } = require('../src/tasks/registry');
const { TaskError } = require('../src/tasks/errors');
const { registerCraftItem } = require('../src/tasks/builtins/craft');
const { registerEnsureItem } = require('../src/tasks/builtins/ensure');
const { resolveGenericItem } = require('../src/tasks/builtins/common');

const SCOPE = { regions: [] };

function makeCraftDef() {
  const registry = createRegistry();
  registerCraftItem(registry);
  return registry.get('craft.item');
}

function makeEnsureDef() {
  const registry = createRegistry();
  registerEnsureItem(registry);
  return registry.get('ensure.item');
}

function makeLoop() {
  return async function loop(_opts, fn) {
    for (let i = 0; i < 4; i += 1) {
      const out = await fn({ guard: { checkpoint() {} } });
      if (out) return out;
    }
    throw new Error('loop 未按预期结束');
  };
}

test('resolveGenericItem 只改写 planks，按背包木板/原木供给选木种，其他物品名原样返回', () => {
  assert.equal(resolveGenericItem('oak_planks', { items: [] }), 'oak_planks');
  assert.equal(resolveGenericItem('stick', { items: [{ name: 'birch_log', count: 1 }] }), 'stick');
  assert.equal(
    resolveGenericItem('planks', { items: [{ name: 'birch_log', count: 1 }, { name: 'oak_planks', count: 2 }] }),
    'birch_planks',
    '原木按 4 木板计，birch 供给 4 大于 oak 2',
  );
  assert.equal(
    resolveGenericItem('planks', { items: [{ name: 'oak_planks', count: 3 }, { name: 'birch_planks', count: 2 }] }),
    'oak_planks',
  );
  assert.equal(resolveGenericItem('planks', { items: [] }), 'oak_planks');
  assert.equal(resolveGenericItem('planks', null), 'oak_planks');
});

test('craft.item 接受 planks 并按背包现有木种合成具体木板，具体物品名行为不变', async () => {
  const def = makeCraftDef();

  const items = [{ name: 'birch_log', count: 1 }];
  const calls = [];
  const ctx = {
    scope: SCOPE,
    shared: {},
    async observe() {
      return { inventory: { items: items.filter((it) => it.count > 0).map((it) => ({ ...it })) }, status: { dead: false } };
    },
    async act(name, params) {
      calls.push([name, { ...params }]);
      assert.equal(name, 'craft');
      assert.equal(params.item, 'birch_planks');
      items.find((it) => it.name === 'birch_log').count -= 1;
      items.push({ name: 'birch_planks', count: 4 });
      return { ok: true, reason: null, state: { crafted: 1, produced: 4, station: null } };
    },
    progress() {},
    loop: makeLoop(),
  };
  const res = await def.run(ctx, { item: 'planks', count: 1 });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.item, 'planks');
  assert.equal(res.data.resolved_item, 'birch_planks');
  assert.equal(res.data.before, 0);
  assert.equal(res.data.after, 4);
  assert.deepEqual(calls, [['craft', { item: 'birch_planks', count: 1 }]]);

  const concreteItems = [{ name: 'oak_log', count: 1 }];
  const concreteCalls = [];
  const concreteCtx = {
    scope: SCOPE,
    shared: {},
    async observe() {
      return { inventory: { items: concreteItems.filter((it) => it.count > 0).map((it) => ({ ...it })) }, status: { dead: false } };
    },
    async act(name, params) {
      concreteCalls.push([name, { ...params }]);
      concreteItems.find((it) => it.name === 'oak_log').count -= 1;
      concreteItems.push({ name: 'oak_planks', count: 4 });
      return { ok: true, reason: null, state: { crafted: 1, produced: 4, station: null } };
    },
    progress() {},
    loop: makeLoop(),
  };
  const concrete = await def.run(concreteCtx, { item: 'oak_planks', count: 1 });
  assert.equal(concrete.status, 'succeeded');
  assert.equal(concrete.data.item, 'oak_planks');
  assert.equal('resolved_item' in concrete.data, false);
  assert.deepEqual(concreteCalls, [['craft', { item: 'oak_planks', count: 1 }]]);
});

test('craft.item 泛化 planks 缺原木时返回缺料清单与 material_request', async () => {
  const def = makeCraftDef();
  const calls = [];
  const ctx = {
    scope: SCOPE,
    shared: {},
    async observe() {
      return { inventory: { items: [] }, status: { dead: false } };
    },
    async act(name, params) {
      calls.push([name, { ...params }]);
      throw new TaskError('missing_materials', '材料不足', {
        item: params.item,
        count: params.count,
        missing: [{ item: 'oak_log', need: 1, have: 0 }],
      });
    },
    progress() {},
    loop: makeLoop(),
  };
  const res = await def.run(ctx, { item: 'planks', count: 4 });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'missing_materials');
  assert.equal(res.data.item, 'planks');
  assert.equal(res.data.resolved_item, 'oak_planks');
  assert.equal(res.data.supplement, 'no_supplement');
  assert.deepEqual(res.data.missing, [{ item: 'oak_log', need: 1, have: 0 }]);
  assert.equal(res.data.material_request.items[0].item, 'oak_log');
  assert.deepEqual(calls, [['craft', { item: 'oak_planks', count: 4 }]]);
});

test('ensure.item 接受 planks，规划器收到具体木种并按回读核对；需工作台约束不变', async () => {
  const def = makeEnsureDef();
  const items = [{ name: 'birch_planks', count: 1 }, { name: 'birch_log', count: 1 }];
  const calls = [];
  const plan = {
    status: 'complete',
    requires_crafting_table: false,
    steps: [{ item: 'birch_planks', applications: 1, per_craft: 4 }],
    items_required_base: [],
    items_created: [{ item: 'birch_planks', count: 4 }],
    items_remaining: [],
  };
  const ctx = {
    scope: SCOPE,
    calls,
    async observe() {
      return { inventory: { items: items.filter((it) => it.count > 0).map((it) => ({ ...it })) }, status: { dead: false } };
    },
    async act(name, params) {
      calls.push([name, { ...params }]);
      if (name === 'craft_plan') return { ok: true, reason: null, state: plan };
      if (name === 'craft') {
        items.find((it) => it.name === 'birch_log').count -= 1;
        const found = items.find((it) => it.name === 'birch_planks');
        found.count += 4;
        return { ok: true, reason: null, state: { crafted: 1, produced: 4 } };
      }
      throw new Error(`unexpected act ${name}`);
    },
    progress() {},
  };
  const res = await def.run(ctx, { item: 'planks', count: 5 });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.item, 'planks');
  assert.equal(res.data.resolved_item, 'birch_planks');
  assert.equal(res.data.have, 5);
  assert.equal(res.data.after, 5);
  assert.equal(calls[0][0], 'craft_plan');
  assert.equal(calls[0][1].item, 'birch_planks');
  assert.equal(calls[0][1].count, 4);
  assert.deepEqual(calls[1], ['craft', { item: 'birch_planks', count: 1 }]);

  const needTablePlan = {
    status: 'complete',
    requires_crafting_table: true,
    steps: [{ item: 'birch_planks', applications: 1, per_craft: 4 }],
    items_required_base: [],
    items_created: [],
    items_remaining: [],
  };
  const tableCtx = {
    scope: SCOPE,
    async observe() {
      return { inventory: { items: [{ name: 'birch_log', count: 1 }] }, status: { dead: false } };
    },
    async act(name) {
      if (name === 'craft_plan') return { ok: true, reason: null, state: needTablePlan };
      throw new Error(`unexpected act ${name}`);
    },
    progress() {},
  };
  const tableRes = await def.run(tableCtx, { item: 'planks', count: 4 });
  assert.equal(tableRes.status, 'blocked');
  assert.equal(tableRes.reason, 'station_required');
});
