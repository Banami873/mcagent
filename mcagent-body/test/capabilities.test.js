'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createCapabilityExecutor, createObserver } = require('../src/capabilities');

const SCOPE = {
  regions: [{ id: 'work', min: { x: -5, y: 60, z: -5 }, max: { x: 5, y: 70, z: 5 } }],
  allow_discard: false,
};

function block(name, x = 0, y = 0, z = 0) {
  return { name, position: { x, y, z }, boundingBox: name === 'air' ? 'empty' : 'block' };
}

function makeHarness() {
  const blocks = new Map();
  const key = (x, y, z) => `${x},${y},${z}`;
  const set = (x, y, z, name) => blocks.set(key(x, y, z), block(name, x, y, z));
  set(0, 63, 0, 'stone');
  set(0, 64, 0, 'air');
  set(1, 64, 0, 'oak_log');
  set(2, 64, 0, 'dirt');
  set(3, 64, 0, 'bedrock');
  const items = [
    { name: 'dirt', count: 5 },
    { name: 'iron_axe', count: 1 },
    { name: 'stone', count: 3 },
  ];
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    heldItem: null,
    inventory: {
      items: () => items,
    },
    entities: {},
    blockAt(p) {
      return blocks.get(key(p.x, p.y, p.z)) || null;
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
    async dig(b) {
      set(b.position.x, b.position.y, b.position.z, 'air');
    },
    async placeBlock(ref, face) {
      const x = ref.position.x + face.x;
      const y = ref.position.y + face.y;
      const z = ref.position.z + face.z;
      set(x, y, z, bot.heldItem ? bot.heldItem.name : 'unknown');
    },
    attackCalls: 0,
    attack(e) {
      bot.attackCalls += 1;
      e._hits = (e._hits || 0) + 1;
      e.health -= 10;
      if (e.health <= 0) {
        e.dead = true;
        delete bot.entities[e.id];
      }
    },
    pathfinder: {
      bestHarvestTool(b) {
        return b.name === 'oak_log' ? { name: 'iron_axe', count: 1 } : null;
      },
      stop() {},
    },
  };
  const calls = [];
  const session = {
    bot,
    calls,
    state: 'connected',
    async move(opts) {
      calls.push(['move', opts]);
      const drops = Object.values(bot.entities).filter((e) => e.name === 'item');
      for (const d of drops) {
        if (Math.abs(d.position.x - opts.x) < 1 && Math.abs(d.position.z - opts.z) < 1) {
          bot.entity.position = { x: opts.x, y: opts.y, z: opts.z };
          delete bot.entities[d.id];
          const info = typeof d.getDroppedItem === 'function' ? d.getDroppedItem() : (d.item || d.droppedItem);
          if (info && info.name) {
            const count = Number(info.count) || 1;
            const stack = items.find((it) => it.name === info.name);
            if (stack) stack.count += count;
            else items.push({ name: info.name, count });
          }
        }
      }
      return { result: 'arrived', request_id: opts.request_id || null };
    },
    async flee() { calls.push(['flee']); return { fled: true }; },
    async swim(opts) { calls.push(['swim', opts]); return { result: 'arrived' }; },
    async walkThroughDoor(opts) { calls.push(['walk_through_door', opts]); return { result: 'passed' }; },
    async turn(x, y, z) { calls.push(['turn', x, y, z]); return { looked_at: { x, y, z } }; },
    async shield(opts) { calls.push(['shield', opts]); return { shield: 'shield', hold_ms: opts.hold_ms }; },
    async interact(x, y, z) { calls.push(['interact', x, y, z]); return { interacted: { x, y, z } }; },
    inventory() {
      calls.push(['inventory']);
      return { items: bot.inventory.items().map((it) => ({ ...it })), food: 18 };
    },
    async sortInventory() { calls.push(['sort']); return { sorted: { merges: 0 } }; },
    async equip(item, destination) {
      calls.push(['equip', item, destination]);
      bot.heldItem = { name: item, count: 1 };
      return { equipped: { name: item, destination }, inventory: { items: bot.inventory.items() } };
    },
    async toss(item, count) {
      calls.push(['toss', item, count]);
      const it = bot.inventory.items().find((i) => i.name === item);
      it.count -= count;
      return { tossed: { name: item, count }, inventory: { items: bot.inventory.items() } };
    },
    async eat(item) { calls.push(['eat', item]); return { ate: { name: item || 'bread' }, food_before: 18, food_after: 20 }; },
    stop() { calls.push(['stop']); return { stopped: true }; },
    follow(name) { calls.push(['follow', name]); return { following: true, player: name }; },
    status() { return { state: 'connected', self: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z } }; },
  };
  const exec = createCapabilityExecutor({ session, attackIntervalMs: 5 });
  return { bot, session, exec, set, blocks, key };
}

const meta = (signal, scope = SCOPE) => ({ signal, scope, run_id: 'r1' });

test('写方块需要授权区域且拒绝越界与受保护方块', async () => {
  const { exec } = makeHarness();
  await assert.rejects(() => exec.act('dig', { x: 1, y: 64, z: 0 }, meta(undefined, null)), (e) => e.code === 'out_of_scope');
  await assert.rejects(() => exec.act('dig', { x: 9, y: 64, z: 0 }, meta()), (e) => e.code === 'out_of_scope');
  await assert.rejects(() => exec.act('dig', { x: 3, y: 64, z: 0 }, meta()), (e) => e.code === 'protected_block');
});

