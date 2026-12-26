'use strict';

// 高层任务 smelt.item 的定向测试：注册与目录可见性、参数校验、越权与找不到熔炉、
// 正常烧炼回读核对、上游报成功但产物未增加、缺料/缺燃料、超时与取消不误报成功。

const test = require('node:test');
const assert = require('node:assert');
const { createTaskRuntime } = require('../src/tasks/runtime');
const { TaskError } = require('../src/tasks/errors');
const { SMELT_OUTPUT } = require('../src/primitives/smelt');
const { validateSmelt } = require('../src/tasks/builtins/smelt');

const CAPS = ['move', 'scan', 'smelt'];
const REGION = { id: 'workshop', min: { x: -4, y: 63, z: -4 }, max: { x: 4, y: 67, z: 4 } };
const SCOPE = { regions: [REGION] };

function keyOf(x, y, z) {
  return `${x},${y},${z}`;
}

function createWorld(options = {}) {
  const blocks = new Map();
  const calls = [];
  const stacks = new Map();
  const nameToType = new Map();
  const typeToName = new Map();
  let nextType = 1;

  const world = {
    blocks,
    calls,
    furnaceOpened: 0,
    furnaceClosed: 0,
    dropOutput: options.dropOutput === true,
    openFurnaceError: null,
  };

  function typeFor(name) {
    if (!nameToType.has(name)) {
      const t = nextType;
      nextType += 1;
      nameToType.set(name, t);
      typeToName.set(t, name);
    }
    return nameToType.get(name);
  }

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
    stacks.set(s, { slot: s, name, count, metadata: null, type: typeFor(name) });
  }

  function addToInventory(name, count) {
    for (const it of stacks.values()) {
      if (it.name === name && it.count > 0) {
        it.count += count;
        return;
      }
    }
    addItem(name, count);
  }

  function removeItems(name, count) {
    let left = count;
    for (const it of stacks.values()) {
      if (it.name !== name || it.count <= 0 || left <= 0) continue;
      const used = Math.min(it.count, left);
      it.count -= used;
      left -= used;
      if (it.count <= 0) stacks.delete(it.slot);
    }
  }

  function inventoryView() {
    const items = [...stacks.values()]
      .filter((it) => it.count > 0)
      .sort((a, b) => a.slot - b.slot)
      .map((it) => ({ slot: it.slot, name: it.name, count: it.count, metadata: it.metadata ?? null, type: it.type }));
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

  function makeFurnace() {
    let input = null;
    let pendingOutput = 0;
    let pendingOutputName = null;
    return {
      slots: [],
      async putInput(type, metadata, n) {
        const name = typeToName.get(type);
        removeItems(name, n);
        calls.push(['putInput', name, n]);
        input = { name, count: n };
      },
      async putFuel(type, metadata, n) {
        const name = typeToName.get(type);
        removeItems(name, n);
        calls.push(['putFuel', name, n]);
        if (input && !world.neverOutput) {
          pendingOutputName = SMELT_OUTPUT[input.name] || input.name;
          pendingOutput = input.count;
          input = null;
        }
      },
      outputItem() {
        return pendingOutput > 0 ? { slot: 2, name: pendingOutputName, count: pendingOutput } : null;
      },
      async takeOutput() {
        const n = pendingOutput;
        const name = pendingOutputName;
        pendingOutput = 0;
        pendingOutputName = null;
        calls.push(['takeOutput', name, n]);
        if (!world.dropOutput) addToInventory(name, n);
      },
      async close() {
        world.furnaceClosed += 1;
      },
    };
  }

  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    heldItem: null,
    inventory: {
      items: () => [...stacks.values()].filter((it) => it.count > 0).map((it) => ({ ...it })),
    },
    blockAt(pos) {
      return blocks.get(keyOf(pos.x, pos.y, pos.z)) || null;
    },
    findBlocks({ point, matching, maxDistance, count }) {
      const found = [];
      for (const b of blocks.values()) {
        if (!b || b.name === 'air') continue;
        if (typeof matching === 'function' && !matching(b)) continue;
        const d = Math.hypot(
          b.position.x + 0.5 - point.x,
          b.position.y + 0.5 - point.y,
          b.position.z + 0.5 - point.z,
        );
        if (d <= maxDistance + 1e-6) found.push({ b, d });
      }
      found.sort((a, b) => a.d - b.d);
      return found.slice(0, count).map(({ b }) => ({ x: b.position.x, y: b.position.y, z: b.position.z }));
    },
    async openFurnace(block) {
      calls.push(['openFurnace', block.position.x, block.position.y, block.position.z]);
      if (world.openFurnaceError) throw world.openFurnaceError;
      world.furnaceOpened += 1;
      return makeFurnace();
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
    stop() {
      calls.push(['stop']);
      return { stopped: true };
    },
  };

  function transport(opts = {}) {
    return createTaskRuntime({
      session,
      capabilities: new Set(opts.capabilities || CAPS),
      settleMs: 5,
    });
  }

  return { world, bot, session, stacks, set, addItem, inventoryView, transport };
}

