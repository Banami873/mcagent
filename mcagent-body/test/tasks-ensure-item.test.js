'use strict';

// 高层任务 ensure.item 的定向测试：注册与目录可见性、参数校验、已有数量直接成功、
// 规划失败返回基础材料清单、需要工作台时的显式区域约束、多级合成链逐步执行与回读核对、
// 能力失败映射，以及规划适配器对真实 mineflayer-crafting-util 0.5.0 的字段解析。

const test = require('node:test');
const assert = require('node:assert');
const { createTaskRuntime } = require('../src/tasks/runtime');
const { createRegistry } = require('../src/tasks/registry');
const { TaskError } = require('../src/tasks/errors');
const { registerEnsureItem, validateEnsure } = require('../src/tasks/builtins/ensure');
const { planCraftInventory } = require('../src/primitives/craftplan');

const CAPS = ['move', 'scan', 'craft', 'craft_plan', 'inventory'];
const REGION = { id: 'workshop', min: { x: -4, y: 63, z: -4 }, max: { x: 4, y: 67, z: 4 } };
const SCOPE = { regions: [REGION] };

const ITEMS = [
  { id: 1, name: 'oak_log' },
  { id: 2, name: 'oak_planks' },
  { id: 3, name: 'stick' },
  { id: 4, name: 'cobblestone' },
  { id: 5, name: 'stone_pickaxe' },
  { id: 6, name: 'crafting_table' },
];

function createWorld() {
  const blocks = new Map();
  const stacks = new Map();
  const calls = [];
  const itemsByName = {};
  const itemsById = {};
  for (const item of ITEMS) {
    itemsByName[item.name] = item;
    itemsById[item.id] = item;
  }

  const world = { calls, planCalls: [] };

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
    }
    stacks.set(s, { slot: s, name, count, metadata: null, type: itemsByName[name].id });
  }

  function inventoryView() {
    const items = [...stacks.values()]
      .filter((it) => it.count > 0)
      .sort((a, b) => a.slot - b.slot)
      .map((it) => ({ slot: it.slot, name: it.name, count: it.count, metadata: null }));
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
    registry: { itemsByName, items: itemsById },
    inventory: {
      slots: [],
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
    recipesFor() {
      return [];
    },
    recipesAll() {
      return [];
    },
    async clickWindow() {},
  };
  bot.planCraftInventory = (wanted) => {
    world.planCalls.push(['inventory', wanted]);
    if (typeof world.planInventory === 'function') return world.planInventory(wanted);
    return {
      status: 'complete',
      requiresCraftingTable: false,
      recipesToDo: [],
      itemsCreated: [],
      itemsRemaining: [],
      itemsRequiredBase: [],
    };
  };
  bot.planCraft = (wanted, options) => {
    world.planCalls.push(['bare', wanted, options]);
    if (typeof world.planBare === 'function') return world.planBare(wanted, options);
    return { status: 'failure', requiresCraftingTable: false, recipesToDo: [], itemsRequiredBase: [] };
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

  function transport(capabilities = CAPS) {
    return createTaskRuntime({ session, capabilities: new Set(capabilities), settleMs: 5 });
  }

  return { world, bot, session, stacks, set, addItem, inventoryView, transport };
}

// 直接驱动任务 run 的假 ctx：craft_plan 返回给定计划，scan 返回给定工作台，craft 按配方表记账。
function makeCtx(options = {}) {
  const items = (options.items || []).map((it) => ({ ...it }));
  const calls = [];
  const recipes = options.recipes || {};
  const count = (name) => items.filter((it) => it.name === name).reduce((sum, it) => sum + it.count, 0);
  const spend = (name, n) => {
    let left = n;
    for (const it of items) {
      if (it.name !== name || left <= 0) continue;
      const used = Math.min(it.count, left);
      it.count -= used;
      left -= used;
    }
    if (left > 0) throw new TaskError('missing_materials', `fake 缺料: ${name}`);
  };
  const gain = (name, n) => {
    const found = items.find((it) => it.name === name);
    if (found) found.count += n;
    else items.push({ name, count: n });
  };
  const ctx = {
    scope: options.scope === undefined ? SCOPE : options.scope,
    calls,
    items,
    progress(update) {
      calls.push(['progress', update]);
    },
    async observe() {
      return {
        status: { dead: false },
        inventory: { items: items.filter((it) => it.count > 0).map((it) => ({ ...it })) },
      };
    },
    async act(name, params) {
      calls.push([name, { ...params }]);
      if (name === 'craft_plan') return { ok: true, reason: null, state: options.plan };
      if (name === 'scan') return { ok: true, reason: null, state: { blocks: options.scanBlocks || [] } };
      if (name === 'move') return { ok: true, reason: null, state: { result: 'arrived' } };
      if (name === 'craft') {
        if (typeof options.failCraft === 'function') {
          const err = options.failCraft(params);
          if (err) throw err;
        }
        const recipe = recipes[params.item];
        if (!recipe) throw new TaskError('missing_materials', `fake 无配方: ${params.item}`);
        for (let i = 0; i < params.count; i += 1) {
          for (const [ing, n] of Object.entries(recipe.inputs)) spend(ing, n);
          gain(params.item, recipe.output);
        }
        return { ok: true, reason: null, state: { crafted: params.count, produced: recipe.output * params.count } };
      }
      throw new Error(`unexpected act ${name}`);
    },
  };
  return ctx;
}

function ensureDef() {
  const registry = createRegistry();
  registerEnsureItem(registry);
  return registry.get('ensure.item');
}

test('ensure.item 注册后在能力满足时进入目录，缺 craft_plan 时隐藏', () => {
  const w = createWorld();
  const full = w.transport();
  assert.ok(full.kernel.catalog().some((t) => t.name === 'ensure.item'));
  const def = full.registry.get('ensure.item');
  assert.equal(def.version, 1);
  assert.equal(def.priority, 500);
  assert.equal(def.preempt, 'restart-step');
  assert.deepEqual([...def.requires].sort(), ['craft', 'craft_plan', 'inventory', 'move', 'scan']);
  assert.deepEqual(Object.keys(def.params), ['item', 'count', 'region']);

  const noPlan = w.transport(['move', 'scan', 'craft', 'inventory']);
  assert.ok(!noPlan.kernel.catalog().some((t) => t.name === 'ensure.item'));
});

test('ensure.item 参数校验拒绝非法物品名、超界数量与原始坐标列表', async () => {
  const w = createWorld();
  const runtime = w.transport();

  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p1', task: 'ensure.item', params: {}, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p2', task: 'ensure.item', params: { item: 'bad name' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p3', task: 'ensure.item', params: { item: 'stone_pickaxe', count: 0 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p4', task: 'ensure.item', params: { item: 'stone_pickaxe', count: 65 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 'p5',
      task: 'ensure.item',
      params: { item: 'stone_pickaxe', coords: [[1, 64, 0]] },
      scope: SCOPE,
    }),
    (err) => err.code === 'raw_coordinates_rejected',
  );
  assert.throws(() => validateEnsure({ item: '' }), (err) => err.code === 'invalid_params');
  assert.doesNotThrow(() => validateEnsure({ item: 'stone_pickaxe', count: 64 }));
});

