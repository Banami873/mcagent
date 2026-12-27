'use strict';

// C3 新增原子能力 inspect（读授权区域方块表）与 craft（校验工作台后调 craftItem）的测试。
// 只覆盖读取、授权、参数校验与失败路径；合成成功的窗口点击替身已在 test/l2-actions.test.js 覆盖。

const test = require('node:test');
const assert = require('node:assert');
const { createCapabilityExecutor } = require('../src/capabilities');

const SCOPE = {
  regions: [{ id: 'work', min: { x: -5, y: 60, z: -5 }, max: { x: 5, y: 70, z: 5 } }],
};
const meta = (signal, scope = SCOPE) => ({ signal, scope, run_id: 'r1' });
const key = (x, y, z) => `${x},${y},${z}`;

function makeBlock(name, x, y, z, extra) {
  return {
    name,
    position: { x, y, z },
    boundingBox: name === 'air' ? 'empty' : 'block',
    ...(extra || {}),
  };
}

function makeInspectHarness() {
  const blocks = new Map();
  const set = (x, y, z, name, extra) => {
    blocks.set(key(x, y, z), makeBlock(name, x, y, z, extra));
  };
  set(0, 63, 0, 'stone');
  set(0, 64, 0, 'air');
  set(1, 64, 0, 'oak_log');
  set(2, 64, 0, 'dirt');
  set(3, 64, 0, 'bedrock', { diggable: false });
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    blockAt(pos) {
      return blocks.get(key(pos.x, pos.y, pos.z)) || null;
    },
  };
  const session = {
    bot,
    state: 'connected',
    inventory: () => ({ items: [] }),
    status: () => ({ state: 'connected', self: { x: 0, y: 64, z: 0 } }),
    stop: () => ({ stopped: true }),
  };
  return { exec: createCapabilityExecutor({ session }), set, blocks };
}

function makeCraftHarness() {
  const blocks = new Map();
  const set = (x, y, z, name) => {
    blocks.set(key(x, y, z), makeBlock(name, x, y, z));
  };
  set(0, 64, 0, 'crafting_table');
  set(1, 64, 0, 'stone');
  const itemList = [
    { id: 4, name: 'oak_planks' },
    { id: 5, name: 'stick' },
    { id: 6, name: 'coal' },
    { id: 8, name: 'torch' },
    { id: 9, name: 'iron_pickaxe' },
    { id: 20, name: 'crafting_table' },
  ];
  const itemsByName = {};
  const itemsById = {};
  for (const item of itemList) {
    itemsByName[item.name] = item;
    itemsById[item.id] = item;
  }
  const recipes = { for: () => [], all: () => [] };
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    heldItem: null,
    registry: { itemsByName, items: itemsById },
    blockAt(pos) {
      return blocks.get(key(pos.x, pos.y, pos.z)) || null;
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
    inventory: () => ({ items: [] }),
    status: () => ({ state: 'connected', self: { x: 0, y: 64, z: 0 } }),
    stop: () => ({ stopped: true }),
  };
  return { exec: createCapabilityExecutor({ session }), bot, set, recipes };
}

test('inspect 返回授权区域方块表：空气跳过、未加载格单列、受保护方块标记不可挖', async () => {
  const { exec, set } = makeInspectHarness();
  const box = { min: { x: 0, y: 63, z: 0 }, max: { x: 3, y: 64, z: 0 } };
  const res = await exec.act('inspect', box, meta());

  assert.equal(res.ok, true);
  assert.equal(res.reason, null);
  assert.deepEqual(res.state.bounds, box);
  assert.deepEqual(
    res.state.cells.map((c) => `${c.x},${c.y},${c.z}:${c.name}`).sort(),
    ['0,63,0:stone', '1,64,0:oak_log', '2,64,0:dirt', '3,64,0:bedrock'],
  );
  assert.equal(res.state.cells.find((c) => c.name === 'bedrock').diggable, false);
  assert.equal(res.state.cells.find((c) => c.name === 'stone').diggable, undefined);
  assert.equal(res.state.cells.some((c) => c.name === 'air'), false, '空气不进入 cells');
  assert.equal(res.state.count, 4);
  assert.equal(res.state.total, 8);
  assert.equal(res.state.complete, false);
  assert.deepEqual(
    res.state.unobserved.map((c) => `${c.x},${c.y},${c.z}`).sort(),
    ['1,63,0', '2,63,0', '3,63,0'],
  );

  // 剩余格子加载为空气后：unobserved 清空、complete 为真、cells 不变
  set(1, 63, 0, 'air');
  set(2, 63, 0, 'air');
  set(3, 63, 0, 'air');
  const done = await exec.act('inspect', box, meta());
  assert.deepEqual(done.state.unobserved, []);
  assert.equal(done.state.complete, true);
  assert.equal(done.state.count, 4);
});