test('smelt.item 注册后在能力满足时进入目录，缺任一所需能力时隐藏', () => {
  const w = createWorld();
  const full = w.transport();
  const names = full.kernel.catalog().map((t) => t.name);
  assert.ok(names.includes('smelt.item'));
  const def = full.registry.get('smelt.item');
  assert.equal(def.version, 1);
  assert.equal(def.priority, 500);
  assert.equal(def.preempt, 'restart-step');
  assert.deepEqual([...def.requires].sort(), ['move', 'scan', 'smelt']);
  assert.deepEqual(Object.keys(def.params), ['region', 'item', 'count', 'fuel']);

  const noSmelt = w.transport({ capabilities: ['move', 'scan'] });
  assert.ok(!noSmelt.kernel.catalog().some((t) => t.name === 'smelt.item'));
  const noMove = w.transport({ capabilities: ['scan', 'smelt'] });
  assert.ok(!noMove.kernel.catalog().some((t) => t.name === 'smelt.item'));
});

test('smelt.item 参数校验拒绝缺参、非法数量、非法物品名与原始坐标列表', async () => {
  const w = createWorld();
  const runtime = w.transport();

  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p1', task: 'smelt.item', params: { item: 'raw_iron' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p2', task: 'smelt.item', params: { region: 'workshop' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p3', task: 'smelt.item', params: { region: 'workshop', item: 'raw_iron', count: 0 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p4', task: 'smelt.item', params: { region: 'workshop', item: 'raw_iron', count: 65 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p5', task: 'smelt.item', params: { region: 'workshop', item: 'raw_iron', count: 1.5 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 'p6',
      task: 'smelt.item',
      params: { region: 'workshop', item: 'raw_iron', coords: [[1, 64, 0]] },
      scope: SCOPE,
    }),
    (err) => err.code === 'raw_coordinates_rejected',
  );
  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 'p7',
      task: 'smelt.item',
      params: { region: 'workshop', item: 'raw_iron', fuel: 'Coal' },
      scope: SCOPE,
    }),
    (err) => err.code === 'invalid_params',
  );
  assert.throws(() => validateSmelt({ item: 'raw iron' }), (err) => err.code === 'invalid_params');
  assert.doesNotThrow(() => validateSmelt({ item: 'raw_iron', count: 64 }));
  assert.doesNotThrow(() => validateSmelt({ item: 'raw_iron', count: 1, fuel: 'coal' }));
});

test('smelt.item 未授权区域返回 blocked 且不扫描不移动', async () => {
  const w = createWorld();
  w.set(2, 64, 0, 'furnace');
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'u1',
    task: 'smelt.item',
    params: { region: 'ghost', item: 'raw_iron' },
    scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'region_not_authorized');
  assert.deepEqual(res.data, { region: 'ghost' });

  const noScope = await runtime.kernel.submit({
    run_id: 'u2',
    task: 'smelt.item',
    params: { region: 'workshop', item: 'raw_iron' },
  });
  assert.equal(noScope.status, 'blocked');
  assert.equal(noScope.reason, 'region_not_authorized');
  assert.equal(w.world.calls.filter((c) => c[0] === 'move').length, 0);
  assert.equal(w.world.furnaceOpened, 0);
});

test('smelt.item 授权区域内找不到熔炉返回 blocked station_not_found', async () => {
  const w = createWorld();
  w.addItem('raw_iron', 2);
  w.addItem('coal', 1);
  w.set(10, 64, 0, 'furnace'); // 区域外，不应被扫到
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'nf1',
    task: 'smelt.item',
    params: { region: 'workshop', item: 'raw_iron', count: 1 },
    scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'station_not_found');
  assert.equal(w.world.calls.filter((c) => c[0] === 'move').length, 0);
  assert.equal(w.world.furnaceOpened, 0);
});

test('smelt.item 正常路径：找熔炉→靠近→烧炼→回读背包产物增加→succeeded', async () => {
  const w = createWorld();
  w.set(2, 64, 0, 'furnace');
  w.addItem('raw_iron', 4);
  w.addItem('coal', 2);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'ok1',
    task: 'smelt.item',
    params: { region: 'workshop', item: 'raw_iron', count: 2 },
    scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.region, 'workshop');
  assert.equal(res.data.item, 'raw_iron');
  assert.equal(res.data.count, 2);
  assert.equal(res.data.output, 'iron_ingot');
  assert.equal(res.data.smelted, 2);
  assert.deepEqual(res.data.furnace, { x: 2, y: 64, z: 0, block: 'furnace' });
  assert.deepEqual(res.data.before, { input: 4, output: 0 });
  assert.deepEqual(res.data.after, { input: 2, output: 2 });
  assert.equal(res.data.output_increased, 2);
  assert.equal(res.data.verified, true);
  assert.equal(res.progress.step, 'smelted');

  const inv = w.inventoryView().items;
  const count = (name) => inv.filter((it) => it.name === name).reduce((sum, it) => sum + it.count, 0);
  assert.equal(count('raw_iron'), 2);
  assert.equal(count('iron_ingot'), 2);
  assert.equal(count('coal'), 1);
  assert.ok(w.world.calls.some((c) => c[0] === 'move' && c[1].x === 2 && c[1].y === 64 && c[1].z === 0));
  assert.ok(w.world.calls.some((c) => c[0] === 'putInput' && c[1] === 'raw_iron' && c[2] === 2));
  assert.ok(w.world.calls.some((c) => c[0] === 'takeOutput' && c[1] === 'iron_ingot' && c[2] === 2));
  assert.equal(w.world.furnaceOpened, 1);
  assert.equal(w.world.furnaceClosed, 1);
});

