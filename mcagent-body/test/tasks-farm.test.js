'use strict';

// 内置任务 farm.harvest 与农业原子能力（crop_state / till / plant）的定向测试：
// 注册与目录可见性、语义参数校验、越权拒绝、无成熟作物、正常收割+补种+回读核对、
// 无种子如实标注、动作成功但世界未变化/产物未入包不得谎报、取消路径。
// 用替身会话走真实 createTaskRuntime / kernel 与能力执行器路径，不连服务器。

const test = require('node:test');
const assert = require('node:assert');
const { createTaskRuntime } = require('../src/tasks/runtime');
const { createCapabilityExecutor, NEW_CAPABILITIES, DEFAULT_ENABLED_CAPABILITIES } = require('../src/capabilities');
const { validateFarm } = require('../src/tasks/builtins/farm');

const CAPS = ['move', 'crop_state', 'dig', 'collect', 'plant'];
const REGION = { id: 'field', min: { x: -4, y: 63, z: -4 }, max: { x: 4, y: 67, z: 4 } };
const SCOPE = { regions: [REGION] };
const CROP_PRODUCT = { wheat: 'wheat', carrots: 'carrot', potatoes: 'potato', beetroots: 'beetroot', nether_wart: 'nether_wart' };
const SEED_TO_BLOCK = {
  wheat_seeds: 'wheat', carrot: 'carrots', potato: 'potatoes', beetroot_seeds: 'beetroots', nether_wart: 'nether_wart',
};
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
    noChangeOnTill: false,
    noChangeOnPlace: false,
    moveGate: null,
    releaseMove: null,
  };

  function set(x, y, z, name, opts = {}) {
    const block = {
      name,
      position: { x, y, z },
      boundingBox: name === 'air' ? 'empty' : 'block',
    };
    if (opts.age !== undefined) {
      block.metadata = opts.age;
      block.getProperties = () => ({ age: String(block.metadata) });
    }
    blocks.set(keyOf(x, y, z), block);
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

  function countItem(name) {
    return [...stacks.values()].filter((it) => it.name === name && it.count > 0)
      .reduce((sum, it) => sum + it.count, 0);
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
        addItem(e.itemName || 'wheat', e.itemCount || 1);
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
    async activateBlock(block) {
      const { x, y, z } = block.position;
      const held = bot.heldItem && bot.heldItem.name ? bot.heldItem.name : '';
      calls.push(['activateBlock', x, y, z, held]);
      if (world.noChangeOnTill) return;
      if ((block.name === 'dirt' || block.name === 'grass_block' || block.name === 'dirt_path') && /_hoe$/.test(held)) {
        set(x, y, z, 'farmland');
      }
    },
    async placeBlock(referenceBlock, faceVector) {
      const dest = {
        x: referenceBlock.position.x + faceVector.x,
        y: referenceBlock.position.y + faceVector.y,
        z: referenceBlock.position.z + faceVector.z,
      };
      const held = bot.heldItem && bot.heldItem.name ? bot.heldItem.name : '';
      calls.push(['placeBlock', dest.x, dest.y, dest.z, held]);
      if (world.noChangeOnPlace) return;
      const cropBlock = SEED_TO_BLOCK[held];
      if (!cropBlock) return;
      const refName = referenceBlock.name;
      if ((cropBlock === 'nether_wart' && refName === 'soul_sand') || (cropBlock !== 'nether_wart' && refName === 'farmland')) {
        removeItems(held, 1);
        set(dest.x, dest.y, dest.z, cropBlock, { age: 0 });
      }
    },
    async dig(block) {
      const { x, y, z } = block.position;
      calls.push(['dig', x, y, z, block.name]);
      if (world.noChangeOnDig) return;
      const name = block.name;
      set(x, y, z, 'air');
      if (world.noDrop) return;
      const id = dropId;
      dropId += 1;
      botEntities[id] = {
        id,
        name: 'item',
        itemName: CROP_PRODUCT[name] || name,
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

  function transport(caps = CAPS) {
    return createTaskRuntime({ session, capabilities: new Set(caps), settleMs: 5 });
  }

  return { world, bot, session, stacks, set, addItem, removeItems, countItem, inventoryView, transport };
}

function plantSetup(w, x, z, crop, age) {
  const y = 64;
  w.set(x, y - 1, z, 'farmland');
  w.set(x, y, z, crop, { age });
  return { x, y, z };
}

test('farm.harvest 注册参数与目录可见性：能力齐备才出现，缺任一能力隐藏', () => {
  const w = createWorld();
  const runtime = w.transport();
  const entry = runtime.kernel.catalog().find((t) => t.name === 'farm.harvest');
  assert.ok(entry, '能力满足时目录应包含 farm.harvest');
  assert.deepEqual(Object.keys(entry.params), ['region', 'crop', 'count', 'replant']);
  assert.equal(entry.version, 1);
  assert.equal(entry.priority, 500);
  const def = runtime.registry.get('farm.harvest');
  assert.equal(def.preempt, 'restart-step');
  assert.deepEqual([...def.requires].sort(), ['collect', 'crop_state', 'dig', 'move', 'plant']);

  for (const missing of CAPS) {
    const partial = w.transport(CAPS.filter((c) => c !== missing));
    assert.ok(
      !partial.kernel.catalog().some((t) => t.name === 'farm.harvest'),
      `缺少能力 ${missing} 时不应出现在目录`,
    );
  }

  for (const cap of ['crop_state', 'till', 'plant']) {
    assert.ok(NEW_CAPABILITIES.includes(cap), `${cap} 应在新增能力清单中`);
    assert.ok(!DEFAULT_ENABLED_CAPABILITIES.includes(cap), `${cap} 默认应关闭`);
  }
});

test('farm.harvest 只接受语义参数：缺 region/crop、非法 crop/count/replant、原始坐标被拒', async () => {
  const w = createWorld();
  const runtime = w.transport();

  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p1', task: 'farm.harvest', params: { crop: 'wheat' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p2', task: 'farm.harvest', params: { region: 'field' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p3', task: 'farm.harvest', params: { region: 'field', crop: 'stone' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p4', task: 'farm.harvest', params: { region: 'field', crop: 'wheat', count: 0 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p5', task: 'farm.harvest', params: { region: 'field', crop: 'wheat', count: 65 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p6', task: 'farm.harvest', params: { region: 'field', crop: 'wheat', count: 1.5 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p7', task: 'farm.harvest', params: { region: 'field', crop: 'wheat', replant: 'yes' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 'p8', task: 'farm.harvest', params: { region: 'field', crop: 'wheat', cells: [[1, 64, 0]] }, scope: SCOPE,
    }),
    (err) => err.code === 'raw_coordinates_rejected',
  );
  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 'p9', task: 'farm.harvest', params: { region: 'field', crop: 'wheat', pos: { x: 1, y: 64, z: 0 } }, scope: SCOPE,
    }),
    (err) => err.code === 'raw_coordinates_rejected',
  );

  assert.throws(() => validateFarm({ crop: 'stone' }), (err) => err.code === 'invalid_params');
  assert.throws(() => validateFarm({ crop: 'wheat', count: 65 }), (err) => err.code === 'invalid_params');
  assert.throws(() => validateFarm({ crop: 'wheat', replant: 'yes' }), (err) => err.code === 'invalid_params');
  assert.doesNotThrow(() => validateFarm({ crop: 'wheat', count: 64, replant: false }));
  assert.doesNotThrow(() => validateFarm({ crop: 'nether_wart' }));
});

