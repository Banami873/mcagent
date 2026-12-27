'use strict';

// 高层任务 terrain.flatten 的测试：按层挖高、默认基准面、报价与缺料、浅水手填、深水砂砾+手填、
// 海绵排水、开放水域围堰、危险方块、参数校验与取消。
// 假世界对未设置格子返回空气方块对象（不能返回 null，否则 inspect 会判为未观察）；
// 放置时模拟重力方块下沉、海绵吸水、手持物品消耗；移动时模拟捡起掉落物回到背包。

const test = require('node:test');
const assert = require('node:assert');
const { createTaskRuntime } = require('../src/tasks/runtime');
const { validateFlatten } = require('../src/tasks/builtins/terrain');

const CAPS = [
  'move', 'inspect', 'dig', 'place', 'select_tool', 'collect', 'equip', 'inventory', 'scan', 'craft', 'toss',
];
const GRAVITY = new Set(['gravel', 'sand', 'red_sand']);
const DROPS = { stone: 'cobblestone', grass_block: 'dirt', wet_sponge: 'wet_sponge' };
const ITEM_TYPES = { wooden_pickaxe: 100 };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function keyOf(x, y, z) {
  return `${x},${y},${z}`;
}

function regionOf(id, min, max) {
  return { id, min, max };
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
    gateMove: false,
    releaseMove: null,
  };

  function set(x, y, z, name, extra) {
    const block = {
      name,
      position: { x, y, z },
      boundingBox: ['air', 'water', 'seagrass', 'tall_seagrass', 'kelp'].includes(name) ? 'empty' : 'block',
      ...(extra || {}),
    };
    // 水源格按真实方块属性暴露 level=0，走 inspect 的水源识别。
    if (extra && extra.water_source === true) block.getProperties = () => ({ level: '0', falling: 'false' });
    blocks.set(keyOf(x, y, z), block);
  }

  function nameAt(x, y, z) {
    const found = blocks.get(keyOf(x, y, z));
    return found ? found.name : 'air';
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
      held_item: bot.heldItem ? { name: bot.heldItem.name, count: bot.heldItem.count } : null,
      equipment: { head: null, torso: null, legs: null, feet: null, offhand: null },
      food: 20,
      health: 20,
    };
  }

  function consumeHeld() {
    if (!bot.heldItem) return;
    const stack = [...stacks.values()].find((it) => it.name === bot.heldItem.name && it.count > 0);
    if (stack) stack.count -= 1;
    bot.heldItem.count -= 1;
    if (bot.heldItem.count <= 0) bot.heldItem = null;
  }

  function absorbSponge(x, y, z) {
    let absorbed = 0;
    for (let dx = -6; dx <= 6; dx += 1) {
      for (let dy = -6; dy <= 6; dy += 1) {
        for (let dz = -6; dz <= 6; dz += 1) {
          if (nameAt(x + dx, y + dy, z + dz) === 'water') {
            set(x + dx, y + dy, z + dz, 'air');
            absorbed += 1;
          }
        }
      }
    }
    set(x, y, z, absorbed > 0 ? 'wet_sponge' : 'sponge');
  }

  const bot = {
    entity: { position: { x: 1, y: 64, z: 1 } },
    heldItem: null,
    oxygenLevel: 300,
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
      const { x, y, z } = block.position;
      calls.push(['dig', x, y, z, block.name]);
      // 挖开含水方块会在原位放出水源。
      if (block.waterlogged === true) set(x, y, z, 'water', { water_source: true });
      else set(x, y, z, 'air');
      const id = dropId;
      dropId += 1;
      botEntities[id] = {
        id,
        name: 'item',
        itemName: DROPS[block.name] || block.name,
        position: { x, y, z },
      };
    },
    async placeBlock(support, face) {
      const x = support.position.x + face.x;
      const y = support.position.y + face.y;
      const z = support.position.z + face.z;
      const item = bot.heldItem ? bot.heldItem.name : 'unknown';
      calls.push(['placeBlock', x, y, z, item]);
      const wasWater = nameAt(x, y, z) === 'water';
      consumeHeld();
      if (item === 'sponge') {
        absorbSponge(x, y, z);
        return;
      }
      if (GRAVITY.has(item)) {
        let landing = y;
        while (landing - 1 >= 0 && ['water', 'air'].includes(nameAt(x, landing - 1, z))) landing -= 1;
        if (landing !== y) {
          set(x, y, z, wasWater ? 'water' : 'air');
          set(x, landing, z, item);
          return;
        }
      }
      set(x, y, z, item);
    },
    stopDigging() {},
    attack() {
      throw new Error('not used in terrain tests');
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

  function pickup(opts) {
    for (const e of Object.values(botEntities)) {
      if (!e || e.name !== 'item') continue;
      if (Math.hypot(e.position.x + 0.5 - opts.x, e.position.y + 0.5 - opts.y, e.position.z + 0.5 - opts.z) <= 2.5) {
        addItem(e.itemName || 'cobblestone', 1);
        delete botEntities[e.id];
      }
    }
  }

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
        self: { x: p.x, y: p.y, z: p.z, health: 20, food: 20, oxygen: bot.oxygenLevel },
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
      pickup(opts);
      return { result: 'arrived', request_id: opts.request_id || null };
    },
    async equip(item, destination = 'hand') {
      calls.push(['equip', item, destination]);
      const found = [...stacks.values()].find((it) => it.name === item && it.count > 0);
      if (!found) throw Object.assign(new Error('item_not_found'), { code: 'item_not_found' });
      bot.heldItem = { name: item, count: found.count, ...(ITEM_TYPES[item] ? { type: ITEM_TYPES[item] } : {}) };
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

  return { world, bot, session, stacks, set, nameAt, addItem, inventoryView, transport };
}

