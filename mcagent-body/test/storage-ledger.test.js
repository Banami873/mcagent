'use strict';

// 容器台账与仓储整理的定向测试：台账登记/幂等/落盘/损坏恢复/内容更新，
// 分类映射与扩容决策（照搬 Blockhead 原用例），容器动作后自动记账，
// 以及 storage.organize 的参数校验与目录可见性。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StorageLedger, STORAGE_CATEGORIES } = require('../src/storage/ledger');
const {
  storageCategoryFor,
  decideStorageWork,
  CHEST_FULL_RATIO,
  STORAGE_FULL_RATIO,
  CATEGORY_CHEST_MIN_ITEMS,
} = require('../src/storage/categories');
const { createCapabilityExecutor } = require('../src/capabilities');
const { createL2Actions } = require('../src/skills/l2');
const { createTaskRuntime } = require('../src/tasks/runtime');
const { validateOrganize, registerOrganize } = require('../src/tasks/builtins/organize');
const { createRegistry } = require('../src/tasks/registry');

function tmpFile(name = 'ledger.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcagent-ledger-'));
  return path.join(dir, name);
}

test('台账登记幂等、分类、内容记录与删除', () => {
  const ledger = new StorageLedger({ filePath: tmpFile() });
  const a = ledger.register({ dimension: 'minecraft:overworld', category: 'general', label: 'chest', x: 1, y: 64, z: 2 });
  const again = ledger.register({ dimension: 'minecraft:overworld', category: 'wood', label: 'wood_chest', x: 1, y: 64, z: 2 });
  assert.strictEqual(again.id, a.id);
  assert.strictEqual(ledger.list().length, 1);
  assert.strictEqual(again.category, 'wood');
  assert.strictEqual(again.label, 'wood_chest');
  assert.ok(ledger.rememberContents(a.id, { oak_log: 12, dirt: 3 }));
  const stored = ledger.list()[0];
  assert.deepStrictEqual(stored.lastContents, { oak_log: 12, dirt: 3 });
  assert.strictEqual(ledger.listByCategory('wood').length, 1);
  assert.strictEqual(ledger.listByCategory('food').length, 0);
  assert.ok(ledger.remove(a.id));
  assert.strictEqual(ledger.list().length, 0);
});

test('台账跨重载保留，损坏文件备份后从空开始', () => {
  const file = tmpFile();
  const ledger = new StorageLedger({ filePath: file });
  const a = ledger.register({ dimension: 'minecraft:overworld', category: 'food', label: 'food_chest', x: 5, y: 70, z: 6 });
  ledger.rememberContents(a.id, { bread: 8 });
  const reloaded = new StorageLedger({ filePath: file });
  const list = reloaded.list();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].category, 'food');
  assert.deepStrictEqual(list[0].lastContents, { bread: 8 });
  const b = reloaded.register({ dimension: 'minecraft:overworld', category: 'general', x: 7, y: 70, z: 6 });
  assert.ok(b.id > a.id);

  const badFile = tmpFile('bad.json');
  fs.writeFileSync(badFile, '{not json', 'utf8');
  const recovered = new StorageLedger({ filePath: badFile });
  assert.strictEqual(recovered.list().length, 0);
  const backups = fs.readdirSync(path.dirname(badFile)).filter((f) => f.startsWith('bad.json.corrupt-'));
  assert.strictEqual(backups.length, 1);
});

test('分类映射与 Blockhead 一致', () => {
  assert.strictEqual(storageCategoryFor('diamond_pickaxe'), 'valuables');
  assert.strictEqual(storageCategoryFor('bread'), 'food');
  assert.strictEqual(storageCategoryFor('iron_pickaxe'), 'equipment');
  assert.strictEqual(storageCategoryFor('oak_log'), 'wood');
  assert.strictEqual(storageCategoryFor('cobblestone'), 'stone');
  assert.strictEqual(storageCategoryFor('raw_iron'), 'ores');
  assert.strictEqual(storageCategoryFor('leather'), 'mob_drops');
  assert.strictEqual(storageCategoryFor('minecraft:dirt'), 'misc');
  assert.deepStrictEqual([...STORAGE_CATEGORIES], [
    'general', 'food', 'wood', 'stone', 'ores', 'valuables', 'equipment', 'mob_drops', 'misc',
  ]);
});

