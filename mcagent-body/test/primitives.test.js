'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { selectTool } = require('../src/primitives/tool');
const { lookAt } = require('../src/primitives/look');
const { attack } = require('../src/primitives/combat');
const { collectDrops } = require('../src/primitives/collect');
const { eat } = require('../src/primitives/food');
const { equipArmor } = require('../src/primitives/armor');
const { reasonOf } = require('../src/primitives/reasons');

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('select_tool 优先用 mineflayer-tool 的 equipForBlock 并核对主手变化', async () => {
  const calls = [];
  const bot = {
    heldItem: { name: 'dirt' },
    tool: {
      async equipForBlock(block, opts) {
        calls.push({ block: block.name, opts });
        bot.heldItem = { name: 'iron_axe' };
      },
    },
  };
  const res = await selectTool(bot, null, { name: 'oak_log' }, { requireHarvest: true });
  assert.equal(res.tool, 'iron_axe');
  assert.equal(res.changed, true);
  assert.equal(res.block, 'oak_log');
  assert.deepEqual(calls, [{ block: 'oak_log', opts: { requireHarvest: true, getFromChest: false } }]);
});

test('select_tool 在插件抛 NoItem 时返回 no_tool 而不抛错；无插件时回退 pathfinder', async () => {
  const noToolBot = {
    heldItem: null,
    tool: { async equipForBlock() { const e = new Error('NoItem'); e.code = 'NoItem'; throw e; } },
  };
  const first = await selectTool(noToolBot, null, { name: 'stone' });
  assert.deepEqual({ tool: first.tool, changed: first.changed, reason: first.reason }, { tool: null, changed: false, reason: 'no_tool' });

  const equipped = [];
  const fallbackBot = {
    heldItem: null,
    pathfinder: { bestHarvestTool: () => ({ name: 'stone_pickaxe' }) },
  };
  const session = {
    async equip(item, dest) {
      equipped.push([item, dest]);
      fallbackBot.heldItem = { name: item };
      return { equipped: { name: item, destination: dest }, inventory: { items: [] } };
    },
  };
  const res = await selectTool(fallbackBot, session, { name: 'stone' });
  assert.equal(res.tool, 'stone_pickaxe');
  assert.equal(res.changed, true);
  assert.deepEqual(equipped, [['stone_pickaxe', 'hand']]);
});

test('look_at 调用 mineflayer 内置 bot.lookAt', async () => {
  const targets = [];
  const bot = { async lookAt(p, force) { targets.push([p.x, p.y, p.z, force]); } };
  await lookAt(bot, { x: 1, y: 2, z: 3 }, { force: true });
  assert.deepEqual(targets, [[1, 2, 3, true]]);
  assert.throws(() => lookAt({}, { x: 0, y: 0, z: 0 }), (e) => e.code === 'capability_unavailable');
});

test('attack 优先走 pvp：击杀后返回 via=pvp，取消时调用 pvp.stop', async () => {
  const entity = { id: 7, name: 'zombie', position: { x: 1, y: 64, z: 0 }, health: 10 };
  let stops = 0;
  const bot = {
    pvp: {
      async attack(e) { assert.equal(e, entity); },
      async stop() { stops += 1; },
    },
  };
  const killed = await attack(bot, entity, {
    timeoutMs: 200, intervalMs: 5, signal: undefined, findEntity: () => null,
  });
  assert.equal(killed.killed, true);
  assert.equal(killed.via, 'pvp');
  assert.equal(stops, 1);

  const ac = new AbortController();
  const pending = attack(bot, entity, {
    timeoutMs: 5000, intervalMs: 5, signal: ac.signal, findEntity: () => entity,
  });
  await wait(20);
  const before = stops;
  ac.abort('cancelled');
  await assert.rejects(() => pending, (e) => e.code === 'cancelled');
  assert.ok(stops > before, '取消后必须调用 pvp.stop');
});

test('eat 优先走 auto-eat，取消时 cancelEat；无插件回退 session.eat', async () => {
  const calls = [];
  const bot = {
    autoEat: {
      async eat(opts) { calls.push(opts); },
      cancelEat() { calls.push('cancel'); },
    },
  };
  const res = await eat(bot, null, 'bread');
  assert.deepEqual(res.ate, { name: 'bread' });
  assert.equal(res.via, 'auto-eat');
  assert.deepEqual(calls, [{ food: 'bread' }]);

  const sessionCalls = [];
  const session = { async eat(i) { sessionCalls.push(i); return { ate: { name: i || 'bread' } }; } };
  await eat({}, session, null);
  assert.deepEqual(sessionCalls, [null]);

  const failing = {
    autoEat: { async eat() { throw new Error('No food found'); }, cancelEat() {} },
  };
  await assert.rejects(() => eat(failing, null, 'bread'), (e) => e.code === 'no_food');
});

test('equipArmor 一键穿甲走 armor-manager；指定物品走 session.equip', async () => {
  let equips = 0;
  const bot = { armorManager: { async equipAll() { equips += 1; } } };
  const res = await equipArmor(bot, null, '', 'head');
  assert.equal(equips, 1);
  assert.equal(res.via, 'armor-manager');

  const sessionCalls = [];
  const session = { async equip(item, dest) { sessionCalls.push([item, dest]); return { equipped: { name: item } }; } };
  await equipArmor({}, session, 'iron_sword', 'hand');
  assert.deepEqual(sessionCalls, [['iron_sword', 'hand']]);
  await assert.rejects(() => equipArmor({}, session, '', 'head'), (e) => e.code === 'capability_unavailable');
});

test('collect 优先走 collectBlock.collect，按实体移除核对拾取结果', async () => {
  const drops = [
    { id: 11, name: 'item', position: { x: 1, y: 64, z: 0 } },
    { id: 12, name: 'item', position: { x: 3, y: 64, z: 0 } },
  ];
  let collectedTargets = null;
  const bot = {
    pathfinder: {},
    tool: {},
    entity: { position: { x: 0, y: 64, z: 0 } },
    collectBlock: {
      async collect(targets) {
        collectedTargets = targets;
        drops.splice(0, drops.length);
      },
      cancelTask() {},
    },
  };
  const res = await collectDrops(bot, null, {
    center: { x: 0, y: 64, z: 0 },
    radius: 4,
    count: 4,
    timeoutMs: 1000,
    signal: undefined,
    listDrops: () => drops.slice(),
  });
  assert.equal(res.via, 'collectblock');
  assert.deepEqual(collectedTargets.map((e) => e.id), [11, 12]);
  assert.deepEqual(res.collected, [11, 12]);
});

test('reasonOf 统一枚举：TaskError 与上游错误名映射', () => {
  assert.equal(reasonOf({ code: 'block_missing' }), 'target_not_found');
  assert.equal(reasonOf({ name: 'NoItem' }), 'no_tool');
  assert.equal(reasonOf({ code: 'out_of_scope' }), 'out_of_scope');
  assert.equal(reasonOf(new Error('Unable to withdraw, Bot inventory is full.')), 'inventory_full');
  assert.equal(reasonOf(null), 'unknown_error');
});
