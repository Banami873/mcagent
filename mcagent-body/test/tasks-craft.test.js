'use strict';

// 高层任务 craft.item 的测试：参数校验、原木来源挑选、一层补料，以及缺料/需工作台/未知物品的收口。
// 合成成功的窗口点击路径已在 test/l2-actions.test.js 覆盖，这里不重复。

const test = require('node:test');
const assert = require('node:assert');
const { createTaskRuntime } = require('../src/tasks/runtime');
const { registerCraftItem, validateCraft, findLogSource, trySupplement } = require('../src/tasks/builtins/craft');

const CAPS = ['move', 'scan', 'craft', 'inventory'];
const REGION = { id: 'pad', min: { x: -4, y: 63, z: -4 }, max: { x: 4, y: 67, z: 4 } };
const SCOPE = { regions: [REGION] };

function itemList() {
  return [
    { id: 4, name: 'oak_planks' },
    { id: 5, name: 'stick' },
    { id: 6, name: 'coal' },
    { id: 8, name: 'torch' },
    { id: 9, name: 'iron_pickaxe' },
    { id: 20, name: 'crafting_table' },
  ];
}

function createWorld(options = {}) {
  const blocks = new Map();
  const calls = [];
  const stacks = new Map();
  const list = itemList();
  const itemsByName = {};
  const itemsById = {};
  for (const item of list) {
    itemsByName[item.name] = item;
    itemsById[item.id] = item;
  }
  const recipes = { for: () => [], all: () => [] };

  const world = { blocks, calls, recipes };

  function set(x, y, z, name) {
    blocks.set(`${x},${y},${z}`, {
      name,
      position: { x, y, z },
      boundingBox: name === 'air' ? 'empty' : 'block',
    });
  }

  function addItem(name, count, slot) {
    let s = slot;
    if (s === undefined) {
      s = 9;
      while (stacks.has(s)) s += 1;
      if (s > 44) throw new Error('fake inventory full');
    }
    stacks.set(s, { slot: s, name, count, metadata: null });
  }

  function inventoryView() {
    const items = [...stacks.values()]
      .filter((it) => it.count > 0)
      .sort((a, b) => a.slot - b.slot)
      .map((it) => ({ slot: it.slot, name: it.name, count: it.count, metadata: it.metadata ?? null }));
    return {
      items,
      total_count: items.reduce((sum, it) => sum + it.count, 0),
      held_slot: 0,
      held_item: null,
      equipment: { head: null, torso: null, legs: null, feet: null, offhand: null },
      food: 20,
      health: 20,
    };
  }

  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    heldItem: null,
    registry: { itemsByName, items: itemsById },
    inventory: {
      items: () => [...stacks.values()].filter((it) => it.count > 0).map((it) => ({ ...it })),
    },
    blockAt(pos) {
      const found = blocks.get(`${pos.x},${pos.y},${pos.z}`);
      if (found) return found;
      return { name: 'air', position: { x: pos.x, y: pos.y, z: pos.z }, boundingBox: 'empty' };
    },
    findBlocks() {
      return [];
    },
    recipesFor(...args) {
      return recipes.for(...args);
    },
    recipesAll(...args) {
      return recipes.all(...args);
    },
    async clickWindow() {},
  };

  const session = {
    bot,
    state: 'connected',
    calls,
    inventory: inventoryView,
    status() {
      const p = bot.entity.position;
      return {
        state: 'connected',
        connected: true,
        dead: false,
        self: { x: p.x, y: p.y, z: p.z, health: 20, food: 20 },
      };
    },
    async move(opts) {
      calls.push(['move', { ...opts }]);
      bot.entity.position = { x: opts.x, y: opts.y, z: opts.z };
      return { result: 'arrived', request_id: opts.request_id || null };
    },
    stop() {
      calls.push(['stop']);
      return { stopped: true };
    },
  };

  function transport() {
    return createTaskRuntime({ session, capabilities: new Set(CAPS), settleMs: 5 });
  }

  return { world, bot, session, stacks, set, addItem, inventoryView, transport };
}

