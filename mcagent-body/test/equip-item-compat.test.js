'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createSession } = require('../src/session');
const { sanitizeItem, sanitizeContainer } = require('../src/primitives/item_compat');
const { equipArmor } = require('../src/primitives/armor');

function connectedSession(bot) {
  const session = createSession({ createBot: () => bot, autoReconnect: false });
  session.state = 'connected';
  session.bot = bot;
  return session;
}

test('sanitizeItem 只清理带 components 的组件物品上的 legacy nbt', () => {
  const modern = { name: 'diamond_axe', nbt: { type: 'compound', value: { Damage: { value: 0 } } }, components: [{ type: 'damage', data: 4 }] };
  const legacy = { name: 'stone_axe', nbt: { type: 'compound', value: { Damage: { value: 4 } } } };
  sanitizeItem(modern);
  sanitizeItem(legacy);
  assert.equal(modern.nbt, null);
  assert.deepEqual(modern.components, [{ type: 'damage', data: 4 }]); // 语义数据保留
  assert.ok(legacy.nbt, '没有 components 的旧版物品不应被改动');

  const win = { slots: [null, modern], selectedItem: { name: 'x', nbt: { value: {} }, components: [] } };
  sanitizeContainer(win);
  assert.equal(win.slots[1].nbt, null);
  assert.equal(win.selectedItem.nbt, null);
});

test('session.equip 点击前清理 legacy nbt，装备成功后核对目标槽位', async () => {
  const slots = new Array(46).fill(null);
  const axe = { name: 'diamond_axe', type: 1053, count: 1, metadata: 0, nbt: { type: 'compound', value: { Damage: { value: 0 } } }, components: [{ type: 'damage', data: 4 }], slot: 41 };
  slots[41] = axe;
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    quickBarSlot: 5,
    inventory: {
      slots,
      items: () => slots.filter(Boolean),
      findInventoryItem: () => axe,
    },
    getEquipmentDestSlot(dest) {
      if (dest === 'hand') return 36 + this.quickBarSlot;
      return { head: 5, torso: 6, legs: 7, feet: 8, offhand: 45, 'off-hand': 45 }[dest];
    },
    async _syncWindow() {},
    async equip(item, dest) {
      // 模拟 fork 的 hashed click：物品仍带 legacy nbt 就会抛错
      if (item.nbt && Array.isArray(item.components)) throw new Error('Cannot hash legacy item NBT as a modern component patch');
      const target = this.getEquipmentDestSlot(dest);
      if (target !== item.slot) {
        slots[target] = { ...item, slot: target };
        slots[item.slot] = null;
      }
    },
  };
  const session = connectedSession(bot);
  const res = await session.equip('diamond_axe', 'hand');
  assert.equal(res.equipped.name, 'diamond_axe');
  assert.equal(axe.nbt, null);
  assert.equal(slots[41].name, 'diamond_axe');
});

test('session.equip 在服务端拒绝（物品未落到目标槽位）时返回 wrong_item 而不是假成功', async () => {
  const slots = new Array(46).fill(null);
  const helmet = { name: 'diamond_helmet', type: 1054, count: 1, metadata: 0, nbt: null, components: [], slot: 5 };
  const apple = { name: 'apple', type: 20, count: 4, metadata: 0, nbt: null, components: [], slot: 9 };
  slots[5] = helmet;
  slots[9] = apple;
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    inventory: { slots, items: () => slots.filter(Boolean) },
    getEquipmentDestSlot: () => 5,
    async _syncWindow() {},
    // 服务端拒绝 apple→head 并回滚：槽位保持原样
    async equip() {},
  };
  const session = connectedSession(bot);
  await assert.rejects(() => session.equip('apple', 'head'), (e) => e.code === 'wrong_item');
});

test('session.equip 点击前先同步窗口，首次点击被服务端忽略时重试一次并成功', async () => {
  const slots = new Array(46).fill(null);
  const pick = { name: 'wooden_pickaxe', type: 900, count: 1, metadata: 0, nbt: null, components: [], slot: 10 };
  slots[10] = pick;
  const calls = [];
  let equipAttempts = 0;
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    quickBarSlot: 0,
    inventory: { slots, items: () => slots.filter(Boolean) },
    getEquipmentDestSlot(dest) { return dest === 'hand' ? 36 + this.quickBarSlot : null; },
    async _syncWindow() { calls.push('sync'); },
    async equip(item, dest) {
      calls.push('equip');
      equipAttempts += 1;
      if (equipAttempts === 1) return; // 服务端忽略第一次点击，物品留在原槽位
      const target = this.getEquipmentDestSlot(dest);
      slots[target] = { ...item, slot: target };
      slots[item.slot] = null;
    },
  };
  const session = connectedSession(bot);
  const res = await session.equip('wooden_pickaxe', 'hand');
  assert.equal(res.equipped.name, 'wooden_pickaxe');
  assert.equal(equipAttempts, 2);
  assert.equal(calls[0], 'sync', '点击前必须先对齐服务端窗口状态');
  assert.equal(slots[36].name, 'wooden_pickaxe');
});

test('equipArmor 一键穿甲前清理背包物品的 legacy nbt', async () => {
  const slots = new Array(46).fill(null);
  slots[7] = { name: 'diamond_leggings', nbt: { type: 'compound', value: { Damage: { value: 0 } } }, components: [] };
  let seenNbt = 'unset';
  const bot = {
    inventory: { slots, items: () => slots.filter(Boolean) },
    armorManager: {
      async equipAll() {
        seenNbt = slots[7].nbt; // armor-manager 内部再点击时看到的物品
        if (seenNbt && Array.isArray(slots[7].components)) throw new Error('Cannot hash legacy item NBT as a modern component patch');
      },
    },
  };
  const res = await equipArmor(bot, null, '', 'legs');
  assert.equal(res.via, 'armor-manager');
  assert.equal(seenNbt, null);
});

test('_enableArmorManager 摘掉插件的无兜底自动穿甲：先清 legacy nbt，异常只记日志不崩进程', async () => {
  const { EventEmitter } = require('node:events');
  const bot = new EventEmitter();
  bot.username = 'mono';
  bot.supportFeature = () => false;
  const slots = new Array(46).fill(null);
  slots[10] = { name: 'diamond_helmet', type: 999, count: 1, metadata: 0, slot: 10, nbt: { type: 'compound', value: { Damage: { value: 0 } } }, components: [] };
  bot.inventory = { slots, items: () => slots.filter(Boolean) };
  let seenEquipNbt = 'unset';
  bot.equip = async (item) => {
    seenEquipNbt = item.nbt;
    throw new Error('Cannot hash legacy item NBT as a modern component patch');
  };
  bot.loadPlugin = (plugin) => plugin(bot);
  const logged = [];
  const session = createSession({ createBot: () => bot, autoReconnect: false, log: (m) => logged.push(m) });
  session.state = 'connected';
  session.bot = bot;

  session._enableArmorManager(bot, (label, plugin) => bot.loadPlugin(plugin));

  assert.equal(bot.listenerCount('playerCollect'), 1, '插件自带监听必须被替换成带兜底的版本');
  bot.emit('playerCollect', bot, { getDroppedItem: () => slots[10] });
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.equal(seenEquipNbt, null, '自动穿甲点击前应清掉 legacy nbt');
  assert.ok(logged.some((m) => m.includes('armor auto-equip failed')), '异常应被捕获并记日志');

  await assert.rejects(() => bot.armorManager.equipAll(), /legacy item NBT/);
  assert.equal(seenEquipNbt, null, 'equipAll 也必须先清理 legacy nbt');
});
