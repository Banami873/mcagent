'use strict';

// 仓储存取任务 storage.deposit / storage.withdraw 与容器原子能力的定向测试：
// 注册与目录可见性、参数校验、越权拒绝、无容器、正常存取回读、上游成功但状态未变、
// 容器满/缺料/数量不足、取消与超时；另覆盖能力层窗口编号、scope、断开清理与取消。
// 全部走真实 createTaskRuntime / kernel 路径，只在替身会话上模拟底层。

const test = require('node:test');
const assert = require('node:assert');
const { createTaskRuntime } = require('../src/tasks/runtime');
const {
  createCapabilityExecutor,
  NEW_CAPABILITIES,
  ALL_CAPABILITIES,
  DEFAULT_ENABLED_CAPABILITIES,
} = require('../src/capabilities');
const { TaskError } = require('../src/tasks/errors');
const { validateDeposit, validateWithdraw } = require('../src/tasks/builtins/storage');

const CAPS = ['move', 'scan', 'container_open', 'container_take', 'container_put', 'container_close'];
const REGION = { id: 'store', min: { x: -4, y: 63, z: -4 }, max: { x: 4, y: 67, z: 4 } };
const SCOPE = { regions: [REGION] };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function keyOf(x, y, z) {
  return `${x},${y},${z}`;
}

