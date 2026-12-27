'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createSession } = require('../src/session');
const { createServer } = require('../src/server');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// mineflayer 的 Item 用 type 表示数值 registry id；id 不是 toss 需要的字段。
// 这里让 id 与 type 不同，确保 toss 回归测试能抓到“错传 id”的旧 bug。
function item(slot, name, count) {
  return { slot, name, count, metadata: 0, displayName: name.toUpperCase(), type: slot + 100, id: `legacy:${name}` };
}

function fakeBot() {
  const listeners = new Map();
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 }, onGround: true },
    health: 20,
    food: 14,
    game: { gameMode: 'survival' },
    players: { Mono_official: {}, Alice: {} },
    quickBarSlot: 0,
    heldItem: null,
    inventory: { items: () => [], slots: [] },
    registry: { foodsByName: { bread: {}, apple: {} }, itemsByName: { cobblestone: { stackSize: 64 }, dirt: { stackSize: 64 }, iron_pickaxe: { stackSize: 1 }, iron_helmet: { stackSize: 1 } } },
    cursor: null,
    clickCalls: [],
    async clickWindow(slot, mouseButton, mode) {
      bot.clickCalls.push([slot, mouseButton, mode]);
      const inv = bot.inventory;
      if (!Array.isArray(inv.slots)) inv.slots = [];
      const cur = inv.slots[slot] || null;
      if (!bot.cursor) {
        if (cur) {
          bot.cursor = { ...cur };
          inv.slots[slot] = null;
        }
        return;
      }
      if (!cur) {
        inv.slots[slot] = { ...bot.cursor, slot };
        bot.cursor = null;
        return;
      }
      if (cur.name === bot.cursor.name && (cur.metadata ?? 0) === (bot.cursor.metadata ?? 0)) {
        const max = (bot.registry.itemsByName[cur.name] && bot.registry.itemsByName[cur.name].stackSize) || 64;
        const move = Math.min(bot.cursor.count, max - cur.count);
        cur.count += move;
        bot.cursor.count -= move;
        if (bot.cursor.count <= 0) bot.cursor = null;
      } else {
        inv.slots[slot] = { ...bot.cursor, slot };
        bot.cursor = { ...cur };
      }
    },
    pathfinder: { setGoal() {}, stop() {}, setGoalCalls: [], stopCalls: 0 },
    equipCalls: [],
    tossCalls: [],
    consumeCalls: 0,
    activateCalls: [],
    blocks: {},
    loadPlugin() {},
    chat() {},
    quit() {},
    once(e, fn) { listeners.set(e, [...(listeners.get(e) || []), fn]); },
    on(e, fn) { listeners.set(e, [...(listeners.get(e) || []), fn]); },
    removeListener(e, fn) { listeners.set(e, (listeners.get(e) || []).filter((f) => f !== fn)); },
    emit(e, arg) { for (const fn of [...(listeners.get(e) || [])]) fn(arg); },
    async equip(it, dest) {
      bot.equipCalls.push([it.name, dest]);
      if (dest === 'head') bot.inventory.slots[5] = it;
      if (dest === 'hand') bot.heldItem = it;
    },
    async toss(id, metadata, count) { bot.tossCalls.push([id, metadata, count]); },
    async consume() { bot.consumeCalls += 1; bot.food = 18; },
    blockAt(pos) { return bot.blocks[`${pos.x},${pos.y},${pos.z}`] || null; },
    async activateBlock(block) { bot.activateCalls.push(block); },
  };
  return bot;
}

function makeSession() {
  let bot;
  const session = createSession({ createBot: () => { bot = fakeBot(); return bot; }, autoReconnect: false });
  session.start();
  bot.emit('spawn');
  return { session, bot };
}