test('farm.harvest 未授权区域返回 blocked 且不移动不挖掘', async () => {
  const w = createWorld();
  plantSetup(w, 1, 0, 'wheat', 7);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'u1', task: 'farm.harvest', params: { region: 'ghost', crop: 'wheat' }, scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'region_not_authorized');
  assert.equal(res.data.region, 'ghost');

  const noScope = await runtime.kernel.submit({
    run_id: 'u2', task: 'farm.harvest', params: { region: 'field', crop: 'wheat' },
  });
  assert.equal(noScope.status, 'blocked');
  assert.equal(noScope.reason, 'region_not_authorized');
  assert.equal(w.world.calls.filter((c) => c[0] === 'move' || c[0] === 'dig').length, 0);
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'wheat');
});

test('farm.harvest 无成熟作物时返回 blocked target_not_found', async () => {
  const w = createWorld();
  plantSetup(w, 1, 0, 'wheat', 3);
  w.set(10, 64, 0, 'wheat', { age: 7 }); // 区域外
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'n1', task: 'farm.harvest', params: { region: 'field', crop: 'wheat' }, scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'target_not_found');
  assert.equal(res.data.found, 1);
  assert.equal(res.data.mature_found, 0);
  assert.equal(res.data.harvested, 0);
  assert.equal(w.world.calls.filter((c) => c[0] === 'dig' || c[0] === 'move').length, 0);
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'wheat');

  const empty = createWorld();
  const rt2 = empty.transport();
  const res2 = await rt2.kernel.submit({
    run_id: 'n2', task: 'farm.harvest', params: { region: 'field', crop: 'carrots' }, scope: SCOPE,
  });
  assert.equal(res2.status, 'blocked');
  assert.equal(res2.reason, 'target_not_found');
  assert.equal(res2.data.found, 0);
});