function createWorld() {
  const blocks = new Map();
  const calls = [];
  const containers = new Map();
  const invSlots = new Array(36).fill(null); // 0..35 对应背包槽 9..44
  const nameToType = new Map();
  const typeToName = new Map();
  const listeners = new Map();
  let nextType = 1;
  let openSeq = 0;

  const world = {
    blocks,
    calls,
    containers,
    noOpWithdraw: false,
    noInventorySync: false,
    dropOnDeposit: false,
    openError: null,
    moveGate: null,
    releaseMove: null,
    opened: 0,
    closed: 0,
  };

  function typeFor(name) {
    if (!nameToType.has(name)) {
      const t = nextType;
      nextType += 1;
      nameToType.set(name, t);
      typeToName.set(t, name);
    }
    return nameToType.get(name);
  }

  function makeStack(name, count) {
    return {
      name,
      type: typeFor(name),
      count,
      metadata: null,
      stackSize: name === 'iron_pickaxe' ? 1 : 64,
    };
  }

  function addToArray(arr, name, count) {
    let left = count;
    for (let i = 0; i < arr.length && left > 0; i += 1) {
      const st = arr[i];
      if (st && st.name === name && st.count < st.stackSize) {
        const add = Math.min(left, st.stackSize - st.count);
        st.count += add;
        left -= add;
      }
    }
    for (let i = 0; i < arr.length && left > 0; i += 1) {
      if (!arr[i]) {
        const add = Math.min(left, 64);
        arr[i] = makeStack(name, add);
        left -= add;
      }
    }
    if (left > 0) throw new Error('storage full');
  }

  function set(x, y, z, name) {
    blocks.set(keyOf(x, y, z), {
      name,
      position: { x, y, z },
      boundingBox: name === 'air' ? 'empty' : 'block',
    });
  }

  function addContainer(x, y, z, blockName = 'chest', opts = {}) {
    set(x, y, z, blockName);
    const stacks = new Array(27).fill(null);
    if (opts.items) {
      for (const [name, count] of Object.entries(opts.items)) addToArray(stacks, name, count);
    }
    if (opts.fullWith) {
      for (let i = 0; i < 27; i += 1) stacks[i] = makeStack(opts.fullWith, 64);
    }
    containers.set(keyOf(x, y, z), { key: keyOf(x, y, z), blockName, stacks });
  }

  function addItem(name, count) {
    addToArray(invSlots, name, count);
  }

  function invCount(name) {
    let sum = 0;
    for (const st of invSlots) if (st && st.name === name) sum += st.count;
    return sum;
  }

  function inventoryView() {
    const items = [];
    for (let i = 0; i < 36; i += 1) {
      const st = invSlots[i];
      if (st && st.count > 0) {
        items.push({ slot: 9 + i, name: st.name, count: st.count, metadata: st.metadata ?? null, type: st.type });
      }
    }
    return {
      items,
      total_count: items.reduce((sum, it) => sum + it.count, 0),
      held_slot: 0,
      held_item: null,
      equipment: { head: null, torso: null, legs: null, feet: null, offhand: null },
      food: 20,
      health: 20,
    };
  }

  function makeWindow(container) {
    const winInv = invSlots.map((st) => (st ? { ...st } : null));
    const win = {
      id: (openSeq += 1),
      type: 'minecraft:chest',
      title: 'Chest',
      inventoryStart: 27,
      inventoryEnd: 63,
      get slots() {
        const arr = new Array(63).fill(null);
        for (let i = 0; i < 27; i += 1) arr[i] = container.stacks[i] || null;
        for (let i = 0; i < 36; i += 1) arr[27 + i] = winInv[i] || null;
        return arr;
      },
      _closed: false,
      async withdraw(type, metadata, count) {
        const name = typeToName.get(type);
        calls.push(['withdraw', name, count]);
        if (world.noOpWithdraw) return;
        let total = 0;
        for (const st of container.stacks) if (st && st.type === type) total += st.count;
        if (total < count) throw new Error('not enough in container');
        let left = count;
        for (let i = 0; i < container.stacks.length && left > 0; i += 1) {
          const st = container.stacks[i];
          if (!st || st.type !== type || st.count <= 0) continue;
          const use = Math.min(st.count, left);
          st.count -= use;
          left -= use;
          if (st.count <= 0) container.stacks[i] = null;
        }
        addToArray(winInv, name, count);
      },
      async deposit(type, metadata, count) {
        const name = typeToName.get(type);
        calls.push(['deposit', name, count]);
        let total = 0;
        for (const st of winInv) if (st && st.type === type) total += st.count;
        if (total < count) throw new Error('not enough in inventory');
        let left = count;
        for (let i = 0; i < winInv.length && left > 0; i += 1) {
          const st = winInv[i];
          if (!st || st.type !== type || st.count <= 0) continue;
          const use = Math.min(st.count, left);
          st.count -= use;
          left -= use;
          if (st.count <= 0) winInv[i] = null;
        }
        if (world.dropOnDeposit) return;
        addToArray(container.stacks, name, count);
      },
      async close() {
        if (win._closed) return;
        win._closed = true;
        world.closed += 1;
        if (!world.noInventorySync) {
          for (let i = 0; i < 36; i += 1) invSlots[i] = winInv[i] ? { ...winInv[i] } : null;
        }
        if (bot.currentWindow === win) bot.currentWindow = null;
        calls.push(['windowClose', container.key]);
        bot.emit('windowClose', win);
      },
    };
    return win;
  }

  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    heldItem: null,
    currentWindow: null,
    inventory: { items: () => inventoryView().items.map((it) => ({ ...it })) },
    blockAt(pos) {
      return blocks.get(keyOf(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))) || null;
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
    on(event, fn) {
      listeners.set(event, [...(listeners.get(event) || []), fn]);
    },
    emit(event, arg) {
      for (const fn of [...(listeners.get(event) || [])]) fn(arg);
    },
    async openContainer(block) {
      const { x, y, z } = block.position;
      calls.push(['openContainer', x, y, z]);
      if (world.openError) throw world.openError;
      const container = containers.get(keyOf(x, y, z));
      if (!container) throw new Error('not a container');
      world.opened += 1;
      const win = makeWindow(container);
      bot.currentWindow = win;
      return win;
    },
    async closeWindow(win) {
      calls.push(['closeWindow']);
      if (win && typeof win.close === 'function') await win.close();
      else bot.currentWindow = null;
    },
  };

  const session = {
    bot,
    state: 'connected',
    calls,
    inventory: inventoryView,
    status() {
      const p = bot.entity.position;
      return {
        state: 'connected',
        connected: true,
        dead: false,
        self: { x: p.x, y: p.y, z: p.z, health: 20, food: 20 },
      };
    },
    async move(opts) {
      calls.push(['move', { ...opts }]);
      if (typeof world.moveGate === 'function' && world.moveGate(opts)) {
        await new Promise((resolve) => { world.releaseMove = resolve; });
        world.releaseMove = null;
        return { result: 'stopped', request_id: opts.request_id || null };
      }
      bot.entity.position = { x: opts.x, y: opts.y, z: opts.z };
      return { result: 'arrived', request_id: opts.request_id || null };
    },
    stop() {
      calls.push(['stop']);
      if (world.releaseMove) {
        const release = world.releaseMove;
        world.releaseMove = null;
        release();
      }
      return { stopped: true };
    },
  };

  function transport(caps = CAPS) {
    return createTaskRuntime({ session, capabilities: new Set(caps), settleMs: 5 });
  }

  return { world, bot, session, blocks, calls, containers, invSlots, set, addContainer, addItem, invCount, inventoryView, transport };
}

