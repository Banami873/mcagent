'use strict';

// 高层任务 build.structure 的测试：尺寸校验、墙/金字塔/房间、缺料、地面不平、场地被占、锚点与区域上限。
// 假世界对未设置格子返回空气方块对象；placeBlock 把 support + face 偏移的格子设为当前主手物品。

const test = require('node:test');
const assert = require('node:assert');
const { createTaskRuntime } = require('../src/tasks/runtime');
const { validateBuild } = require('../src/tasks/builtins/build');

const CAPS = [
  'move', 'inspect', 'dig', 'place', 'equip', 'inventory', 'select_tool', 'collect', 'scan', 'craft', 'toss',
];
const REGION = { id: 'pad', min: { x: 0, y: 63, z: 0 }, max: { x: 6, y: 70, z: 6 } };
const SCOPE = { regions: [REGION] };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function keyOf(x, y, z) {
  return `${x},${y},${z}`;
}

function createWorld() {
  const blocks = new Map();
  const calls = [];
  const stacks = new Map();
  const botEntities = {};

  const world = { blocks, calls, botEntities, gateMove: false, releaseMove: null };

  function set(x, y, z, name) {
    blocks.set(keyOf(x, y, z), {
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
      held_item: bot.heldItem ? { name: bot.heldItem.name, count: 1 } : null,
      equipment: { head: null, torso: null, legs: null, feet: null, offhand: null },
      food: 20,
      health: 20,
    };
  }

  const bot = {
    entity: { position: { x: 1, y: 64, z: 1 } },
    heldItem: null,
    entities: botEntities,
    inventory: {
      items: () => [...stacks.values()].filter((it) => it.count > 0).map((it) => ({ ...it })),
    },
    blockAt(pos) {
      const found = blocks.get(keyOf(pos.x, pos.y, pos.z));
      if (found) return found;
      return { name: 'air', position: { x: pos.x, y: pos.y, z: pos.z }, boundingBox: 'empty' };
    },
    async dig(block) {
      calls.push(['dig', block.position.x, block.position.y, block.position.z, block.name]);
      set(block.position.x, block.position.y, block.position.z, 'air');
    },
    async placeBlock(support, face) {
      const x = support.position.x + face.x;
      const y = support.position.y + face.y;
      const z = support.position.z + face.z;
      calls.push(['placeBlock', x, y, z, bot.heldItem ? bot.heldItem.name : null]);
      set(x, y, z, bot.heldItem ? bot.heldItem.name : 'unknown');
    },
    stopDigging() {},
    attack() {
      throw new Error('not used in build tests');
    },
    pathfinder: {
      bestHarvestTool() {
        return null;
      },
      stop() {
        calls.push(['pathfinder_stop']);
      },
    },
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
      if (world.gateMove) {
        world.gateMove = false;
        await new Promise((resolve) => {
          world.releaseMove = resolve;
        });
        world.releaseMove = null;
        return { result: 'stopped', request_id: opts.request_id || null };
      }
      bot.entity.position = { x: opts.x, y: opts.y, z: opts.z };
      return { result: 'arrived', request_id: opts.request_id || null };
    },
    async equip(item, destination = 'hand') {
      calls.push(['equip', item, destination]);
      const found = [...stacks.values()].find((it) => it.name === item && it.count > 0);
      if (!found) throw Object.assign(new Error('item_not_found'), { code: 'item_not_found' });
      bot.heldItem = { name: item, count: 1 };
      return { equipped: { name: item, destination }, inventory: inventoryView() };
    },
    stop() {
      calls.push(['stop']);
      if (world.releaseMove) {
        const release = world.releaseMove;
        world.releaseMove = null;
        release();
      }
      return { stopped: true };
    },
  };

  function transport() {
    return createTaskRuntime({ session, capabilities: new Set(CAPS), settleMs: 5 });
  }

  return { world, bot, session, stacks, set, addItem, inventoryView, transport };
}

