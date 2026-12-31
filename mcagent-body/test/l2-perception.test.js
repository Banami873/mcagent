'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Vec3 } = require('vec3');
const { createL2Actions } = require('../src/skills/l2');

function makeBot({ blocks = {}, entities = {}, position = [0, 64, 0] } = {}) {
  const map = new Map();
  const air = (x, y, z) => ({ name: 'air', position: new Vec3(x, y, z), boundingBox: 'empty', shapes: [] });
  for (const [k, name] of Object.entries(blocks)) {
    const [x, y, z] = k.split(',').map(Number);
    map.set(k, {
      name,
      position: new Vec3(x, y, z),
      boundingBox: name === 'air' ? 'empty' : 'block',
      shapes: [[0, 0, 0, 1, 1, 1]],
    });
  }
  const bot = {
    entity: { position: new Vec3(...position), eyeHeight: 1.62 },
    entities: {},
    world: {
      getBlock(p) {
        const x = Math.floor(p.x);
        const y = Math.floor(p.y);
        const z = Math.floor(p.z);
        return map.get(`${x},${y},${z}`) || air(x, y, z);
      },
    },
    blockAt(p) {
      const x = Math.floor(p.x);
      const y = Math.floor(p.y);
      const z = Math.floor(p.z);
      return map.get(`${x},${y},${z}`) || air(x, y, z);
    },
    findBlocks({ point, matching, maxDistance = 16, count = 1 } = {}) {
      const origin = point || bot.entity.position;
      const found = [];
      for (const b of map.values()) {
        if (typeof matching !== 'function' || !matching(b)) continue;
        const d = b.position.distanceTo(origin);
        if (d <= maxDistance) found.push({ pos: b.position, d });
      }
      found.sort((a, b) => a.d - b.d);
      return found.slice(0, count).map((item) => item.pos.clone());
    },
  };
  for (const [id, spec] of Object.entries(entities)) {
    bot.entities[id] = {
      id: Number(id),
      name: spec.name,
      type: spec.type || 'mob',
      position: new Vec3(...spec.position),
      height: spec.height === undefined ? 1 : spec.height,
      ...(spec.health === undefined ? {} : { health: spec.health }),
    };
  }
  return bot;
}

function makeL2(bot) {
  const session = {
    bot,
    status: () => ({ state: 'connected', self: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z } }),
    inventory: () => ({ items: [], total_count: 0, held_item: null, held_slot: 0, equipment: {} }),
  };
  return createL2Actions({ session, act: async () => ({ ok: true }) });
}

function wallAtZ(map, z, fromX = -3, toX = 3) {
  for (let x = fromX; x <= toX; x += 1) {
    for (let y = 63; y <= 66; y += 1) map[`${x},${y},${z}`] = 'stone';
  }
  return map;
}

test('observe：脚边方块、可见方块摘要与实体过滤，墙后的矿石/箱子/实体不可见', async () => {
  const blocks = wallAtZ({}, -2);
  blocks['0,63,0'] = 'stone';
  blocks['3,64,0'] = 'oak_log';
  blocks['-3,64,0'] = 'oak_log';
  blocks['0,64,5'] = 'dirt';
  blocks['0,64,-4'] = 'iron_ore';
  blocks['1,64,-4'] = 'chest';
  const bot = makeBot({
    blocks,
    entities: {
      1: { name: 'zombie', position: [0.5, 64, -4.5], health: 20 },
      2: { name: 'cow', position: [0.5, 64, 3.5], health: 10 },
    },
  });
  const res = await makeL2(bot).run('observe', { radius: 6 });
  assert.equal(res.ok, true);
  const data = res.data;
  assert.deepEqual(data.near, { below: 'stone', legs: 'air', head: 'air' });

  const names = data.visible_blocks.map((b) => b.name);
  assert.ok(names.includes('oak_log') && names.includes('dirt') && names.includes('stone'));
  assert.ok(!names.includes('iron_ore'), '墙后的铁矿不应出现在可见方块里');
  assert.ok(!names.includes('chest'), '墙后的箱子不应出现在可见方块里');
  const oak = data.visible_blocks.find((b) => b.name === 'oak_log');
  assert.equal(oak.count, 2);
  assert.equal(oak.nearest, 2.6);
  assert.equal(oak.positions, undefined, '未按方块过滤时不附带坐标列表');
  assert.equal(data.visible_kinds, data.visible_blocks.length);
  assert.equal(data.truncated, false);

  assert.deepEqual(data.entities.map((e) => e.name), ['cow']);
  assert.equal(data.entities[0].health, 10);

  assert.ok(data.landmarks.includes('tree'));
  assert.ok(!data.landmarks.includes('iron_ore'));
  assert.ok(!data.landmarks.includes('chest'));

  const onlyOak = await makeL2(bot).run('observe', { radius: 6, block: 'oak_log' });
  assert.equal(onlyOak.ok, true);
  assert.equal(onlyOak.data.visible_blocks.length, 1);
  const oakPositions = onlyOak.data.visible_blocks[0].positions;
  assert.equal(oakPositions.length, 2);
  assert.deepEqual(oakPositions.map((p) => [p.x, p.y, p.z]).sort(), [[-3, 64, 0], [3, 64, 0]]);
  assert.ok(oakPositions.every((p) => typeof p.distance === 'number' && p.distance > 0));
  assert.ok(oakPositions[0].distance <= oakPositions[1].distance);
});