test('smelt.item 按 SMELT_OUTPUT 映射核对湿海绵→海绵', async () => {
  const w = createWorld();
  w.set(-2, 64, 1, 'furnace');
  w.addItem('wet_sponge', 3);
  w.addItem('coal', 1);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'ok2',
    task: 'smelt.item',
    params: { region: 'workshop', item: 'wet_sponge', count: 2 },
    scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.output, 'sponge');
  assert.equal(res.data.smelted, 2);
  assert.deepEqual(res.data.before, { input: 3, output: 0 });
  assert.deepEqual(res.data.after, { input: 1, output: 2 });
});

test('smelt.item 上游报成功但背包产物未增加时不得报 succeeded', async () => {
  const w = createWorld({ dropOutput: true });
  w.set(2, 64, 0, 'furnace');
  w.addItem('raw_iron', 3);
  w.addItem('coal', 1);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'vf1',
    task: 'smelt.item',
    params: { region: 'workshop', item: 'raw_iron', count: 2 },
    scope: SCOPE,
  });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'verification_failed');
  assert.equal(res.data.output, 'iron_ingot');
  assert.equal(res.data.smelted, 2);
  assert.deepEqual(res.data.before, { input: 3, output: 0 });
  assert.deepEqual(res.data.after, { input: 1, output: 0 });
  assert.equal(res.data.output_increased, 0);
});

test('smelt.item 缺原料或缺燃料返回 blocked missing_materials 并带备货请求', async () => {
  const noInput = createWorld();
  noInput.set(2, 64, 0, 'furnace');
  noInput.addItem('coal', 1);
  const rt1 = noInput.transport();
  const res1 = await rt1.kernel.submit({
    run_id: 'm1',
    task: 'smelt.item',
    params: { region: 'workshop', item: 'raw_iron', count: 2 },
    scope: SCOPE,
  });
  assert.equal(res1.status, 'blocked');
  assert.equal(res1.reason, 'missing_materials');
  assert.deepEqual(res1.data.missing, [{ item: 'raw_iron', need: 2, have: 0 }]);
  assert.equal(res1.data.material_request.items[0].item, 'raw_iron');
  assert.equal(noInput.world.furnaceOpened, 0);

  const noFuel = createWorld();
  noFuel.set(2, 64, 0, 'furnace');
  noFuel.addItem('raw_iron', 2);
  const rt2 = noFuel.transport();
  const res2 = await rt2.kernel.submit({
    run_id: 'm2',
    task: 'smelt.item',
    params: { region: 'workshop', item: 'raw_iron', count: 2 },
    scope: SCOPE,
  });
  assert.equal(res2.status, 'blocked');
  assert.equal(res2.reason, 'missing_materials');
  assert.equal(res2.data.missing[0].item, 'coal');
  assert.equal(res2.data.material_request.items[0].item, 'coal');
});

test('smelt.item 上游超时/取消如实返回，不误报成功', async () => {
  const timedOut = createWorld();
  timedOut.set(2, 64, 0, 'furnace');
  timedOut.addItem('raw_iron', 2);
  timedOut.addItem('coal', 1);
  timedOut.world.openFurnaceError = new TaskError('timeout', '烧炼超时');
  const rt1 = timedOut.transport();
  const res1 = await rt1.kernel.submit({
    run_id: 'to1',
    task: 'smelt.item',
    params: { region: 'workshop', item: 'raw_iron', count: 2 },
    scope: SCOPE,
  });
  assert.equal(res1.status, 'blocked');
  assert.equal(res1.reason, 'timeout');

  const cancelled = createWorld();
  cancelled.set(2, 64, 0, 'furnace');
  cancelled.addItem('raw_iron', 2);
  cancelled.addItem('coal', 1);
  cancelled.world.openFurnaceError = new TaskError('cancelled', '烧炼已取消');
  const rt2 = cancelled.transport();
  const res2 = await rt2.kernel.submit({
    run_id: 'cc1',
    task: 'smelt.item',
    params: { region: 'workshop', item: 'raw_iron', count: 2 },
    scope: SCOPE,
  });
  assert.equal(res2.status, 'cancelled');
  assert.equal(cancelled.inventoryView().items.filter((it) => it.name === 'iron_ingot').length, 0);
});