test('ensure.item 未授权区域返回 blocked 且不规划', async () => {
  const w = createWorld();
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'u1',
    task: 'ensure.item',
    params: { item: 'stone_pickaxe', count: 1, region: 'ghost' },
    scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'region_not_authorized');
  assert.deepEqual(res.data, { region: 'ghost' });
  assert.equal(w.world.planCalls.length, 0);
});

test('ensure.item 背包已有足够数量时直接 succeeded，不调用规划与合成', async () => {
  const w = createWorld();
  w.addItem('stone_pickaxe', 2);
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'have1',
    task: 'ensure.item',
    params: { item: 'stone_pickaxe', count: 2 },
    scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.already_satisfied, true);
  assert.equal(res.data.have, 2);
  assert.equal(res.data.verified, true);
  assert.equal(w.world.planCalls.length, 0);
});

test('ensure.item 规划失败返回 blocked missing_materials 与基础材料清单', async () => {
  const w = createWorld();
  w.addItem('oak_log', 1);
  w.world.planInventory = () => ({
    status: 'failure',
    requiresCraftingTable: false,
    recipesToDo: [],
    itemsCreated: [],
    itemsRemaining: [{ id: 5, count: 1 }],
    itemsRequiredBase: [{ id: 5, count: 1 }],
  });
  w.world.planBare = () => ({
    status: 'failure',
    requiresCraftingTable: false,
    recipesToDo: [],
    itemsRequiredBase: [{ id: 4, count: 3 }],
  });
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'miss1',
    task: 'ensure.item',
    params: { item: 'stone_pickaxe', count: 1 },
    scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'missing_materials');
  assert.deepEqual(res.data.missing_base_items, [{ item: 'cobblestone', count: 3 }]);
  assert.equal(res.data.have, 0);
  assert.equal(res.data.missing, 1);
  assert.equal(res.data.material_request.task, 'ensure.item');
  assert.equal(res.data.material_request.items[0].item, 'cobblestone');
  assert.equal(res.data.material_request.items[0].shortfall, 3);
});

