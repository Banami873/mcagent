'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { Vec3 } = require('vec3');
const { createL2Actions } = require('../src/skills/l2');
const { createCapabilityExecutor } = require('../src/capabilities');
const { createServer } = require('../src/server');

const SCOPE = {
  regions: [{ id: 'work', min: { x: -2, y: 60, z: -2 }, max: { x: 6, y: 70, z: 2 } }],
};

const ITEM_IDS = {
  dirt: 1, stone: 2, oak_log: 3, oak_planks: 4, stick: 5, coal: 6, cobblestone: 7,
  torch: 8, iron_pickaxe: 9, bread: 10, iron_helmet: 11, crafting_table: 12,
};
const UNSTACKABLE = new Set(['iron_pickaxe', 'iron_helmet']);

function makeHarness() {
  const blocks = new Map();
  const key = (x, y, z) => `${x},${y},${z}`;
  const airBlock = (x, y, z) => ({ name: 'air', position: new Vec3(x, y, z), boundingBox: 'empty', shapes: [] });
  const set = (x, y, z, name) => blocks.set(key(x, y, z), {
    name,
    position: new Vec3(x, y, z),
    boundingBox: name === 'air' ? 'empty' : 'block',
    shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]],
  });
  set(0, 63, 0, 'stone');
  set(0, 64, 0, 'air');
  set(1, 64, 0, 'chest');
  set(2, 64, 0, 'dirt');
  set(3, 64, 0, 'bedrock');
  set(4, 64, 0, 'air');
  set(4, 63, 0, 'stone');
  set(0, 64, 1, 'crafting_table');

  const calls = [];
  const stackSizeOf = (name) => (UNSTACKABLE.has(name) ? 1 : 64);
  const makeStack = (name, count, slot) => ({
    name, type: ITEM_IDS[name] || 99, count, metadata: 0, stackSize: stackSizeOf(name), slot,
  });

  // 玩家背包窗口（id 0）：0 结果格；1–4 合成格；5–8 护甲；9–35 主背包；36–44 快捷栏；45 副手
  const invSlots = new Array(46).fill(null);
  const putIntoInventory = (name, count) => {
    let left = count;
    for (let i = 9; i < 45 && left > 0; i += 1) {
      const st = invSlots[i];
      if (st && st.name === name && st.count < st.stackSize) {
        const add = Math.min(left, st.stackSize - st.count);
        st.count += add;
        left -= add;
      }
    }
    for (let i = 9; i < 45 && left > 0; i += 1) {
      if (!invSlots[i]) {
        const add = Math.min(left, stackSizeOf(name));
        invSlots[i] = makeStack(name, add, i);
        left -= add;
      }
    }
    if (left > 0) throw new Error('inventory full in test harness');
  };
  const stackOf = (predicate) => {
    for (let i = 9; i < 45; i += 1) if (invSlots[i] && predicate(invSlots[i])) return invSlots[i];
    return null;
  };
  putIntoInventory('dirt', 3);
  putIntoInventory('cobblestone', 4);
  putIntoInventory('oak_log', 2);

  // 配方：inShape / ingredients 与真实 prismarine-recipe 结构一致（空格为 id -1）
  const R = (name) => ({ id: ITEM_IDS[name] || 99, metadata: null, count: 1 });
  const E = { id: -1, metadata: null, count: 1 };
  const recipes = [
    {
      id: 1, requiresTable: false,
      ingredients: [R('oak_log')],
      delta: [{ id: ITEM_IDS.oak_log, count: -1 }, { id: ITEM_IDS.oak_planks, count: 4 }],
      result: { id: ITEM_IDS.oak_planks, name: 'oak_planks', count: 4 },
    },
    {
      id: 2, requiresTable: true,
      inShape: [[R('oak_planks'), R('oak_planks'), R('oak_planks')], [E, R('stick'), E], [E, R('stick'), E]],
      delta: [{ id: ITEM_IDS.oak_planks, count: -3 }, { id: ITEM_IDS.stick, count: -2 }, { id: ITEM_IDS.iron_pickaxe, count: 1 }],
      result: { id: ITEM_IDS.iron_pickaxe, name: 'iron_pickaxe', count: 1 },
    },
    {
      id: 3, requiresTable: false,
      ingredients: [R('stick'), R('coal')],
      delta: [{ id: ITEM_IDS.stick, count: -1 }, { id: ITEM_IDS.coal, count: -1 }, { id: ITEM_IDS.torch, count: 4 }],
      result: { id: ITEM_IDS.torch, name: 'torch', count: 4 },
    },
    {
      id: 4, requiresTable: false,
      inShape: [[R('oak_planks'), R('oak_planks')], [R('oak_planks'), R('oak_planks')]],
      delta: [{ id: ITEM_IDS.oak_planks, count: -4 }, { id: ITEM_IDS.crafting_table, count: 1 }],
      result: { id: ITEM_IDS.crafting_table, name: 'crafting_table', count: 1 },
    },
  ];

  const countOf = (name) => {
    let sum = 0;
    for (let i = 9; i < 45; i += 1) {
      if (invSlots[i] && invSlots[i].name === name) sum += invSlots[i].count;
    }
    return sum;
  };
  const deltaName = (d) => Object.keys(ITEM_IDS).find((n) => ITEM_IDS[n] === d.id);
  const canCraft = (recipe, table) => {
    if (recipe.requiresTable && !table) return false;
    return recipe.delta.every((d) => d.count >= 0 || countOf(deltaName(d)) >= -d.count);
  };

  function gridMatches(recipe, grid, w) {
    const nonEmpty = grid.filter(Boolean);
    if (Array.isArray(recipe.inShape)) {
      if (recipe.inShape.length > w) return false;
      for (let y = 0; y < w; y += 1) {
        for (let x = 0; x < w; x += 1) {
          const cell = grid[x + w * y];
          const need = (recipe.inShape[y] && recipe.inShape[y][x]) || E;
          if (!need || need.id === -1) {
            if (cell) return false;
          } else if (!cell || cell.type !== need.id) return false;
        }
      }
      return true;
    }
    if (Array.isArray(recipe.ingredients)) {
      if (nonEmpty.length !== recipe.ingredients.length) return false;
      const pool = recipe.ingredients.map((i) => i.id).sort();
      const have = nonEmpty.map((c) => c.type).sort();
      return pool.every((id, i) => id === have[i]);
    }
    return false;
  }

  function recomputeResult(win, w) {
    const grid = [];
    for (let i = 1; i <= w * w; i += 1) grid.push(win.slots[i]);
    const found = recipes.find((r) => (!r.requiresTable || w === 3) && gridMatches(r, grid, w));
    win.slots[0] = found ? makeStack(found.result.name, found.result.count, 0) : null;
  }

  function consumeGrid(win, w) {
    for (let i = 1; i <= w * w; i += 1) {
      const st = win.slots[i];
      if (!st) continue;
      st.count -= 1;
      if (st.count <= 0) setSlot(win, i, null);
    }
  }

  const invWindow = {
    id: 0,
    type: 'minecraft:inventory',
    inventoryStart: 9,
    inventoryEnd: 45,
    slots: invSlots,
    selectedItem: null,
    get craftingResultSlot() { return 0; },
    findInventoryItem(type, metadata) {
      for (let i = this.inventoryStart; i < this.inventoryEnd; i += 1) {
        const st = this.slots[i];
        if (st && st.type === type && (metadata == null || st.metadata === metadata)) return st;
      }
      return null;
    },
    findItemRange(start, end, type, metadata, notFull) {
      for (let i = start; i < end; i += 1) {
        const st = this.slots[i];
        if (st && st.type === type && (metadata == null || st.metadata === metadata)
          && (!notFull || st.count < st.stackSize)) return st;
      }
      return null;
    },
    firstEmptySlotRange(start, end) {
      for (let i = start; i < end; i += 1) if (!this.slots[i]) return i;
      return null;
    },
  };

  // 与真实 Window.updateSlot 一致：入槽的物品带上真实槽位号
  const setSlot = (win, index, stack) => {
    if (stack) stack.slot = index;
    win.slots[index] = stack || null;
  };

  let tableWindow = null;
  function fakeClick(win, slot, button, mode, w) {
    const sel = win.selectedItem;
    if (mode === 0 && button === 0) {
      if (slot === 0) {
        if (win.slots[0] && !sel) {
          win.selectedItem = win.slots[0];
          setSlot(win, 0, null);
          consumeGrid(win, w);
          recomputeResult(win, w);
        }
        return;
      }
      if (sel) {
        const target = win.slots[slot];
        if (target && target.type === sel.type && target.count < target.stackSize) {
          const add = Math.min(sel.count, target.stackSize - target.count);
          target.count += add;
          sel.count -= add;
          if (sel.count <= 0) win.selectedItem = null;
        } else {
          setSlot(win, slot, sel);
          win.selectedItem = target || null;
        }
      } else if (win.slots[slot]) {
        win.selectedItem = win.slots[slot];
        setSlot(win, slot, null);
      }
      if (slot >= 1 && slot <= w * w) recomputeResult(win, w);
      return;
    }
    if (mode === 0 && button === 1) {
      if (!sel) return;
      const target = win.slots[slot];
      if (!target) {
        setSlot(win, slot, { ...sel, count: 1 });
        sel.count -= 1;
        if (sel.count <= 0) win.selectedItem = null;
      } else if (target.type === sel.type && target.count < target.stackSize) {
        target.count += 1;
        sel.count -= 1;
        if (sel.count <= 0) win.selectedItem = null;
      }
      if (slot >= 1 && slot <= w * w) recomputeResult(win, w);
    }
  }

  const entities = {
    9: { id: 9, name: 'zombie', type: 'mob', position: new Vec3(1.5, 64, -1.5), health: 20 },
    10: { id: 10, name: 'cow', type: 'mob', position: new Vec3(2.5, 64, -1.5), health: 10 },
  };

  const bot = {
    version: '1.20.1',
    entity: { position: new Vec3(0, 64, 0), eyeHeight: 1.62 },
    heldItem: null,
    entities,
    inventory: invWindow,
    world: {
      getBlock(p) {
        const x = Math.floor(p.x);
        const y = Math.floor(p.y);
        const z = Math.floor(p.z);
        return blocks.get(key(x, y, z)) || airBlock(x, y, z);
      },
    },
    registry: {
      itemsByName: Object.fromEntries(Object.entries(ITEM_IDS).map(([name, id]) => [name, { id, name }])),
      items: Object.fromEntries(Object.entries(ITEM_IDS).map(([name, id]) => [id, { id, name }])),
    },
    blockAt(p) { return blocks.get(key(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))) || airBlock(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)); },
    findBlocks({ point, matching, maxDistance = 16, count = 1 } = {}) {
      const origin = point || bot.entity.position;
      const found = [];
      for (const b of blocks.values()) {
        if (!b || typeof matching !== 'function' || !matching(b)) continue;
        const d = b.position.distanceTo(origin);
        if (d <= maxDistance) found.push({ pos: b.position, d });
      }
      found.sort((a, b) => a.d - b.d);
      return found.slice(0, count).map((item) => item.pos.clone());
    },
    findBlock() { return null; },
    async dig(b) { set(b.position.x, b.position.y, b.position.z, 'air'); },
    async placeBlock(ref, face) {
      set(ref.position.x + face.x, ref.position.y + face.y, ref.position.z + face.z, bot.heldItem ? bot.heldItem.name : 'unknown');
    },
    async openContainer(block) {
      calls.push(['openContainer', block.name]);
      return window;
    },
    async openBlock(block) {
      calls.push(['openBlock', block.name]);
      const slots = new Array(46).fill(null);
      for (let i = 9; i < 45; i += 1) if (invSlots[i]) slots[i + 1] = { ...invSlots[i], slot: i + 1 };
      const win = {
        id: 7,
        type: 'minecraft:crafting',
        inventoryStart: 10,
        inventoryEnd: 46,
        slots,
        selectedItem: null,
        findInventoryItem: invWindow.findInventoryItem,
        findItemRange: invWindow.findItemRange,
        firstEmptySlotRange: invWindow.firstEmptySlotRange,
      };
      tableWindow = win;
      bot.currentWindow = win;
      return win;
    },
    async closeWindow(win) {
      calls.push(['closeWindow', win && win.type]);
      if (win === tableWindow) {
        for (let i = 10; i < 46; i += 1) invSlots[i - 1] = win.slots[i] ? { ...win.slots[i], slot: i - 1 } : null;
        tableWindow = null;
      }
      bot.currentWindow = null;
    },
    async clickWindow(slot, mouseButton, mode) {
      const win = bot.currentWindow || bot.inventory;
      const w = win === tableWindow ? 3 : 2;
      fakeClick(win, slot, mouseButton, mode, w);
      calls.push(['click', win.type, slot, mouseButton, mode]);
    },
    recipesFor(id, meta, min, table) {
      return recipes.filter((r) => r.result.id === id && canCraft(r, table));
    },
    recipesAll(id, meta, table) {
      return recipes.filter((r) => r.result.id === id && (!r.requiresTable || table));
    },
    armorManager: {
      async equipAll() { calls.push(['equipAll']); },
    },
    lookAt: async () => {},
  };
  const botListeners = new Map();
  bot.on = (event, fn) => {
    botListeners.set(event, [...(botListeners.get(event) || []), fn]);
  };
  bot.emit = (event, arg) => {
    for (const fn of [...(botListeners.get(event) || [])]) fn(arg);
  };

  // 容器（箱子）窗口：27 格容器 + 36 格玩家背包（背包区读窗口槽位，与真实服务端一致）
  const chestStacks = [{ name: 'dirt', type: ITEM_IDS.dirt, count: 5, metadata: 0 }];
  const invList = () => {
    const out = [];
    // 窗口背包区顺序：快捷栏(36–44) 在前，主背包(9–35) 在后
    for (let i = 36; i < 45; i += 1) if (invSlots[i]) out.push(invSlots[i]);
    for (let i = 9; i < 36; i += 1) if (invSlots[i]) out.push(invSlots[i]);
    return out;
  };
  const window = {
    type: 'minecraft:chest',
    title: 'Chest',
    inventoryStart: 27,
    inventoryEnd: 63,
    get slots() {
      const arr = new Array(63).fill(null);
      chestStacks.forEach((s, i) => { if (s.count > 0) arr[i] = s; });
      invList().forEach((s, i) => { arr[27 + i] = s; });
      return arr;
    },
    async withdraw(type, metadata, count) {
      const s = chestStacks.find((x) => x.type === type && x.count > 0);
      if (!s || s.count < count) throw new Error('not enough in window');
      s.count -= count;
      putIntoInventory(s.name, count);
    },
    async deposit(type, metadata, count) {
      const inv = invList().find((x) => x.type === type && x.count > 0);
      if (!inv || inv.count < count) throw new Error('not enough in inventory');
      inv.count -= count;
      if (inv.count <= 0) invSlots[inv.slot] = null;
      const slot = chestStacks.find((x) => x.type === type);
      if (slot) slot.count += count;
      else chestStacks.push({ name: inv.name, type, count, metadata: 0 });
    },
  };

  const session = {
    bot,
    state: 'connected',
    async move(opts) {
      calls.push(['move', opts]);
      bot.entity.position = new Vec3(opts.x, opts.y, opts.z);
      return { result: 'arrived' };
    },
    inventory() { return { items: invList().map((it) => ({ name: it.name, count: it.count, slot: it.slot })), food: 18 }; },
    async equip(item, destination) {
      calls.push(['equip', item, destination]);
      bot.heldItem = { name: item, count: 1 };
      return { equipped: { name: item, destination }, inventory: { items: invList().map((it) => ({ ...it })) } };
    },
    async eat(item) { calls.push(['eat', item]); return { ate: { name: item || 'bread' } }; },
    status() { return { state: 'connected', self: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z } }; },
    stop() { calls.push(['stop']); return { stopped: true }; },
  };

  let currentScope = SCOPE;
  let signal;
  const executor = createCapabilityExecutor({ session });
  const act = (name, params, meta = {}) => executor.act(name, params, {
    signal: meta.signal || signal,
    scope: meta.scope === undefined ? currentScope : meta.scope,
    ...(meta.timeout_ms === undefined ? {} : { timeout_ms: meta.timeout_ms }),
  });
  const rawL2 = createL2Actions({ session, act });
  const l2 = {
    ...rawL2,
    run: (action, params, meta = {}) => rawL2.run(action, params, { scope: currentScope, ...meta }),
  };
  const withWindow = () => { bot.currentWindow = window; return window; };
  return {
    bot, session, l2, window, chestStacks, calls, set, blocks, invSlots,
    items: () => invList(),
    addItem: putIntoInventory,
    countOf,
    setScope(scope) { currentScope = scope; },
    setSignal(s) { signal = s; },
    withWindow,
  };
}