test('craft.item 参数校验拒绝非法物品名与超界数量', () => {
  assert.throws(() => validateCraft({ item: 'bad name' }), (err) => err.code === 'invalid_params');
  assert.throws(() => validateCraft({ item: '' }), (err) => err.code === 'invalid_params');
  assert.throws(() => validateCraft({ item: 'oak_planks', count: 0 }), (err) => err.code === 'invalid_params');
  assert.throws(() => validateCraft({ item: 'oak_planks', count: 65 }), (err) => err.code === 'invalid_params');
  assert.doesNotThrow(() => validateCraft({ item: 'oak_planks' }));
  assert.doesNotThrow(() => validateCraft({ item: 'wooden_pickaxe', count: 1 }));
});

test('findLogSource 按偏好木种挑原木，没有原木时返回 null', () => {
  assert.deepEqual(
    findLogSource({ items: [{ name: 'oak_log', count: 2 }, { name: 'birch_log', count: 1 }] }, null),
    { wood: 'oak', plank: 'oak_planks', count: 2 },
  );
  assert.deepEqual(
    findLogSource({ items: [{ name: 'oak_log', count: 2 }, { name: 'stripped_birch_log', count: 1 }] }, 'birch_planks'),
    { wood: 'birch', plank: 'birch_planks', count: 1 },
  );
  assert.equal(findLogSource({ items: [{ name: 'oak_log', count: 2 }] }, 'birch_planks'), null);
  assert.equal(findLogSource({ items: [{ name: 'oak_planks', count: 4 }] }, null), null);
  assert.equal(findLogSource({ items: [] }, null), null);
});

// 假 ctx：craft 木板时按 1 原木 -> 4 木板记账，craft 木棍时按 2 木板 -> 4 木棍记账，
// 这样后续 observe 能看到新物品，补料逻辑可以继续往下走。
function makeSupplementCtx(initialItems) {
  const items = initialItems.map((it) => ({ ...it }));
  const calls = [];
  const spend = (name, count) => {
    const found = items.find((it) => it.name === name);
    if (!found || found.count < count) throw new Error(`not enough ${name}`);
    found.count -= count;
  };
  const gain = (name, count) => {
    const found = items.find((it) => it.name === name);
    if (found) found.count += count;
    else items.push({ name, count });
  };
  const ctx = {
    calls,
    items,
    async act(name, params) {
      calls.push([name, { ...params }]);
      if (name !== 'craft') throw new Error(`unexpected act ${name}`);
      if (params.item === 'oak_planks') {
        spend('oak_log', params.count);
        gain('oak_planks', params.count * 4);
        return { ok: true, reason: null, state: { crafted: params.count, produced: params.count * 4 } };
      }
      if (params.item === 'stick') {
        spend('oak_planks', params.count * 2);
        gain('stick', params.count * 4);
        return { ok: true, reason: null, state: { crafted: params.count, produced: params.count * 4 } };
      }
      throw new Error(`unexpected craft ${params.item}`);
    },
    async observe() {
      return { inventory: { items: items.filter((it) => it.count > 0) } };
    },
  };
  return ctx;
}

test('trySupplement 缺木棍时先补木板再补木棍，缺木板时按需换算原木', async () => {
  const stick = makeSupplementCtx([{ name: 'oak_log', count: 1 }]);
  const stickRes = await trySupplement(stick, [{ item: 'stick', need: 2 }], { items: [{ name: 'oak_log', count: 1 }] });
  assert.equal(stickRes.ok, true);
  assert.deepEqual(stick.calls, [
    ['craft', { item: 'oak_planks', count: 1 }],
    ['craft', { item: 'stick', count: 1 }],
  ]);
  assert.deepEqual(stickRes.actions.map((a) => a.item), ['oak_planks', 'stick']);

  const plank = makeSupplementCtx([{ name: 'oak_log', count: 1 }]);
  const plankRes = await trySupplement(plank, [{ item: 'oak_planks', need: 3 }], { items: [{ name: 'oak_log', count: 1 }] });
  assert.equal(plankRes.ok, true);
  assert.deepEqual(plank.calls, [['craft', { item: 'oak_planks', count: 1 }]]);
});