test('ensure.item 需要工作台但未给区域时 blocked station_required，区域内找不到时 station_not_found', async () => {
  const def = ensureDef();
  const plan = {
    status: 'complete',
    requires_crafting_table: true,
    steps: [{ item: 'stone_pickaxe', applications: 1, per_craft: 1 }],
    items_required_base: [],
    items_created: [{ item: 'stone_pickaxe', count: 1 }],
    items_remaining: [],
  };
  const noRegion = makeCtx({ items: [{ name: 'cobblestone', count: 3 }, { name: 'stick', count: 2 }], plan });
  const res1 = await def.run(noRegion, { item: 'stone_pickaxe', count: 1 });
  assert.equal(res1.status, 'blocked');
  assert.equal(res1.reason, 'station_required');
  assert.ok(!noRegion.calls.some((c) => c[0] === 'craft'));

  const emptyRegion = makeCtx({
    items: [{ name: 'cobblestone', count: 3 }, { name: 'stick', count: 2 }],
    plan,
    scanBlocks: [],
  });
  const res2 = await def.run(emptyRegion, { item: 'stone_pickaxe', count: 1, region: 'workshop' });
  assert.equal(res2.status, 'blocked');
  assert.equal(res2.reason, 'station_not_found');
  assert.ok(emptyRegion.calls.some((c) => c[0] === 'scan'));
  assert.ok(!emptyRegion.calls.some((c) => c[0] === 'craft'));
});

test('ensure.item 多级合成链按计划顺序逐步合成，回读背包达标后 succeeded', async () => {
  const def = ensureDef();
  const plan = {
    status: 'complete',
    requires_crafting_table: false,
    steps: [
      { item: 'oak_planks', applications: 1, per_craft: 4 },
      { item: 'stick', applications: 1, per_craft: 4 },
      { item: 'stone_pickaxe', applications: 1, per_craft: 1 },
    ],
    items_required_base: [],
    items_created: [{ item: 'stone_pickaxe', count: 1 }],
    items_remaining: [],
  };
  const ctx = makeCtx({
    items: [{ name: 'oak_log', count: 1 }, { name: 'cobblestone', count: 3 }],
    plan,
    recipes: {
      oak_planks: { inputs: { oak_log: 1 }, output: 4 },
      stick: { inputs: { oak_planks: 2 }, output: 4 },
      stone_pickaxe: { inputs: { cobblestone: 3, stick: 2 }, output: 1 },
    },
  });
  const res = await def.run(ctx, { item: 'stone_pickaxe', count: 1 });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.verified, true);
  assert.equal(res.data.before, 0);
  assert.equal(res.data.after, 1);
  assert.deepEqual(res.data.crafted.map((c) => c.item), ['oak_planks', 'stick', 'stone_pickaxe']);
  const acts = ctx.calls.filter((c) => c[0] === 'craft').map((c) => [c[1].item, c[1].count]);
  assert.deepEqual(acts, [['oak_planks', 1], ['stick', 1], ['stone_pickaxe', 1]]);
  assert.equal(ctx.items.find((it) => it.name === 'oak_log').count, 0);
  assert.equal(ctx.items.find((it) => it.name === 'stone_pickaxe').count, 1);
});

test('ensure.item 需要工作台时在授权区域扫描、靠近，并把 station 传给每次合成', async () => {
  const def = ensureDef();
  const plan = {
    status: 'complete',
    requires_crafting_table: true,
    steps: [{ item: 'stone_pickaxe', applications: 1, per_craft: 1 }],
    items_required_base: [],
    items_created: [{ item: 'stone_pickaxe', count: 1 }],
    items_remaining: [],
  };
  const ctx = makeCtx({
    items: [{ name: 'cobblestone', count: 3 }, { name: 'stick', count: 2 }],
    plan,
    scanBlocks: [{ x: 2, y: 64, z: 0, name: 'crafting_table' }],
    recipes: {
      stone_pickaxe: { inputs: { cobblestone: 3, stick: 2 }, output: 1 },
    },
  });
  const res = await def.run(ctx, { item: 'stone_pickaxe', count: 1, region: 'workshop' });
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(res.data.station, { x: 2, y: 64, z: 0 });
  const craftCall = ctx.calls.find((c) => c[0] === 'craft');
  assert.deepEqual(craftCall[1].station, { x: 2, y: 64, z: 0 });
  assert.ok(ctx.calls.some((c) => c[0] === 'move' && c[1].x === 2 && c[1].y === 64 && c[1].z === 0));
});