const ok = async (p) => {
  const r = await p;
  assert.equal(r.ok, true, `expected ok, got ${JSON.stringify(r)}`);
  return r;
};

test('L2 目录列出 11 个核心动作（含 close）并带语义参数说明', () => {
  const { l2 } = makeHarness();
  const names = l2.catalog().map((a) => a.name).sort();
  assert.deepEqual(names, [
    'close', 'craft', 'dig_block', 'eat', 'equip', 'go_to', 'observe', 'open', 'place_block', 'put', 'take',
  ]);
  const goTo = l2.catalog().find((a) => a.name === 'go_to');
  assert.equal(goTo.params.x, 'number');
});

test('go_to / dig_block / place_block：成功回执与 scope 拒绝原因', async () => {
  const h = makeHarness();
  const moved = await ok(h.l2.run('go_to', { x: 1, y: 64, z: 0 }));
  assert.equal(moved.status, 'succeeded');
  assert.equal(moved.reason, null);
  assert.deepEqual(moved.data.moved, { x: 1, y: 64, z: 0 });
  assert.equal(typeof moved.at, 'number');

  const dug = await ok(h.l2.run('dig_block', { x: 2, y: 64, z: 0 }));
  assert.equal(dug.data.block.after, 'air');

  const placed = await ok(h.l2.run('place_block', { x: 4, y: 64, z: 0, item: 'cobblestone' }));
  assert.equal(placed.data.placed.item, 'cobblestone');
  assert.equal(h.blocks.get('4,64,0').name, 'cobblestone');

  const protectedRes = await h.l2.run('dig_block', { x: 3, y: 64, z: 0 });
  assert.equal(protectedRes.ok, false);
  assert.equal(protectedRes.reason, 'protected_block');

  const outScope = await h.l2.run('go_to', { x: 20, y: 64, z: 0 });
  assert.equal(outScope.ok, false);
  assert.equal(outScope.reason, 'out_of_scope');

  const protectedPlace = await h.l2.run('place_block', { x: 4, y: 64, z: 0, item: 'dirt', against: 'up' });
  assert.equal(protectedPlace.ok, false);
  assert.equal(protectedPlace.reason, 'target_occupied'); // 该位置刚放了圆石
});