const SCOPE = { regions: [regionOf('pad', { x: 0, y: 62, z: 0 }, { x: 2, y: 67, z: 2 })] };
// 水坑测试需要把坑底（y61）也纳入授权区域
const WATER_SCOPE = { regions: [regionOf('pad', { x: 0, y: 60, z: 0 }, { x: 2, y: 67, z: 2 })] };

// 3x3：y62/63 全部 stone，(2,63,2) 空出成坑，(0,64,0) 高出一块，其余 y>=64 为空气。
function setupBaseline(w) {
  for (let x = 0; x <= 2; x += 1) {
    for (let z = 0; z <= 2; z += 1) {
      w.set(x, 62, z, 'stone');
      w.set(x, 63, z, 'stone');
    }
  }
  w.set(2, 63, 2, 'air');
  w.set(0, 64, 0, 'stone');
  w.bot.entity.position = { x: 1, y: 64, z: 1 };
}

test('terrain.flatten 默认基准面取最低表面：按层从高到低纯挖，不填低', async () => {
  const w = createWorld();
  setupBaseline(w);
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'f1', task: 'terrain.flatten', params: { region: 'pad' }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.walking_y, 63);
  assert.equal(res.data.cut, 9);
  assert.equal(res.data.filled, 0);
  assert.equal(res.data.drained, 0);
  assert.equal(res.data.verified, 9);
  assert.equal(res.data.verified_result, 'flatten_area_verified');
  assert.equal(typeof res.data.geometry_hash, 'string');
  assert.equal(w.nameAt(0, 64, 0), 'air');
  assert.equal(w.nameAt(1, 63, 1), 'air');
  // 先挖最高层 (0,64,0)，再挖 y=63 的整层
  const digs = w.world.calls.filter((c) => c[0] === 'dig');
  assert.equal(digs.length, 9);
  assert.deepEqual(digs[0].slice(1, 4), [0, 64, 0]);
  assert.ok(digs.slice(1).every((c) => c[2] === 63), '其余应全部是 y=63 这一层');
  assert.equal(w.world.calls.filter((c) => c[0] === 'placeBlock').length, 0);
});

test('terrain.flatten 挖到需要工具的方块且没有镐子时 blocked no_tool 并带 required/at/block', async () => {
  const harvestTools = { 100: true };
  const w = createWorld();
  setupBaseline(w);
  w.set(0, 64, 0, 'stone', { harvestTools, canHarvest: (type) => Boolean(harvestTools[type]) });
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'nt1', task: 'terrain.flatten', params: { region: 'pad' }, scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'no_tool');
  assert.equal(res.data.required, 'pickaxe');
  assert.equal(res.data.block, 'stone');
  assert.deepEqual(res.data.at, { x: 0, y: 64, z: 0 });
  assert.equal(w.world.calls.filter((c) => c[0] === 'dig').length, 0);
  assert.equal(w.nameAt(0, 64, 0), 'stone');

  // 背包里有镐子后能正常挖掉并完成整平
  const equipped = createWorld();
  setupBaseline(equipped);
  equipped.set(0, 64, 0, 'stone', { harvestTools, canHarvest: (type) => Boolean(harvestTools[type]) });
  equipped.addItem('wooden_pickaxe', 1);
  const ok = await equipped.transport().kernel.submit({
    run_id: 'nt2', task: 'terrain.flatten', params: { region: 'pad' }, scope: SCOPE,
  });
  assert.equal(ok.status, 'succeeded');
  assert.equal(equipped.nameAt(0, 64, 0), 'air');
});

test('terrain.flatten 同一站位触及范围内有多格待挖：首次靠近后连续挖完，中间不再走位', async () => {
  const w = createWorld();
  const scope = { regions: [regionOf('strip', { x: 0, y: 62, z: 0 }, { x: 8, y: 67, z: 2 })] };
  for (let x = 0; x <= 8; x += 1) {
    for (let z = 0; z <= 2; z += 1) {
      w.set(x, 62, z, 'stone');
      w.set(x, 63, z, 'stone');
    }
  }
  // 同一层三格高出基准面，初始站位够不到，走到第一格旁后其余两格都在触及范围内
  w.set(4, 64, 0, 'stone');
  w.set(5, 64, 0, 'stone');
  w.set(6, 64, 0, 'stone');
  w.bot.entity.position = { x: 0, y: 64, z: 0 };
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'f-batch', task: 'terrain.flatten', params: { region: 'strip' }, scope,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.cut, 3);
  for (const x of [4, 5, 6]) assert.equal(w.nameAt(x, 64, 0), 'air');
  const calls = w.world.calls;
  const digs = calls.filter((c) => c[0] === 'dig');
  assert.equal(digs.length, 3);
  // 只统计任务走位（排除 collect 拾取时的移动）
  const walkMoves = calls.filter((c) => c[0] === 'move' && !String(c[1].request_id || '').startsWith('collect:'));
  assert.equal(walkMoves.length, 1, '只在首次靠近第一格时走位一次');
  const firstDig = calls.findIndex((c) => c[0] === 'dig');
  const lastDig = calls.map((c) => c[0]).lastIndexOf('dig');
  const movesBetween = calls
    .slice(firstDig, lastDig + 1)
    .filter((c) => c[0] === 'move' && !String(c[1].request_id || '').startsWith('collect:'));
  assert.equal(movesBetween.length, 0, '连续挖完这些格子之间不应再有走位');
});