// 7x7 的地面：y=63 全 stone，其余为空气。
function setupPad(w) {
  for (let x = 0; x <= 6; x += 1) {
    for (let z = 0; z <= 6; z += 1) {
      w.set(x, 63, z, 'stone');
    }
  }
  w.bot.entity.position = { x: 1, y: 64, z: 1 };
}

test('build.structure 参数校验：形状、尺寸与金字塔底面', () => {
  const base = { shape: 'wall', width: 3, height: 2, length: 1 };
  const bad = [
    { ...base, shape: 'castle' },
    { ...base, width: 0 },
    { ...base, width: 16 },
    { ...base, height: 0 },
    { ...base, height: 13 },
    { ...base, length: 0 },
    { ...base, length: 16 },
    { ...base, length: 2 },
    { ...base, shape: 'pyramid', width: 4, length: 3 },
    { ...base, shape: 'pyramid', width: 3, length: 3, height: 4 },
  ];
  for (const params of bad) {
    assert.throws(() => validateBuild(params), (err) => err.code === 'invalid_params', JSON.stringify(params));
  }
  assert.doesNotThrow(() => validateBuild(base));
  assert.doesNotThrow(() => validateBuild({ ...base, shape: 'pyramid', width: 3, length: 3, height: 2 }));
});

test('build.structure 墙：居中定位、按设计逐块放下并核对', async () => {
  const w = createWorld();
  setupPad(w);
  w.addItem('oak_planks', 64);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'b1', task: 'build.structure',
    params: { region: 'pad', shape: 'wall', width: 3, height: 2, length: 1 },
    scope: SCOPE,
  });

  assert.equal(res.status, 'succeeded');
  assert.deepEqual(res.data.origin, { x: 2, y: 64, z: 3, dimension: 'overworld' });
  assert.equal(res.data.material, 'oak_planks');
  assert.equal(res.data.blocks, 6);
  assert.equal(res.data.phases, 1);
  assert.equal(res.data.placed, 6);
  assert.equal(res.data.satisfied, 6);
  assert.equal(res.data.verified, true);
  assert.equal(w.world.blocks.get(keyOf(2, 64, 3)).name, 'oak_planks');
  assert.equal(w.world.blocks.get(keyOf(4, 65, 3)).name, 'oak_planks');
  assert.equal(w.world.calls.filter((c) => c[0] === 'placeBlock').length, 6);
});

test('build.structure 金字塔每层实心：3x2x3 为 10 块', async () => {
  const w = createWorld();
  setupPad(w);
  w.addItem('oak_planks', 64);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'b2', task: 'build.structure',
    params: { region: 'pad', shape: 'pyramid', width: 3, height: 2, length: 3 },
    scope: SCOPE,
  });

  assert.equal(res.status, 'succeeded');
  assert.deepEqual(res.data.origin, { x: 2, y: 64, z: 2, dimension: 'overworld' });
  assert.equal(res.data.blocks, 10);
  assert.equal(res.data.placed, 10);
  assert.equal(w.world.blocks.get(keyOf(3, 65, 3)).name, 'oak_planks');
  assert.equal(w.world.blocks.get(keyOf(2, 64, 2)).name, 'oak_planks');
});

