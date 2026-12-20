'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createL2Actions } = require('../src/skills/l2');
const { createCapabilityExecutor } = require('../src/capabilities');
const { createServer } = require('../src/server');

const SCOPE = {
  regions: [{ id: 'work', min: { x: -2, y: 60, z: -2 }, max: { x: 6, y: 70, z: 2 } }],
};

const ITEM_IDS = {
  dirt: 1, stone: 2, oak_log: 3, oak_planks: 4, stick: 5, coal: 6, cobblestone: 7,
  torch: 8, iron_pickaxe: 9, bread: 10, iron_helmet: 11,
};

function makeHarness() {
  const blocks = new Map();
  const key = (x, y, z) => `${x},${y},${z}`;
  const set = (x, y, z, name) => blocks.set(key(x, y, z), {
    name, position: { x, y, z }, boundingBox: name === 'air' ? 'empty' : 'block',
  });
  set(0, 63, 0, 'stone');
  set(0, 64, 0, 'air');
  set(1, 64, 0, 'chest');
  set(2, 64, 0, 'dirt');
  set(3, 64, 0, 'bedrock');
  set(4, 64, 0, 'air');
  set(4, 63, 0, 'stone');

  let items = [
    { name: 'dirt', type: ITEM_IDS.dirt, count: 3, metadata: 0 },
    { name: 'cobblestone', type: ITEM_IDS.cobblestone, count: 4, metadata: 0 },
    { name: 'oak_log', type: ITEM_IDS.oak_log, count: 2, metadata: 0 },
  ];

  const recipes = [
    {
      id: 1, requiresTable: false,
      delta: [{ name: 'oak_log', count: -1 }],
      result: { id: ITEM_IDS.oak_planks, name: 'oak_planks', count: 4 },
    },
    {
      id: 2, requiresTable: true,
      delta: [{ name: 'oak_planks', count: -3 }, { name: 'stick', count: -2 }],
      result: { id: ITEM_IDS.iron_pickaxe, name: 'iron_pickaxe', count: 1 },
    },
    {
      id: 3, requiresTable: false,
      delta: [{ name: 'stick', count: -1 }, { name: 'coal', count: -1 }],
      result: { id: ITEM_IDS.torch, name: 'torch', count: 4 },
    },
  ];

  const countOf = (name) => items.filter((it) => it.name === name).reduce((s, it) => s + it.count, 0);
  const addItem = (name, count) => {
    const existing = items.find((it) => it.name === name);
    if (existing) existing.count += count;
    else items.push({ name, type: ITEM_IDS[name] || 99, count, metadata: 0 });
  };
  const removeItem = (name, count) => {
    let left = count;
    for (const it of [...items]) {
      if (left <= 0) break;
      if (it.name !== name) continue;
      const take = Math.min(it.count, left);
      it.count -= take;
      left -= take;
      if (it.count === 0) items = items.filter((x) => x !== it);
    }
  };
  const canCraft = (recipe, count, table) => {
    if (recipe.requiresTable && !table) return false;
    return recipe.delta.every((d) => d.count >= 0 || countOf(d.name) >= -d.count * count);
  };

  // 容器窗口：27 格容器 + 36 格玩家背包
  const chestStacks = [{ name: 'dirt', type: ITEM_IDS.dirt, count: 5, metadata: 0 }];
  const window = {
    type: 'minecraft:chest',
    title: 'Chest',
    inventoryStart: 27,
    get slots() {
      const arr = new Array(36).fill(null);
      chestStacks.forEach((s, i) => { arr[i] = s.count > 0 ? s : null; });
      return arr;
    },
    async withdraw(type, metadata, count) {
      const s = chestStacks.find((x) => x.type === type && x.count > 0);
      if (!s || s.count < count) throw new Error('not enough in window');
      s.count -= count;
      addItem(s.name, count);
    },
    async deposit(type, metadata, count) {
      const inv = items.find((x) => x.type === type && x.count > 0);
      if (!inv || inv.count < count) throw new Error('not enough in inventory');
      inv.count -= count;
      if (inv.count === 0) items = items.filter((x) => x !== inv);
      const slot = chestStacks.find((x) => x.type === type);
      if (slot) slot.count += count;
      else chestStacks.push({ name: inv.name, type, count, metadata: 0 });
    },
  };

  const entities = {
    9: { id: 9, name: 'zombie', type: 'mob', position: { x: 1, y: 64, z: 0 }, health: 20 },
    10: { id: 10, name: 'cow', type: 'mob', position: { x: 2, y: 64, z: 0 }, health: 10 },
  };

  const calls = [];
  const bot = {
    version: '1.20.1',
    entity: { position: { x: 0, y: 64, z: 0 } },
    heldItem: null,
    entities,
    registry: { itemsByName: Object.fromEntries(Object.entries(ITEM_IDS).map(([name, id]) => [name, { id, name }])) },
    inventory: { items: () => items.map((it) => ({ ...it })) },
    blockAt(p) { return blocks.get(key(p.x, p.y, p.z)) || null; },
    findBlock() { return null; },
    async dig(b) { set(b.position.x, b.position.y, b.position.z, 'air'); },
    async placeBlock(ref, face) {
      set(ref.position.x + face.x, ref.position.y + face.y, ref.position.z + face.z, bot.heldItem ? bot.heldItem.name : 'unknown');
    },
    async openContainer(block) {
      calls.push(['openContainer', block.name]);
      return window;
    },
    recipesFor(id, meta, min, table) {
      return recipes.filter((r) => r.result.id === id && canCraft(r, 1, table));
    },
    recipesAll(id, meta, table) {
      return recipes.filter((r) => r.result.id === id && (!r.requiresTable || table));
    },
    async craft(recipe, count, table) {
      if (!canCraft(recipe, count, table)) throw new Error('missing materials');
      for (const d of recipe.delta) {
        if (d.count < 0) removeItem(d.name, -d.count * count);
      }
      addItem(recipe.result.name, recipe.result.count * count);
      calls.push(['craft', recipe.id, count, Boolean(table)]);
    },
    armorManager: {
      async equipAll() { calls.push(['equipAll']); },
    },
    lookAt: async () => {},
  };

  const session = {
    bot,
    state: 'connected',
    async move(opts) {
      calls.push(['move', opts]);
      bot.entity.position = { x: opts.x, y: opts.y, z: opts.z };
      return { result: 'arrived' };
    },
    inventory() { return { items: items.map((it) => ({ ...it })), food: 18 }; },
    async equip(item, destination) {
      calls.push(['equip', item, destination]);
      bot.heldItem = { name: item, count: 1 };
      return { equipped: { name: item, destination }, inventory: { items: items.map((it) => ({ ...it })) } };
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
  });
  const rawL2 = createL2Actions({ session, act });
  const l2 = {
    ...rawL2,
    run: (action, params, meta = {}) => rawL2.run(action, params, { scope: currentScope, ...meta }),
  };
  const withWindow = () => { bot.currentWindow = window; return window; };
  return {
    bot, session, l2, window, chestStacks, calls, set, blocks,
    items: () => items,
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

test('L2 目录列出 10 个核心动作并带语义参数说明', () => {
  const { l2 } = makeHarness();
  const names = l2.catalog().map((a) => a.name).sort();
  assert.deepEqual(names, [
    'craft', 'dig_block', 'eat', 'equip', 'go_to', 'observe', 'open', 'place_block', 'put', 'take',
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

test('open / take / put：窗口摘要、数量核对与失败原因', async () => {
  const h = makeHarness();
  const opened = await ok(h.l2.run('open', { x: 1, y: 64, z: 0 }));
  assert.equal(opened.data.window.type, 'minecraft:chest');
  assert.deepEqual(opened.data.window.items, [{ slot: 0, name: 'dirt', count: 5 }]);
  h.withWindow();

  const taken = await ok(h.l2.run('take', { item: 'dirt', count: 2 }));
  assert.deepEqual(taken.data, { item: 'dirt', taken: 2, remaining: 3 });
  assert.equal(h.session.inventory().items.find((i) => i.name === 'dirt').count, 5);

  const put = await ok(h.l2.run('put', { item: 'dirt', count: 1 }));
  assert.deepEqual(put.data, { item: 'dirt', put: 1, remaining: 4 });
  assert.equal(h.chestStacks[0].count, 4);

  const missing = await h.l2.run('take', { item: 'diamond', count: 1 });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'target_not_found');

  const tooMany = await ok(h.l2.run('take', { item: 'dirt', count: 99 }));
  assert.equal(tooMany.data.taken, 4);

  h.bot.currentWindow = undefined;
  h.l2.state.window = null;
  const noWindow = await h.l2.run('take', { item: 'dirt' });
  assert.equal(noWindow.ok, false);
  assert.equal(noWindow.reason, 'no_open_window');

  const outOfReach = await h.l2.run('open', { x: 30, y: 64, z: 0 });
  assert.equal(outOfReach.ok, false);
  assert.equal(outOfReach.reason, 'out_of_range');

  h.setScope({ regions: [{ id: 'work', min: { x: 0, y: 60, z: -2 }, max: { x: 30, y: 70, z: 2 } }] });
  const far = await h.l2.run('open', { x: 20, y: 64, z: 0 });
  assert.equal(far.reason, 'out_of_range'); // 超出触及范围
});

test('craft：合成成功核对产出，缺料返回 missing_materials 与清单，需要工作台返回 station_required', async () => {
  const h = makeHarness();
  const crafted = await ok(h.l2.run('craft', { item: 'oak_planks', count: 1 }));
  assert.equal(crafted.data.item, 'oak_planks');
  assert.equal(crafted.data.crafted, 1);
  assert.equal(crafted.data.produced, 4);
  assert.equal(h.session.inventory().items.find((i) => i.name === 'oak_log').count, 1);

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

test('equip / eat / observe：护甲走 armor-manager，进食回退 session，观察按距离列出实体', async () => {
  const h = makeHarness();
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
    assert.equal(cat.actions.length, 10);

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