test('dig 写后核对：方块变化才算成功；未变化报 verification_failed；取消不再继续', async () => {
  const { exec, set, bot } = makeHarness();
  const ok = await exec.act('dig', { x: 1, y: 64, z: 0 }, meta());
  assert.deepEqual(Object.keys(ok).sort(), ['ok', 'reason', 'state']);
  assert.equal(ok.ok, true);
  assert.equal(ok.reason, null);
  assert.equal('verified' in ok.state, false);
  assert.equal(ok.state.dig.before, 'oak_log');
  assert.equal(ok.state.dig.after, 'air');

  bot.dig = async () => {};
  set(1, 64, 0, 'oak_log');
  await assert.rejects(() => exec.act('dig', { x: 1, y: 64, z: 0 }, meta()), (e) => e.code === 'verification_failed');

  const ac = new AbortController();
  ac.abort('cancelled');
  await assert.rejects(() => exec.act('dig', { x: 1, y: 64, z: 0 }, meta(ac.signal)), (e) => e.code === 'cancelled');
});

test('dig 超出触及范围被拒绝（脚底与眼睛都够不到），举眼够得着的高处方块可挖', async () => {
  const { exec, set } = makeHarness();
  set(5, 70, 5, 'stone');
  await assert.rejects(() => exec.act('dig', { x: 5, y: 70, z: 5 }, meta()), (e) => e.code === 'out_of_range');
  // 正上方 y=69：脚距 5.5 超 4.5，但眼距约 3.9 在范围内（树冠高处从地面举眼可挖）
  set(0, 69, 0, 'stone');
  const high = await exec.act('dig', { x: 0, y: 69, z: 0 }, meta());
  assert.equal(high.ok, true);
  assert.equal(high.state.dig.after, 'air');
});

test('dig/select_tool 对需要工具的方块做前置检查：空手 no_tool，拿着镐子通过', async () => {
  const { exec, bot, blocks, key } = makeHarness();
  const stone = blocks.get(key(0, 63, 0));
  stone.harvestTools = { 100: true };
  stone.canHarvest = (type) => Boolean(stone.harvestTools[type]);

  await assert.rejects(
    () => exec.act('dig', { x: 0, y: 63, z: 0 }, meta()),
    (e) => e.code === 'no_tool' && e.detail && e.detail.required === 'pickaxe',
  );
  await assert.rejects(
    () => exec.act('select_tool', { x: 0, y: 63, z: 0 }, meta()),
    (e) => e.code === 'no_tool' && e.detail && e.detail.required === 'pickaxe',
  );
  assert.equal(blocks.get(key(0, 63, 0)).name, 'stone', '没有工具时不得挖掉方块');

  bot.heldItem = { name: 'wooden_pickaxe', type: 100 };
  const res = await exec.act('dig', { x: 0, y: 63, z: 0 }, meta());
  assert.equal(res.ok, true);
  assert.equal(res.state.dig.after, 'air');
});

test('place 依赖支持方块、核对主手物品与写后结果', async () => {
  const { exec, bot, set } = makeHarness();
  const base = meta();
  bot.entity.position = { x: 0, y: 64, z: -2 };
  bot.heldItem = { name: 'dirt', count: 5 };
  const res = await exec.act('place', { x: 0, y: 64, z: 0, against: 'down', item: 'dirt' }, base);
  assert.equal(res.ok, true);
  assert.equal(res.reason, null);
  assert.equal('verified' in res.state, false);
  assert.equal(res.state.placed.item, 'dirt');

  // 目标已被占用
  await assert.rejects(() => exec.act('place', { x: 0, y: 64, z: 0, against: 'down', item: 'dirt' }, base), (e) => e.code === 'target_occupied');
  // 没有依托
  set(0, 66, 4, 'air');
  await assert.rejects(() => exec.act('place', { x: 0, y: 66, z: 4, against: 'down', item: 'dirt' }, base), (e) => e.code === 'invalid_support');
  // 指定物品与主手不一致
  set(0, 65, 0, 'air');
  set(0, 64, 0, 'stone');
  await assert.rejects(
    () => exec.act('place', { x: 0, y: 65, z: 0, against: 'down', item: 'stone' }, base),
    (e) => e.code === 'wrong_item',
  );
  // 服务端未改变方块 -> 核对失败
  set(0, 65, 0, 'air');
  bot.placeBlock = async () => {};
  await assert.rejects(
    () => exec.act('place', { x: 0, y: 65, z: 0, against: 'down', item: 'dirt' }, base),
    (e) => e.code === 'verification_failed',
  );
});