test('build.structure 房间：含 2 块门，缺门时返回缺料清单', async () => {
  const w = createWorld();
  setupPad(w);
  w.addItem('oak_planks', 64);
  w.addItem('oak_door', 2);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'b3', task: 'build.structure',
    params: { region: 'pad', shape: 'room', width: 3, height: 2, length: 3 },
    scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(res.data.origin, { x: 2, y: 64, z: 2, dimension: 'overworld' });
  assert.equal(res.data.blocks, 25);
  assert.equal(res.data.phases, 2);
  assert.equal(res.data.placed, 25);
  assert.equal(w.world.blocks.get(keyOf(3, 64, 4)).name, 'oak_door');
  assert.equal(w.world.blocks.get(keyOf(3, 65, 4)).name, 'oak_door');

  const noDoor = createWorld();
  setupPad(noDoor);
  noDoor.addItem('oak_planks', 64);
  const runtime2 = noDoor.transport();
  const blocked = await runtime2.kernel.submit({
    run_id: 'b4', task: 'build.structure',
    params: { region: 'pad', shape: 'room', width: 3, height: 2, length: 3 },
    scope: SCOPE,
  });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.reason, 'missing_materials');
  assert.deepEqual(blocked.data.missing, [{ item: 'oak_door', need: 2, have: 0 }]);
  assert.deepEqual(blocked.data.materials, { oak_planks: 23, oak_door: 2 });
});

test('build.structure 地面不平与场地被占分别阻塞', async () => {
  // 用 room（3x3 占地、origin 在 (2,64,2)）才能让 9 列的顶面出现高低差；
  // wall 的占地只有 width x 1 列。
  const uneven = createWorld();
  setupPad(uneven);
  uneven.set(2, 64, 2, 'stone');
  uneven.addItem('oak_planks', 64);
  uneven.addItem('oak_door', 2);
  const runtime1 = uneven.transport();
  const flat = await runtime1.kernel.submit({
    run_id: 'b5', task: 'build.structure',
    params: { region: 'pad', shape: 'room', width: 3, height: 2, length: 3 },
    scope: SCOPE,
  });
  assert.equal(flat.status, 'blocked');
  assert.equal(flat.reason, 'terrain_uneven');
  assert.equal(flat.data.surface_min, 64);
  assert.equal(flat.data.surface_max, 65);
  assert.equal(flat.data.columns, 9);

  const occupied = createWorld();
  setupPad(occupied);
  occupied.set(2, 64, 2, 'water');
  occupied.addItem('oak_planks', 64);
  occupied.addItem('oak_door', 2);
  const runtime2 = occupied.transport();
  const notClear = await runtime2.kernel.submit({
    run_id: 'b6', task: 'build.structure',
    params: { region: 'pad', shape: 'room', width: 3, height: 2, length: 3 },
    scope: SCOPE,
  });
  assert.equal(notClear.status, 'blocked');
  assert.equal(notClear.reason, 'site_not_clear');
  assert.deepEqual(notClear.data.at, { x: 2, y: 64, z: 2, dimension: 'overworld' });
});

test('build.structure 材料不足时列出缺料，不动工', async () => {
  const w = createWorld();
  setupPad(w);
  w.addItem('oak_planks', 2);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'b7', task: 'build.structure',
    params: { region: 'pad', shape: 'wall', width: 3, height: 2, length: 1 },
    scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'missing_materials');
  assert.deepEqual(res.data.missing, [{ item: 'oak_planks', need: 6, have: 2 }]);
  assert.deepEqual(res.data.materials, { oak_planks: 6 });
  assert.equal(w.world.calls.filter((c) => c[0] === 'placeBlock').length, 0);
});