test('terrain.flatten 显式高度：挖高填低，材料不足时给报价并阻塞', async () => {
  const w = createWorld();
  setupBaseline(w);
  w.addItem('dirt', 3);
  const runtime = w.transport();
  const ok = await runtime.kernel.submit({
    run_id: 'f2', task: 'terrain.flatten', params: { region: 'pad', height: 64 }, scope: SCOPE,
  });
  assert.equal(ok.status, 'succeeded');
  assert.equal(ok.data.walking_y, 64);
  assert.equal(ok.data.cut, 1);
  assert.equal(ok.data.filled, 1);
  assert.equal(w.nameAt(0, 64, 0), 'air');
  assert.equal(w.nameAt(2, 63, 2), 'dirt');
  assert.deepEqual(ok.data.stock_delta, { dirt: -1, cobblestone: 1 });

  const poor = createWorld();
  setupBaseline(poor);
  const runtime2 = poor.transport();
  const missing = await runtime2.kernel.submit({
    run_id: 'f3', task: 'terrain.flatten', params: { region: 'pad', height: 64 }, scope: SCOPE,
  });
  assert.equal(missing.status, 'blocked');
  assert.equal(missing.reason, 'missing_materials');
  assert.equal(missing.data.option, null);
  const dirtNeed = missing.data.options
    .find((o) => o.id === 'gravel').needs.find((n) => n.item === 'dirt');
  assert.equal(dirtNeed.need, 1);
  assert.equal(dirtNeed.have, 0);
  assert.equal(dirtNeed.shortfall, 1);
  assert.ok(dirtNeed.accepts.includes('cobblestone'));
  // 给 LLM 看的备货报价文本随结果一起返回（不用自己拼 options）
  assert.match(missing.data.quote_text, /gravel\(砂砾\/沙子/);
  assert.match(missing.data.quote_text, /缺 1/);
  // 缺料请求接口：material_request 带 items/summary/quote_text，内核补 run_id/task
  const req = missing.data.material_request;
  assert.equal(req.kind, 'material_request');
  assert.equal(req.task, 'terrain.flatten');
  assert.equal(req.region, 'pad');
  assert.equal(req.run_id, 'f3');
  assert.equal(req.reason, 'missing_materials');
  const reqDirt = req.items.find((n) => n.item === 'dirt');
  assert.equal(reqDirt.need, 1);
  assert.equal(reqDirt.have, 0);
  assert.equal(reqDirt.shortfall, 1);
  assert.ok(reqDirt.accepts.includes('cobblestone'));
  assert.equal(req.options.length, 3);
  assert.equal(req.quote_text, missing.data.quote_text);
  assert.match(req.summary, /^缺料（terrain\.flatten）：dirt 需 1 有 0 缺 1/);
  assert.equal(poor.world.calls.filter((c) => c[0] === 'dig').length, 0);
});

test('terrain.flatten dry_run 只勘察报价，不动方块', async () => {
  const w = createWorld();
  setupBaseline(w);
  w.addItem('cobblestone', 1);
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'f4', task: 'terrain.flatten', params: { region: 'pad', height: 64, dry_run: true }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.dry_run, true);
  assert.equal(res.data.walking_y, 64);
  assert.equal(res.data.cut_cells, 1);
  assert.equal(res.data.fill_cells, 1);
  assert.equal(res.data.recommended, 'gravel');
  assert.equal(res.data.options.length, 3);
  assert.deepEqual(res.data.options.map((o) => o.id), ['gravel', 'sponge', 'hand']);
  assert.match(res.data.quote_text, /\[可开工\]/);
  assert.equal(w.world.calls.filter((c) => ['dig', 'placeBlock', 'move'].includes(c[0])).length, 0);
  assert.equal(w.nameAt(0, 64, 0), 'stone');
});

test('terrain.flatten 显式高度越界或缺少支撑/净空时判 unsafe_geometry', async () => {
  const w = createWorld();
  setupBaseline(w);
  const runtime = w.transport();
  const high = await runtime.kernel.submit({
    run_id: 'f5', task: 'terrain.flatten', params: { region: 'pad', height: 67 }, scope: SCOPE,
  });
  assert.equal(high.status, 'blocked');
  assert.equal(high.reason, 'unsafe_geometry');
  const low = await runtime.kernel.submit({
    run_id: 'f6', task: 'terrain.flatten', params: { region: 'pad', height: 62 }, scope: SCOPE,
  });
  assert.equal(low.status, 'blocked');
  assert.equal(low.reason, 'unsafe_geometry');
});