test('observe：visible_blocks 最多 16 种并置 truncated；block 参数只保留指定方块', async () => {
  const kinds = [
    'stone', 'dirt', 'grass_block', 'cobblestone', 'gravel', 'sand', 'oak_planks', 'spruce_planks',
    'birch_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks', 'glass', 'coal_block',
    'iron_block', 'gold_block', 'diamond_block', 'emerald_block',
  ];
  const blocks = {};
  kinds.forEach((name, i) => {
    const angle = (i * 2 * Math.PI) / kinds.length;
    blocks[`${Math.round(12 * Math.cos(angle))},64,${Math.round(12 * Math.sin(angle))}`] = name;
  });
  const bot = makeBot({ blocks });
  const l2 = makeL2(bot);

  const all = await l2.run('observe', { radius: 32 });
  assert.equal(all.ok, true);
  assert.equal(all.data.visible_blocks.length, 16);
  assert.equal(all.data.visible_kinds, 18);
  assert.equal(all.data.truncated, true);

  const filtered = await l2.run('observe', { radius: 32, block: 'oak_planks' });
  assert.equal(filtered.ok, true);
  assert.equal(filtered.data.visible_blocks.length, 1);
  assert.equal(filtered.data.visible_blocks[0].name, 'oak_planks');
  assert.equal(filtered.data.visible_blocks[0].count, 1);
  assert.equal(filtered.data.visible_kinds, 1);
  assert.equal(filtered.data.truncated, false);

  const missing = await l2.run('observe', { radius: 32, block: 'netherite_block' });
  assert.equal(missing.ok, true);
  assert.deepEqual(missing.data.visible_blocks, []);
  assert.equal(missing.data.visible_kinds, 0);
  assert.equal(missing.data.truncated, false);

  for (const bad of [123, 'oak log!', 'x'.repeat(65)]) {
    const res = await l2.run('observe', { radius: 6, block: bad });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'invalid_params');
  }
});

test('observe：entities 只保留可见且在半径内的，超过 32 个时截断', async () => {
  const entities = {};
  for (let x = -2; x <= 32; x += 1) entities[String(100 + x)] = { name: 'cow', position: [x, 64, 0] };
  const bot = makeBot({ blocks: {}, entities });
  const res = await makeL2(bot).run('observe', { radius: 32 });
  assert.equal(res.ok, true);
  assert.equal(res.data.entities.length, 32);
  assert.equal(res.data.truncated, true);
  for (let i = 1; i < res.data.entities.length; i += 1) {
    assert.ok(res.data.entities[i - 1].distance <= res.data.entities[i].distance);
  }

  const small = makeBot({ blocks: {}, entities: { 7: { name: 'cow', position: [20, 64, 0] } } });
  const none = await makeL2(small).run('observe', { radius: 6 });
  assert.equal(none.ok, true);
  assert.deepEqual(none.data.entities, []);
  assert.equal(none.data.truncated, false);
});

test('observe：附近地标只报看得见的，树按原木类型泛化', async () => {
  const full = {
    '4,64,0': 'oak_log',
    '3,64,3': 'iron_ore',
    '0,64,4': 'coal_ore',
    '-3,64,3': 'water',
    '-4,64,0': 'crafting_table',
    '-3,64,-3': 'furnace',
    '0,64,-4': 'red_bed',
    '3,64,-3': 'chest',
  };
  const all = await makeL2(makeBot({ blocks: full })).run('observe', { radius: 6 });
  assert.equal(all.ok, true);
  assert.deepEqual(all.data.landmarks, [
    'tree', 'iron_ore', 'coal_ore', 'water', 'crafting_table', 'furnace', 'bed', 'chest',
  ]);

  const birch = await makeL2(makeBot({ blocks: { '0,64,2': 'birch_log' } })).run('observe', { radius: 6 });
  assert.deepEqual(birch.data.landmarks, ['tree']);

  const stripped = await makeL2(makeBot({ blocks: { '0,64,2': 'stripped_oak_log' } })).run('observe', { radius: 6 });
  assert.deepEqual(stripped.data.landmarks, []);

  const deepslate = await makeL2(makeBot({ blocks: { '0,64,2': 'deepslate_iron_ore' } })).run('observe', { radius: 6 });
  assert.deepEqual(deepslate.data.landmarks, ['iron_ore']);

  const hidden = wallAtZ({}, -2);
  hidden['0,64,-4'] = 'iron_ore';
  hidden['1,64,-4'] = 'chest';
  const behind = await makeL2(makeBot({ blocks: hidden })).run('observe', { radius: 6 });
  assert.deepEqual(behind.data.landmarks, []);

  const steward = {
    '2,64,0': 'wheat',
    '-2,64,0': 'barrel',
    '0,64,2': 'white_shulker_box',
    '0,64,-2': 'blast_furnace',
  };
  const extra = await makeL2(makeBot({ blocks: steward })).run('observe', { radius: 6 });
  assert.deepEqual(extra.data.landmarks, ['furnace', 'barrel', 'shulker_box', 'crops']);
});