test('build.structure 锚点：corner 用区域最小角，登记地点用其坐标，未登记与越界拒绝', async () => {
  const params = { region: 'pad', shape: 'wall', width: 3, height: 2, length: 1 };

  const corner = createWorld();
  setupPad(corner);
  corner.addItem('oak_planks', 64);
  const runtime1 = corner.transport();
  const resCorner = await runtime1.kernel.submit({
    run_id: 'b8', task: 'build.structure', params: { ...params, anchor: 'corner' }, scope: SCOPE,
  });
  assert.equal(resCorner.status, 'succeeded');
  assert.equal(resCorner.data.origin.x, 0);
  assert.equal(resCorner.data.origin.z, 0);

  const placeScope = { regions: [REGION], places: [{ id: 'station', x: 1, y: 64, z: 2, range: 2 }] };
  const atPlace = createWorld();
  setupPad(atPlace);
  atPlace.addItem('oak_planks', 64);
  const runtime2 = atPlace.transport();
  const resPlace = await runtime2.kernel.submit({
    run_id: 'b9', task: 'build.structure', params: { ...params, anchor: 'station' }, scope: placeScope,
  });
  assert.equal(resPlace.status, 'succeeded');
  assert.equal(resPlace.data.origin.x, 1);
  assert.equal(resPlace.data.origin.z, 2);

  const unknown = await runtime2.kernel.submit({
    run_id: 'b10', task: 'build.structure', params: { ...params, anchor: 'ghost' }, scope: placeScope,
  });
  assert.equal(unknown.status, 'blocked');
  assert.equal(unknown.reason, 'place_not_authorized');

  const outsideScope = await runtime2.kernel.submit({
    run_id: 'b11', task: 'build.structure',
    params: { ...params, anchor: 'edge' },
    scope: { regions: [REGION], places: [{ id: 'edge', x: 5, y: 64, z: 0, range: 2 }] },
  });
  assert.equal(outsideScope.status, 'blocked');
  assert.equal(outsideScope.reason, 'out_of_scope');
});

test('build.structure 区域过小、未登记区域与逐块坐标都拒绝', async () => {
  const w = createWorld();
  setupPad(w);
  w.addItem('oak_planks', 64);
  const runtime = w.transport();

  const tooWide = await runtime.kernel.submit({
    run_id: 'b12', task: 'build.structure',
    params: { region: 'pad', shape: 'wall', width: 8, height: 2, length: 1 },
    scope: SCOPE,
  });
  assert.equal(tooWide.status, 'blocked');
  assert.equal(tooWide.reason, 'region_too_small');
  assert.equal(tooWide.data.region_width, 7);

  const tooTall = await runtime.kernel.submit({
    run_id: 'b13', task: 'build.structure',
    params: { region: 'pad', shape: 'wall', width: 3, height: 8, length: 1 },
    scope: SCOPE,
  });
  assert.equal(tooTall.status, 'blocked');
  assert.equal(tooTall.reason, 'region_too_small');
  assert.equal(tooTall.data.origin_y, 64);

  const ghost = await runtime.kernel.submit({
    run_id: 'b14', task: 'build.structure',
    params: { region: 'ghost', shape: 'wall', width: 3, height: 2, length: 1 },
    scope: SCOPE,
  });
  assert.equal(ghost.status, 'blocked');
  assert.equal(ghost.reason, 'region_not_authorized');

  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 'b15', task: 'build.structure',
      params: { region: 'pad', shape: 'wall', width: 3, height: 2, length: 1, targets: [[2, 64, 3]] },
      scope: SCOPE,
    }),
    (err) => err.code === 'raw_coordinates_rejected',
  );
});

test('build.structure 取消：停在接近移动上，取消后不再放置方块', async () => {
  const w = createWorld();
  setupPad(w);
  w.addItem('oak_planks', 64);
  const runtime = w.transport();
  w.bot.entity.position = { x: 0, y: 64, z: 0 };
  w.world.gateMove = true;

  const running = runtime.kernel.submit({
    run_id: 'b16', task: 'build.structure',
    params: { region: 'pad', shape: 'wall', width: 3, height: 2, length: 1 },
    scope: SCOPE,
  });
  for (let i = 0; i < 200 && !w.world.releaseMove; i += 1) await wait(5);
  assert.ok(w.world.releaseMove, '应停在第一次接近移动');
  const cancelled = await runtime.kernel.cancel('b16', '玩家取消');
  assert.equal(cancelled.cancelled, true);
  w.session.stop();
  const res = await running;
  assert.equal(res.status, 'cancelled');
  await wait(30);
  assert.equal(w.world.calls.filter((c) => c[0] === 'placeBlock').length, 0);
  assert.equal(w.bot.blockAt({ x: 2, y: 64, z: 3 }).name, 'air');
});