test('terrain.flatten 遇到岩浆、不可破坏方块、受保护设施与挖高区悬空沙砾时按错误码阻塞', async () => {
  const hazards = [
    ['lava', 'lava_hazard', 'LAVA_HAZARD'],
    ['bedrock', 'unbreakable_block', 'UNBREAKABLE_BLOCK'],
    ['chest', 'protected_fixture', 'PROTECTED_FIXTURE'],
    ['sand', 'falling_blocks_unstable', 'FALLING_BLOCKS_UNSTABLE'],
  ];
  for (const [blockName, reason, errorCode] of hazards) {
    const w = createWorld();
    setupBaseline(w);
    w.set(1, 64, 1, blockName);
    const runtime = w.transport();
    const res = await runtime.kernel.submit({
      run_id: `f-hazard-${blockName}`, task: 'terrain.flatten', params: { region: 'pad' }, scope: SCOPE,
    });
    assert.equal(res.status, 'blocked', blockName);
    assert.equal(res.reason, reason, blockName);
    assert.equal(res.data.error_code, errorCode, blockName);
    assert.equal(w.world.calls.filter((c) => c[0] === 'dig').length, 0, `${blockName} 不应动工`);
  }
});

test('terrain.flatten 浅水（depth 2）按手填流程填实，水不再作为危险阻塞', async () => {
  const w = createWorld();
  for (let x = 0; x <= 2; x += 1) {
    for (let z = 0; z <= 2; z += 1) {
      w.set(x, 61, z, 'stone');
      w.set(x, 62, z, 'stone');
      w.set(x, 63, z, 'stone');
    }
  }
  // 中间一列挖成 2 格深的水坑
  w.set(1, 63, 1, 'water');
  w.set(1, 62, 1, 'water');
  w.addItem('dirt', 4);
  w.bot.entity.position = { x: 1, y: 64, z: 1 };
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'f-water-shallow', task: 'terrain.flatten', params: { region: 'pad', height: 64 }, scope: WATER_SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.walking_y, 64);
  assert.equal(res.data.drained, 2);
  assert.equal(res.data.placed.hand, 2);
  assert.equal(res.data.placed.gravel, 0);
  assert.equal(w.nameAt(1, 62, 1), 'dirt');
  assert.equal(w.nameAt(1, 63, 1), 'dirt');
  assert.deepEqual(res.data.stock_delta, { dirt: -2 });
});

test('terrain.flatten 挖开含水方块放出的地表水：堵住水源、挖回堵块，再填基准面以下的水', async () => {
  const w = createWorld();
  for (let x = 0; x <= 2; x += 1) {
    for (let z = 0; z <= 2; z += 1) {
      w.set(x, 61, z, 'stone');
      w.set(x, 62, z, 'stone');
      w.set(x, 63, z, 'stone');
    }
  }
  w.set(1, 63, 1, 'water', { water_source: true }); // 基准面以下 1 格水
  w.set(0, 64, 0, 'oak_fence', { waterlogged: true }); // 行走面上方的含水方块
  w.addItem('dirt', 3);
  w.bot.entity.position = { x: 1, y: 64, z: 1 };
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'f-waterlogged', task: 'terrain.flatten', params: { region: 'pad', height: 64 }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.cut, 1, '堵水临时方块挖回不计入 cut');
  assert.equal(res.data.drained, 2, '1 格堵源 + 1 格坑底水');
  assert.equal(res.data.placed.hand, 2);
  assert.equal(w.nameAt(0, 64, 0), 'air');
  assert.equal(w.nameAt(1, 63, 1), 'dirt');
  // 堵水用的 1 块泥土挖回并捡起，净消耗只有填坑的 1 块
  assert.deepEqual(res.data.stock_delta, { dirt: -1, oak_fence: 1 });
});

test('terrain.flatten 观察后发现区域内有树：先砍树（原木→树叶，含高处树冠），再整平', async () => {
  const w = createWorld();
  for (let x = 0; x <= 2; x += 1) {
    for (let z = 0; z <= 2; z += 1) w.set(x, 62, z, 'stone');
  }
  // 一棵树：树干 (1,63..66,1)，树冠最高到 y=67（从地面脚距 4.5+，需要举眼触及/换站位）
  for (let y = 63; y <= 66; y += 1) w.set(1, y, 1, 'oak_log');
  w.set(1, 67, 1, 'oak_leaves');
  w.set(0, 66, 1, 'oak_leaves');
  w.set(2, 66, 1, 'oak_leaves');
  w.bot.entity.position = { x: 0, y: 63, z: 0 };
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'f-trees', task: 'terrain.flatten', params: { region: 'pad', height: 63 }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.trees_cut, 7);
  assert.equal(res.data.cut, 7);
  assert.equal(w.nameAt(1, 67, 1), 'air');
  assert.equal(w.nameAt(1, 63, 1), 'air');
  // 先砍原木再砍树叶；高处树冠 y=67 也能砍到
  const digs = w.world.calls.filter((c) => c[0] === 'dig');
  assert.equal(digs.length, 7);
  assert.ok(digs.slice(0, 4).every((c) => c[4] === 'oak_log'), '原木应先于树叶');
  assert.ok(digs.slice(4).every((c) => c[4] === 'oak_leaves'), '树叶在后');
  assert.ok(digs.some((c) => c[1] === 1 && c[2] === 67 && c[3] === 1), '高处树冠也要砍掉');
});