test('ensure.item 合成能力报缺料返回 blocked，报核对失败返回 failed，取消透传', async () => {
  const def = ensureDef();
  const plan = {
    status: 'complete',
    requires_crafting_table: false,
    steps: [{ item: 'stick', applications: 1, per_craft: 4 }],
    items_required_base: [{ item: 'oak_log', count: 1 }],
    items_created: [{ item: 'stick', count: 4 }],
    items_remaining: [],
  };
  const baseItems = [{ name: 'oak_planks', count: 2 }];

  const missingCtx = makeCtx({
    items: baseItems,
    plan,
    failCraft: () => new TaskError('missing_materials', 'fake 缺料'),
  });
  const res1 = await def.run(missingCtx, { item: 'stick', count: 1 });
  assert.equal(res1.status, 'blocked');
  assert.equal(res1.reason, 'missing_materials');
  assert.deepEqual(res1.data.missing_base_items, [{ item: 'oak_log', count: 1 }]);
  assert.equal(res1.data.material_request.task, 'ensure.item');

  const verifyCtx = makeCtx({
    items: baseItems,
    plan,
    failCraft: () => new TaskError('verification_failed', 'fake 产物不符'),
  });
  const res2 = await def.run(verifyCtx, { item: 'stick', count: 1 });
  assert.equal(res2.status, 'failed');
  assert.equal(res2.reason, 'verification_failed');

  const cancelErr = new TaskError('cancelled', 'fake 取消');
  cancelErr.code = 'cancelled';
  const cancelCtx = makeCtx({
    items: baseItems,
    plan,
    failCraft: () => cancelErr,
  });
  await assert.rejects(() => def.run(cancelCtx, { item: 'stick', count: 1 }), (err) => err.code === 'cancelled');
});

test('ensure.item 执行完回读背包仍不足时返回 failed verification_failed', async () => {
  const def = ensureDef();
  const plan = {
    status: 'complete',
    requires_crafting_table: false,
    steps: [{ item: 'stone_pickaxe', applications: 1, per_craft: 1 }],
    items_required_base: [],
    items_created: [{ item: 'stone_pickaxe', count: 1 }],
    items_remaining: [],
  };
  const ctx = makeCtx({
    items: [{ name: 'cobblestone', count: 3 }, { name: 'stick', count: 2 }],
    plan,
    recipes: {
      stone_pickaxe: { inputs: { cobblestone: 3, stick: 2 }, output: 0 },
    },
  });
  const res = await def.run(ctx, { item: 'stone_pickaxe', count: 1 });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'verification_failed');
  assert.equal(res.data.after, 0);
});

test('规划适配：真实 mineflayer-crafting-util 0.5.0 返回 complete 多级步骤与失败基础材料', async () => {
  const mcData = require('minecraft-data')('1.21.4');
  const { Recipe } = require('prismarine-recipe')(mcData);
  const { buildStatic } = require('mineflayer-crafting-util');
  const crafter = await buildStatic(Recipe);
  const bot = {
    registry: { itemsByName: mcData.itemsByName, items: mcData.items },
    planCraftInventory: (wanted) => crafter(wanted, {
      availableItems: [
        { id: mcData.itemsByName.oak_log.id, count: 2 },
        { id: mcData.itemsByName.cobblestone.id, count: 3 },
      ],
      careAboutExisting: false,
      includeRecursion: true,
      multipleRecipes: true,
    }),
    planCraft: (wanted, opts) => crafter(wanted, opts),
  };

  const ok = planCraftInventory(bot, 'stone_pickaxe', 1);
  assert.equal(ok.status, 'complete');
  assert.equal(ok.requires_crafting_table, true);
  assert.deepEqual(ok.steps.map((s) => s.item), ['oak_planks', 'stick', 'stone_pickaxe']);
  assert.deepEqual(ok.steps.map((s) => s.applications), [1, 1, 1]);

  const fail = planCraftInventory(bot, 'diamond_pickaxe', 1);
  assert.equal(fail.status, 'failure');
  assert.ok(Array.isArray(fail.items_required_base));
  assert.ok(fail.items_required_base.length > 0);
  assert.ok(fail.items_required_base.every((it) => typeof it.item === 'string' && it.count > 0));
});
