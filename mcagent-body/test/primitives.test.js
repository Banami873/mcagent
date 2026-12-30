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

test('select_tool 需要工具的方块：空手或没有镐子抛 no_tool，有镐子通过，泥土空手仍通过', async () => {
  const stone = {
    name: 'stone',
    harvestTools: { 100: true },
    canHarvest(type) { return Boolean(this.harvestTools[type]); },
  };
  const dirt = { name: 'dirt' };

  // 空手 + 插件抛 NoItem → no_tool，detail.required=pickaxe
  const emptyBot = {
    heldItem: null,
    tool: { async equipForBlock() { const e = new Error('NoItem'); e.code = 'NoItem'; throw e; } },
  };
  await assert.rejects(
    () => selectTool(emptyBot, null, stone),
    (e) => e.code === 'no_tool' && e.detail && e.detail.required === 'pickaxe' && e.detail.block === 'stone',
  );

  // 回退路径也没有镐子 → 仍抛 no_tool
  const fallbackEmpty = { heldItem: null, pathfinder: { bestHarvestTool: () => null } };
  await assert.rejects(
    () => selectTool(fallbackEmpty, null, stone),
    (e) => e.code === 'no_tool' && e.detail.required === 'pickaxe',
  );

  // 有镐子（canHarvest 判定）→ 通过
  const pickBot = {
    heldItem: { name: 'wooden_pickaxe', type: 100 },
    tool: { async equipForBlock() {} },
  };
  const pickRes = await selectTool(pickBot, null, stone);
  assert.equal(pickRes.tool, 'wooden_pickaxe');

  // 方块没有 canHarvest 方法时按 harvestTools[heldType] 判断
  const mapOnly = { name: 'stone', harvestTools: { 100: true } };
  const mapRes = await selectTool({
    heldItem: { name: 'wooden_pickaxe', type: 100 },
    tool: { async equipForBlock() {} },
  }, null, mapOnly);
  assert.equal(mapRes.tool, 'wooden_pickaxe');

  // 调完 equipForBlock 主手仍不是可收获工具（拿着泥土）→ 抛 no_tool
  const wrongBot = {
    heldItem: { name: 'dirt', type: 1 },
    tool: { async equipForBlock() { wrongBot.heldItem = { name: 'dirt', type: 1 }; } },
  };
  await assert.rejects(() => selectTool(wrongBot, null, stone), (e) => e.code === 'no_tool');

  // 泥土（无 harvestTools）空手保持返回 no_tool 不抛错
  const dirtRes = await selectTool(emptyBot, null, dirt);
  assert.equal(dirtRes.tool, null);
  assert.equal(dirtRes.reason, 'no_tool');
});

test('look_at 调用 mineflayer 内置 bot.lookAt', async () => {
  const targets = [];
  const bot = { async lookAt(p, force) { targets.push([p.x, p.y, p.z, force]); } };
  await lookAt(bot, { x: 1, y: 2, z: 3 }, { force: true });
  assert.deepEqual(targets, [[1, 2, 3, true]]);
  assert.throws(() => lookAt({}, { x: 0, y: 0, z: 0 }), (e) => e.code === 'capability_unavailable');
});

test('attack 优先走 swordpvp：击杀后返回 via=pvp 并统计挥击，取消时调用 swordpvp.stop', async () => {
  const entity = { id: 7, name: 'zombie', position: { x: 1, y: 64, z: 0 }, health: 10 };
  let stops = 0;
  let onAttack = null;
  const bot = {
    swordpvp: {
      on(ev, fn) { if (ev === 'attackedTarget') onAttack = fn; },
      off(ev, fn) { if (ev === 'attackedTarget' && onAttack === fn) onAttack = null; },
      async attack(e) { assert.equal(e, entity); onAttack(); onAttack(); },
      async stop() { stops += 1; },
    },
  };
  const killed = await attack(bot, entity, {
    timeoutMs: 200, intervalMs: 5, signal: undefined, findEntity: () => null,
  });
  assert.equal(killed.killed, true);
  assert.equal(killed.via, 'pvp');
  assert.equal(killed.swings, 2);
  assert.equal(stops, 1);
  assert.equal(onAttack, null, '结束后必须移除 attackedTarget 监听');

  const ac = new AbortController();
  const pending = attack(bot, entity, {
    timeoutMs: 5000, intervalMs: 5, signal: ac.signal, findEntity: () => entity,
  });
  await wait(20);
  const before = stops;
  ac.abort('cancelled');
  await assert.rejects(() => pending, (e) => e.code === 'cancelled');
  assert.ok(stops > before, '取消后必须调用 swordpvp.stop');
});

