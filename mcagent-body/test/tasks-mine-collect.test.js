'use strict';

// 高层任务 mine.collect 的定向测试：注册与目录可见性、语义参数校验、越权拒绝、
// 找不到目标、正常挖掘+拾取+回读核对、动作成功但世界未变化/未入包不得谎报、取消路径。
// 用替身会话走真实 createTaskRuntime / kernel 路径，不连服务器。

const test = require('node:test');
const assert = require('node:assert');
const { createTaskRuntime } = require('../src/tasks/runtime');
const { validateMine, dropItemFor } = require('../src/tasks/builtins/mine');

const CAPS = ['move', 'scan', 'dig', 'select_tool', 'collect', 'inspect'];
const REGION = { id: 'quarry', min: { x: -4, y: 62, z: -4 }, max: { x: 4, y: 67, z: 4 } };
const SCOPE = { regions: [REGION] };
const DROPS = { stone: 'cobblestone', iron_ore: 'raw_iron', grass_block: 'dirt' };
const ITEM_TYPES = { wooden_pickaxe: 100 };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function keyOf(x, y, z) {
  return `${x},${y},${z}`;
}

function createWorld() {
  const blocks = new Map();
  const calls = [];
  const stacks = new Map();
  const botEntities = {};
  let dropId = 1;

  const world = {
    blocks,
    calls,
    botEntities,
    noChangeOnDig: false,
    noDrop: false,
    moveGate: null,
    releaseMove: null,
  };

  function set(x, y, z, name, extra) {
    blocks.set(keyOf(x, y, z), {
      name,
      position: { x, y, z },
      boundingBox: name === 'air' ? 'empty' : 'block',
      ...(extra || {}),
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

  function pickup(opts) {
    for (const e of Object.values(botEntities)) {
      if (!e || e.name !== 'item') continue;
      if (Math.hypot(e.position.x + 0.5 - opts.x, e.position.y + 0.5 - opts.y, e.position.z + 0.5 - opts.z) <= 2.5) {
        addItem(e.itemName || 'cobblestone', e.itemCount || 1);
        delete botEntities[e.id];
      }
    }
  }

  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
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
    async dig(block) {
      const { x, y, z } = block.position;
      calls.push(['dig', x, y, z, block.name]);
      if (world.noChangeOnDig) return;
      set(x, y, z, 'air');
      if (world.noDrop) return;
      const id = dropId;
      dropId += 1;
      botEntities[id] = {
        id,
        name: 'item',
        itemName: DROPS[block.name] || block.name,
        itemCount: 1,
        position: { x, y, z },
      };
    },
    stopDigging() {},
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
      if (typeof world.moveGate === 'function' && world.moveGate(opts)) {
        await new Promise((resolve) => { world.releaseMove = resolve; });
        world.releaseMove = null;
        return { result: 'stopped', request_id: opts.request_id || null };
      }
      bot.entity.position = { x: opts.x, y: opts.y, z: opts.z };
      pickup(opts);
      return { result: 'arrived', request_id: opts.request_id || null };
    },
    async equip(item, destination = 'hand') {
      calls.push(['equip', item, destination]);
      const found = [...stacks.values()].find((it) => it.name === item && it.count > 0);
      if (!found) throw Object.assign(new Error('item_not_found'), { code: 'item_not_found' });
      bot.heldItem = { name: item, count: 1, ...(ITEM_TYPES[item] ? { type: ITEM_TYPES[item] } : {}) };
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

  function transport(caps = CAPS) {
    return createTaskRuntime({ session, capabilities: new Set(caps), settleMs: 5 });
  }

  return { world, bot, session, stacks, set, addItem, inventoryView, transport };
}

test('mine.collect 注册参数与目录可见性：能力齐备才出现在任务目录', () => {
  const w = createWorld();
  const runtime = w.transport();
  const catalog = runtime.kernel.catalog();
  const entry = catalog.find((t) => t.name === 'mine.collect');
  assert.ok(entry, '能力满足时目录应包含 mine.collect');
  assert.deepEqual(Object.keys(entry.params), ['region', 'block', 'count']);
  assert.equal(entry.version, 1);
  assert.equal(entry.priority, 500);
  const def = runtime.registry.get('mine.collect');
  assert.equal(def.preempt, 'restart-step');
  assert.deepEqual([...def.requires].sort(), ['collect', 'dig', 'inspect', 'move', 'scan', 'select_tool']);

  for (const missing of ['collect', 'inspect', 'scan', 'dig', 'move', 'select_tool']) {
    const partial = w.transport(CAPS.filter((c) => c !== missing));
    assert.ok(
      !partial.kernel.catalog().some((t) => t.name === 'mine.collect'),
      `缺少能力 ${missing} 时不应出现在目录`,
    );
  }
});

test('mine.collect 只接受语义参数：缺 region/block、非法 count/block、原始坐标列表被拒绝', async () => {
  const w = createWorld();
  const runtime = w.transport();

  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p1', task: 'mine.collect', params: { block: 'stone' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p2', task: 'mine.collect', params: { region: 'quarry' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p3', task: 'mine.collect', params: { region: 'quarry', block: 'stone', count: 0 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p4', task: 'mine.collect', params: { region: 'quarry', block: 'stone', count: 65 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p5', task: 'mine.collect', params: { region: 'quarry', block: 'stone', count: 1.5 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p6', task: 'mine.collect', params: { region: 'quarry', block: 'Iron_Ore' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p7', task: 'mine.collect', params: { region: 'quarry', block: 'minecraft:iron_ore' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 'p8', task: 'mine.collect', params: { region: 'quarry', block: 'stone', cells: [[1, 64, 0]] }, scope: SCOPE,
    }),
    (err) => err.code === 'raw_coordinates_rejected',
  );
  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 'p9', task: 'mine.collect', params: { region: 'quarry', block: [[1, 64, 0]] }, scope: SCOPE,
    }),
    (err) => err.code === 'raw_coordinates_rejected',
  );

  assert.throws(() => validateMine({ block: 'bad name' }), (err) => err.code === 'invalid_params');
  assert.throws(() => validateMine({ block: 'stone', count: 65 }), (err) => err.code === 'invalid_params');
  assert.doesNotThrow(() => validateMine({ block: 'iron_ore', count: 64 }));
});