test('terrain.flatten 外围有水（目标面以上贴边开放水）自动围堤：保留已有边界实心、补齐边界缺口、内部水源堵住挖回', async () => {
  const w = createWorld();
  for (let x = 0; x <= 2; x += 1) {
    for (let z = 0; z <= 2; z += 1) {
      w.set(x, 61, z, 'stone');
      w.set(x, 62, z, 'stone');
      w.set(x, 63, z, 'stone');
    }
  }
  // 边界列 (0,64,0) 已有实心草方块（保留为堤身），其余边界列与内部 (1,1) 都是基准面以上的水源
  w.set(0, 64, 0, 'grass_block');
  for (let x = 0; x <= 2; x += 1) {
    for (let z = 0; z <= 2; z += 1) {
      if (x === 0 && z === 0) continue;
      w.set(x, 64, z, 'water', { water_source: true });
    }
  }
  w.addItem('dirt', 8);
  w.bot.entity.position = { x: 1, y: 64, z: 1 };
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'f-water-dike', task: 'terrain.flatten', params: { region: 'pad', height: 64 }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(res.data.dike, { top: 64, placed: 7 });
  assert.equal(res.data.cut, 0, '已有边界实心保留为堤身，不挖');
  // 边界列全部实心：已有草方块保留，其余 7 格补泥土
  assert.equal(w.nameAt(0, 64, 0), 'grass_block');
  for (let x = 0; x <= 2; x += 1) {
    for (let z = 0; z <= 2; z += 1) {
      if (x === 0 && z === 0) continue;
      if (x === 1 && z === 1) continue;
      assert.equal(w.nameAt(x, 64, z), 'dirt', `边界 (${x}, ${z}) 应为堤身`);
    }
  }
  // 内部水源临时堵住后挖回，恢复为空气
  assert.equal(w.nameAt(1, 64, 1), 'air');
  // 7 块围堤永久消耗，临时堵块挖回
  assert.deepEqual(res.data.stock_delta, { dirt: -7 });
  assert.equal(res.data.verified, 9);
});

test('terrain.flatten 围堤模式把含水植物（海草）当水源处理：堵住后挖回，不留渗水点', async () => {
  const w = createWorld();
  for (let x = 0; x <= 2; x += 1) {
    for (let z = 0; z <= 2; z += 1) {
      w.set(x, 61, z, 'stone');
      w.set(x, 62, z, 'stone');
      w.set(x, 63, z, 'stone');
    }
  }
  for (let x = 0; x <= 2; x += 1) {
    for (let z = 0; z <= 2; z += 1) {
      if (x === 1 && z === 1) continue;
      w.set(x, 64, z, 'water', { water_source: true });
    }
  }
  w.set(1, 64, 1, 'seagrass'); // 含水的海草，不是 water 方块但相当于水源
  w.addItem('dirt', 9);
  w.bot.entity.position = { x: 1, y: 64, z: 1 };
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'f-dike-seagrass', task: 'terrain.flatten', params: { region: 'pad', height: 64 }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.deepEqual(res.data.dike, { top: 64, placed: 8 });
  assert.equal(w.nameAt(1, 64, 1), 'air');
  assert.deepEqual(res.data.stock_delta, { dirt: -8 });
});

test('terrain.flatten 围堤缺料时按 missing_materials 阻塞并报价（含围堤与临时堵块）', async () => {
  const w = createWorld();
  for (let x = 0; x <= 2; x += 1) {
    for (let z = 0; z <= 2; z += 1) {
      w.set(x, 61, z, 'stone');
      w.set(x, 62, z, 'stone');
      w.set(x, 63, z, 'stone');
    }
  }
  for (let x = 0; x <= 2; x += 1) {
    for (let z = 0; z <= 2; z += 1) {
      w.set(x, 64, z, 'water', { water_source: true });
    }
  }
  w.addItem('dirt', 3);
  w.bot.entity.position = { x: 1, y: 64, z: 1 };
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'f-water-dike-short', task: 'terrain.flatten', params: { region: 'pad', height: 64 }, scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'missing_materials');
  const dirtNeed = res.data.options.find((o) => o.id === 'hand').needs.find((n) => n.item === 'dirt');
  assert.equal(dirtNeed.need, 9, '8 格围堤 + 1 格临时堵块');
  assert.equal(dirtNeed.shortfall, 6);
  assert.equal(res.data.material_request.kind, 'material_request');
  assert.equal(res.data.material_request.run_id, 'f-water-dike-short');
  const reqDirt = res.data.material_request.items.find((n) => n.item === 'dirt');
  assert.equal(reqDirt.need, 9);
  assert.equal(reqDirt.have, 3);
  assert.equal(reqDirt.shortfall, 6);
  assert.match(res.data.material_request.summary, /缺料（terrain\.flatten）：dirt 需 9 有 3 缺 6/);
  assert.equal(w.world.calls.filter((c) => ['dig', 'placeBlock', 'move'].includes(c[0])).length, 0);
});