test('attack 走 swordpvp 期间暂停自动进食，结束恢复', async () => {
  let auto = true;
  const calls = [];
  const bot = {
    autoEat: {
      get enabled() { return auto; },
      disableAuto() { calls.push('off'); auto = false; },
      enableAuto() { calls.push('on'); auto = true; },
    },
    swordpvp: {
      async attack() {},
      async stop() {},
      on() {},
      off() {},
    },
  };
  const entity = { id: 7, name: 'zombie', health: 5 };
  const res = await attack(bot, entity, { timeoutMs: 100, intervalMs: 5, findEntity: () => null });
  assert.equal(res.killed, true);
  assert.deepEqual(calls, ['off', 'on']);
});

test('attack 以 clear 中止但目标已死时按击杀回报（pvp 与 builtin 两条路径）', async () => {
  const entity = { id: 7, name: 'zombie', health: 10 };
  const pvpBot = { swordpvp: { async attack() {}, async stop() {} } };
  const ac1 = new AbortController();
  let gone1 = false;
  const p1 = attack(pvpBot, entity, {
    timeoutMs: 5000, intervalMs: 5, signal: ac1.signal, findEntity: () => (gone1 ? null : entity),
  });
  await wait(20);
  gone1 = true;
  ac1.abort('clear');
  const r1 = await p1;
  assert.equal(r1.killed, true);
  assert.equal(r1.via, 'pvp');

  const builtinBot = { attack() {} };
  const ac2 = new AbortController();
  let gone2 = false;
  const p2 = attack(builtinBot, entity, {
    timeoutMs: 5000, intervalMs: 5, signal: ac2.signal, findEntity: () => (gone2 ? null : entity),
  });
  await wait(20);
  gone2 = true;
  ac2.abort('clear');
  const r2 = await p2;
  assert.equal(r2.killed, true);
  assert.equal(r2.via, 'builtin');
});

