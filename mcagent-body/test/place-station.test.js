'use strict';

// 高层任务 place.station 的定向测试：注册与目录可见性、参数校验、未授权区域、
// 缺方块返回缺料清单与 material_request、区域内选位放置并回读核对、无合适位置时停下。

const test = require('node:test');
const assert = require('node:assert');
const { createTaskRuntime } = require('../src/tasks/runtime');

const CAPS = ['move', 'inspect', 'place', 'equip', 'inventory'];
const REGION = { id: 'pad', min: { x: -2, y: 63, z: -2 }, max: { x: 2, y: 66, z: 2 } };
const SCOPE = { regions: [REGION] };

function createWorld() {
  const blocks = new Map();
  const calls = [];
  const stacks = new Map();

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
      .map((it) => ({ slot: it.slot, name: it.name, count: it.count, metadata: null }));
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
    entity: { position: { x: 0, y: 64, z: 0 } },
    heldItem: null,
    inventory: {
      items: () => [...stacks.values()].filter((it) => it.count > 0).map((it) => ({ ...it })),
    },
    blockAt(pos) {
      const found = blocks.get(`${pos.x},${pos.y},${pos.z}`);
      if (found) return found;
      return { name: 'air', position: { x: pos.x, y: pos.y, z: pos.z }, boundingBox: 'empty' };
    },
    async placeBlock(support, face) {
      const pos = {
        x: support.position.x + face.x,
        y: support.position.y + face.y,
        z: support.position.z + face.z,
      };
      calls.push(['place', pos.x, pos.y, pos.z, bot.heldItem && bot.heldItem.name]);
      if (!bot.heldItem) throw new Error('no held item');
      set(pos.x, pos.y, pos.z, bot.heldItem.name);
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
      return { stopped: true };
    },
  };

  function ground() {
    for (let x = -2; x <= 2; x += 1) {
      for (let z = -2; z <= 2; z += 1) set(x, 63, z, 'stone');
    }
  }

  function transport() {
    return createTaskRuntime({ session, capabilities: new Set(CAPS), settleMs: 5 });
  }

  return { bot, session, stacks, calls, set, addItem, ground, transport };
}

test('place.station 注册后在能力满足时进入目录，参数为 region 与 station', () => {
  const w = createWorld();
  const runtime = w.transport();
  const entry = runtime.kernel.catalog().find((t) => t.name === 'place.station');
  assert.ok(entry);
  assert.deepEqual(Object.keys(entry.params), ['region', 'station']);
  const def = runtime.registry.get('place.station');
  assert.equal(def.version, 1);
  assert.equal(def.priority, 500);
  assert.equal(def.preempt, 'restart-step');
  assert.deepEqual([...def.requires].sort(), ['equip', 'inspect', 'inventory', 'move', 'place']);

  const noPlace = createTaskRuntime({
    session: w.session,
    capabilities: new Set(['move', 'inspect', 'equip', 'inventory']),
    settleMs: 5,
  });
  assert.ok(runtime.kernel.catalog().some((t) => t.name === 'place.station'));
  assert.ok(!noPlace.kernel.catalog().some((t) => t.name === 'place.station'));
});

test('place.station 校验 station 枚举并拒绝未登记区域', async () => {
  const w = createWorld();
  w.ground();
  const runtime = w.transport();

  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 'bad1', task: 'place.station', params: { region: 'pad', station: 'chest' }, scope: SCOPE,
    }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 'bad2', task: 'place.station', params: { station: 'crafting_table' }, scope: SCOPE,
    }),
    (err) => err.code === 'invalid_params',
  );

  const denied = await runtime.kernel.submit({
    run_id: 'deny', task: 'place.station', params: { region: 'ghost', station: 'crafting_table' }, scope: SCOPE,
  });
  assert.equal(denied.status, 'blocked');
  assert.equal(denied.reason, 'region_not_authorized');
  assert.deepEqual(denied.data, { region: 'ghost' });
});