test('go_to 按真实移动结果判失败：no_path/timeout/stopped/disconnected/died 不谎报到达', async () => {
  const h = makeHarness();
  const original = h.session.move;
  const cases = [
    ['no_path', 'no_path'],
    ['timeout', 'timeout'],
    ['stopped', 'interrupted'],
    ['hazard', 'interrupted'],
    ['disconnected', 'not_connected'],
    ['died', 'dead'],
    ['stuck', 'no_path'],
  ];
  for (const [outcome, reason] of cases) {
    h.session.move = async () => ({ result: outcome, distance: 3 });
    const res = await h.l2.run('go_to', { x: 2, y: 64, z: 0 });
    assert.equal(res.ok, false, `outcome=${outcome}`);
    assert.equal(res.status, 'failed', `outcome=${outcome}`);
    assert.equal(res.reason, reason, `outcome=${outcome}`);
  }
  h.session.move = async (opts) => {
    h.session.bot.entity.position = { x: opts.x, y: opts.y, z: opts.z };
    return { result: 'arrived', distance: 0.5, elapsed_ms: 12 };
  };
  const moved = await ok(h.l2.run('go_to', { x: 2, y: 64, z: 0 }));
  assert.equal(moved.status, 'succeeded');
  assert.equal(moved.data.distance, 0.5);
  assert.equal(moved.data.elapsed_ms, 12);
  h.session.move = original;
});