function containerCount(w, key, item) {
  const c = w.containers.get(key);
  if (!c) return 0;
  return c.stacks.reduce((sum, st) => sum + (st && st.name === item ? st.count : 0), 0);
}

test('storage.deposit / storage.withdraw 注册、目录可见性与缺能力隐藏', () => {
  const w = createWorld();
  const runtime = w.transport();
  const names = runtime.kernel.catalog().map((t) => t.name);
  assert.ok(names.includes('storage.deposit'));
  assert.ok(names.includes('storage.withdraw'));

  const dep = runtime.registry.get('storage.deposit');
  assert.equal(dep.version, 1);
  assert.equal(dep.priority, 500);
  assert.equal(dep.preempt, 'restart-step');
  assert.deepEqual([...dep.requires].sort(), ['container_close', 'container_open', 'container_put', 'move', 'scan']);
  assert.deepEqual(Object.keys(dep.params), ['region', 'item', 'count']);

  const wd = runtime.registry.get('storage.withdraw');
  assert.equal(wd.version, 1);
  assert.equal(wd.priority, 500);
  assert.equal(wd.preempt, 'restart-step');
  assert.deepEqual([...wd.requires].sort(), ['container_close', 'container_open', 'container_take', 'move', 'scan']);
  assert.deepEqual(Object.keys(wd.params), ['region', 'item', 'count']);

  for (const missing of ['move', 'scan', 'container_open', 'container_put', 'container_close']) {
    const partial = w.transport(CAPS.filter((c) => c !== missing));
    assert.ok(
      !partial.kernel.catalog().some((t) => t.name === 'storage.deposit'),
      `storage.deposit 缺少能力 ${missing} 时应隐藏`,
    );
  }
  for (const missing of ['move', 'scan', 'container_open', 'container_take', 'container_close']) {
    const partial = w.transport(CAPS.filter((c) => c !== missing));
    assert.ok(
      !partial.kernel.catalog().some((t) => t.name === 'storage.withdraw'),
      `storage.withdraw 缺少能力 ${missing} 时应隐藏`,
    );
  }

  for (const name of ['container_open', 'container_take', 'container_put', 'container_close']) {
    assert.ok(NEW_CAPABILITIES.includes(name));
    assert.ok(ALL_CAPABILITIES.includes(name));
    assert.ok(!DEFAULT_ENABLED_CAPABILITIES.includes(name), `${name} 应默认关闭`);
  }
});

test('参数校验：缺 region/item、非法 count、原始坐标列表被拒', async () => {
  const w = createWorld();
  const runtime = w.transport();

  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p1', task: 'storage.deposit', params: { item: 'dirt' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p2', task: 'storage.deposit', params: { region: 'store' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p3', task: 'storage.deposit', params: { region: 'store', item: 'dirt', count: 0 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p4', task: 'storage.deposit', params: { region: 'store', item: 'dirt', count: 1.5 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p5', task: 'storage.deposit', params: { region: 'store', item: 'dirt', count: 2305 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 'p6', task: 'storage.deposit', params: { region: 'store', item: 'dirt', coords: [[1, 64, 0]] }, scope: SCOPE,
    }),
    (err) => err.code === 'raw_coordinates_rejected',
  );
  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 'p7', task: 'storage.withdraw', params: { region: 'store', item: 'dirt', cells: [[1, 64, 0]] }, scope: SCOPE,
    }),
    (err) => err.code === 'raw_coordinates_rejected',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p8', task: 'storage.withdraw', params: { item: 'dirt' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p9', task: 'storage.withdraw', params: { region: 'store' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );

  assert.throws(() => validateDeposit({ item: 'Dirt' }), (err) => err.code === 'invalid_params');
  assert.throws(() => validateWithdraw({ item: 'dirt', count: 0 }), (err) => err.code === 'invalid_params');
  assert.doesNotThrow(() => validateDeposit({ item: 'dirt', count: 64 }));
  assert.doesNotThrow(() => validateWithdraw({ item: 'cobblestone', count: 65 }));
});