test('扩容决策：无箱子新建通用箱，满时按分类扩容，可复用空通用箱', () => {
  const registered = [{ id: 1, category: 'general', x: 0, y: 64, z: 0 }];
  assert.deepStrictEqual(decideStorageWork({ chests: [], slotsTotal: 0, slotsUsed: 0, items: {}, missingChests: 0, reachable: false }, []), {
    expand: true, createCategory: 'general', reason: 'no storage at home',
  });

  const fullChest = {
    location: registered[0], capacitySlots: 27, usedSlots: 27,
    items: { cobblestone: 64, oak_log: 64, bread: 64, dirt: 64 },
  };
  const full = decideStorageWork({
    chests: [fullChest], slotsTotal: 27, slotsUsed: 27, items: fullChest.items, missingChests: 0, reachable: true,
  }, registered);
  assert.strictEqual(full.expand, true);
  assert.ok(full.createCategory);

  const emptyGeneral = { location: registered[0], capacitySlots: 27, usedSlots: 0, items: {} };
  const items = {};
  for (let i = 0; i < CATEGORY_CHEST_MIN_ITEMS; i += 1) items[`raw_${i}_ore`] = 1;
  items.raw_iron = CATEGORY_CHEST_MIN_ITEMS;
  const reuse = decideStorageWork({
    chests: [emptyGeneral], slotsTotal: 27, slotsUsed: 0, items: { raw_iron: CATEGORY_CHEST_MIN_ITEMS }, missingChests: 0, reachable: true,
  }, registered);
  assert.strictEqual(reuse.expand, false);
  assert.strictEqual(reuse.reuseChestId, 1);
  assert.strictEqual(reuse.createCategory, 'ores');

  const healthy = { location: registered[0], capacitySlots: 27, usedSlots: 3, items: { dirt: 3 } };
  const idle = decideStorageWork({
    chests: [healthy], slotsTotal: 27, slotsUsed: 3, items: { dirt: 3 }, missingChests: 0, reachable: true,
  }, registered);
  assert.strictEqual(idle.expand, false);
  assert.strictEqual(idle.reason, null);
  assert.ok(CHEST_FULL_RATIO > 0 && STORAGE_FULL_RATIO > 0);
});

function makeContainerHarness() {
  const blocks = new Map();
  const inv = [{ name: 'dirt', count: 5, type: 1, stackSize: 64, metadata: null }];
  const chestStacks = new Array(27).fill(null);
  chestStacks[0] = { name: 'cobblestone', count: 12, type: 2, stackSize: 64, metadata: null };
  const key = (x, y, z) => `${x},${y},${z}`;
  blocks.set(key(2, 64, 0), { name: 'chest', position: { x: 2, y: 64, z: 0 }, boundingBox: 'block' });
  const listeners = new Map();
  let seq = 0;
  const invSlots = new Array(36).fill(null);
  invSlots[0] = inv[0];

  function find(arr, name) {
    return arr.find((st) => st && st.name === name) || null;
  }
  function add(arr, name, count) {
    const type = name === 'dirt' ? 1 : 2;
    const existing = find(arr, name);
    if (existing) existing.count += count;
    else arr[arr.findIndex((x) => !x)] = { name, count, type, stackSize: 64, metadata: null };
  }
  function remove(arr, name, count) {
    let left = count;
    for (let i = 0; i < arr.length && left > 0; i += 1) {
      const st = arr[i];
      if (!st || st.name !== name) continue;
      const use = Math.min(st.count, left);
      st.count -= use;
      left -= use;
      if (st.count <= 0) arr[i] = null;
    }
  }
  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    currentWindow: null,
    heldItem: null,
    game: { dimension: 'minecraft:overworld' },
    inventory: { items: () => invSlots.filter(Boolean).map((st, i) => ({ ...st, slot: 9 + i })) },
    blockAt(pos) {
      return blocks.get(key(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))) || null;
    },
    on(event, fn) { listeners.set(event, [...(listeners.get(event) || []), fn]); },
    emit(event, arg) { for (const fn of listeners.get(event) || []) fn(arg); },
    async openContainer() {
      const win = {
        id: (seq += 1),
        type: 'minecraft:chest',
        inventoryStart: 27,
        inventoryEnd: 63,
        get slots() {
          const arr = new Array(63).fill(null);
          for (let i = 0; i < 27; i += 1) arr[i] = chestStacks[i] || null;
          for (let i = 0; i < 36; i += 1) arr[27 + i] = invSlots[i] || null;
          return arr;
        },
        async withdraw(type, metadata, count) {
          remove(chestStacks, 'cobblestone', count);
          add(invSlots, 'cobblestone', count);
        },
        async deposit(type, metadata, count) {
          remove(invSlots, 'dirt', count);
          add(chestStacks, 'dirt', count);
        },
        async close() {
          if (bot.currentWindow === win) bot.currentWindow = null;
          bot.emit('windowClose', win);
        },
      };
      bot.currentWindow = win;
      return win;
    },
    async closeWindow(win) { if (win) await win.close(); },
  };
  const session = {
    bot,
    state: 'connected',
    inventory: () => ({ items: bot.inventory.items() }),
    status: () => ({ state: 'connected', dead: false, self: { x: 0, y: 64, z: 0, health: 20, food: 20 } }),
  };
  return { session, bot, chestStacks, invSlots };
}