test('farm.harvest 正常路径：找成熟作物→靠近→收获→拾取→回读增量→补种→succeeded', async () => {
  const w = createWorld();
  plantSetup(w, 1, 0, 'wheat', 7);
  plantSetup(w, 2, 0, 'wheat', 2); // 未成熟不碰
  plantSetup(w, 3, 0, 'wheat', 7);
  w.addItem('wheat_seeds', 2);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'ok1',
    task: 'farm.harvest',
    params: { region: 'field', crop: 'wheat', count: 2 },
    scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.region, 'field');
  assert.equal(res.data.crop, 'wheat');
  assert.equal(res.data.product, 'wheat');
  assert.equal(res.data.seed, 'wheat_seeds');
  assert.equal(res.data.target, 2);
  assert.equal(res.data.replant, true);
  assert.equal(res.data.harvested, 2);
  assert.equal(res.data.replanted, 2);
  assert.equal(res.data.not_replanted, 0);
  assert.equal(res.data.inventory_before, 0);
  assert.equal(res.data.inventory_after, 2);
  assert.equal(res.data.product_delta, 2);
  assert.equal(res.data.verified, true);
  assert.equal(res.data.sites.length, 2);
  for (const site of res.data.sites) {
    assert.equal(site.crop, 'wheat');
    assert.equal(site.product, 'wheat');
    assert.equal(site.harvested, true);
    assert.equal(site.verified, true);
    assert.equal(site.replanted, true);
    assert.equal(site.product_delta, 1);
    assert.equal(site.block_after, 'wheat');
    assert.equal(site.replant_reason, null);
  }
  assert.equal(res.progress.step, 'harvested');

  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'wheat');
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).metadata, 0, '补种后应为幼苗 age 0');
  assert.equal(w.world.blocks.get(keyOf(3, 64, 0)).name, 'wheat');
  assert.equal(w.world.blocks.get(keyOf(2, 64, 0)).name, 'wheat');
  assert.equal(w.world.blocks.get(keyOf(2, 64, 0)).metadata, 2, '未成熟作物不得被收获');
  assert.equal(w.countItem('wheat'), 2);
  assert.equal(w.countItem('wheat_seeds'), 0, '补种消耗 2 颗种子');
  assert.equal(w.world.calls.filter((c) => c[0] === 'dig').length, 2);
  assert.equal(w.world.calls.filter((c) => c[0] === 'placeBlock').length, 2);
  assert.ok(w.world.calls.some((c) => c[0] === 'equip' && c[1] === 'wheat_seeds'));
  assert.ok(w.world.calls.some((c) => c[0] === 'move' && c[1].range === 2));
});