test('inspect 拒绝越界、无授权区域、过大盒子与非法参数', async () => {
  const { exec } = makeInspectHarness();
  const box = { min: { x: 0, y: 63, z: 0 }, max: { x: 3, y: 64, z: 0 } };

  await assert.rejects(
    () => exec.act('inspect', { min: box.min, max: { x: 6, y: 64, z: 0 } }, meta()),
    (err) => err.code === 'out_of_scope',
  );
  await assert.rejects(
    () => exec.act('inspect', { min: box.min, max: { x: 3, y: 71, z: 0 } }, meta()),
    (err) => err.code === 'out_of_scope',
  );
  await assert.rejects(() => exec.act('inspect', box, meta(undefined, null)), (err) => err.code === 'out_of_scope');

  const huge = { regions: [{ id: 'huge', min: { x: -100, y: 0, z: -100 }, max: { x: 100, y: 100, z: 100 } }] };
  await assert.rejects(
    () => exec.act('inspect', { min: { x: -60, y: 60, z: -60 }, max: { x: 60, y: 70, z: 60 } }, meta(undefined, huge)),
    (err) => err.code === 'region_too_large' && err.detail.max === 65536,
  );

  await assert.rejects(() => exec.act('inspect', { min: box.min }, meta()), (err) => err.code === 'invalid_params');
  await assert.rejects(() => exec.act('inspect', { min: 'x', max: box.max }, meta()), (err) => err.code === 'invalid_params');
  await assert.rejects(() => exec.act('inspect', { min: box.min, max: { x: 3, y: 'a', z: 0 } }, meta()), (err) => err.code === 'invalid_params');
});

test('inspect 取消：已中止的信号在读取前就返回 cancelled', async () => {
  const { exec } = makeInspectHarness();
  const ac = new AbortController();
  ac.abort('cancelled');
  await assert.rejects(
    () => exec.act('inspect', { min: { x: 0, y: 63, z: 0 }, max: { x: 3, y: 64, z: 0 } }, meta(ac.signal)),
    (err) => err.code === 'cancelled',
  );
});

test('craft 能力校验物品名、数量、工作台位置与半径', async () => {
  const { exec } = makeCraftHarness();

  await assert.rejects(() => exec.act('craft', {}, meta()), (err) => err.code === 'invalid_params');
  await assert.rejects(() => exec.act('craft', { item: '   ' }, meta()), (err) => err.code === 'invalid_params');
  await assert.rejects(() => exec.act('craft', { item: 'oak_planks', count: 0 }, meta()), (err) => err.code === 'invalid_params');
  await assert.rejects(() => exec.act('craft', { item: 'oak_planks', count: 65 }, meta()), (err) => err.code === 'invalid_params');
  await assert.rejects(() => exec.act('craft', { item: 'oak_planks', count: 1.5 }, meta()), (err) => err.code === 'invalid_params');
  await assert.rejects(() => exec.act('craft', { item: 'oak_planks', station: 'x' }, meta()), (err) => err.code === 'invalid_params');
  await assert.rejects(
    () => exec.act('craft', { item: 'oak_planks', station: { x: 0, y: 64 } }, meta()),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => exec.act('craft', { item: 'oak_planks', station_radius: 17 }, meta()),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => exec.act('craft', { item: 'oak_planks', station_radius: -1 }, meta()),
    (err) => err.code === 'invalid_params',
  );

  // 显式 station 现在先做授权与方块校验，再进入 craftItem
  await assert.rejects(
    () => exec.act('craft', { item: 'oak_planks', station: { x: 9, y: 64, z: 0 } }, meta()),
    (err) => err.code === 'out_of_scope',
  );
  await assert.rejects(
    () => exec.act('craft', { item: 'oak_planks', station: { x: 1, y: 64, z: 0 } }, meta()),
    (err) => err.code === 'station_not_found',
  );
  // 工作台在授权区域内：校验通过，进入 craftItem 后因没有配方返回 missing_materials
  await assert.rejects(
    () => exec.act('craft', { item: 'oak_planks', station: { x: 0, y: 64, z: 0 } }, meta()),
    (err) => err.code === 'missing_materials',
  );
  await assert.rejects(
    () => exec.act('craft', { item: 'oak_planks', station: { x: 0, y: 64, z: 0 } }, meta(undefined, null)),
    (err) => err.code === 'out_of_scope',
  );
});