test('terrain.flatten 深水（depth 6）：砂砾填底 + 普通方块手填，逐格消耗正确', async () => {
  const w = createWorld();
  const scope = { regions: [regionOf('deep', { x: 0, y: 54, z: 0 }, { x: 2, y: 67, z: 2 })] };
  for (let x = 0; x <= 2; x += 1) {
    for (let z = 0; z <= 2; z += 1) {
      w.set(x, 54, z, 'stone');
      for (let y = 55; y <= 60; y += 1) w.set(x, y, z, 'stone');
    }
  }
  for (let y = 55; y <= 60; y += 1) w.set(1, y, 1, 'water');
  w.addItem('gravel', 2);
  w.addItem('dirt', 4);
  w.bot.entity.position = { x: 0, y: 61, z: 1 };
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'f-water-deep', task: 'terrain.flatten', params: { region: 'deep', height: 61 }, scope,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.placed.gravel, 2);
  assert.equal(res.data.placed.hand, 4);
  assert.equal(res.data.drained, 6);
  assert.equal(w.nameAt(1, 55, 1), 'gravel');
  assert.equal(w.nameAt(1, 56, 1), 'gravel');
  for (let y = 57; y <= 60; y += 1) assert.equal(w.nameAt(1, y, 1), 'dirt', `y=${y} 应手填`);
  assert.deepEqual(res.data.stock_delta, { gravel: -2, dirt: -4 });
});

test('terrain.flatten 海绵方案：封闭水域放海绵吸水、挖回湿海绵、填回空气', async () => {
  const w = createWorld();
  for (let x = 0; x <= 2; x += 1) {
    for (let z = 0; z <= 2; z += 1) {
      w.set(x, 61, z, 'stone');
      w.set(x, 62, z, 'stone');
      w.set(x, 63, z, 'stone');
    }
  }
  w.set(1, 63, 1, 'water');
  w.set(1, 62, 1, 'water');
  w.addItem('sponge', 1);
  w.addItem('dirt', 2);
  w.bot.entity.position = { x: 0, y: 64, z: 1 };
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'f-sponge', task: 'terrain.flatten', params: { region: 'pad', height: 64, option: 'sponge' }, scope: WATER_SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.option, 'sponge');
  assert.equal(res.data.placed.sponge, 1);
  assert.equal(res.data.wet_sponge, 1);
  assert.equal(res.data.drained, 2);
  assert.equal(res.data.filled, 2);
  assert.equal(w.nameAt(1, 63, 1), 'dirt');
  assert.equal(w.nameAt(1, 62, 1), 'dirt');
  assert.deepEqual(res.data.stock_delta, { sponge: -1, dirt: -2, wet_sponge: 1 });
});

test('terrain.flatten 海绵方案遇开放水域：先把贴边水列围堰填实，再吸内部水', async () => {
  const w = createWorld();
  for (let x = 0; x <= 2; x += 1) {
    for (let z = 0; z <= 2; z += 1) {
      w.set(x, 61, z, 'stone');
      w.set(x, 62, z, 'stone');
      w.set(x, 63, z, 'stone');
    }
  }
  // 边界列 (0,1) 与内部列 (1,1) 都是 2 格深的水
  for (const [x, z] of [[0, 1], [1, 1]]) {
    w.set(x, 63, z, 'water');
    w.set(x, 62, z, 'water');
  }
  w.addItem('sponge', 1);
  w.addItem('dirt', 4);
  w.bot.entity.position = { x: 2, y: 64, z: 1 };
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'f-sponge-open', task: 'terrain.flatten', params: { region: 'pad', height: 64, option: 'sponge' }, scope: WATER_SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.option, 'sponge');
  assert.equal(res.data.placed.sponge, 1);
  assert.equal(res.data.wet_sponge, 1);
  // 边界列由普通方块围堰填实，内部列由海绵吸干后再填回
  assert.equal(w.nameAt(0, 63, 1), 'dirt');
  assert.equal(w.nameAt(0, 62, 1), 'dirt');
  assert.equal(w.nameAt(1, 63, 1), 'dirt');
  assert.equal(w.nameAt(1, 62, 1), 'dirt');
  assert.deepEqual(res.data.stock_delta, { sponge: -1, dirt: -4, wet_sponge: 1 });
});

test('terrain.flatten 方案不适用或缺料时阻塞并给出报价', async () => {
  const w = createWorld();
  const scope = { regions: [regionOf('deep', { x: 0, y: 54, z: 0 }, { x: 2, y: 67, z: 2 })] };
  for (let x = 0; x <= 2; x += 1) {
    for (let z = 0; z <= 2; z += 1) {
      w.set(x, 54, z, 'stone');
      for (let y = 55; y <= 60; y += 1) w.set(x, y, z, 'stone');
    }
  }
  for (let y = 55; y <= 60; y += 1) w.set(1, y, 1, 'water');
  w.addItem('dirt', 8);
  w.bot.entity.position = { x: 0, y: 61, z: 1 };
  const runtime = w.transport();
  const hand = await runtime.kernel.submit({
    run_id: 'f-hand-deep', task: 'terrain.flatten', params: { region: 'deep', height: 61, option: 'hand' }, scope,
  });
  assert.equal(hand.status, 'blocked');
  assert.equal(hand.reason, 'option_not_applicable');
  assert.ok(String(hand.data.note).includes('6'));

  const gravel = await runtime.kernel.submit({
    run_id: 'f-gravel-short', task: 'terrain.flatten', params: { region: 'deep', height: 61, option: 'gravel' }, scope,
  });
  assert.equal(gravel.status, 'blocked');
  assert.equal(gravel.reason, 'missing_materials');
  const gravelNeed = gravel.data.options.find((o) => o.id === 'gravel').needs.find((n) => n.item === 'gravel');
  assert.equal(gravelNeed.need, 2);
  assert.equal(gravelNeed.have, 0);
  assert.equal(w.world.calls.filter((c) => c[0] === 'placeBlock').length, 0);
});