test('open / take / put / close：窗口编号、摘要、数量核对与失败原因', async () => {
  const h = makeHarness();
  const opened = await ok(h.l2.run('open', { x: 1, y: 64, z: 0 }));
  const wid = opened.data.window_id;
  assert.ok(wid, 'open 必须返回 window_id');
  assert.equal(opened.data.window.type, 'minecraft:chest');
  assert.deepEqual(opened.data.window.items, [{ slot: 0, name: 'dirt', count: 5 }]);
  h.withWindow();

  const noId = await h.l2.run('take', { item: 'dirt', count: 1 });
  assert.equal(noId.reason, 'invalid_params');
  const wrongId = await h.l2.run('take', { item: 'dirt', count: 1, window_id: 'other' });
  assert.equal(wrongId.reason, 'no_open_window');

  const taken = await ok(h.l2.run('take', { item: 'dirt', count: 2, window_id: wid }));
  assert.deepEqual(taken.data, { item: 'dirt', taken: 2, remaining: 3 });
  assert.equal(h.session.inventory().items.find((i) => i.name === 'dirt').count, 5);

  const put = await ok(h.l2.run('put', { item: 'dirt', count: 1, window_id: wid }));
  assert.deepEqual(put.data, { item: 'dirt', put: 1, remaining: 4 });
  assert.equal(h.chestStacks[0].count, 4);

  const missing = await h.l2.run('take', { item: 'diamond', count: 1, window_id: wid });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'target_not_found');

  const tooMany = await ok(h.l2.run('take', { item: 'dirt', count: 99, window_id: wid }));
  assert.equal(tooMany.data.taken, 4);

  const closed = await ok(h.l2.run('close', { window_id: wid }));
  assert.equal(closed.data.closed, true);
  assert.equal(h.bot.currentWindow, null);

  const noWindow = await h.l2.run('take', { item: 'dirt', window_id: wid });
  assert.equal(noWindow.ok, false);
  assert.equal(noWindow.reason, 'no_open_window');

  const closeAgain = await h.l2.run('close', { window_id: wid });
  assert.equal(closeAgain.ok, false);
  assert.equal(closeAgain.reason, 'no_open_window');

  const outOfReach = await h.l2.run('open', { x: 30, y: 64, z: 0 });
  assert.equal(outOfReach.ok, false);
  assert.equal(outOfReach.reason, 'out_of_range');

  h.setScope({ regions: [{ id: 'work', min: { x: 0, y: 60, z: -2 }, max: { x: 30, y: 70, z: 2 } }] });
  const far = await h.l2.run('open', { x: 20, y: 64, z: 0 });
  assert.equal(far.reason, 'out_of_range'); // 超出触及范围
});