test('trySupplement 原木不够、完全没有原木或无可补材料时给出原因且不动手', async () => {
  const notEnough = makeSupplementCtx([{ name: 'oak_log', count: 1 }]);
  const r1 = await trySupplement(notEnough, [{ item: 'oak_planks', need: 5 }], { items: [{ name: 'oak_log', count: 1 }] });
  assert.deepEqual(r1, { ok: false, reason: 'not_enough_logs' });
  assert.deepEqual(notEnough.calls, []);

  const noLogs = makeSupplementCtx([{ name: 'oak_planks', count: 1 }]);
  const r2 = await trySupplement(noLogs, [{ item: 'stick', need: 4 }], { items: [{ name: 'oak_planks', count: 1 }] });
  assert.deepEqual(r2, { ok: false, reason: 'no_logs' });

  const noSupplement = makeSupplementCtx([]);
  const r3 = await trySupplement(noSupplement, [{ item: 'coal', need: 2 }], { items: [] });
  assert.deepEqual(r3, { ok: false, reason: 'no_supplement' });
  assert.deepEqual(noSupplement.calls, []);
});

test('craft.item 拒绝未登记区域', async () => {
  const w = createWorld();
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'c1', task: 'craft.item', params: { item: 'oak_planks', region: 'ghost' }, scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'region_not_authorized');
  assert.deepEqual(res.data, { region: 'ghost' });
});

test('craft.item 未知物品记为失败，没有配方时返回空缺料清单', async () => {
  const w = createWorld();
  const runtime = w.transport();

  const unknown = await runtime.kernel.submit({
    run_id: 'c2', task: 'craft.item', params: { item: 'unobtainium' }, scope: SCOPE,
  });
  assert.equal(unknown.status, 'failed');
  assert.equal(unknown.reason, 'item_not_found');

  const empty = await runtime.kernel.submit({
    run_id: 'c3', task: 'craft.item', params: { item: 'oak_planks' }, scope: SCOPE,
  });
  assert.equal(empty.status, 'blocked');
  assert.equal(empty.reason, 'missing_materials');
  assert.deepEqual(empty.data.missing, []);
  assert.deepEqual(empty.data.supplements, []);
});

test('craft.item 需要工作台而附近没有时返回 station_required', async () => {
  const w = createWorld();
  w.world.recipes.for = () => [];
  w.world.recipes.all = () => [{ requiresTable: true, delta: [], result: { id: 4, count: 1 } }];
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'c4', task: 'craft.item', params: { item: 'oak_planks' }, scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'station_required');
});

test('craft.item 缺煤等无法自动补的原料时列出缺料并说明没有可补料来源', async () => {
  const w = createWorld();
  const torchRecipe = {
    requiresTable: false,
    delta: [{ id: 5, count: -1 }, { id: 6, count: -1 }, { id: 8, count: 4 }],
    result: { id: 8, name: 'torch', count: 4 },
  };
  w.world.recipes.for = () => [torchRecipe];
  w.world.recipes.all = () => [torchRecipe];
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'c5', task: 'craft.item', params: { item: 'torch', count: 2 }, scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'missing_materials');
  assert.equal(res.data.supplement, 'no_logs');
  assert.deepEqual(res.data.supplements, []);
  const missing = res.data.missing.map((m) => [m.item, m.need]);
  assert.deepEqual(missing.sort(), [['coal', 2], ['stick', 2]]);
});

test('craft.item 合成成功回执从 state 读取 crafted 与 station', async () => {
  let def;
  registerCraftItem({ define(d) { def = d; return d; } });
  let owned = 0;
  const ctx = {
    scope: SCOPE,
    shared: {},
    async observe() {
      return {
        inventory: { items: owned > 0 ? [{ name: 'oak_planks', count: owned }] : [] },
        status: { dead: false },
      };
    },
    async act(name) {
      assert.equal(name, 'craft');
      owned += 4;
      return { ok: true, reason: null, state: { crafted: 1, produced: 4, station: null } };
    },
    progress() {},
    async loop(_opts, fn) {
      for (let i = 0; i < 4; i += 1) {
        const out = await fn({ guard: { checkpoint() {} } });
        if (out) return out;
      }
      throw new Error('loop 未按预期结束');
    },
  };
  const res = await def.run(ctx, { item: 'oak_planks', count: 1 });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.crafted, 1);
  assert.equal(res.data.produced, 4);
  assert.equal(res.data.station, null);
});