test('place 放种子类物品按作物方块名核对，不按物品名误报', async () => {
  const { exec, bot, set, blocks, key } = makeHarness();
  const base = meta();
  bot.entity.position = { x: 0, y: 64, z: -2 };
  set(0, 63, 0, 'farmland');
  set(0, 64, 0, 'air');
  bot.inventory.items().push({ name: 'wheat_seeds', count: 4 }, { name: 'carrot', count: 3 });
  bot.placeBlock = async (ref, face) => {
    const x = ref.position.x + face.x;
    const y = ref.position.y + face.y;
    const z = ref.position.z + face.z;
    const name = bot.heldItem.name === 'wheat_seeds' ? 'wheat' : 'carrots';
    blocks.set(key(x, y, z), { name, position: { x, y, z }, boundingBox: 'empty' });
  };

  bot.heldItem = { name: 'wheat_seeds', count: 4 };
  const wheat = await exec.act('place', { x: 0, y: 64, z: 0, against: 'down', item: 'wheat_seeds' }, base);
  assert.equal(wheat.ok, true);
  assert.equal(wheat.state.placed.item, 'wheat_seeds');

  set(0, 64, 0, 'air');
  bot.heldItem = { name: 'carrot', count: 3 };
  const carrot = await exec.act('place', { x: 0, y: 64, z: 0, against: 'down', item: 'carrot' }, base);
  assert.equal(carrot.ok, true);
});

test('place 前置拒绝非可替换空碰撞箱方块占用，服务端拒绝映射为 target_occupied 并标出自己', async () => {
  const { exec, bot, set } = makeHarness();
  const base = meta();
  bot.heldItem = { name: 'dirt', count: 5 };

  // 白旗帜是空碰撞箱但服务端不允许直接替换
  bot.entity.position = { x: 0, y: 64, z: -2 };
  set(0, 64, 0, 'air');
  set(0, 64, 0, 'white_banner');
  await assert.rejects(
    () => exec.act('place', { x: 0, y: 64, z: 0, against: 'down', item: 'dirt' }, base),
    (e) => e.code === 'target_occupied' && e.detail && e.detail.block === 'white_banner',
  );

  // 前置通过但服务端仍拒绝：报目标占用并带上仍是哪个方块
  set(0, 64, 0, 'air');
  bot.placeBlock = async () => {
    throw new Error('Server refused to place dirt at (0, 64, 0): the block is still stone');
  };
  await assert.rejects(
    () => exec.act('place', { x: 0, y: 64, z: 0, against: 'down', item: 'dirt' }, base),
    (e) => e.code === 'target_occupied' && e.detail && e.detail.block === 'stone' && e.detail.refused === true,
  );

  // 角色站在目标格上导致服务端拒绝（still air）：标出是自己占位
  bot.entity.position = { x: 0, y: 64, z: 0 };
  bot.placeBlock = async () => {
    throw new Error('Server refused to place dirt at (0, 64, 0): the block is still air');
  };
  await assert.rejects(
    () => exec.act('place', { x: 0, y: 64, z: 0, against: 'down', item: 'dirt' }, base),
    (e) => e.code === 'target_occupied' && e.detail && e.detail.entity === 'self',
  );
});

test('select_tool 走上游 bestHarvestTool 并核对主手', async () => {
  const { exec, bot, session } = makeHarness();
  const res = await exec.act('select_tool', { x: 1, y: 64, z: 0 }, meta());
  assert.equal(res.state.tool, 'iron_axe');
  assert.equal(res.state.changed, true);
  assert.equal(res.reason, null);
  assert.equal(bot.heldItem.name, 'iron_axe');
  assert.deepEqual(session.calls.find((c) => c[0] === 'equip'), ['equip', 'iron_axe', 'hand']);
  const dirt = await exec.act('select_tool', { x: 2, y: 64, z: 0 }, meta());
  assert.equal(dirt.ok, true);
  assert.equal(dirt.state.tool, null);
  const required = await exec.act('select_tool', { x: 2, y: 64, z: 0, require_harvest: true }, meta());
  assert.equal(required.ok, false);
  assert.equal(required.reason, 'no_tool');
  assert.deepEqual(required.state, { tool: null, changed: false, block: 'dirt' });
  await assert.rejects(() => exec.act('select_tool', { x: 9, y: 64, z: 0 }, meta()), (e) => e.code === 'block_missing');

  bot.heldItem = null;
  session.equip = async () => {};
  await assert.rejects(() => exec.act('select_tool', { x: 1, y: 64, z: 0 }, meta()), (e) => e.code === 'verification_failed');
});

test('attack 只打防御半径内敌对生物，击杀后核对；拒绝玩家与被动生物', async () => {
  const { exec, bot, session } = makeHarness();
  bot.entities = { 7: { id: 7, name: 'zombie', type: 'mob', position: { x: 2, y: 64, z: 0 }, health: 20 } };
  const ok = await exec.act('attack', { entity_id: 7 }, meta());
  assert.equal(ok.state.killed, true);
  assert.equal(ok.state.swings, 2);
  assert.equal('verified' in ok.state, false);
  assert.ok(bot.attackCalls >= 2);

  bot.entities = { 8: { id: 8, name: 'Alex', type: 'player', username: 'Alex', position: { x: 1, y: 64, z: 0 }, health: 20 } };
  await assert.rejects(() => exec.act('attack', { entity_id: 8 }, meta()), (e) => e.code === 'protected_target');
  bot.entities = { 9: { id: 9, name: 'pig', type: 'mob', position: { x: 1, y: 64, z: 0 }, health: 10 } };
  await assert.rejects(() => exec.act('attack', { entity_id: 9 }, meta()), (e) => e.code === 'protected_target');
  bot.entities = { 10: { id: 10, name: 'creeper', type: 'mob', position: { x: 5, y: 64, z: 0 }, health: 20 } };
  await assert.rejects(() => exec.act('attack', { entity_id: 10 }, meta()), (e) => e.code === 'out_of_range');

  // 取消后不再挥击
  bot.entities = { 11: { id: 11, name: 'zombie', type: 'mob', position: { x: 1, y: 64, z: 0 }, health: 100 } };
  const ac = new AbortController();
  const before = bot.attackCalls;
  const pending = exec.act('attack', { entity_id: 11, timeout_ms: 5000 }, meta(ac.signal));
  setTimeout(() => ac.abort('preempted'), 15);
  await assert.rejects(() => pending, (e) => e.code === 'preempted');
  const atAbort = bot.attackCalls;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bot.attackCalls, atAbort, '取消后不应继续攻击');
  assert.ok(atAbort - before >= 1);
});