test('/inventory 返回背包物品、手持与装备槽', () => {
  const { session, bot } = makeSession();
  bot.inventory.items = () => [item(36, 'cobblestone', 40), item(9, 'iron_pickaxe', 1)];
  bot.inventory.slots = [];
  bot.inventory.slots[5] = item(5, 'iron_helmet', 1);
  bot.heldItem = item(36, 'cobblestone', 40);
  const inv = session.inventory();
  assert.equal(inv.total_count, 41);
  assert.equal(inv.items.length, 2);
  assert.equal(inv.items[0].name, 'cobblestone');
  assert.equal(inv.held_item.name, 'cobblestone');
  assert.equal(inv.held_slot, 0);
  assert.equal(inv.equipment.head.name, 'iron_helmet');
  assert.equal(inv.equipment.feet, null);
  assert.equal(inv.food, 14);
});

test('/equip 切换主手与戴头盔；目标/物品无效报错码', async () => {
  const { session, bot } = makeSession();
  const pick = item(9, 'iron_pickaxe', 1);
  const helm = item(5, 'iron_helmet', 1);
  bot.inventory.items = () => [pick, helm];
  bot.inventory.slots = [];
  const res = await session.equip('iron_pickaxe', 'hand');
  assert.equal(res.equipped.destination, 'hand');
  assert.equal(bot.equipCalls[0][0], 'iron_pickaxe');
  await session.equip('iron_helmet', 'head');
  assert.equal(session.inventory().equipment.head.name, 'iron_helmet');
  await assert.rejects(() => session.equip('diamond', 'hand'), (e) => e.code === 'item_not_found');
  await assert.rejects(() => session.equip('iron_pickaxe', 'tail'), (e) => e.code === 'invalid_destination');
  await assert.rejects(() => session.equip('', 'hand'), (e) => e.code === 'invalid_item');
});

test('/toss 按数量丢弃并从背包扣除核对；超量拒绝', async () => {
  const { session, bot } = makeSession();
  const cobble = item(36, 'cobblestone', 70);
  bot.inventory.items = () => [cobble];
  bot.inventory.slots = [];
  const res = await session.toss('cobblestone', 2);
  assert.equal(res.tossed.count, 2);
  assert.deepEqual(bot.tossCalls[0], [136, 0, 2]);
  await assert.rejects(() => session.toss('cobblestone', 71), (e) => e.code === 'invalid_count');
  await assert.rejects(() => session.toss('cobblestone', 0), (e) => e.code === 'invalid_count');
  await assert.rejects(() => session.toss('dirt', 1), (e) => e.code === 'item_not_found');
  assert.equal(bot.tossCalls.length, 1);
});

test('/eat 选随身食物、吃后饥饿上升；无食物/非食物报错', async () => {
  const { session, bot } = makeSession();
  const bread = item(10, 'bread', 1);
  const cobble = item(11, 'cobblestone', 3);
  bot.inventory.items = () => [cobble, bread];
  const res = await session.eat();
  assert.equal(res.ate.name, 'bread');
  assert.equal(res.food_before, 14);
  assert.equal(res.food_after, 18);
  assert.equal(bot.consumeCalls, 1);
  assert.equal(bot.equipCalls[0][0], 'bread');
  await assert.rejects(() => session.eat('cobblestone'), (e) => e.code === 'not_food');
  bot.inventory.items = () => [cobble];
  await assert.rejects(() => session.eat(), (e) => e.code === 'no_food');
});

test('/interact 只操作门/按钮/拉杆并在 5 格内', async () => {
  const { session, bot } = makeSession();
  bot.blocks['1,64,0'] = { name: 'oak_door', position: { x: 1, y: 64, z: 0 } };
  bot.blocks['1,65,0'] = { name: 'stone', position: { x: 1, y: 65, z: 0 } };
  const res = await session.interact(1, 64, 0);
  assert.equal(res.interacted.name, 'oak_door');
  assert.equal(bot.activateCalls.length, 1);
  await assert.rejects(() => session.interact(1, 65, 0), (e) => e.code === 'not_interactable');
  await assert.rejects(() => session.interact(9, 9, 9), (e) => e.code === 'block_missing');
  bot.blocks['20,64,0'] = { name: 'lever', position: { x: 20, y: 64, z: 0 } };
  await assert.rejects(() => session.interact(20, 64, 0), (e) => e.code === 'out_of_range');
  assert.equal(bot.activateCalls.length, 1);
});