test('未授权 region 返回 blocked 且不扫描不移动', async () => {
  const w = createWorld();
  w.addContainer(1, 64, 0, 'chest');
  w.addItem('dirt', 5);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'u1', task: 'storage.deposit', params: { region: 'ghost', item: 'dirt' }, scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'region_not_authorized');
  assert.equal(res.data.region, 'ghost');

  const noScope = await runtime.kernel.submit({
    run_id: 'u2', task: 'storage.deposit', params: { region: 'store', item: 'dirt' },
  });
  assert.equal(noScope.status, 'blocked');
  assert.equal(noScope.reason, 'region_not_authorized');

  const wd = await runtime.kernel.submit({
    run_id: 'u3', task: 'storage.withdraw', params: { region: 'ghost', item: 'dirt' }, scope: SCOPE,
  });
  assert.equal(wd.status, 'blocked');
  assert.equal(wd.reason, 'region_not_authorized');

  assert.equal(w.calls.filter((c) => c[0] === 'move').length, 0);
  assert.equal(w.calls.filter((c) => c[0] === 'openContainer').length, 0);
});

test('区域内无容器返回 blocked target_not_found', async () => {
  const w = createWorld();
  w.addItem('dirt', 3);
  w.addContainer(10, 64, 0, 'chest'); // 区域外
  const runtime = w.transport();

  const dep = await runtime.kernel.submit({
    run_id: 'n1', task: 'storage.deposit', params: { region: 'store', item: 'dirt' }, scope: SCOPE,
  });
  assert.equal(dep.status, 'blocked');
  assert.equal(dep.reason, 'target_not_found');
  assert.equal(dep.data.containers, 0);

  const wd = await runtime.kernel.submit({
    run_id: 'n2', task: 'storage.withdraw', params: { region: 'store', item: 'dirt', count: 1 }, scope: SCOPE,
  });
  assert.equal(wd.status, 'blocked');
  assert.equal(wd.reason, 'target_not_found');
  assert.equal(wd.data.found, 0);
  assert.equal(wd.data.needed, 1);
  assert.equal(w.calls.filter((c) => c[0] === 'openContainer').length, 0);
});

test('storage.deposit 成功路径：存入后回读背包与容器数量变化', async () => {
  const w = createWorld();
  w.addContainer(2, 64, 0, 'chest');
  w.addItem('dirt', 10);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'd1', task: 'storage.deposit', params: { region: 'store', item: 'dirt', count: 4 }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.verified, true);
  assert.equal(res.data.deposited, 4);
  assert.equal(res.data.before.inventory, 10);
  assert.equal(res.data.after.inventory, 6);
  assert.equal(res.data.before.container, 0);
  assert.equal(res.data.after.container, 4);
  assert.equal(res.data.container.x, 2);
  assert.equal(res.progress.step, 'deposited');
  assert.equal(w.invCount('dirt'), 6);
  assert.equal(containerCount(w, '2,64,0', 'dirt'), 4);
  assert.ok(w.calls.some((c) => c[0] === 'move' && c[1].x === 2 && c[1].range === 2));
  assert.ok(w.calls.some((c) => c[0] === 'deposit' && c[1] === 'dirt' && c[2] === 4));

  const w2 = createWorld();
  w2.addContainer(-2, 64, 1, 'barrel');
  w2.addItem('cobblestone', 5);
  const rt2 = w2.transport();
  const all = await rt2.kernel.submit({
    run_id: 'd2', task: 'storage.deposit', params: { region: 'store', item: 'cobblestone' }, scope: SCOPE,
  });
  assert.equal(all.status, 'succeeded');
  assert.equal(all.data.deposited, 5);
  assert.equal(w2.invCount('cobblestone'), 0);
  assert.equal(containerCount(w2, '-2,64,1', 'cobblestone'), 5);
});