test('dropItemFor 处理常见方块名与掉落物名不一致', () => {
  assert.equal(dropItemFor('stone'), 'cobblestone');
  assert.equal(dropItemFor('iron_ore'), 'raw_iron');
  assert.equal(dropItemFor('grass_block'), 'dirt');
  assert.equal(dropItemFor('oak_log'), 'oak_log');
  assert.equal(dropItemFor('minecraft:deepslate_coal_ore'), 'coal');
});

test('mine.collect 未授权区域返回 blocked 且不扫描不挖掘', async () => {
  const w = createWorld();
  w.set(1, 64, 0, 'stone');
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'u1', task: 'mine.collect', params: { region: 'ghost', block: 'stone' }, scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'region_not_authorized');
  assert.equal(res.data.region, 'ghost');

  const noScope = await runtime.kernel.submit({
    run_id: 'u2', task: 'mine.collect', params: { region: 'quarry', block: 'stone' },
  });
  assert.equal(noScope.status, 'blocked');
  assert.equal(noScope.reason, 'region_not_authorized');
  assert.equal(w.world.calls.filter((c) => c[0] === 'dig').length, 0);
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'stone');
});

test('mine.collect 区域内找不到目标方块时返回 blocked target_not_found', async () => {
  const w = createWorld();
  w.set(10, 64, 0, 'stone'); // 区域外
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'n1', task: 'mine.collect', params: { region: 'quarry', block: 'stone' }, scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'target_not_found');
  assert.equal(res.data.found, 0);
  assert.equal(res.data.attempted, 0);
  assert.equal(res.data.mined, 0);
  assert.equal(res.data.picked, 0);
  assert.equal(w.world.calls.filter((c) => c[0] === 'dig').length, 0);
});

test('mine.collect 正常路径：扫描→靠近→选工具→挖→拾取→回读方块与背包增量后 succeeded', async () => {
  const w = createWorld();
  w.set(1, 64, 0, 'stone');
  w.set(2, 64, 0, 'stone');
  w.set(10, 64, 0, 'stone'); // 区域外不碰
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'm1',
    task: 'mine.collect',
    params: { region: 'quarry', block: 'stone', count: 2 },
    scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.region, 'quarry');
  assert.equal(res.data.block, 'stone');
  assert.equal(res.data.drop_item, 'cobblestone');
  assert.equal(res.data.target, 2);
  assert.equal(res.data.found, 2);
  assert.equal(res.data.attempted, 2);
  assert.equal(res.data.mined, 2);
  assert.equal(res.data.picked, 2);
  assert.equal(res.data.verified, true);
  assert.equal(res.data.sites.length, 2);
  for (const site of res.data.sites) {
    assert.equal(site.block, 'stone');
    assert.equal(site.drop_item, 'cobblestone');
    assert.equal(site.mined, true);
    assert.equal(site.verified, true);
    assert.equal(site.after_block, 'air');
  }
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'air');
  assert.equal(w.world.blocks.get(keyOf(2, 64, 0)).name, 'air');
  assert.equal(w.world.blocks.get(keyOf(10, 64, 0)).name, 'stone', '区域外方块不得触碰');
  const cobble = w.inventoryView().items
    .filter((it) => it.name === 'cobblestone')
    .reduce((sum, it) => sum + it.count, 0);
  assert.equal(cobble, 2);
  assert.equal(w.world.calls.filter((c) => c[0] === 'dig').length, 2);
  assert.equal(
    w.world.calls.filter((c) => c[0] === 'move' && c[1].range === 2).length,
    0,
    '目标已在触及范围内时不应再走位',
  );
  assert.ok(w.world.calls.some((c) => c[0] === 'move' && String(c[1].request_id || '').startsWith('collect:')));
  assert.ok(!w.world.calls.some((c) => c[0] === 'move' && c[1].x === 10));
  assert.equal(res.progress.step, 'mined');
});