test('/sort 合并同物品散叠 40+30→64+6，总数不变；工具不被合并', async () => {
  const { session, bot } = makeSession();
  const slots = new Array(46).fill(null);
  slots[9] = item(9, 'cobblestone', 30);
  slots[36] = item(36, 'cobblestone', 40);
  slots[10] = item(10, 'iron_pickaxe', 1);
  slots[11] = item(11, 'dirt', 20);
  bot.inventory.slots = slots;
  bot.inventory.items = () => slots.filter((it, idx) => it && idx >= 9 && idx <= 44).map((it) => ({ ...it, slot: slots.indexOf(it) }));
  const res = await session.sortInventory();
  const after = res.inventory.items.map((it) => [it.name, it.count]).sort();
  assert.deepEqual(after, [['cobblestone', 6], ['cobblestone', 64], ['dirt', 20], ['iron_pickaxe', 1]]);
  assert.equal(res.inventory.total_count, 91);
  assert.equal(res.sorted.merges, 1);
  assert.ok(bot.clickCalls.length >= 2 && bot.clickCalls.every(([, btn]) => btn === 0));
  assert.equal(bot.cursor, null);
});

test('/sort 两叠合计不超上限时直接并入目标槽，不产生余量', async () => {
  const { session, bot } = makeSession();
  const slots = new Array(46).fill(null);
  slots[20] = item(20, 'dirt', 20);
  slots[12] = item(12, 'dirt', 20);
  bot.inventory.slots = slots;
  bot.inventory.items = () => slots.filter((it, idx) => it && idx >= 9 && idx <= 44).map((it) => ({ ...it, slot: slots.indexOf(it) }));
  const res = await session.sortInventory();
  assert.deepEqual(res.inventory.items.map((it) => it.count), [40]);
  assert.equal(bot.clickCalls.length, 2);
  assert.equal(bot.cursor, null);
});

test('/sort 无需整理时不点击；不可堆叠物与不同物品原样保留', async () => {
  const { session, bot } = makeSession();
  const slots = new Array(46).fill(null);
  slots[9] = item(9, 'cobblestone', 64);
  slots[10] = item(10, 'cobblestone', 5);
  slots[11] = item(11, 'iron_pickaxe', 1);
  slots[12] = item(12, 'iron_pickaxe', 1);
  bot.inventory.slots = slots;
  bot.inventory.items = () => slots.filter((it, idx) => it && idx >= 9 && idx <= 44).map((it) => ({ ...it, slot: slots.indexOf(it) }));
  const before = session.inventory();
  const res = await session.sortInventory();
  assert.equal(bot.clickCalls.length, 0);
  assert.equal(res.sorted.merges, 0);
  assert.deepEqual(res.inventory.items, before.items);
});