test('collect 走近掉落物后等背包数量确认；实体消失但数量未涨只标未确认', async () => {
  const { exec, bot, session } = makeHarness();
  bot.entities = {
    20: { id: 20, name: 'item', position: { x: 1, y: 64, z: 0 }, getDroppedItem: () => ({ name: 'dirt', count: 1 }) },
    21: { id: 21, name: 'item', position: { x: 2, y: 64, z: 0 }, getDroppedItem: () => ({ name: 'stone', count: 2 }) },
  };
  const res = await exec.act('collect', { x: 0, y: 64, z: 0, radius: 4, count: 2 }, meta());
  assert.deepEqual(res.state.collected, [20, 21]);
  assert.equal(res.state.via, 'move');
  assert.equal(res.state.confirmed, true);
  assert.equal('verified' in res.state, false);
  const counts = Object.fromEntries(res.state.inventory_after.items.map((it) => [it.name, it.count]));
  assert.equal(counts.dirt, 6);
  assert.equal(counts.stone, 5);
  const moves = session.calls.filter((c) => c[0] === 'move');
  assert.equal(moves.length, 2);
});

test('collect 背包数量晚到能等到证据；一直不到与无掉落物都不抛错', async () => {
  const { exec, bot, session } = makeHarness();
  bot.entities = {
    30: { id: 30, name: 'item', position: { x: 1, y: 64, z: 0 }, getDroppedItem: () => ({ name: 'dirt', count: 1 }) },
  };
  session.move = async (opts) => {
    session.calls.push(['move', opts]);
    delete bot.entities[30];
    setTimeout(() => {
      const stack = bot.inventory.items().find((it) => it.name === 'dirt');
      stack.count += 1;
    }, 120);
    return { result: 'arrived' };
  };
  const late = await exec.act('collect', { x: 0, y: 64, z: 0, radius: 4, count: 1 }, meta());
  assert.deepEqual(late.state.collected, [30]);
  assert.equal(late.state.confirmed, true);
  assert.equal(late.state.inventory_after.items.find((it) => it.name === 'dirt').count, 6);

  // 实体消失但背包始终不涨（自然消失或被抢）：不抛错，只标未确认
  bot.entities = {
    31: { id: 31, name: 'item', position: { x: 1, y: 64, z: 0 }, getDroppedItem: () => ({ name: 'dirt', count: 1 }) },
  };
  session.move = async (opts) => {
    session.calls.push(['move', opts]);
    delete bot.entities[31];
    return { result: 'arrived' };
  };
  const miss = await exec.act('collect', { x: 0, y: 64, z: 0, radius: 4, count: 1 }, meta());
  assert.deepEqual(miss.state.collected, [31]);
  assert.equal(miss.state.confirmed, false);
  assert.equal(miss.state.inventory_after.items.find((it) => it.name === 'dirt').count, 6);

  // 没有掉落物：collected 为空、不抛错，无期望增量视为已确认
  bot.entities = {};
  const empty = await exec.act('collect', { x: 0, y: 64, z: 0, radius: 4, count: 1 }, meta());
  assert.deepEqual(empty.state.collected, []);
  assert.equal(empty.state.confirmed, true);

  await assert.rejects(() => exec.act('collect', { x: 9, y: 64, z: 0 }, meta()), (e) => e.code === 'out_of_scope');
  await assert.rejects(() => exec.act('collect', { x: 0, y: 64, z: 0, radius: 0 }, meta()), (e) => e.code === 'invalid_params');
});

test('collect 掉落物实体晚到时短暂等待后再拾取', async () => {
  const { exec, bot } = makeHarness();
  bot.entities = {};
  setTimeout(() => {
    bot.entities[40] = {
      id: 40, name: 'item', position: { x: 1, y: 64, z: 0 }, getDroppedItem: () => ({ name: 'dirt', count: 1 }),
    };
  }, 150);
  const res = await exec.act('collect', { x: 0, y: 64, z: 0, radius: 4, count: 1 }, meta());
  assert.deepEqual(res.state.collected, [40]);
  assert.equal(res.state.confirmed, true);
  assert.equal(res.state.inventory_after.items.find((it) => it.name === 'dirt').count, 6);
});