test('mine.collect 批量作业：触及范围内有多块目标时只走位到第一块一次，其余连续挖完', async () => {
  const w = createWorld();
  w.bot.entity.position = { x: -4, y: 64, z: -4 };
  w.set(0, 64, 0, 'stone');
  w.set(1, 64, 0, 'stone');
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'm-batch',
    task: 'mine.collect',
    params: { region: 'quarry', block: 'stone', count: 2 },
    scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.mined, 2);
  assert.equal(res.data.picked, 2);
  assert.equal(res.data.sites.length, 2);
  assert.equal(w.world.blocks.get(keyOf(0, 64, 0)).name, 'air');
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'air');
  const approachMoves = w.world.calls.filter((c) => c[0] === 'move' && c[1].range === 2);
  assert.equal(approachMoves.length, 1, '只需走位到第一个目标一次');
  assert.equal(approachMoves[0][1].x, 0);
  assert.equal(approachMoves[0][1].z, 0);
  assert.equal(w.world.calls.filter((c) => c[0] === 'dig').length, 2);
});

test('mine.collect 挖铁矿按 raw_iron 统计背包增量', async () => {
  const w = createWorld();
  w.set(1, 64, 0, 'iron_ore');
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'm2', task: 'mine.collect', params: { region: 'quarry', block: 'iron_ore' }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.drop_item, 'raw_iron');
  assert.equal(res.data.mined, 1);
  assert.equal(res.data.picked, 1);
  const rawIron = w.inventoryView().items
    .filter((it) => it.name === 'raw_iron')
    .reduce((sum, it) => sum + it.count, 0);
  assert.equal(rawIron, 1);
});

test('mine.collect 挖掘回执成功但方块未变化时不得谎报完成', async () => {
  const w = createWorld();
  w.set(1, 64, 0, 'stone');
  w.world.noChangeOnDig = true;
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'v1', task: 'mine.collect', params: { region: 'quarry', block: 'stone' }, scope: SCOPE,
  });
  assert.notEqual(res.status, 'succeeded');
  assert.equal(res.reason, 'verification_failed');
  assert.equal(res.data.mined, 0);
  assert.equal(res.data.picked, 0);
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'stone');
});

test('mine.collect 方块被挖掉但没捡到物品时如实标注 mined 与 picked，不谎报成功', async () => {
  const w = createWorld();
  w.set(1, 64, 0, 'stone');
  w.world.noDrop = true;
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'v2', task: 'mine.collect', params: { region: 'quarry', block: 'stone' }, scope: SCOPE,
  });
  assert.notEqual(res.status, 'succeeded');
  assert.equal(res.reason, 'verification_failed');
  assert.equal(res.data.mined, 1);
  assert.equal(res.data.picked, 0);
  assert.equal(res.data.verified, false);
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'air');
  assert.equal(w.inventoryView().items.length, 0);
});

test('mine.collect 需要工具的方块没有镐子时 blocked no_tool 并带 required；有镐子可正常完成', async () => {
  const w = createWorld();
  const harvestTools = { 100: true };
  w.set(1, 64, 0, 'stone', { harvestTools, canHarvest: (type) => Boolean(harvestTools[type]) });
  const runtime = w.transport();

  const blocked = await runtime.kernel.submit({
    run_id: 'nt1', task: 'mine.collect', params: { region: 'quarry', block: 'stone' }, scope: SCOPE,
  });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.reason, 'no_tool');
  assert.equal(blocked.data.required, 'pickaxe');
  assert.deepEqual(blocked.data.target_pos, { x: 1, y: 64, z: 0 });
  assert.equal(w.world.calls.filter((c) => c[0] === 'dig').length, 0);
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'stone');

  w.addItem('wooden_pickaxe', 1);
  const ok = await runtime.kernel.submit({
    run_id: 'nt2', task: 'mine.collect', params: { region: 'quarry', block: 'stone' }, scope: SCOPE,
  });
  assert.equal(ok.status, 'succeeded');
  assert.equal(ok.data.mined, 1);
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'air');
});

test('mine.collect 取消：在途靠近移动被中止，返回 cancelled 且不继续挖掘', async () => {
  const w = createWorld();
  w.set(4, 64, 4, 'stone'); // 初始站位够不到，必须先走位
  const runtime = w.transport();
  w.world.moveGate = (opts) => opts.range === 2 && !String(opts.request_id || '').startsWith('collect:');

  const running = runtime.kernel.submit({
    run_id: 'c1', task: 'mine.collect', params: { region: 'quarry', block: 'stone' }, scope: SCOPE,
  });
  for (let i = 0; i < 100 && !w.world.releaseMove; i += 1) await wait(5);
  assert.ok(w.world.releaseMove, '应停在靠近移动');
  const cancelled = await runtime.kernel.cancel('c1', '玩家取消');
  assert.equal(cancelled.cancelled, true);
  const res = await running;
  assert.equal(res.status, 'cancelled');
  await wait(30);
  assert.equal(w.world.calls.filter((c) => c[0] === 'dig').length, 0);
  assert.equal(w.world.blocks.get(keyOf(4, 64, 4)).name, 'stone');
});