test('HTTP 路由：新路由在白名单内，错误码映射 404/400，未连接 409', async () => {
  const { session } = makeSession();
  const server = createServer(session);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const inv = await fetch(`${base}/inventory`);
    assert.equal(inv.status, 200);
    assert.equal((await inv.json()).items.length, 0);
    const missing = await fetch(`${base}/equip`, { method: 'POST', body: JSON.stringify({ item: 'diamond', destination: 'hand' }) });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error, 'item_not_found');
    const bad = await fetch(`${base}/equip`, { method: 'POST', body: JSON.stringify({ item: 'x', destination: 'tail' }) });
    assert.equal(bad.status, 400);
    const noFood = await fetch(`${base}/eat`, { method: 'POST', body: JSON.stringify({}) });
    assert.equal(noFood.status, 404);
    const method = await fetch(`${base}/inventory`, { method: 'POST', body: '{}' });
    assert.equal(method.status, 405);
    const sort = await fetch(`${base}/sort`, { method: 'POST', body: '{}' });
    assert.equal(sort.status, 200);
    const sorted = await sort.json();
    assert.equal(sorted.ok, true);
    assert.equal(sorted.reason, null);
    assert.equal(sorted.state.sorted.merges, 0);
    const sortGet = await fetch(`${base}/sort`);
    assert.equal(sortGet.status, 405);
    const unknown = await fetch(`${base}/command`, { method: 'POST', body: '{}' });
    assert.equal(unknown.status, 404);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('未连接时新方法抛 not_connected', async () => {
  const session = createSession({ createBot: () => fakeBot(), autoReconnect: false });
  assert.throws(() => session.inventory(), (e) => e.code === 'not_connected');
  await assert.rejects(() => session.sortInventory(), (e) => e.code === 'not_connected');
});

test('/eat 饱食度满时抛 food_full（400），不再让 consume 抛 500', async () => {
  const { session, bot } = makeSession();
  const bread = item(10, 'bread', 1);
  bot.inventory.items = () => [bread];
  bot.food = 20;
  await assert.rejects(() => session.eat('bread'), (e) => e.code === 'food_full');
  assert.equal(bot.consumeCalls, 0);
  assert.equal(bot.equipCalls.length, 0);
  // ALWAYS_CONSUMABLES（如金苹果）饱食度满仍可吃
  bot.food = 20;
  bot.registry.foodsByName.golden_apple = {};
  const apple = item(11, 'golden_apple', 1);
  bot.inventory.items = () => [apple];
  const res = await session.eat('golden_apple');
  assert.equal(res.ate.name, 'golden_apple');
  assert.equal(bot.consumeCalls, 1);
});

test('HTTP /eat 饱食度满时返回 400 food_full', async () => {
  const { session, bot } = makeSession();
  bot.inventory.items = () => [item(10, 'bread', 1)];
  bot.food = 20;
  const server = createServer(session);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${base}/eat`, { method: 'POST', body: JSON.stringify({ item: 'bread' }) });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'food_full');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('/shield 举盾 hold_ms 后释放并统计格挡时长；非盾牌拒绝', async () => {
  const bot = fakeBot();
  bot.heldItem = { name: 'shield', count: 1 };
  bot.usingHeldItem = false;
  bot.activateCalls = 0;
  bot.deactivateCalls = 0;
  bot.activateItem = (offhand) => { bot.activateCalls += 1; bot.usingHeldItem = true; };
  bot.deactivateItem = () => { bot.deactivateCalls += 1; bot.usingHeldItem = false; };
  const session = createSession({ createBot: () => bot, autoReconnect: false });
  session.start();
  bot.emit('spawn');
  const p = session.shield({ hold_ms: 350 });
  assert.equal(bot.activateCalls, 1);
  assert.equal(session.status().self.blocking, true);
  const res = await p;
  assert.equal(res.shield, 'shield');
  assert.equal(res.blocking, true);
  assert.ok(res.observed_ms >= 200, `observed=${res.observed_ms}`);
  assert.equal(bot.deactivateCalls, 1);
  assert.equal(session.status().self.blocking, false);

  bot.heldItem = { name: 'iron_sword', count: 1 };
  await assert.rejects(() => session.shield({ hold_ms: 100 }), (e) => e.code === 'no_shield');
  bot.heldItem = { name: 'shield', count: 1 };
  await assert.rejects(() => session.shield({ offhand: 'yes' }), (e) => e.code === 'invalid_option');
});

test('/shield 期间 stop 立即释放', async () => {
  const bot = fakeBot();
  bot.heldItem = { name: 'shield', count: 1 };
  bot.usingHeldItem = false;
  bot.activateItem = () => { bot.usingHeldItem = true; };
  bot.deactivateCalls = 0;
  bot.deactivateItem = () => { bot.deactivateCalls += 1; bot.usingHeldItem = false; };
  const session = createSession({ createBot: () => bot, autoReconnect: false });
  session.start();
  bot.emit('spawn');
  const p = session.shield({ hold_ms: 5000 });
  await wait(100);
  session.stop();
  const res = await p;
  assert.equal(bot.deactivateCalls, 1);
  assert.equal(res.released, true);
});