test('farm.harvest 按 crop 映射产物与种子：胡萝卜/甜菜/下界疣', async () => {
  const w = createWorld();
  plantSetup(w, 1, 0, 'carrots', 7);
  w.addItem('carrot', 1);
  const rt1 = w.transport();
  const res1 = await rt1.kernel.submit({
    run_id: 'ok2', task: 'farm.harvest', params: { region: 'field', crop: 'carrots', count: 1 }, scope: SCOPE,
  });
  assert.equal(res1.status, 'succeeded');
  assert.equal(res1.data.product, 'carrot');
  assert.equal(res1.data.seed, 'carrot');
  assert.equal(res1.data.replanted, 1);
  assert.equal(w.countItem('carrot'), 1, '收获 1 个胡萝卜又补种消耗 1 个，净剩 1');
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'carrots');

  const w2 = createWorld();
  w2.set(0, 63, 0, 'soul_sand');
  w2.set(0, 64, 0, 'nether_wart', { age: 3 });
  w2.addItem('nether_wart', 1);
  const rt2 = w2.transport();
  const res2 = await rt2.kernel.submit({
    run_id: 'ok3', task: 'farm.harvest', params: { region: 'field', crop: 'nether_wart', count: 1 }, scope: SCOPE,
  });
  assert.equal(res2.status, 'succeeded');
  assert.equal(res2.data.product, 'nether_wart');
  assert.equal(res2.data.replanted, 1);
  assert.equal(w2.world.blocks.get(keyOf(0, 64, 0)).name, 'nether_wart');
  assert.equal(w2.world.blocks.get(keyOf(0, 64, 0)).metadata, 0);
});

test('farm.harvest replant=false 不补种并如实标注', async () => {
  const w = createWorld();
  plantSetup(w, 1, 0, 'wheat', 7);
  w.addItem('wheat_seeds', 1);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'r0',
    task: 'farm.harvest',
    params: { region: 'field', crop: 'wheat', count: 1, replant: false },
    scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.replant, false);
  assert.equal(res.data.harvested, 1);
  assert.equal(res.data.replanted, 0);
  assert.equal(res.data.not_replanted, 1);
  assert.equal(res.data.sites[0].replanted, false);
  assert.equal(res.data.sites[0].replant_reason, 'replant_disabled');
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'air');
  assert.equal(w.countItem('wheat_seeds'), 1, '不补种不消耗种子');
  assert.equal(w.world.calls.filter((c) => c[0] === 'placeBlock').length, 0);
});

test('farm.harvest 背包没有种子时不报错也不谎报补种', async () => {
  const w = createWorld();
  plantSetup(w, 1, 0, 'wheat', 7);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 's0',
    task: 'farm.harvest',
    params: { region: 'field', crop: 'wheat', count: 1 },
    scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.harvested, 1);
  assert.equal(res.data.replanted, 0);
  assert.equal(res.data.not_replanted, 1);
  assert.equal(res.data.sites[0].replanted, false);
  assert.equal(res.data.sites[0].replant_reason, 'missing_seeds');
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'air');
  assert.equal(w.countItem('wheat'), 1);
  assert.equal(w.world.calls.filter((c) => c[0] === 'placeBlock').length, 0);
});

test('farm.harvest 动作报成功但方块未变化/产物未入包时不得报 succeeded', async () => {
  const noChange = createWorld();
  plantSetup(noChange, 1, 0, 'wheat', 7);
  noChange.world.noChangeOnDig = true;
  const rt1 = noChange.transport();
  const res1 = await rt1.kernel.submit({
    run_id: 'v1', task: 'farm.harvest', params: { region: 'field', crop: 'wheat' }, scope: SCOPE,
  });
  assert.notEqual(res1.status, 'succeeded');
  assert.equal(res1.reason, 'verification_failed');
  assert.equal(res1.data.harvested, 0);
  assert.equal(noChange.world.blocks.get(keyOf(1, 64, 0)).name, 'wheat');
  assert.equal(noChange.countItem('wheat'), 0);

  const noDrop = createWorld();
  plantSetup(noDrop, 1, 0, 'wheat', 7);
  noDrop.world.noDrop = true;
  const rt2 = noDrop.transport();
  const res2 = await rt2.kernel.submit({
    run_id: 'v2', task: 'farm.harvest', params: { region: 'field', crop: 'wheat' }, scope: SCOPE,
  });
  assert.notEqual(res2.status, 'succeeded');
  assert.equal(res2.reason, 'verification_failed');
  assert.equal(res2.data.harvested, 0);
  assert.equal(res2.data.sites.length, 1);
  assert.equal(res2.data.sites[0].harvested, false);
  assert.equal(res2.data.sites[0].product_delta, 0);
  assert.equal(noDrop.world.blocks.get(keyOf(1, 64, 0)).name, 'air');
  assert.equal(noDrop.countItem('wheat'), 0);
});