test('toss 未授权不得丢弃，授权后核对数量；move 取消会停止会话', async () => {
  const { exec, bot, session } = makeHarness();
  await assert.rejects(() => exec.act('toss', { item: 'dirt', count: 2 }, meta()), (e) => e.code === 'discard_not_allowed');
  const ok = await exec.act('toss', { item: 'dirt', count: 2 }, meta(undefined, { ...SCOPE, allow_discard: true }));
  assert.equal(ok.ok, true);
  assert.equal('verified' in ok.state, false);
  assert.equal(bot.inventory.items().find((i) => i.name === 'dirt').count, 3);

  let release;
  session.move = () => new Promise((resolve) => { release = resolve; });
  const ac = new AbortController();
  const pending = exec.act('move', { x: 1, y: 64, z: 1 }, meta(ac.signal));
  setTimeout(() => { ac.abort('preempted'); release({ result: 'stopped' }); }, 10);
  await assert.rejects(() => pending, (e) => e.code === 'preempted');
  assert.ok(session.calls.some((c) => c[0] === 'stop' && c[1] === undefined) || session.calls.filter((c) => c[0] === 'stop').length >= 1);
});

test('move 时限：params.timeout_ms 优先，其次 meta.timeout_ms，都没有就不下发；上限 600000', async () => {
  const { exec, session } = makeHarness();
  const lastMove = () => session.calls.filter((c) => c[0] === 'move').pop()[1];

  await exec.act('move', { x: 1, y: 64, z: 1 }, meta());
  assert.equal(lastMove().timeout_ms, undefined);

  await exec.act('move', { x: 1, y: 64, z: 1 }, { ...meta(), timeout_ms: 65000 });
  assert.equal(lastMove().timeout_ms, 65000);

  await exec.act('move', { x: 1, y: 64, z: 1, timeout_ms: 1200 }, { ...meta(), timeout_ms: 65000 });
  assert.equal(lastMove().timeout_ms, 1200);

  await exec.act('move', { x: 1, y: 64, z: 1 }, { ...meta(), timeout_ms: 900000 });
  assert.equal(lastMove().timeout_ms, 600000);

  await assert.rejects(
    () => exec.act('move', { x: 1, y: 64, z: 1 }, { ...meta(), timeout_ms: -1 }),
    (e) => e.code === 'invalid_params',
  );
});

test('scan 只在授权区域内按方块名/正则扫描，拒绝无区域、越界、过大与取消', async () => {
  const { exec, set } = makeHarness();
  set(2, 64, 1, 'oak_log');
  set(3, 64, 1, 'birch_log');
  set(8, 64, 0, 'oak_log'); // 超出 SCOPE 的 x<=5
  const box = { min: { x: -4, y: 63, z: -4 }, max: { x: 4, y: 65, z: 4 } };

  const named = await exec.act('scan', { ...box, blocks: ['oak_log'] }, meta());
  assert.deepEqual(
    named.state.blocks.map((b) => [b.x, b.y, b.z, b.name]).sort(),
    [[1, 64, 0, 'oak_log'], [2, 64, 1, 'oak_log']].sort(),
  );
  assert.equal(named.state.complete, true);

  const patterned = await exec.act('scan', { ...box, pattern: '^(oak|birch)_log$' }, meta());
  assert.deepEqual(
    patterned.state.blocks.map((b) => b.name).sort(),
    ['birch_log', 'oak_log', 'oak_log'],
  );

  await assert.rejects(
    () => exec.act('scan', { ...box, blocks: ['oak_log'] }, meta(undefined, null)),
    (e) => e.code === 'out_of_scope',
  );
  await assert.rejects(
    () => exec.act('scan', { min: { x: 0, y: 63, z: 0 }, max: { x: 8, y: 65, z: 4 }, blocks: ['oak_log'] }, meta()),
    (e) => e.code === 'out_of_scope',
  );
  const hugeScope = { regions: [{ id: 'huge', min: { x: -100, y: 0, z: -100 }, max: { x: 100, y: 100, z: 100 } }] };
  await assert.rejects(
    () => exec.act('scan', { min: { x: -60, y: 60, z: -60 }, max: { x: 60, y: 70, z: 60 }, blocks: ['oak_log'] }, meta(undefined, hugeScope)),
    (e) => e.code === 'region_too_large',
  );
  await assert.rejects(
    () => exec.act('scan', { ...box, blocks: [] }, meta()),
    (e) => e.code === 'invalid_params',
  );
  await assert.rejects(
    () => exec.act('scan', { ...box, pattern: '(' }, meta()),
    (e) => e.code === 'invalid_params',
  );
  const ac = new AbortController();
  ac.abort('cancelled');
  await assert.rejects(
    () => exec.act('scan', { ...box, blocks: ['oak_log'] }, meta(ac.signal)),
    (e) => e.code === 'cancelled',
  );
});