test('place.station 缺方块时返回缺料清单与 material_request，不动手放置', async () => {
  const w = createWorld();
  w.ground();
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'miss', task: 'place.station', params: { region: 'pad', station: 'crafting_table' }, scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'missing_materials');
  assert.deepEqual(res.data.missing, [{ item: 'crafting_table', need: 1, have: 0 }]);
  assert.equal(res.data.material_request.kind, 'material_request');
  assert.equal(res.data.material_request.task, 'place.station');
  assert.equal(res.data.material_request.region, 'pad');
  assert.equal(res.data.material_request.items[0].item, 'crafting_table');
  assert.equal(res.data.material_request.items[0].shortfall, 1);
  assert.equal(w.calls.filter((c) => c[0] === 'place').length, 0);
});

test('place.station 在区域内选空位、装备并放下工作台，回读核对成功', async () => {
  const w = createWorld();
  w.ground();
  w.addItem('crafting_table', 1);
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'ok', task: 'place.station', params: { region: 'pad', station: 'crafting_table' }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.region, 'pad');
  assert.equal(res.data.station, 'crafting_table');
  assert.equal(res.data.verified, true);
  assert.equal(res.data.placed.y, 64, '应放在地面之上的空位');
  assert.notDeepEqual(res.data.placed, { x: 0, y: 64, z: 0 }, '不能放在角色脚下');
  const placedBlock = w.bot.blockAt(res.data.placed);
  assert.equal(placedBlock.name, 'crafting_table');
  assert.equal(w.bot.blockAt({ x: res.data.placed.x, y: res.data.placed.y - 1, z: res.data.placed.z }).name, 'stone');
  assert.ok(w.calls.some((c) => c[0] === 'equip' && c[1] === 'crafting_table'));
  assert.ok(w.calls.some((c) => c[0] === 'place'));
});

test('place.station 支持放置熔炉；没有合适位置时停下说明原因', async () => {
  const w = createWorld();
  w.ground();
  w.addItem('furnace', 1);
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'furnace', task: 'place.station', params: { region: 'pad', station: 'furnace' }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.station, 'furnace');
  assert.equal(w.bot.blockAt(res.data.placed).name, 'furnace');

  const empty = createWorld();
  empty.addItem('crafting_table', 1);
  const emptyRuntime = empty.transport();
  const blocked = await emptyRuntime.kernel.submit({
    run_id: 'nospot', task: 'place.station', params: { region: 'pad', station: 'crafting_table' }, scope: SCOPE,
  });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.reason, 'no_suitable_position');
  assert.deepEqual(blocked.data, { region: 'pad', station: 'crafting_table' });
  assert.equal(empty.calls.filter((c) => c[0] === 'place').length, 0);
});

test('findStationSpot 不选高处树叶顶上的位置', () => {
  const { findStationSpot } = require('../src/tasks/builtins/station');
  const blocks = new Map();
  const set = (x, y, z, name) => blocks.set(`${x},${y},${z}`, { name, boundingBox: name === 'air' ? 'empty' : 'block' });
  for (let x = 0; x <= 1; x += 1) {
    for (let z = 0; z <= 1; z += 1) {
      set(x, 63, z, 'stone');
      set(x, 64, z, 'stone');
      set(x, 65, z, 'oak_leaves');
      set(x, 66, z, 'air');
    }
  }
  set(0, 64, 0, 'air');
  const view = { blockAt: (p) => blocks.get(`${p.x},${p.y},${p.z}`) || { name: 'air', boundingBox: 'empty' } };
  const bounds = { min: { x: 0, y: 64, z: 0 }, max: { x: 1, y: 66, z: 1 } };
  assert.equal(findStationSpot(view, bounds, { x: 0.5, y: 64, z: 0.5 }), null);
  set(1, 64, 0, 'air');
  const spot = findStationSpot(view, bounds, { x: 0.5, y: 64, z: 0.5 });
  assert.deepEqual(spot, { x: 1, y: 64, z: 0 });
});