test('容器窗口：关闭/断线/死亡后清掉窗口与编号，失效句柄明确报错且不操作旧窗口', async () => {
  const h = makeHarness();
  let wid = null;
  const openWindow = async () => {
    const opened = await ok(h.l2.run('open', { x: 1, y: 64, z: 0 }));
    assert.equal(opened.ok, true);
    wid = opened.data.window_id;
    h.withWindow();
    assert.ok(h.l2.state.window);
  };

  await openWindow();
  h.bot.emit('windowClose', h.window);
  assert.equal(h.l2.state.window, null);
  assert.equal(h.l2.state.windowId, null);
  const takeClosed = await h.l2.run('take', { item: 'dirt', window_id: wid });
  assert.equal(takeClosed.ok, false);
  assert.equal(takeClosed.reason, 'no_open_window');
  const putClosed = await h.l2.run('put', { item: 'dirt', window_id: wid });
  assert.equal(putClosed.ok, false);
  assert.equal(putClosed.reason, 'no_open_window');

  await openWindow();
  h.bot.currentWindow = null;
  const staleTake = await h.l2.run('take', { item: 'dirt', window_id: wid });
  assert.equal(staleTake.ok, false);
  assert.equal(staleTake.reason, 'no_open_window');
  assert.equal(h.l2.state.window, null);

  await openWindow();
  h.bot.currentWindow = null;
  const stalePut = await h.l2.run('put', { item: 'dirt', window_id: wid });
  assert.equal(stalePut.ok, false);
  assert.equal(stalePut.reason, 'no_open_window');
  assert.equal(h.l2.state.window, null);

  await openWindow();
  h.bot.currentWindow = null;
  const staleClose = await h.l2.run('close', { window_id: wid });
  assert.equal(staleClose.ok, false);
  assert.equal(staleClose.reason, 'no_open_window');
  assert.equal(h.l2.state.window, null);

  await openWindow();
  h.session.dead = true;
  h.bot.emit('death');
  assert.equal(h.l2.state.window, null);
  for (const action of ['take', 'put', 'close']) {
    const res = await h.l2.run(action, action === 'close' ? { window_id: wid } : { item: 'dirt', window_id: wid });
    assert.equal(res.ok, false, `dead ${action}`);
    assert.equal(res.reason, 'dead', `dead ${action}`);
  }
  h.session.dead = false;

  await openWindow();
  h.session.state = 'disconnected';
  h.bot.emit('end');
  assert.equal(h.l2.state.window, null);
  for (const action of ['take', 'put', 'close']) {
    const res = await h.l2.run(action, action === 'close' ? { window_id: wid } : { item: 'dirt', window_id: wid });
    assert.equal(res.ok, false, `disconnected ${action}`);
    assert.equal(res.reason, 'not_connected', `disconnected ${action}`);
  }

  h.session.state = 'connected';
  h.bot.currentWindow = null;
  await openWindow();
  const taken = await ok(h.l2.run('take', { item: 'dirt', count: 1, window_id: wid }));
  assert.equal(taken.data.taken, 1);
});