test('interact 交互后等方块属性变化确认；拉杆/门翻转、按钮瞬态、未变化只标未确认', async () => {
  const { exec, session, blocks, key } = makeHarness();
  const lever = {
    name: 'lever',
    position: { x: 0, y: 65, z: 0 },
    powered: false,
    getProperties() { return { powered: this.powered, face: 'floor' }; },
  };
  blocks.set(key(0, 65, 0), lever);
  session.interact = async (x, y, z) => {
    session.calls.push(['interact', x, y, z]);
    setTimeout(() => { lever.powered = true; }, 120);
    return { interacted: { x, y, z } };
  };
  const res = await exec.act('interact', { x: 0, y: 65, z: 0 }, meta());
  assert.equal(res.ok, true);
  assert.equal(res.state.changed, true);
  assert.equal(res.state.confirmed, true);
  assert.equal(res.state.state_before.powered, false);
  assert.equal(res.state.state_after.powered, true);
  assert.deepEqual(res.state.interacted, { x: 0, y: 65, z: 0 });
  assert.equal('verified' in res.state, false);

  // 按钮瞬态：窗口内短暂 powered=true 后回弹，捕获到即可确认
  const button = {
    name: 'stone_button',
    position: { x: 1, y: 65, z: 0 },
    powered: false,
    getProperties() { return { powered: this.powered }; },
  };
  blocks.set(key(1, 65, 0), button);
  session.interact = async (x, y, z) => {
    session.calls.push(['interact', x, y, z]);
    setTimeout(() => { button.powered = true; }, 60);
    setTimeout(() => { button.powered = false; }, 140);
    return { interacted: { x, y, z } };
  };
  const buttonRes = await exec.act('interact', { x: 1, y: 65, z: 0 }, meta());
  assert.equal(buttonRes.state.confirmed, true);
  assert.equal(buttonRes.state.changed, true);
  assert.equal(buttonRes.state.state_after.powered, true);

  // 门本来就开着，交互后关上也算翻转
  const door = {
    name: 'oak_door',
    position: { x: 2, y: 65, z: 0 },
    open: true,
    getProperties() { return { open: this.open }; },
  };
  blocks.set(key(2, 65, 0), door);
  session.interact = async (x, y, z) => {
    session.calls.push(['interact', x, y, z]);
    setTimeout(() => { door.open = false; }, 80);
    return { interacted: { x, y, z } };
  };
  const doorRes = await exec.act('interact', { x: 2, y: 65, z: 0 }, meta());
  assert.equal(doorRes.state.confirmed, true);
  assert.equal(doorRes.state.state_before.open, true);
  assert.equal(doorRes.state.state_after.open, false);

  // 一直没变化：不抛错，confirmed:false
  const stillLever = {
    name: 'lever',
    position: { x: 3, y: 65, z: 0 },
    powered: false,
    getProperties() { return { powered: this.powered }; },
  };
  blocks.set(key(3, 65, 0), stillLever);
  session.interact = async (x, y, z) => {
    session.calls.push(['interact', x, y, z]);
    return { interacted: { x, y, z } };
  };
  const unchanged = await exec.act('interact', { x: 3, y: 65, z: 0 }, meta());
  assert.equal(unchanged.state.changed, false);
  assert.equal(unchanged.state.confirmed, false);
  assert.deepEqual(unchanged.state.state_after, unchanged.state.state_before);
});

test('interact 无属性时退回 stateId 比对；原有区域/范围/方块存在检查仍抛错', async () => {
  const { exec, session, blocks, key } = makeHarness();
  const trapdoor = { name: 'oak_trapdoor', position: { x: 0, y: 65, z: 0 }, stateId: 10 };
  blocks.set(key(0, 65, 0), trapdoor);
  session.interact = async (x, y, z) => {
    session.calls.push(['interact', x, y, z]);
    setTimeout(() => { trapdoor.stateId = 11; }, 100);
    return { interacted: { x, y, z } };
  };
  const res = await exec.act('interact', { x: 0, y: 65, z: 0 }, meta());
  assert.equal(res.state.confirmed, true);
  assert.equal(res.state.state_before.stateId, 10);
  assert.equal(res.state.state_after.stateId, 11);

  await assert.rejects(() => exec.act('interact', { x: 9, y: 65, z: 0 }, meta()), (e) => e.code === 'out_of_scope');
  await assert.rejects(() => exec.act('interact', { x: 0, y: 66, z: 0 }, meta()), (e) => e.code === 'block_missing');
  blocks.set(key(4, 69, 4), { name: 'lever', position: { x: 4, y: 69, z: 4 }, getProperties() { return { powered: false }; } });
  await assert.rejects(() => exec.act('interact', { x: 4, y: 69, z: 4 }, meta()), (e) => e.code === 'out_of_range');
});

