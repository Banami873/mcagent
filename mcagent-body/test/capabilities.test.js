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
  assert.equal(ok.ok, true);
  assert.equal(ok.verified, true);
  assert.equal(ok.dig.before, 'oak_log');
  assert.equal(ok.dig.after, 'air');

  bot.dig = async () => {};
  set(1, 64, 0, 'oak_log');
  await assert.rejects(() => exec.act('dig', { x: 1, y: 64, z: 0 }, meta()), (e) => e.code === 'verification_failed');

  const ac = new AbortController();
  ac.abort('cancelled');
  await assert.rejects(() => exec.act('dig', { x: 1, y: 64, z: 0 }, meta(ac.signal)), (e) => e.code === 'cancelled');
});

test('dig 超出触及范围被拒绝', async () => {
  const { exec, set } = makeHarness();
  set(5, 70, 5, 'stone');
  await assert.rejects(() => exec.act('dig', { x: 5, y: 70, z: 5 }, meta()), (e) => e.code === 'out_of_range');
});

test('place 依赖支持方块、核对主手物品与写后结果', async () => {
  const { exec, bot, set } = makeHarness();
  const base = meta();
  bot.heldItem = { name: 'dirt', count: 5 };
  const res = await exec.act('place', { x: 0, y: 64, z: 0, against: 'down' }, base);
  assert.equal(res.ok, true);
  assert.equal(res.verified, true);
  assert.equal(res.placed.item, 'dirt');

  // 目标已被占用
  await assert.rejects(() => exec.act('place', { x: 0, y: 64, z: 0, against: 'down' }, base), (e) => e.code === 'target_occupied');
  // 没有依托
  set(0, 66, 4, 'air');
  await assert.rejects(() => exec.act('place', { x: 0, y: 66, z: 4, against: 'down' }, base), (e) => e.code === 'invalid_support');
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
    () => exec.act('place', { x: 0, y: 65, z: 0, against: 'down' }, base),
    (e) => e.code === 'verification_failed',
  );
});

test('select_tool 走上游 bestHarvestTool 并核对主手', async () => {
  const { exec, bot, session } = makeHarness();
  const res = await exec.act('select_tool', { x: 1, y: 64, z: 0 }, meta());
  assert.equal(res.tool, 'iron_axe');
  assert.equal(res.changed, true);
  assert.equal(bot.heldItem.name, 'iron_axe');
  assert.deepEqual(session.calls.find((c) => c[0] === 'equip'), ['equip', 'iron_axe', 'hand']);
  const dirt = await exec.act('select_tool', { x: 2, y: 64, z: 0 }, meta());
  assert.equal(dirt.tool, null);
  await assert.rejects(() => exec.act('select_tool', { x: 9, y: 64, z: 0 }, meta()), (e) => e.code === 'block_missing');

  bot.heldItem = null;
  session.equip = async () => {};
  await assert.rejects(() => exec.act('select_tool', { x: 1, y: 64, z: 0 }, meta()), (e) => e.code === 'verification_failed');
});

test('attack 只打防御半径内敌对生物，击杀后核对；拒绝玩家与被动生物', async () => {
  const { exec, bot, session } = makeHarness();
  bot.entities = { 7: { id: 7, name: 'zombie', type: 'mob', position: { x: 2, y: 64, z: 0 }, health: 20 } };
  const ok = await exec.act('attack', { entity_id: 7 }, meta());
  assert.equal(ok.killed, true);
  assert.equal(ok.swings, 2);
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

test('collect 走近掉落物并核对实体消失', async () => {
  const { exec, bot, session } = makeHarness();
  bot.entities = {
    20: { id: 20, name: 'item', position: { x: 1, y: 64, z: 0 } },
    21: { id: 21, name: 'item', position: { x: 2, y: 64, z: 0 } },
  };
  const res = await exec.act('collect', { x: 0, y: 64, z: 0, radius: 4, count: 2 }, meta());
  assert.deepEqual(res.collected, [20, 21]);
  assert.equal(res.verified, true);
  const moves = session.calls.filter((c) => c[0] === 'move');
  assert.equal(moves.length, 2);
});

test('toss 未授权不得丢弃，授权后核对数量；move 取消会停止会话', async () => {
  const { exec, bot, session } = makeHarness();
  await assert.rejects(() => exec.act('toss', { item: 'dirt', count: 2 }, meta()), (e) => e.code === 'discard_not_allowed');
  const ok = await exec.act('toss', { item: 'dirt', count: 2 }, meta(undefined, { ...SCOPE, allow_discard: true }));
  assert.equal(ok.verified, true);
  assert.equal(bot.inventory.items().find((i) => i.name === 'dirt').count, 3);

  let release;
  session.move = () => new Promise((resolve) => { release = resolve; });
  const ac = new AbortController();
  const pending = exec.act('move', { x: 1, y: 64, z: 1 }, meta(ac.signal));
  setTimeout(() => { ac.abort('preempted'); release({ result: 'stopped' }); }, 10);
  await assert.rejects(() => pending, (e) => e.code === 'preempted');
  assert.ok(session.calls.some((c) => c[0] === 'stop' && c[1] === undefined) || session.calls.filter((c) => c[0] === 'stop').length >= 1);
});

test('scan 只在授权区域内按方块名/正则扫描，拒绝无区域、越界、过大与取消', async () => {
  const { exec, set } = makeHarness();
  set(2, 64, 1, 'oak_log');
  set(3, 64, 1, 'birch_log');
  set(8, 64, 0, 'oak_log'); // 超出 SCOPE 的 x<=5
  const box = { min: { x: -4, y: 63, z: -4 }, max: { x: 4, y: 65, z: 4 } };

  const named = await exec.act('scan', { ...box, blocks: ['oak_log'] }, meta());
  assert.deepEqual(
    named.blocks.map((b) => [b.x, b.y, b.z, b.name]).sort(),
    [[1, 64, 0, 'oak_log'], [2, 64, 1, 'oak_log']].sort(),
  );
  assert.equal(named.complete, true);

  const patterned = await exec.act('scan', { ...box, pattern: '^(oak|birch)_log$' }, meta());
  assert.deepEqual(
    patterned.blocks.map((b) => b.name).sort(),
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

test('interact 校验区域与触及范围；observer 汇总状态与背包', async () => {
  const { exec, set } = makeHarness();
  set(0, 65, 0, 'lever');
  const res = await exec.act('interact', { x: 0, y: 65, z: 0 }, meta());
  assert.equal(res.verified, true);
  await assert.rejects(() => exec.act('interact', { x: 9, y: 65, z: 0 }, meta()), (e) => e.code === 'out_of_scope');

  const obs = createObserver({ session: { status: () => ({ state: 'connected' }), inventory: () => ({ items: [], food: 20 }) } });
  const seen = await obs({});
  assert.equal(seen.status.state, 'connected');
  assert.deepEqual(seen.inventory, { items: [], food: 20 });
});