test('storage.withdraw 成功路径：取出后回读背包增量', async () => {
  const w = createWorld();
  w.addContainer(1, 64, 0, 'chest', { items: { dirt: 10 } });
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'w1', task: 'storage.withdraw', params: { region: 'store', item: 'dirt', count: 4 }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.verified, true);
  assert.equal(res.data.withdrawn, 4);
  assert.equal(res.data.before, 0);
  assert.equal(res.data.after, 4);
  assert.equal(res.progress.step, 'withdrawn');
  assert.equal(w.invCount('dirt'), 4);
  assert.equal(containerCount(w, '1,64,0', 'dirt'), 6);

  const w2 = createWorld();
  w2.addContainer(1, 64, 0, 'chest', { items: { dirt: 3 } });
  const rt2 = w2.transport();
  const one = await rt2.kernel.submit({
    run_id: 'w2', task: 'storage.withdraw', params: { region: 'store', item: 'dirt' }, scope: SCOPE,
  });
  assert.equal(one.status, 'succeeded');
  assert.equal(one.data.withdrawn, 1);
  assert.equal(w2.invCount('dirt'), 1);
  assert.equal(containerCount(w2, '1,64,0', 'dirt'), 2);
});

test('上游能力报成功但状态未变时不得报 succeeded', async () => {
  // deposit：能力核对到背包减少而返回成功，但容器内容未增加；任务回读容器后判失败
  const w = createWorld();
  w.world.dropOnDeposit = true;
  w.addContainer(2, 64, 0, 'chest');
  w.addItem('dirt', 5);
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 'v1', task: 'storage.deposit', params: { region: 'store', item: 'dirt', count: 2 }, scope: SCOPE,
  });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'verification_failed');
  assert.equal(res.data.deposited, 2);
  assert.equal(res.data.before.container, 0);
  assert.equal(res.data.after.container, 0);

  // withdraw：能力核对到窗口背包增加而返回成功，但关窗后真实背包未同步；任务回读背包判失败
  const w2 = createWorld();
  w2.world.noInventorySync = true;
  w2.addContainer(1, 64, 0, 'chest', { items: { dirt: 5 } });
  const rt2 = w2.transport();
  const res2 = await rt2.kernel.submit({
    run_id: 'v2', task: 'storage.withdraw', params: { region: 'store', item: 'dirt', count: 2 }, scope: SCOPE,
  });
  assert.equal(res2.status, 'failed');
  assert.equal(res2.reason, 'verification_failed');
  assert.equal(res2.data.taken, 2);
  assert.equal(res2.data.increment, 0);
  assert.equal(w2.invCount('dirt'), 0);
});