test('follow 发起后在短窗口内确认靠近或到位；未靠近只标未确认且继续跟随', async () => {
  const { exec, bot, session } = makeHarness();
  bot.entity.position = { x: 0, y: 64, z: 0 };
  bot.players = { Alex: { entity: { position: { x: 10, y: 64, z: 0 } } } };
  let followOpts = null;
  session.follow = async (name, opts) => {
    followOpts = opts;
    session.calls.push(['follow', name]);
    return { following: true, player: name };
  };

  setTimeout(() => { bot.players.Alex.entity.position = { x: 8.5, y: 64, z: 0 }; }, 120);
  const closer = await exec.act('follow', { player: 'Alex', range: 2, timeout_ms: 5000 }, meta());
  assert.equal(closer.ok, true);
  assert.equal(closer.state.following, true);
  assert.equal(closer.state.player, 'Alex');
  assert.equal(closer.state.range, 2);
  assert.equal(closer.state.distance_before, 10);
  assert.equal(closer.state.distance_after, 8.5);
  assert.equal(closer.state.arrived, false);
  assert.equal(closer.state.confirmed, true);
  assert.equal(followOpts.timeout_ms, 5000);
  assert.equal(session.calls.some((c) => c[0] === 'stop'), false, '确认窗口结束不应停止后台跟随');

  // 到位：distance_after <= range
  bot.players.Alex.entity.position = { x: 4, y: 64, z: 0 };
  setTimeout(() => { bot.players.Alex.entity.position = { x: 1.5, y: 64, z: 0 }; }, 100);
  const arrived = await exec.act('follow', { player: 'Alex', range: 2, timeout_ms: 5000 }, meta());
  assert.equal(arrived.state.arrived, true);
  assert.equal(arrived.state.confirmed, true);
  assert.ok(arrived.state.distance_after <= 2);

  // 一直没靠近：窗口结束标未确认，不抛错；默认窗口明显短于 follow 的 60s 超时
  bot.players.Alex.entity.position = { x: 30, y: 64, z: 0 };
  const started = Date.now();
  const stuck = await exec.act('follow', { player: 'Alex', range: 2 }, meta());
  const elapsed = Date.now() - started;
  assert.equal(stuck.state.following, true);
  assert.equal(stuck.state.confirmed, false);
  assert.equal(stuck.state.arrived, false);
  assert.equal(followOpts.timeout_ms, 60000);
  assert.ok(elapsed >= 1300 && elapsed < 3000, `确认窗口应约 1.5s，实际 ${elapsed}ms`);
  assert.equal(session.calls.some((c) => c[0] === 'stop'), false);

  // timeout_ms 小于确认窗口时窗口不超过 timeout_ms
  const shortStart = Date.now();
  const short = await exec.act('follow', { player: 'Alex', range: 2, timeout_ms: 200 }, meta());
  assert.equal(short.state.confirmed, false);
  assert.ok(Date.now() - shortStart < 1200);

  await assert.rejects(() => exec.act('follow', {}, meta()), (e) => e.code === 'invalid_params');
  await assert.rejects(() => exec.act('follow', { player: 'Alex', range: 0 }, meta()), (e) => e.code === 'invalid_params');
});

test('follow 确认窗口内被取消会停止跟随，且不误停其他 motion', async () => {
  const { exec, bot, session } = makeHarness();
  bot.players = { Alex: { entity: { position: { x: 20, y: 64, z: 0 } } } };
  session.follow = async (name) => {
    session.calls.push(['follow', name]);
    return { following: true, player: name };
  };
  session.motion = { type: 'follow' };
  const ac = new AbortController();
  const pending = exec.act('follow', { player: 'Alex', range: 2, timeout_ms: 60000 }, meta(ac.signal));
  setTimeout(() => ac.abort('cancelled'), 80);
  await assert.rejects(() => pending, (e) => e.code === 'cancelled');
  assert.ok(session.calls.some((c) => c[0] === 'stop'), '取消后应停止跟随');

  // 若当前 motion 已不是 follow（跟随已结束、别的动作在跑），取消不应误停
  session.calls.length = 0;
  session.motion = { type: 'move' };
  const ac2 = new AbortController();
  const pending2 = exec.act('follow', { player: 'Alex', range: 2, timeout_ms: 60000 }, meta(ac2.signal));
  setTimeout(() => ac2.abort('preempted'), 80);
  await assert.rejects(() => pending2, (e) => e.code === 'preempted');
  assert.equal(session.calls.some((c) => c[0] === 'stop'), false);
});

test('eat 核对食物消耗：晚到的数量减少/饱食度上升可确认，无变化只标未确认', async () => {
  const { exec, bot, session } = makeHarness();
  bot.food = 18;
  const bread = { name: 'bread', count: 2 };
  bot.inventory.items().push(bread);
  session.eat = async (item) => {
    session.calls.push(['eat', item]);
    setTimeout(() => { bread.count -= 1; bot.food += 4; }, 120);
    return { ate: { name: item || 'bread', count: 1 }, food_before: 18, food_after: 18 };
  };
  const res = await exec.act('eat', {}, meta());
  assert.equal(res.state.confirmed, true);
  assert.equal(res.state.food_after, 22);
  assert.equal(res.state.ate.name, 'bread');
  assert.deepEqual(session.calls.find((c) => c[0] === 'eat'), ['eat', null]);

  // 服务端一直没扣食物也没涨饱食度：不抛错，confirmed:false
  bot.food = 18;
  const apple = { name: 'apple', count: 1 };
  bot.inventory.items().push(apple);
  session.eat = async (item) => {
    session.calls.push(['eat', item]);
    return { ate: { name: item || 'apple', count: 1 }, food_before: 18, food_after: 18 };
  };
  const miss = await exec.act('eat', { item: 'apple' }, meta());
  assert.equal(miss.state.confirmed, false);
  assert.equal(miss.state.food_after, 18);
});