test('farm.harvest 取消：在途靠近移动被中止，返回 cancelled 且不继续收获', async () => {
  const w = createWorld();
  plantSetup(w, 1, 0, 'wheat', 7);
  const runtime = w.transport();
  w.world.moveGate = (opts) => opts.range === 2 && !String(opts.request_id || '').startsWith('collect:');

  const running = runtime.kernel.submit({
    run_id: 'c1', task: 'farm.harvest', params: { region: 'field', crop: 'wheat' }, scope: SCOPE,
  });
  for (let i = 0; i < 100 && !w.world.releaseMove; i += 1) await wait(5);
  assert.ok(w.world.releaseMove, '应停在靠近移动');
  const cancelled = await runtime.kernel.cancel('c1', '玩家取消');
  assert.equal(cancelled.cancelled, true);
  const res = await running;
  assert.equal(res.status, 'cancelled');
  await wait(30);
  assert.equal(w.world.calls.filter((c) => c[0] === 'dig').length, 0);
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'wheat');
  assert.ok(w.world.calls.some((c) => c[0] === 'stop'));
});

test('能力 crop_state 读取作物成熟度并做范围/参数校验', async () => {
  const w = createWorld();
  plantSetup(w, 1, 0, 'wheat', 7);
  plantSetup(w, 2, 0, 'wheat', 3);
  plantSetup(w, 3, 0, 'carrots', 7);
  const exec = createCapabilityExecutor({ session: w.session });

  const res = await exec.act('crop_state', {
    min: { x: 0, y: 63, z: -1 }, max: { x: 4, y: 65, z: 1 }, crops: ['wheat'],
  }, { scope: SCOPE });
  assert.equal(res.ok, true);
  assert.equal(res.state.count, 2);
  assert.equal(res.state.mature_count, 1);
  const mature = res.state.crops.find((c) => c.x === 1 && c.z === 0);
  const young = res.state.crops.find((c) => c.x === 2 && c.z === 0);
  assert.equal(mature.crop, 'wheat');
  assert.equal(mature.age, 7);
  assert.equal(mature.max_age, 7);
  assert.equal(mature.mature, true);
  assert.equal(young.age, 3);
  assert.equal(young.mature, false);

  const all = await exec.act('crop_state', {
    min: { x: 0, y: 63, z: -1 }, max: { x: 4, y: 65, z: 1 },
  }, { scope: SCOPE });
  assert.equal(all.state.count, 3);
  assert.equal(all.state.mature_count, 2);

  await assert.rejects(
    () => exec.act('crop_state', { min: { x: -10, y: 63, z: 0 }, max: { x: -9, y: 64, z: 0 } }, { scope: SCOPE }),
    (err) => err.code === 'out_of_scope',
  );
  await assert.rejects(
    () => exec.act('crop_state', { min: { x: 0, y: 63, z: 0 }, max: { x: 1, y: 64, z: 1 }, crops: ['stone'] }, { scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
});

test('能力 till 用锄耕地并回读 farmland，缺锄头/非可耕地/越权归一化错误', async () => {
  const w = createWorld();
  w.set(0, 64, 0, 'dirt');
  w.addItem('wooden_hoe', 1);
  const exec = createCapabilityExecutor({ session: w.session });

  const res = await exec.act('till', { x: 0, y: 64, z: 0 }, { scope: SCOPE });
  assert.equal(res.ok, true);
  assert.equal(res.state.tilled.before, 'dirt');
  assert.equal(res.state.tilled.after, 'farmland');
  assert.equal(res.state.tilled.hoe, 'wooden_hoe');
  assert.equal(res.state.confirmed, true);
  assert.equal(w.world.blocks.get(keyOf(0, 64, 0)).name, 'farmland');
  assert.ok(w.world.calls.some((c) => c[0] === 'equip' && c[1] === 'wooden_hoe'));

  const noHoe = createWorld();
  noHoe.set(0, 64, 0, 'dirt');
  const exec2 = createCapabilityExecutor({ session: noHoe.session });
  await assert.rejects(
    () => exec2.act('till', { x: 0, y: 64, z: 0 }, { scope: SCOPE }),
    (err) => err.code === 'no_tool',
  );

  const stone = createWorld();
  stone.set(0, 64, 0, 'stone');
  stone.addItem('wooden_hoe', 1);
  const exec3 = createCapabilityExecutor({ session: stone.session });
  await assert.rejects(
    () => exec3.act('till', { x: 0, y: 64, z: 0 }, { scope: SCOPE }),
    (err) => err.code === 'unsupported_target',
  );

  await assert.rejects(
    () => exec.act('till', { x: 10, y: 64, z: 0 }, { scope: SCOPE }),
    (err) => err.code === 'out_of_scope',
  );
});

test('能力 plant 播种并回读作物方块与种子扣减，缺种子/占用/土壤不符归一化错误', async () => {
  const w = createWorld();
  w.set(0, 63, 0, 'farmland');
  w.addItem('wheat_seeds', 2);
  const exec = createCapabilityExecutor({ session: w.session });

  const res = await exec.act('plant', { x: 0, y: 64, z: 0, item: 'wheat_seeds' }, { scope: SCOPE });
  assert.equal(res.ok, true);
  assert.equal(res.state.planted.crop, 'wheat');
  assert.equal(res.state.planted.block, 'wheat');
  assert.equal(res.state.planted.age, 0);
  assert.equal(res.state.inventory_before, 2);
  assert.equal(res.state.inventory_after, 1);
  assert.equal(res.state.confirmed, true);
  assert.equal(w.world.blocks.get(keyOf(0, 64, 0)).name, 'wheat');
  assert.equal(w.countItem('wheat_seeds'), 1);

  const noSeed = createWorld();
  noSeed.set(0, 63, 0, 'farmland');
  const exec2 = createCapabilityExecutor({ session: noSeed.session });
  await assert.rejects(
    () => exec2.act('plant', { x: 0, y: 64, z: 0, item: 'wheat_seeds' }, { scope: SCOPE }),
    (err) => err.code === 'missing_materials',
  );

  const occupied = createWorld();
  occupied.set(0, 63, 0, 'farmland');
  occupied.set(0, 64, 0, 'stone');
  occupied.addItem('wheat_seeds', 1);
  const exec3 = createCapabilityExecutor({ session: occupied.session });
  await assert.rejects(
    () => exec3.act('plant', { x: 0, y: 64, z: 0, item: 'wheat_seeds' }, { scope: SCOPE }),
    (err) => err.code === 'target_occupied',
  );

  const wrongSoil = createWorld();
  wrongSoil.addItem('wheat_seeds', 1);
  const exec4 = createCapabilityExecutor({ session: wrongSoil.session });
  await assert.rejects(
    () => exec4.act('plant', { x: 0, y: 64, z: 0, item: 'wheat_seeds' }, { scope: SCOPE }),
    (err) => err.code === 'invalid_support',
  );

  const nether = createWorld();
  nether.set(0, 63, 0, 'soul_sand');
  nether.addItem('nether_wart', 1);
  const exec5 = createCapabilityExecutor({ session: nether.session });
  const res5 = await exec5.act('plant', { x: 0, y: 64, z: 0, item: 'nether_wart' }, { scope: SCOPE });
  assert.equal(res5.ok, true);
  assert.equal(res5.state.planted.crop, 'nether_wart');
  assert.equal(nether.world.blocks.get(keyOf(0, 64, 0)).name, 'nether_wart');
});