test('容器满、背包缺料与数量不足按统一 reason 阻塞', async () => {
  // deposit：容器满且无其它容器
  const full = createWorld();
  full.addContainer(1, 64, 0, 'chest', { fullWith: 'stone' });
  full.addItem('dirt', 5);
  const rtFull = full.transport();
  const resFull = await rtFull.kernel.submit({
    run_id: 'f1', task: 'storage.deposit', params: { region: 'store', item: 'dirt', count: 2 }, scope: SCOPE,
  });
  assert.equal(resFull.status, 'blocked');
  assert.equal(resFull.reason, 'inventory_full');
  assert.equal(full.invCount('dirt'), 5);
  assert.equal(full.calls.filter((c) => c[0] === 'deposit').length, 0);

  // deposit：满容器之外有可用容器，尝试下一个成功
  const two = createWorld();
  two.addContainer(1, 64, 0, 'chest', { fullWith: 'stone' });
  two.addContainer(3, 64, 0, 'chest');
  two.addItem('dirt', 5);
  const rtTwo = two.transport();
  const resTwo = await rtTwo.kernel.submit({
    run_id: 'f2', task: 'storage.deposit', params: { region: 'store', item: 'dirt', count: 2 }, scope: SCOPE,
  });
  assert.equal(resTwo.status, 'succeeded');
  assert.equal(resTwo.data.container.x, 3);
  assert.equal(containerCount(two, '3,64,0', 'dirt'), 2);
  assert.equal(containerCount(two, '1,64,0', 'dirt'), 0);

  // deposit：背包没有该物品
  const empty = createWorld();
  empty.addContainer(1, 64, 0, 'chest');
  empty.addItem('stone', 1);
  const rtEmpty = empty.transport();
  const resEmpty = await rtEmpty.kernel.submit({
    run_id: 'f3', task: 'storage.deposit', params: { region: 'store', item: 'dirt' }, scope: SCOPE,
  });
  assert.equal(resEmpty.status, 'blocked');
  assert.equal(resEmpty.reason, 'missing_materials');
  assert.equal(resEmpty.data.found, 0);

  // withdraw：跨两个容器共找到 5，但需要 6 -> blocked 并带 found/needed
  const ins = createWorld();
  ins.addContainer(1, 64, 0, 'chest', { items: { dirt: 3 } });
  ins.addContainer(3, 64, 0, 'chest', { items: { dirt: 2 } });
  const rtIns = ins.transport();
  const resIns = await rtIns.kernel.submit({
    run_id: 'f4', task: 'storage.withdraw', params: { region: 'store', item: 'dirt', count: 6 }, scope: SCOPE,
  });
  assert.equal(resIns.status, 'blocked');
  assert.equal(resIns.reason, 'missing_materials');
  assert.equal(resIns.data.found, 5);
  assert.equal(resIns.data.needed, 6);
  assert.equal(ins.invCount('dirt'), 5);

  // withdraw：多容器多趟凑够 5
  const multi = createWorld();
  multi.addContainer(1, 64, 0, 'chest', { items: { dirt: 3 } });
  multi.addContainer(3, 64, 0, 'chest', { items: { dirt: 2 } });
  const rtMulti = multi.transport();
  const resMulti = await rtMulti.kernel.submit({
    run_id: 'f5', task: 'storage.withdraw', params: { region: 'store', item: 'dirt', count: 5 }, scope: SCOPE,
  });
  assert.equal(resMulti.status, 'succeeded');
  assert.equal(resMulti.data.withdrawn, 5);
  assert.equal(multi.invCount('dirt'), 5);
  assert.equal(containerCount(multi, '1,64,0', 'dirt'), 0);
  assert.equal(containerCount(multi, '3,64,0', 'dirt'), 0);

  // withdraw：所有容器都没有目标物品
  const none = createWorld();
  none.addContainer(1, 64, 0, 'chest', { items: { stone: 4 } });
  const rtNone = none.transport();
  const resNone = await rtNone.kernel.submit({
    run_id: 'f6', task: 'storage.withdraw', params: { region: 'store', item: 'dirt' }, scope: SCOPE,
  });
  assert.equal(resNone.status, 'blocked');
  assert.equal(resNone.reason, 'target_not_found');
  assert.equal(resNone.data.found, 0);
  assert.equal(resNone.data.needed, 1);
});

test('取消与超时如实返回，不误报成功', async () => {
  const w = createWorld();
  w.addContainer(1, 64, 0, 'chest');
  w.addItem('dirt', 5);
  const runtime = w.transport();
  w.world.moveGate = (opts) => opts.range === 2;

  const running = runtime.kernel.submit({
    run_id: 'c1', task: 'storage.deposit', params: { region: 'store', item: 'dirt', count: 2 }, scope: SCOPE,
  });
  for (let i = 0; i < 100 && !w.world.releaseMove; i += 1) await wait(5);
  assert.ok(w.world.releaseMove, '应停在靠近容器移动');
  const cancelled = await runtime.kernel.cancel('c1', '玩家取消');
  assert.equal(cancelled.cancelled, true);
  const res = await running;
  assert.equal(res.status, 'cancelled');
  await wait(20);
  assert.equal(w.calls.filter((c) => c[0] === 'openContainer').length, 0);
  assert.equal(w.invCount('dirt'), 5);

  const t = createWorld();
  t.addContainer(1, 64, 0, 'chest');
  t.addItem('dirt', 5);
  t.world.openError = new TaskError('timeout', '打开超时');
  const rtTimeout = t.transport();
  const resTimeout = await rtTimeout.kernel.submit({
    run_id: 't1', task: 'storage.deposit', params: { region: 'store', item: 'dirt', count: 2 }, scope: SCOPE,
  });
  assert.equal(resTimeout.status, 'blocked');
  assert.equal(resTimeout.reason, 'timeout');
  assert.equal(t.invCount('dirt'), 5);
});