test('sort 回读背包与预期对照给 confirmed，保持 merges/clicks 字段', async () => {
  const { exec, session } = makeHarness();
  const beforeInv = { items: [{ slot: 9, name: 'dirt', count: 5, metadata: null }, { slot: 10, name: 'dirt', count: 3, metadata: null }, { slot: 11, name: 'stone', count: 3, metadata: null }] };
  const afterInv = { items: [{ slot: 9, name: 'dirt', count: 8, metadata: null }, { slot: 10, name: 'stone', count: 3, metadata: null }] };
  let readback = afterInv;
  let reads = 0;
  session.inventory = () => {
    reads += 1;
    const source = reads === 1 ? beforeInv : readback;
    return { items: source.items.map((it) => ({ ...it })), food: 18 };
  };
  session.sortInventory = async () => {
    session.calls.push(['sort']);
    return { sorted: { merges: 2, clicks: 5 }, inventory: afterInv };
  };
  const ok = await exec.act('sort', {}, meta());
  assert.equal(ok.state.confirmed, true);
  assert.deepEqual(ok.state.sorted, { merges: 2, clicks: 5 });
  assert.deepEqual(ok.state.inventory, afterInv);

  // 回读仍是整理前状态（服务端未同步/点击落空）：confirmed:false，不抛错
  reads = 0;
  readback = beforeInv;
  const stale = await exec.act('sort', {}, meta());
  assert.equal(stale.state.confirmed, false);
  assert.deepEqual(stale.state.sorted, { merges: 2, clicks: 5 });
});

test('observer 汇总状态与背包', async () => {
  const obs = createObserver({ session: { status: () => ({ state: 'connected' }), inventory: () => ({ items: [], food: 20 }) } });
  const seen = await obs({});
  assert.equal(seen.status.state, 'connected');
  assert.deepEqual(seen.inventory, { items: [], food: 20 });
});

test('place 按“眼睛→依托方块中心”校验触及范围，支持多候选面与 allow_fluid 替换水格', async () => {
  const { exec, bot, set } = makeHarness();
  const base = meta();
  bot.heldItem = { name: 'dirt', count: 5 };

  // 眼睛在脚上方 1.62 格；依托 (0,62,0) 中心距眼 3.2 格，可达
  set(0, 62, 0, 'stone');
  set(0, 63, 0, 'air');
  const near = await exec.act('place', { x: 0, y: 63, z: 0, against: 'down', item: 'dirt' }, base);
  assert.equal(near.state.placed.face, 'down');
  assert.ok(near.state.placed.distance < 4);

  // 依托 (4,63,4) 中心距眼约 6.7 格：超眼距直接拒绝，不发放置包
  set(4, 63, 4, 'stone');
  set(4, 64, 4, 'air');
  let sent = 0;
  const origPlace = bot.placeBlock;
  bot.placeBlock = async (...args) => { sent += 1; return origPlace.apply(bot, args); };
  await assert.rejects(
    () => exec.act('place', { x: 4, y: 64, z: 4, against: 'down', item: 'dirt' }, base),
    (e) => e.code === 'out_of_range' && e.detail && e.detail.reach === 5.3,
  );
  assert.equal(sent, 0, '超距不应下发放置包');
  bot.placeBlock = origPlace;

  // against 列表：down 无依托时改用侧向实心面（东侧 (1,63,0)）
  set(0, 62, 0, 'air');
  set(0, 63, 0, 'air');
  set(1, 63, 0, 'stone');
  const side = await exec.act('place', { x: 0, y: 63, z: 0, against: ['down', 'east'], item: 'dirt' }, base);
  assert.equal(side.state.placed.face, 'east');
  assert.equal(side.state.placed.item, 'dirt');

  // 目标格是水：默认按占用拒绝；allow_fluid 时可替换
  set(0, 62, 0, 'stone');
  set(0, 63, 0, 'water');
  await assert.rejects(
    () => exec.act('place', { x: 0, y: 63, z: 0, against: 'down', item: 'dirt' }, base),
    (e) => e.code === 'target_occupied',
  );
  const replaced = await exec.act('place', { x: 0, y: 63, z: 0, against: 'down', item: 'dirt', allow_fluid: true }, base);
  assert.equal(replaced.ok, true);
  assert.equal(replaced.state.placed.item, 'dirt');

  // 不传 item：即使主手有物品也按参数缺失拒绝
  set(0, 63, 0, 'air');
  await assert.rejects(
    () => exec.act('place', { x: 0, y: 63, z: 0, against: 'down' }, base),
    (e) => e.code === 'invalid_params',
  );

  await assert.rejects(
    () => exec.act('place', { x: 0, y: 63, z: 0, against: ['bogus'] }, base),
    (e) => e.code === 'invalid_params',
  );
  await assert.rejects(
    () => exec.act('place', { x: 0, y: 63, z: 0, against: 'down', allow_fluid: 'yes' }, base),
    (e) => e.code === 'invalid_params',
  );
});

test('move 支持 avoid_water 透传；move 目标可按方块中心给坐标', async () => {
  const { exec, session } = makeHarness();
  const lastMove = () => session.calls.filter((c) => c[0] === 'move').pop()[1];

  await exec.act('move', { x: 2.5, y: 64, z: 3.5, range: 0, avoid_water: true }, meta());
  assert.equal(lastMove().avoid_water, true);
  assert.equal(lastMove().x, 2.5);

  await exec.act('move', { x: 1, y: 64, z: 1 }, meta());
  assert.equal(lastMove().avoid_water, undefined);

  await assert.rejects(
    () => exec.act('move', { x: 1, y: 64, z: 1, avoid_water: 'yes' }, meta()),
    (e) => e.code === 'invalid_params',
  );
});