test('terrain.flatten 参数校验拒绝流体、非法选项与类型错误', () => {
  assert.throws(() => validateFlatten({ fill: 'water' }), (err) => err.code === 'invalid_params');
  assert.throws(() => validateFlatten({ fill: 'flowing_lava' }), (err) => err.code === 'invalid_params');
  assert.throws(() => validateFlatten({ fill: 'bad name!' }), (err) => err.code === 'invalid_params');
  assert.throws(() => validateFlatten({ option: 'magic' }), (err) => err.code === 'invalid_params');
  assert.throws(() => validateFlatten({ height: 64.5 }), (err) => err.code === 'invalid_params');
  assert.throws(() => validateFlatten({ dry_run: 'yes' }), (err) => err.code === 'invalid_params');
  assert.doesNotThrow(() => validateFlatten({ fill: 'cobblestone', option: 'gravel', dry_run: true }));
  assert.doesNotThrow(() => validateFlatten({}));
});

test('terrain.flatten 拒绝未登记区域与超宽区域', async () => {
  const w = createWorld();
  setupBaseline(w);
  const runtime = w.transport();
  const ghost = await runtime.kernel.submit({
    run_id: 'f7', task: 'terrain.flatten', params: { region: 'ghost' }, scope: SCOPE,
  });
  assert.equal(ghost.status, 'blocked');
  assert.equal(ghost.reason, 'region_not_authorized');

  const wide = regionOf('wide', { x: 0, y: 62, z: 0 }, { x: 32, y: 67, z: 2 });
  const tooLarge = await runtime.kernel.submit({
    run_id: 'f8', task: 'terrain.flatten', params: { region: 'wide' }, scope: { regions: [wide] },
  });
  assert.equal(tooLarge.status, 'blocked');
  assert.equal(tooLarge.reason, 'region_too_large');
  assert.equal(tooLarge.data.width, 33);
  assert.equal(tooLarge.data.max, 32);
});

test('terrain.flatten 拒绝逐块坐标参数', async () => {
  const w = createWorld();
  setupBaseline(w);
  const runtime = w.transport();
  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 'f9', task: 'terrain.flatten', params: { region: 'pad', cells: [[0, 64, 0]] }, scope: SCOPE,
    }),
    (err) => err.code === 'raw_coordinates_rejected',
  );
});

test('terrain.flatten 缺氧时按 drowning_risk 收口', async () => {
  const w = createWorld();
  setupBaseline(w);
  w.bot.oxygenLevel = 40;
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'f-oxygen', task: 'terrain.flatten', params: { region: 'pad' }, scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'drowning_risk');
  assert.equal(w.world.calls.filter((c) => c[0] === 'dig').length, 0);
});

test('terrain.flatten 取消：停在接近移动上，取消后不再挖掘', async () => {
  const w = createWorld();
  const scope = { regions: [regionOf('yard', { x: 0, y: 62, z: 0 }, { x: 8, y: 67, z: 8 })] };
  for (let x = 0; x <= 8; x += 1) {
    for (let z = 0; z <= 8; z += 1) {
      w.set(x, 62, z, 'stone');
      w.set(x, 63, z, 'stone');
    }
  }
  w.set(8, 64, 8, 'stone');
  w.bot.entity.position = { x: 0, y: 64, z: 0 };
  const runtime = w.transport();
  w.world.gateMove = true;

  const running = runtime.kernel.submit({
    run_id: 'f10', task: 'terrain.flatten', params: { region: 'yard' }, scope,
  });
  for (let i = 0; i < 400 && !w.world.releaseMove; i += 1) await wait(5);
  assert.ok(w.world.releaseMove, '应停在第一次接近移动');
  const cancelled = await runtime.kernel.cancel('f10', '玩家取消');
  assert.equal(cancelled.cancelled, true);
  w.session.stop();
  const res = await running;
  assert.equal(res.status, 'cancelled');
  await wait(30);
  assert.equal(w.world.calls.filter((c) => c[0] === 'dig').length, 0);
  assert.equal(w.nameAt(8, 64, 8), 'stone');
});

test('terrain.flatten 站在待挖方块上时先让开再挖，不挖自己脚底', async () => {
  const w = createWorld();
  setupBaseline(w);
  // 角色正站在高出的一块 (0,64,0) 上；若不先让开就会挖掉脚下方块掉下去。
  w.bot.entity.position = { x: 0.5, y: 65, z: 0.5 };
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'f-stand', task: 'terrain.flatten', params: { region: 'pad' }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.cut, 9);
  assert.equal(w.nameAt(0, 64, 0), 'air');
  const calls = w.world.calls;
  // 脚下方块 (0,64,0) 被挖之前，角色必须先离开原位（让位走位或拾取走位），绝不能站在它顶上挖
  const footDig = calls.findIndex((c) => c[0] === 'dig' && c[1] === 0 && c[2] === 64 && c[3] === 0);
  assert.ok(footDig > 0, '应挖掉脚下方块');
  const movedBefore = calls.slice(0, footDig).findIndex((c) => c[0] === 'move');
  assert.ok(movedBefore >= 0, '挖脚下方块之前应先离开原位');
  assert.ok(calls[movedBefore][1].y < 65, '应移到下方的干燥站位而不是站在方块顶上');
});