test('craft：不再隐式找附近工作台，显式 station_radius 才搜索附近工作台', async () => {
  const h = makeHarness();
  const tableBlock = h.bot.blockAt({ x: 0, y: 64, z: 1 });
  assert.equal(tableBlock.name, 'crafting_table');
  let searches = 0;
  h.bot.findBlock = () => { searches += 1; return tableBlock; };
  const implicit = await h.l2.run('craft', { item: 'iron_pickaxe', count: 1 });
  assert.equal(implicit.ok, false);
  assert.equal(implicit.reason, 'station_required');
  assert.equal(searches, 0, '未传 station_radius 不应搜索附近工作台');
  const explicit = await h.l2.run('craft', { item: 'iron_pickaxe', count: 1, station_radius: 5 });
  assert.equal(explicit.ok, false);
  assert.equal(explicit.reason, 'missing_materials');
  assert.ok(searches >= 1, '显式 station_radius 应触发附近工作台搜索');
  const badRadius = await h.l2.run('craft', { item: 'iron_pickaxe', station_radius: -1 });
  assert.equal(badRadius.reason, 'invalid_params');
  const hand = await ok(h.l2.run('craft', { item: 'oak_planks', count: 1 }));
  assert.equal(hand.data.crafted, 1);
});

test('craft：合成成功核对产出，缺料返回 missing_materials 与清单，需要工作台返回 station_required', async () => {
  const h = makeHarness();
  const crafted = await ok(h.l2.run('craft', { item: 'oak_planks', count: 1 }));
  assert.equal(crafted.data.item, 'oak_planks');
  assert.equal(crafted.data.crafted, 1);
  assert.equal(crafted.data.produced, 4);
  assert.equal(h.countOf('oak_log'), 1);

  // 连续合成 count>1：每次只合成一次，2 个原木应得到 8 木板且不丢原料/产物
  h.addItem('oak_log', 2);
  const twice = await ok(h.l2.run('craft', { item: 'oak_planks', count: 2 }));
  assert.equal(twice.data.crafted, 2);
  assert.equal(twice.data.produced, 8);
  assert.equal(h.countOf('oak_log'), 1); // 2+2-1-2
  assert.equal(h.countOf('oak_planks'), 12); // 4 + 8

  const missing = await h.l2.run('craft', { item: 'torch', count: 1 });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'missing_materials');
  assert.equal(missing.data.extra.missing.some((m) => m.item === 'stick' || m.item === 'coal'), true);

  const needTable = await h.l2.run('craft', { item: 'iron_pickaxe', count: 1 });
  assert.equal(needTable.ok, false);
  assert.equal(needTable.reason, 'station_required');

  const unknown = await h.l2.run('craft', { item: 'not_an_item', count: 1 });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.reason, 'target_not_found');

  const badCount = await h.l2.run('craft', { item: 'oak_planks', count: 0 });
  assert.equal(badCount.ok, false);
  assert.equal(badCount.reason, 'invalid_params');
});