test('eat 优先走 auto-eat（先校验食物/饱食度），取消时 cancelEat；无插件回退 session.eat', async () => {
  const calls = [];
  const inv = [{ name: 'bread', type: 10, count: 3 }];
  const bot = {
    food: 12,
    game: { gameMode: 'survival' },
    registry: { foodsByName: { bread: { foodPoints: 5 }, apple: { foodPoints: 4 } } },
    inventory: { items: () => inv.map((it) => ({ ...it })) },
    autoEat: {
      async eat(opts) {
        calls.push(opts);
        // 模拟服务端吃一口：食物 -1，饱食度 +5
        const stack = inv.find((it) => it.name === opts.food.name);
        if (stack) stack.count -= 1;
        bot.food += 5;
      },
      cancelEat() { calls.push('cancel'); },
    },
  };
  const res = await eat(bot, null, 'bread');
  assert.deepEqual(res.ate, { name: 'bread', count: 1 });
  assert.equal(res.via, 'auto-eat');
  assert.equal(res.food_before, 12);
  assert.equal(res.food_after, 17);
  assert.equal(res.confirmed, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].food.name, 'bread'); // 显式传物品对象，避免插件改吃别的食物

  // 指定食物不存在 → item_not_found（上层映射 target_not_found），不能改吃其它食物
  await assert.rejects(() => eat(bot, null, 'cake'), (e) => e.code === 'item_not_found');
  // 非食物 → not_food，不发进食动画
  await assert.rejects(() => eat(bot, null, 'diamond_axe'), (e) => e.code === 'item_not_found');
  bot.registry.foodsByName.diamond_axe = undefined;
  inv.push({ name: 'stick', type: 11, count: 2 });
  const before = calls.length;
  await assert.rejects(() => eat(bot, null, 'stick'), (e) => e.code === 'not_food');
  assert.equal(calls.length, before);

  // 始终可消耗品（药水/牛奶/金苹果）不受 foodsByName 与满饱食限制
  const potionCalls = calls.length;
  const potionInv = [{ name: 'potion', type: 12, count: 1 }];
  const potionRes = await eat({
    food: 20,
    game: { gameMode: 'survival' },
    registry: { foodsByName: {} },
    inventory: { items: () => potionInv.map((it) => ({ ...it })) },
    autoEat: { async eat(opts) { calls.push(opts); potionInv[0].count -= 1; }, cancelEat() {} },
  }, null, 'potion');
  assert.equal(potionRes.confirmed, true);
  assert.equal(calls.length, potionCalls + 1);

  // 饱食度已满 → food_full（不再等插件 3 秒超时）
  const fullBot = { ...bot, food: 20, inventory: { items: () => [{ name: 'bread', type: 10, count: 1 }] }, autoEat: bot.autoEat };
  await assert.rejects(() => eat(fullBot, null, 'bread'), (e) => e.code === 'food_full');
  // 不带 item 时自动挑食物；没有食物 → no_food
  const noFood = { ...fullBot, food: 10, inventory: { items: () => [] } };
  await assert.rejects(() => eat(noFood, null, null), (e) => e.code === 'no_food');

  // 插件吃了一口但数量没减少、饱食度也没涨（服务端没真正消耗）→ 只标未确认，不抛错
  const stuck = {
    ...bot,
    inventory: { items: () => [{ name: 'bread', type: 10, count: 3 }] },
    autoEat: { async eat() {}, cancelEat() {} },
  };
  const stuckRes = await eat(stuck, null, 'bread');
  assert.equal(stuckRes.ate.name, 'bread');
  assert.equal(stuckRes.confirmed, false);

  // 数量没变但饱食度上升（如服务端先同步 food 再重画背包槽）也算确认
  const foodOnlyBot = {
    food: 10,
    game: { gameMode: 'survival' },
    registry: { foodsByName: { bread: {} } },
    inventory: { items: () => [{ name: 'bread', type: 10, count: 3 }] },
    autoEat: { async eat() { foodOnlyBot.food = 15; }, cancelEat() {} },
  };
  const foodOnly = await eat(foodOnlyBot, null, 'bread');
  assert.equal(foodOnly.confirmed, true);
  assert.equal(foodOnly.food_after, 15);

  // 无插件回退 session.eat：同样核对消耗证据（状态晚到也等得到）
  const sessionCalls = [];
  const session = { async eat(i) { sessionCalls.push(i); return { ate: { name: i || 'bread' } }; } };
  const fallback = await eat({}, session, null);
  assert.equal(fallback.confirmed, false);
  assert.deepEqual(sessionCalls, [null]);

  const lateInv = [{ name: 'bread', type: 10, count: 2 }];
  const lateBot = {
    food: 10,
    game: { gameMode: 'survival' },
    inventory: { items: () => lateInv.map((it) => ({ ...it })) },
  };
  const lateRes = await eat(lateBot, {
    async eat() {
      setTimeout(() => { lateInv[0].count -= 1; lateBot.food += 5; }, 100);
      return { ate: { name: 'bread', count: 1 }, food_before: 10, food_after: 10 };
    },
  }, null);
  assert.equal(lateRes.confirmed, true);
  assert.equal(lateRes.food_after, 15);

  const missingInv = [{ name: 'bread', type: 10, count: 2 }];
  const missingBot = {
    food: 10,
    game: { gameMode: 'survival' },
    inventory: { items: () => missingInv.map((it) => ({ ...it })) },
  };
  const missingRes = await eat(missingBot, {
    async eat() { return { ate: { name: 'bread', count: 1 }, food_before: 10, food_after: 10 }; },
  }, null);
  assert.equal(missingRes.confirmed, false);
  assert.equal(missingRes.food_after, 10);

  const failing = {
    food: 12,
    registry: { foodsByName: { bread: {} } },
    inventory: { items: () => [{ name: 'bread', type: 10, count: 1 }] },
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