test('容器打开、取出、放入后自动更新台账内容', async () => {
  const { session } = makeContainerHarness();
  const ledger = new StorageLedger({ filePath: tmpFile() });
  const executor = createCapabilityExecutor({ session, ledger });
  const scope = { regions: [{ id: 'r', min: { x: 0, y: 63, z: -2 }, max: { x: 4, y: 66, z: 2 } }] };

  const opened = await executor.act('container_open', { x: 2, y: 64, z: 0 }, { scope });
  assert.strictEqual(opened.ok, true);
  let entry = ledger.findAt('minecraft:overworld', 2, 64, 0);
  assert.ok(entry);
  assert.strictEqual(entry.category, 'general');
  assert.deepStrictEqual(entry.lastContents, { cobblestone: 12 });

  const winId = opened.state.window_id;
  const taken = await executor.act('container_take', { window_id: winId, item: 'cobblestone', count: 4 }, { scope });
  assert.strictEqual(taken.ok, true);
  entry = ledger.findAt('minecraft:overworld', 2, 64, 0);
  assert.deepStrictEqual(entry.lastContents, { cobblestone: 8 });

  const put = await executor.act('container_put', { window_id: winId, item: 'dirt', count: 2 }, { scope });
  assert.strictEqual(put.ok, true);
  entry = ledger.findAt('minecraft:overworld', 2, 64, 0);
  assert.deepStrictEqual(entry.lastContents, { cobblestone: 8, dirt: 2 });
});

test('L2 动作打开、取出、放入后自动更新台账内容', async () => {
  const { session } = makeContainerHarness();
  const ledger = new StorageLedger({ filePath: tmpFile() });
  const l2 = createL2Actions({ session, act: async () => ({ ok: true }), ledger });
  const meta = { scope: { regions: [{ id: 'r', min: { x: 0, y: 63, z: -2 }, max: { x: 4, y: 66, z: 2 } }] } };

  const opened = await l2.run('open', { x: 2, y: 64, z: 0 }, meta);
  assert.strictEqual(opened.ok, true);
  let entry = ledger.findAt('minecraft:overworld', 2, 64, 0);
  assert.ok(entry);
  assert.deepStrictEqual(entry.lastContents, { cobblestone: 12 });

  const winId = opened.data.window_id;
  const taken = await l2.run('take', { window_id: winId, item: 'cobblestone', count: 4 }, meta);
  assert.strictEqual(taken.ok, true);
  entry = ledger.findAt('minecraft:overworld', 2, 64, 0);
  assert.deepStrictEqual(entry.lastContents, { cobblestone: 8 });

  const put = await l2.run('put', { window_id: winId, item: 'dirt', count: 2 }, meta);
  assert.strictEqual(put.ok, true);
  entry = ledger.findAt('minecraft:overworld', 2, 64, 0);
  assert.deepStrictEqual(entry.lastContents, { cobblestone: 8, dirt: 2 });
});