test('craft：带 station 时缺料按 count 缩放，station 非法报错', async () => {
  const h = makeHarness();
  h.bot.entity.position = { x: 0.5, y: 64, z: 0.5 };
  // 背包里只有 2 原木（→最多 8 木板），没有木棍：合成 2 把铁镐应缺 6 木板与 4 木棍
  const lacking = await h.l2.run('craft', { item: 'iron_pickaxe', count: 2, station: { x: 0, y: 64, z: 1 } });
  assert.equal(lacking.ok, false);
  assert.equal(lacking.reason, 'missing_materials');
  const plankNeed = lacking.data.extra.missing.find((m) => m.item === 'oak_planks');
  const stickNeed = lacking.data.extra.missing.find((m) => m.item === 'stick');
  assert.equal(plankNeed.required, 6); // 3 木板/次 × 2
  assert.equal(stickNeed.required, 4); // 2 木棍/次 × 2

  const wrongStation = await h.l2.run('craft', { item: 'iron_pickaxe', count: 1, station: { x: 0, y: 63, z: 0 } });
  assert.equal(wrongStation.ok, false);
  assert.equal(wrongStation.reason, 'station_not_found');
});

test('craft：工作台 3x3 连续合成 2 次（服务端窗口背包区核对数量）', async () => {
  const h = makeHarness();
  h.bot.entity.position = { x: 0.5, y: 64, z: 0.5 };
  const put = (name, n) => {
    let left = n;
    for (let i = 9; i < 45 && left > 0; i += 1) {
      if (!h.invSlots[i]) {
        const add = Math.min(left, name === 'iron_pickaxe' ? 1 : 64);
        h.invSlots[i] = { name, type: ITEM_IDS[name], count: add, metadata: 0, stackSize: 64, slot: i };
        left -= add;
      }
    }
  };
  await ok(h.l2.run('craft', { item: 'oak_planks', count: 2 })); // 2 原木 → 8 木板
  put('stick', 4);
  const crafted = await ok(h.l2.run('craft', {
    item: 'iron_pickaxe', count: 2, station: { x: 0, y: 64, z: 1 },
  }));
  assert.equal(crafted.data.crafted, 2);
  assert.equal(crafted.data.produced, 2);
  assert.equal(h.countOf('iron_pickaxe'), 2);
  assert.equal(h.countOf('oak_planks'), 2); // 8 - 3*2
  assert.equal(h.countOf('stick'), 0); // 4 - 2*2
  assert.equal(h.bot.currentWindow, null); // 合成结束必须关窗
  assert.ok(h.calls.some((c) => c[0] === 'openBlock' && c[1] === 'crafting_table'));
  assert.ok(h.calls.some((c) => c[0] === 'closeWindow'));
});