test('craft 能力把配方查询结果转成明确失败原因', async () => {
  const { exec, bot, recipes } = makeCraftHarness();

  // 物品不在 registry：item_not_found 由 craftItem 抛出
  await assert.rejects(
    () => exec.act('craft', { item: 'unobtainium' }, meta()),
    (err) => err.code === 'item_not_found',
  );

  // 没有任何配方且没有候选：missing_materials，detail 里带物品名与空缺料清单
  recipes.for = () => [];
  recipes.all = () => [];
  await assert.rejects(
    () => exec.act('craft', { item: 'oak_planks' }, meta()),
    (err) => err.code === 'missing_materials'
      && err.detail.item === 'oak_planks'
      && Array.isArray(err.detail.missing)
      && err.detail.missing.length === 0,
  );

  // 配方存在但必须用工作台，附近没有工作台
  recipes.all = () => [{ requiresTable: true, delta: [], result: { id: 4, count: 1 } }];
  await assert.rejects(
    () => exec.act('craft', { item: 'oak_planks' }, meta()),
    (err) => err.code === 'station_required',
  );

  // 执行器不支持配方查询
  delete bot.recipesFor;
  await assert.rejects(
    () => exec.act('craft', { item: 'oak_planks' }, meta()),
    (err) => err.code === 'capability_unavailable',
  );
});

test('craft 多配方并列缺料时优先常见原料（熔炉按圆石而不是深板岩报价）', async () => {
  const { exec, recipes } = makeCraftHarness();
  const station = { x: 0, y: 64, z: 0 };
  recipes.for = () => [];
  recipes.all = () => [
    { requiresTable: true, delta: [{ name: 'cobbled_deepslate', count: -8 }], result: { id: 4, count: 1 } },
    { requiresTable: true, delta: [{ name: 'blackstone', count: -8 }], result: { id: 4, count: 1 } },
    { requiresTable: true, delta: [{ name: 'cobblestone', count: -8 }], result: { id: 4, count: 1 } },
  ];
  await assert.rejects(
    () => exec.act('craft', { item: 'oak_planks', station }, meta()),
    (err) => err.code === 'missing_materials'
      && err.detail.missing.length === 1
      && err.detail.missing[0].item === 'cobblestone'
      && err.detail.missing[0].need === 8,
  );

  // 缺料总量不同时仍以总量少的为先
  recipes.all = () => [
    { requiresTable: true, delta: [{ name: 'cobbled_deepslate', count: -4 }], result: { id: 4, count: 1 } },
    { requiresTable: true, delta: [{ name: 'cobblestone', count: -8 }], result: { id: 4, count: 1 } },
  ];
  await assert.rejects(
    () => exec.act('craft', { item: 'oak_planks', station }, meta()),
    (err) => err.code === 'missing_materials'
      && err.detail.missing.length === 1
      && err.detail.missing[0].item === 'cobbled_deepslate'
      && err.detail.missing[0].need === 4,
  );
});