test('storage.organize 参数校验与目录可见性', () => {
  assert.throws(() => validateOrganize({}), /region/);
  assert.throws(() => validateOrganize({ region: 'r', action: 'nope' }), /action/);
  assert.throws(() => validateOrganize({ region: 'r', action: 'register' }), /category/);
  assert.throws(() => validateOrganize({ region: 'r', action: 'create', category: 'bogus' }), /category/);
  assert.doesNotThrow(() => validateOrganize({ region: 'r' }));
  assert.doesNotThrow(() => validateOrganize({ region: 'r', action: 'register', category: 'wood' }));

  const { session } = makeContainerHarness();
  const allCaps = [
    'move', 'scan', 'inspect', 'container_open', 'container_take', 'container_put', 'container_close',
    'craft', 'equip', 'place',
  ];
  const runtime = createTaskRuntime({ session, capabilities: allCaps });
  assert.ok(runtime.kernel.catalog().some((t) => t.name === 'storage.organize'));
  const partial = createTaskRuntime({ session, capabilities: ['move', 'scan'] });
  assert.ok(!partial.kernel.catalog().some((t) => t.name === 'storage.organize'));
});

function makeFakeTaskCtx({ ledger, act, observe }) {
  const shared = {};
  return {
    scope: { regions: [{ id: 'yard', min: { x: 0, y: 63, z: -2 }, max: { x: 4, y: 66, z: 2 } }] },
    shared,
    ledger,
    signal: undefined,
    observe: observe || (async () => ({
      status: { dead: false, self: { x: 0, y: 64, z: 0 } },
      inventory: { items: [] },
    })),
    act: act || (async () => ({ ok: true, state: {} })),
    progress() {},
    checkpoint() {},
    loop: async (opts, body) => body({ guard: { checkpoint() {} } }),
  };
}

function makeOrganizeDef() {
  return registerOrganize(createRegistry());
}

test('storage.organize register：登记区域内最近的箱子到指定分类', async () => {
  const ledger = new StorageLedger({ filePath: tmpFile() });
  const def = makeOrganizeDef();
  const ctx = makeFakeTaskCtx({
    ledger,
    act: async (name) => {
      if (name === 'scan') return { ok: true, state: { blocks: [{ x: 2, y: 64, z: 0, name: 'chest' }] } };
      return { ok: true, state: {} };
    },
  });
  const res = await def.run(ctx, { region: 'yard', action: 'register', category: 'wood' });
  assert.strictEqual(res.status, 'succeeded');
  assert.strictEqual(res.data.registered.category, 'wood');
  const entry = ledger.findAt('minecraft:overworld', 2, 64, 0);
  assert.ok(entry);
  assert.strictEqual(entry.category, 'wood');
  assert.strictEqual(entry.label, 'wood_chest');
});

test('storage.organize 空区域建箱：材料不足时停下报缺口', async () => {
  const ledger = new StorageLedger({ filePath: tmpFile() });
  const def = makeOrganizeDef();
  const cells = [];
  for (let x = 0; x <= 4; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      cells.push({ x, y: 63, z, name: 'stone', boundingBox: 'block' });
      cells.push({ x, y: 64, z, name: 'air', boundingBox: 'empty' });
    }
  }
  const ctx = makeFakeTaskCtx({
    ledger,
    act: async (name, params) => {
      if (name === 'scan') return { ok: true, state: { blocks: [] } };
      if (name === 'inspect') return { ok: true, state: { cells, unobserved: [] } };
      if (name === 'craft') throw Object.assign(new Error('missing'), { code: 'missing_materials' });
      return { ok: true, state: {} };
    },
  });
  const res = await def.run(ctx, { region: 'yard', action: 'organize' });
  assert.strictEqual(res.status, 'blocked');
  assert.strictEqual(res.reason, 'missing_materials');
  assert.ok(Array.isArray(res.data.missing) && res.data.missing.length > 0);
  assert.ok(res.data.material_request);
  assert.strictEqual(ledger.list().length, 0);
});

test('storage.organize 越权区域直接拒绝', async () => {
  const ledger = new StorageLedger({ filePath: tmpFile() });
  const def = makeOrganizeDef();
  const ctx = makeFakeTaskCtx({ ledger });
  const res = await def.run(ctx, { region: 'nowhere' });
  assert.strictEqual(res.status, 'blocked');
  assert.strictEqual(res.reason, 'region_not_authorized');
});