test('equip / eat / observe：护甲走 armor-manager，进食回退 session，观察按距离列出实体', async () => {
  const h = makeHarness();
  h.addItem('bread', 1);
  const armor = await ok(h.l2.run('equip', { destination: 'head' }));
  assert.equal(armor.data.via, 'armor-manager');
  assert.deepEqual(h.calls.find((c) => c[0] === 'equipAll'), ['equipAll']);

  const eaten = await ok(h.l2.run('eat', { item: 'bread' }));
  assert.deepEqual(eaten.data.ate, { name: 'bread' });

  const observed = await ok(h.l2.run('observe', { radius: 8 }));
  assert.equal(observed.data.entities.length, 2);
  assert.equal(observed.data.entities[0].name, 'zombie');
  assert.ok(observed.data.entities[0].distance < observed.data.entities[1].distance);

  const badRadius = await h.l2.run('observe', { radius: 100 });
  assert.equal(badRadius.ok, false);
  assert.equal(badRadius.reason, 'invalid_params');

  const badEquip = await h.l2.run('equip', { item: 'iron_helmet', destination: 'tail' });
  assert.equal(badEquip.ok, false);
  assert.equal(badEquip.reason, 'invalid_params');
});

test('L2 HTTP 白名单路由：actions 目录、run 回执、未知动作 400、超时中断', async () => {
  const h = makeHarness();
  // 构造一个挂起的 go_to 以触发超时
  h.session.move = (opts) => new Promise((resolve) => {
    const t = setTimeout(() => resolve({ result: 'arrived' }), 50);
    opts._resolve = resolve;
    void t;
  });
  const server = createServer(h.session, { l2: h.l2 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const catRes = await fetch(`${base}/l2/actions`);
    assert.equal(catRes.status, 200);
    const cat = await catRes.json();
    assert.equal(cat.actions.length, 11);

    const runRes = await fetch(`${base}/l2/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'dig_block', params: { x: 2, y: 64, z: 0 }, scope: SCOPE }),
    });
    assert.equal(runRes.status, 200);
    const receipt = await runRes.json();
    assert.equal(receipt.ok, true);
    assert.equal(receipt.action, 'dig_block');

    const badAction = await fetch(`${base}/l2/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'launch_missile', params: {} }),
    });
    assert.equal(badAction.status, 400);
    assert.equal((await badAction.json()).error, 'unknown_action');

    const badParams = await fetch(`${base}/l2/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'go_to', params: [] }),
    });
    assert.equal(badParams.status, 400);

    // 超时：move 永不返回，l2 回执 reason=timeout（由 signal 控制）
    const hanging = makeHarness();
    hanging.session.move = () => new Promise(() => {});
    const hangingL2 = createL2Actions({
      session: hanging.session,
      act: (name, params, meta) => {
        if (name === 'move') {
          return new Promise((_resolve, reject) => {
            if (meta.signal && meta.signal.aborted) reject(new Error('aborted'));
            meta.signal && meta.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return Promise.resolve({ ok: true });
      },
    });
    const ac = new AbortController();
    setTimeout(() => ac.abort('timeout'), 20);
    const receipt2 = await hangingL2.run('go_to', { x: 1, y: 64, z: 0 }, { signal: ac.signal, scope: SCOPE });
    assert.equal(receipt2.ok, false);
    assert.equal(receipt2.reason, 'timeout');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('go_to 的时限：/l2/run 的 timeout_ms 经 meta 传到 move，未传时不下发', async () => {
  const h = makeHarness();
  const seen = [];
  const realMove = h.session.move.bind(h.session);
  h.session.move = (opts) => { seen.push(opts); return realMove(opts); };

  await ok(h.l2.run('go_to', { x: 1, y: 64, z: 0 }, { timeout_ms: 65000 }));
  assert.equal(seen[0].timeout_ms, 65000);
  assert.equal(h.calls.filter((c) => c[0] === 'move').length, 1);

  await ok(h.l2.run('go_to', { x: 1, y: 64, z: 0 }));
  assert.equal(seen[1].timeout_ms, undefined);

  const server = createServer(h.session, { l2: h.l2 });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const withTimeout = await fetch(`${base}/l2/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'go_to', params: { x: 1, y: 64, z: 0 }, scope: SCOPE, timeout_ms: 65000 }),
    });
    assert.equal(withTimeout.status, 200);
    const receipt = await withTimeout.json();
    assert.equal(receipt.ok, true);
    assert.equal(seen[2].timeout_ms, 65000);

    const without = await fetch(`${base}/l2/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'go_to', params: { x: 1, y: 64, z: 0 }, scope: SCOPE }),
    });
    assert.equal(without.status, 200);
    await without.json();
    assert.equal(seen[3].timeout_ms, undefined);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