test('容器能力：窗口编号、scope 校验、断开清理与取消', async () => {
  const w = createWorld();
  w.addContainer(1, 64, 0, 'chest', { items: { dirt: 5 } });
  w.addItem('stone', 3);
  const exec = createCapabilityExecutor({ session: w.session });
  const meta = (signal) => ({ signal, scope: SCOPE, run_id: 'r1' });

  await assert.rejects(
    () => exec.act('container_open', { x: 10, y: 64, z: 0 }, meta()),
    (err) => err.code === 'out_of_scope',
  );
  await assert.rejects(
    () => exec.act('container_take', { window_id: 'nope', item: 'dirt', count: 1 }, meta()),
    (err) => err.code === 'no_open_window',
  );
  await assert.rejects(
    () => exec.act('container_open', { x: 1, y: 64 }, meta()),
    (err) => err.code === 'invalid_params',
  );

  const opened = await exec.act('container_open', { x: 1, y: 64, z: 0 }, meta());
  assert.equal(opened.ok, true);
  assert.equal(opened.reason, null);
  const wid = opened.state.window_id;
  assert.ok(wid);
  assert.equal(opened.state.window.items[0].name, 'dirt');

  await assert.rejects(
    () => exec.act('container_take', { window_id: 'wrong', item: 'dirt', count: 1 }, meta()),
    (err) => err.code === 'no_open_window',
  );
  const taken = await exec.act('container_take', { window_id: wid, item: 'dirt', count: 2 }, meta());
  assert.equal(taken.ok, true);
  assert.equal(taken.state.taken, 2);
  const put = await exec.act('container_put', { window_id: wid, item: 'stone', count: 1 }, meta());
  assert.equal(put.ok, true);
  assert.equal(put.state.put, 1);
  const closed = await exec.act('container_close', { window_id: wid }, meta());
  assert.equal(closed.ok, true);
  assert.equal(closed.state.closed, true);
  await assert.rejects(
    () => exec.act('container_take', { window_id: wid, item: 'dirt', count: 1 }, meta()),
    (err) => err.code === 'no_open_window',
  );

  const opened2 = await exec.act('container_open', { x: 1, y: 64, z: 0 }, meta());
  w.bot.emit('windowClose', w.bot.currentWindow);
  await assert.rejects(
    () => exec.act('container_take', { window_id: opened2.state.window_id, item: 'dirt', count: 1 }, meta()),
    (err) => err.code === 'no_open_window',
  );

  const ac = new AbortController();
  ac.abort('cancelled');
  await assert.rejects(
    () => exec.act('container_open', { x: 1, y: 64, z: 0 }, meta(ac.signal)),
    (err) => err.code === 'cancelled',
  );
});

test('storage.deposit 跨容器多趟累计：先填满有余量的容器再换下一个', async () => {
  const w = createWorld();
  // 第一个箱子只剩 4 个 dirt 空间（1 格 dirt 60 + 26 格 stone 64），第二个箱子为空
  w.addContainer(1, 64, 0, 'chest', { items: { dirt: 60, stone: 1664 } });
  w.addContainer(3, 64, 0, 'chest');
  w.addItem('dirt', 10);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'm1', task: 'storage.deposit', params: { region: 'store', item: 'dirt', count: 10 }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.verified, true);
  assert.equal(res.data.deposited, 10);
  assert.equal(res.data.before.inventory, 10);
  assert.equal(res.data.after.inventory, 0);
  assert.equal(res.data.inventory_delta, -10);
  assert.equal(res.data.container.x, 3);
  assert.equal(res.data.before.container, 0);
  assert.equal(res.data.after.container, 6);
  assert.equal(res.data.containers.length, 2);
  assert.equal(res.data.containers[0].container.x, 1);
  assert.equal(res.data.containers[0].deposited, 4);
  assert.equal(res.data.containers[0].before.container, 60);
  assert.equal(res.data.containers[0].after.container, 64);
  assert.equal(res.data.containers[1].container.x, 3);
  assert.equal(res.data.containers[1].deposited, 6);
  assert.equal(res.data.containers_checked, 2);
  assert.equal(res.progress.step, 'deposited');
  assert.equal(w.invCount('dirt'), 0);
  assert.equal(containerCount(w, '1,64,0', 'dirt'), 64);
  assert.equal(containerCount(w, '3,64,0', 'dirt'), 6);
  const deposits = w.calls.filter((c) => c[0] === 'deposit');
  assert.deepEqual(deposits.map((c) => c[2]), [4, 6]);
  assert.ok(w.calls.some((c) => c[0] === 'move' && c[1].x === 1));
  assert.ok(w.calls.some((c) => c[0] === 'move' && c[1].x === 3));
});