test('findReachPose：邻接列没有站位时在 2 格内找到可达的干燥站位', () => {
  const { findReachPose } = require('../src/tasks/builtins/terrain');
  const solid = new Set(['1,63,1', '0,63,0', '2,63,0', '0,63,2', '2,63,2']);
  const grid = {
    blockAt(p) {
      return solid.has(`${p.x},${p.y},${p.z}`)
        ? { name: 'stone', boundingBox: 'block' }
        : { name: 'air', boundingBox: 'empty' };
    },
  };
  const bounds = { minX: 0, maxX: 2, minY: 60, maxY: 67, minZ: 0, maxZ: 2 };
  const pose = findReachPose(grid, bounds, { x: 1, y: 64, z: 1 }, { x: 1.5, y: 65, z: 1.5 });
  assert.ok(pose);
  assert.equal(pose.y, 64);
  assert.equal(pose.x, 0);
  assert.equal(pose.z, 0);
  // 目标格自身（站在上面）绝不能作为站位：只有中心一格实心时找不到任何站位
  const onlyCenter = {
    blockAt(p) {
      return p.x === 1 && p.y === 63 && p.z === 1
        ? { name: 'stone', boundingBox: 'block' }
        : { name: 'air', boundingBox: 'empty' };
    },
  };
  assert.equal(findReachPose(onlyCenter, bounds, { x: 1, y: 64, z: 1 }, { x: 1.5, y: 65, z: 1.5 }), null);
});

test('findDigPose：两格高的方块堆优先站在地面往上挖，不爬到方块堆顶上', () => {
  const { findDigPose } = require('../src/tasks/builtins/terrain');
  const at = new Map();
  for (let x = 0; x <= 8; x += 1) {
    for (let z = 0; z <= 8; z += 1) {
      const pool = x >= 3 && x <= 5 && z >= 3 && z <= 5;
      if (pool) {
        at.set(`${x},88,${z}`, { name: 'water', boundingBox: 'empty' });
        at.set(`${x},89,${z}`, { name: 'water', boundingBox: 'empty' });
        at.set(`${x},90,${z}`, { name: 'stone', boundingBox: 'block' });
        at.set(`${x},91,${z}`, { name: 'stone', boundingBox: 'block' });
      } else {
        at.set(`${x},89,${z}`, { name: 'dirt', boundingBox: 'block' });
      }
    }
  }
  const grid = {
    blockAt(p) {
      return at.get(`${p.x},${p.y},${p.z}`) || { name: 'air', boundingBox: 'empty' };
    },
  };
  const bounds = { minX: 0, maxX: 8, minY: 84, maxY: 94, minZ: 0, maxZ: 8 };
  const top = findDigPose(grid, bounds, { x: 4, y: 91, z: 4 }, { x: 1.5, y: 90, z: 1.5 });
  assert.ok(top);
  assert.equal(top.y, 90, '应站在地面层（脚底 y=90）而不是方块堆顶（y=92）');
  assert.ok(!(top.x === 4 && top.z === 4));
  const mid = findDigPose(grid, bounds, { x: 4, y: 90, z: 4 }, { x: 1.5, y: 90, z: 1.5 });
  assert.ok(mid);
  assert.equal(mid.y, 90);
});

test('terrain.flatten 被自保暂停后恢复：重新观察世界再继续完成（不沿用旧方块快照）', async () => {
  const w = createWorld();
  setupBaseline(w);
  // 站在高出的方块上，任务必须先移动让位，便于在移动处暂停
  w.bot.entity.position = { x: 0.5, y: 65, z: 0.5 };
  const runtime = w.transport();
  w.world.gateMove = true;

  const running = runtime.kernel.submit({
    run_id: 'f-pause', task: 'terrain.flatten', params: { region: 'pad' }, scope: SCOPE,
  });
  for (let i = 0; i < 400 && !w.world.releaseMove; i += 1) await wait(5);
  assert.ok(w.world.releaseMove, '应停在第一次让位移动');

  const paused = await runtime.kernel.pause('self_defense');
  assert.equal(paused.paused, true);
  assert.equal(paused.run_id, 'f-pause');
  const during = runtime.kernel.status();
  assert.equal(during.active, null);
  assert.equal(during.suspended.length, 1);
  assert.equal(during.suspended[0].run_id, 'f-pause');
  assert.equal(during.suspended[0].state, 'suspended');

  // 暂停期间世界发生变化：恢复后必须重新 inspect 才能看到
  w.set(2, 64, 2, 'dirt');
  w.session.stop();

  const resumed = await runtime.kernel.resume('self_defense');
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.run_id, 'f-pause');
  const res = await running;
  assert.equal(res.status, 'succeeded');
  assert.equal(w.nameAt(2, 64, 2), 'air', '暂停期间新增的方块应被重新观察到并挖掉');
  assert.equal(w.nameAt(0, 64, 0), 'air');
  assert.equal(w.nameAt(1, 63, 1), 'air');
  const run = runtime.kernel.status().runs.find((r) => r.run_id === 'f-pause');
  assert.equal(run.attempts, 2);
  assert.equal(run.preempted, 1);
});