test('storage.deposit 部分容器放不下且没有更多容器时按 inventory_full 阻塞并带回执', async () => {
  const w = createWorld();
  w.addContainer(1, 64, 0, 'chest', { items: { dirt: 60, stone: 1664 } });
  w.addItem('dirt', 10);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'm2', task: 'storage.deposit', params: { region: 'store', item: 'dirt', count: 10 }, scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'inventory_full');
  assert.equal(res.data.deposited, 4);
  assert.equal(res.data.remaining, 6);
  assert.equal(res.data.found, 6);
  assert.equal(res.data.needed, 10);
  assert.equal(res.data.containers, 1);
  assert.equal(res.data.attempted, 1);
  assert.equal(res.data.trips.length, 1);
  assert.equal(res.data.trips[0].deposited, 4);
  assert.equal(w.invCount('dirt'), 6);
  assert.equal(containerCount(w, '1,64,0', 'dirt'), 64);

  // 两个容器各只能再放 1 个，背包有 3 个：取出 2 个后仍差 1 个，按 inventory_full 阻塞
  const two = createWorld();
  two.addContainer(1, 64, 0, 'chest', { items: { dirt: 63, stone: 1664 } });
  two.addContainer(3, 64, 0, 'chest', { items: { dirt: 63, stone: 1664 } });
  two.addItem('dirt', 3);
  const rtTwo = two.transport();
  const resTwo = await rtTwo.kernel.submit({
    run_id: 'm3', task: 'storage.deposit', params: { region: 'store', item: 'dirt', count: 3 }, scope: SCOPE,
  });
  assert.equal(resTwo.status, 'blocked');
  assert.equal(resTwo.reason, 'inventory_full');
  assert.equal(resTwo.data.deposited, 2);
  assert.equal(resTwo.data.remaining, 1);
  assert.equal(resTwo.data.trips.length, 2);
  assert.equal(two.invCount('dirt'), 1);
  assert.equal(containerCount(two, '1,64,0', 'dirt'), 64);
  assert.equal(containerCount(two, '3,64,0', 'dirt'), 64);
});

test('storage.withdraw 跨容器回执列出每个容器的取出来源，不足时也保留明细', async () => {
  const okWorld = createWorld();
  okWorld.addContainer(1, 64, 0, 'chest', { items: { dirt: 3 } });
  okWorld.addContainer(3, 64, 0, 'chest', { items: { dirt: 2 } });
  const rtOk = okWorld.transport();
  const ok = await rtOk.kernel.submit({
    run_id: 'm4', task: 'storage.withdraw', params: { region: 'store', item: 'dirt', count: 5 }, scope: SCOPE,
  });
  assert.equal(ok.status, 'succeeded');
  assert.equal(ok.data.withdrawn, 5);
  assert.equal(ok.data.containers.length, 2);
  assert.equal(ok.data.containers[0].container.x, 1);
  assert.equal(ok.data.containers[0].taken, 3);
  assert.equal(ok.data.containers[1].container.x, 3);
  assert.equal(ok.data.containers[1].taken, 2);

  const shortWorld = createWorld();
  shortWorld.addContainer(1, 64, 0, 'chest', { items: { dirt: 3 } });
  shortWorld.addContainer(3, 64, 0, 'chest', { items: { dirt: 2 } });
  const rtShort = shortWorld.transport();
  const short = await rtShort.kernel.submit({
    run_id: 'm5', task: 'storage.withdraw', params: { region: 'store', item: 'dirt', count: 6 }, scope: SCOPE,
  });
  assert.equal(short.status, 'blocked');
  assert.equal(short.reason, 'missing_materials');
  assert.equal(short.data.withdrawn, 5);
  assert.equal(short.data.remaining, 1);
  assert.equal(short.data.containers.length, 2);
  assert.equal(shortWorld.invCount('dirt'), 5);
});
