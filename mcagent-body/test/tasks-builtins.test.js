'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createTaskRuntime } = require('../src/tasks/runtime');

const WORK_CAPS = ['move', 'scan', 'dig', 'select_tool', 'collect', 'inventory', 'toss'];
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function keyOf(x, y, z) {
  return `${x},${y},${z}`;
}

function createWorld(options = {}) {
  const blocks = new Map();
  const calls = [];
  const stacks = new Map(); // slot -> { slot, name, count, metadata }
  const botEntities = {};
  let dropId = 1;

  const world = {
    blocks,
    calls,
    botEntities,
    approachMoves: 0,
    moveGate: null,
    onApproach: null,
    releaseMove: null,
    gated: false,
  };

  function set(x, y, z, name) {
    blocks.set(keyOf(x, y, z), {
      name,
      position: { x, y, z },
      boundingBox: name === 'air' ? 'empty' : 'block',
    });
  }

  function addItem(name, count, slot) {
    let s = slot;
    if (s === undefined) {
      s = 9;
      while (stacks.has(s)) s += 1;
      if (s > 44) throw new Error('fake inventory full');
    }
    stacks.set(s, { slot: s, name, count, metadata: null });
  }

  function inventoryView() {
    const items = [...stacks.values()]
      .filter((it) => it.count > 0)
      .sort((a, b) => a.slot - b.slot)
      .map((it) => ({ slot: it.slot, name: it.name, count: it.count, metadata: it.metadata ?? null }));
    return {
      items,
      total_count: items.reduce((sum, it) => sum + it.count, 0),
      held_slot: 0,
      held_item: bot.heldItem ? { name: bot.heldItem.name, count: 1 } : null,
      equipment: { head: null, torso: null, legs: null, feet: null, offhand: null },
      food: 20,
      health: 20,
    };
  }

  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    heldItem: null,
    entities: botEntities,
    inventory: {
      items: () => [...stacks.values()].filter((it) => it.count > 0).map((it) => ({ ...it })),
    },
    blockAt(pos) {
      const b = blocks.get(keyOf(pos.x, pos.y, pos.z));
      return b || null;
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
    async dig(block) {
      calls.push(['dig', block.position.x, block.position.y, block.position.z, block.name]);
      set(block.position.x, block.position.y, block.position.z, 'air');
      const id = dropId;
      dropId += 1;
      botEntities[id] = {
        id,
        name: 'item',
        position: { x: block.position.x, y: block.position.y, z: block.position.z },
      };
    },
    stopDigging() {},
    async placeBlock() {
      throw new Error('not used in T4 tests');
    },
    attack() {
      throw new Error('not used in T4 tests');
    },
    pathfinder: {
      bestHarvestTool(block) {
        return /_(log|wood|stem|hyphae)$/.test(String(block && block.name || ''))
          ? { name: 'iron_axe', count: 1 }
          : null;
      },
      stop() {
        calls.push(['pathfinder_stop']);
      },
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
      const isApproach = opts.range === 2 && !String(opts.request_id || '').startsWith('collect:');
      if (isApproach) {
        world.approachMoves += 1;
        if (typeof world.onApproach === 'function') await world.onApproach(world.approachMoves);
        if (world.moveGate && world.moveGate(world.approachMoves, opts)) {
          await new Promise((resolve) => { world.releaseMove = resolve; });
          world.releaseMove = null;
          return { result: 'stopped', request_id: opts.request_id || null, elapsed_ms: 1 };
        }
      }
      bot.entity.position = { x: opts.x, y: opts.y, z: opts.z };
      for (const e of Object.values(botEntities)) {
        if (e && e.name === 'item'
          && Math.hypot(e.position.x + 0.5 - opts.x, e.position.y + 0.5 - opts.y, e.position.z + 0.5 - opts.z) <= 2.5) {
          delete botEntities[e.id];
        }
      }
      return { result: 'arrived', request_id: opts.request_id || null, elapsed_ms: 5 };
    },
    async equip(item, destination = 'hand') {
      calls.push(['equip', item, destination]);
      const found = [...stacks.values()].find((it) => it.name === item && it.count > 0);
      if (!found) throw Object.assign(new Error('item_not_found'), { code: 'item_not_found' });
      bot.heldItem = { name: item, count: 1 };
      return { equipped: { name: item, destination }, inventory: inventoryView() };
    },
    async toss(item, count) {
      calls.push(['toss', item, count]);
      const found = [...stacks.values()].find((it) => it.name === item && it.count > 0);
      if (!found) throw Object.assign(new Error('item_not_found'), { code: 'item_not_found' });
      found.count -= count;
      if (found.count <= 0) stacks.delete(found.slot);
      return { tossed: { name: item, count }, inventory: inventoryView() };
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

  function transport(opts = {}) {
    return createTaskRuntime({
      session,
      capabilities: new Set(opts.capabilities || WORK_CAPS),
      settleMs: 15,
    });
  }

  return { world, bot, session, stacks, set, addItem, inventoryView, transport };
}

const REGION = { id: 'home_yard', min: { x: -4, y: 63, z: -4 }, max: { x: 4, y: 67, z: 4 } };
const SCOPE = { regions: [REGION] };

test('catalog 只暴露所需原语已启用的内置任务', () => {
  const w = createWorld();
  const base = w.transport({ capabilities: ['move', 'inventory', 'toss'] });
  assert.deepEqual(base.kernel.catalog().map((t) => t.name).sort(), ['inventory.unload', 'move.to']);

  const full = w.transport();
  assert.deepEqual(full.kernel.catalog().map((t) => t.name).sort(), ['inventory.unload', 'move.to', 'woodcut.gather']);
});

test('move.to 用登记地点寻路、写后观察核对，未授权地点与原始坐标拒绝', async () => {
  const w = createWorld();
  const runtime = w.transport();
  const scope = { places: [{ id: 'station', x: 3, y: 64, z: 4, range: 1 }] };
  const res = await runtime.kernel.submit({
    run_id: 'm1', task: 'move.to', params: { place: 'station' }, scope,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.place, 'station');
  assert.deepEqual(res.data.position, { x: 3, y: 64, z: 4 });
  assert.equal(res.progress.step, 'arrived');
  const moveCall = w.session.calls.find((c) => c[0] === 'move')[1];
  assert.equal(moveCall.x, 3);
  assert.equal(moveCall.y, 64);
  assert.equal(moveCall.z, 4);
  assert.equal(moveCall.range, 1);

  const before = w.session.calls.filter((c) => c[0] === 'move').length;
  const unknown = await runtime.kernel.submit({
    run_id: 'm2', task: 'move.to', params: { place: 'ghost' }, scope,
  });
  assert.equal(unknown.status, 'blocked');
  assert.equal(unknown.reason, 'place_not_authorized');
  const noScope = await runtime.kernel.submit({
    run_id: 'm3', task: 'move.to', params: { place: 'station' },
  });
  assert.equal(noScope.status, 'blocked');
  assert.equal(noScope.reason, 'place_not_authorized');
  assert.equal(w.session.calls.filter((c) => c[0] === 'move').length, before);

  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 'm4', task: 'move.to', params: { place: 'station', coords: [[1, 64, 1]] }, scope,
    }),
    (err) => err.code === 'raw_coordinates_rejected',
  );
});

test('move.to 对 no_path/stuck/超时分别收口，超时到达会先核对位置', async () => {
  const w = createWorld();
  const runtime = w.transport();
  const scope = { places: [{ id: 'far', x: 2, y: 64, z: 2, range: 1 }] };
  const original = w.session.move;

  w.session.move = async () => ({ result: 'no_path' });
  const noPath = await runtime.kernel.submit({ run_id: 'np', task: 'move.to', params: { place: 'far' }, scope });
  assert.equal(noPath.status, 'failed');
  assert.equal(noPath.reason, 'no_path');

  w.session.move = async () => ({ result: 'stuck' });
  const stuck = await runtime.kernel.submit({ run_id: 'st', task: 'move.to', params: { place: 'far' }, scope });
  assert.equal(stuck.status, 'blocked');
  assert.equal(stuck.reason, 'stuck');

  w.session.move = async () => ({ result: 'timeout' });
  const missed = await runtime.kernel.submit({ run_id: 'to1', task: 'move.to', params: { place: 'far' }, scope });
  assert.equal(missed.status, 'blocked');
  assert.equal(missed.reason, 'move_timeout');

  w.session.move = async () => {
    w.bot.entity.position = { x: 2, y: 64, z: 2 };
    return { result: 'timeout' };
  };
  const arrivedLate = await runtime.kernel.submit({ run_id: 'to2', task: 'move.to', params: { place: 'far' }, scope });
  assert.equal(arrivedLate.status, 'succeeded');
  assert.equal(arrivedLate.data.verified_after, 'timeout');
  assert.equal(w.bot.entity.position.x, 2);
  w.session.move = original;
});

test('woodcut.gather 校验语义参数并只砍授权区域内指定树种，整棵砍净', async () => {
  const w = createWorld();
  w.addItem('iron_axe', 1, 44);
  w.set(1, 64, 0, 'oak_log');
  w.set(1, 65, 0, 'oak_log');
  w.set(2, 64, 1, 'birch_log');
  w.set(10, 64, 0, 'oak_log'); // 区域外，不得扫描/移动/破坏
  const runtime = w.transport();

  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'bad1', task: 'woodcut.gather', params: { region: 'home_yard', species: 'stone' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'bad2', task: 'woodcut.gather', params: { region: 'home_yard', count: 65 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'bad3', task: 'woodcut.gather', params: { region: 'home_yard', cells: [[1, 64, 0]] }, scope: SCOPE }),
    (err) => err.code === 'raw_coordinates_rejected',
  );

  const missing = await runtime.kernel.submit({
    run_id: 'w0', task: 'woodcut.gather', params: { region: 'home_yard' },
  });
  assert.equal(missing.status, 'blocked');
  assert.equal(missing.reason, 'region_not_authorized');

  const res = await runtime.kernel.submit({
    run_id: 'w1',
    task: 'woodcut.gather',
    params: { region: 'home_yard', species: 'oak_log', count: 1 },
    scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.cut, 2, '一棵树的全部原木都应砍净，即使已达到最低数量');
  assert.equal(res.data.target, 1);
  assert.equal(res.data.species, 'oak_log');
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'air');
  assert.equal(w.world.blocks.get(keyOf(1, 65, 0)).name, 'air');
  assert.equal(w.world.blocks.get(keyOf(2, 64, 1)).name, 'birch_log', '非目标树种不砍');
  assert.equal(w.world.blocks.get(keyOf(10, 64, 0)).name, 'oak_log', '区域外不碰');
  assert.equal(w.world.calls.filter((c) => c[0] === 'dig').length, 2);
  assert.ok(w.world.calls.some((c) => c[0] === 'equip' && c[1] === 'iron_axe'));
  assert.ok(w.world.calls.some((c) => c[0] === 'move' && c[1].range === 1 && String(c[1].request_id || '').startsWith('collect:')));
  assert.ok(!w.world.calls.some((c) => c[0] === 'move' && c[1].x === 10));
  assert.ok(w.world.calls.some((c) => c[0] === 'move' && c[1].range === 2));
  const standMoves = w.world.calls.filter((c) => c[0] === 'move' && c[1].range === 2);
  assert.ok(standMoves.every((c) => c[1].y === 64), '按树干底部高度站位，不按上层原木高度');
  assert.deepEqual(Object.keys(w.world.botEntities), [], '掉落物已拾取');
});

test('woodcut.gather 背包满时调用卸货子任务：未授权不丢物品并阻塞，授权可清出空位继续', async () => {
  const makeFull = () => {
    const w = createWorld();
    w.addItem('iron_axe', 1, 44);
    w.set(1, 64, 0, 'oak_log');
    for (let slot = 9; slot <= 43; slot += 1) {
      w.addItem(slot === 9 ? 'dirt' : 'stone', 64, slot);
    }
    assert.equal(w.inventoryView().items.length, 36);
    return w;
  };

  const denied = makeFull();
  const runtime1 = denied.transport();
  const refused = await runtime1.kernel.submit({
    run_id: 'full1',
    task: 'woodcut.gather',
    params: { region: 'home_yard', count: 1 },
    scope: SCOPE,
  });
  assert.equal(refused.status, 'blocked');
  assert.equal(refused.reason, 'unload_no_authorized_unload');
  assert.equal(refused.data.unload.reason, 'no_authorized_unload');
  assert.equal(denied.world.calls.filter((c) => c[0] === 'toss').length, 0);
  assert.equal(denied.world.calls.filter((c) => c[0] === 'dig').length, 0);
  assert.equal(denied.world.blocks.get(keyOf(1, 64, 0)).name, 'oak_log');

  const allowed = makeFull();
  const runtime2 = allowed.transport();
  const ok = await runtime2.kernel.submit({
    run_id: 'full2',
    task: 'woodcut.gather',
    params: { region: 'home_yard', count: 1 },
    scope: { ...SCOPE, allow_discard: true, discard_items: ['dirt'] },
  });
  assert.equal(ok.status, 'succeeded');
  assert.equal(ok.data.cut, 1);
  assert.equal(allowed.world.blocks.get(keyOf(1, 64, 0)).name, 'air');
  assert.deepEqual(allowed.world.calls.find((c) => c[0] === 'toss'), ['toss', 'dirt', 64]);
  const types = runtime2.kernel.events().map((e) => e.type);
  assert.ok(types.includes('subtask_started') && types.includes('subtask_done'));
});

test('woodcut.gather 被防御任务抢占：中止在途动作、保留已核对进度、恢复后重新观察继续', async () => {
  const w = createWorld();
  w.addItem('iron_axe', 1, 44);
  w.set(1, 64, 0, 'oak_log');
  w.set(1, 65, 0, 'oak_log');
  const runtime = w.transport();
  runtime.registry.define({
    name: 'combat.defend',
    version: 1,
    title: '测试防御',
    params: {},
    priority: 800,
    requires: ['inventory'],
    async run(ctx) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 10);
        ctx.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      return { status: 'succeeded', data: { defended: true } };
    },
  });

  let defensePromise = null;
  w.world.moveGate = (approach) => approach === 2;
  w.world.onApproach = (n) => {
    if (n !== 2 || defensePromise) return;
    defensePromise = runtime.kernel.submit({ run_id: 'def-1', task: 'combat.defend', params: {} });
  };

  const res = await runtime.kernel.submit({
    run_id: 'wood-1',
    task: 'woodcut.gather',
    params: { region: 'home_yard', species: 'oak_log', count: 2 },
    scope: SCOPE,
  });
  assert.ok(defensePromise, '防御任务应已触发');
  const defRes = await defensePromise;
  assert.equal(defRes.status, 'succeeded');
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.cut, 2, '抢占前已砍 1 根、恢复后继续砍完，不从头重算');
  assert.equal(res.attempts, 2);
  assert.equal(res.preempted, 1);
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'air');
  assert.equal(w.world.blocks.get(keyOf(1, 65, 0)).name, 'air');
  assert.ok(w.world.calls.some((c) => c[0] === 'stop'), '在途移动收到停止');
  assert.equal(w.world.calls.filter((c) => c[0] === 'dig').length, 2, '恢复后不重复挖同一块');
  const events = runtime.kernel.events();
  const core = events.filter((e) => ['task_preempted', 'task_resumed', 'task_started', 'task_done'].includes(e.type));
  assert.ok(core.some((e) => e.type === 'task_preempted' && e.task === 'woodcut.gather' && e.by === 'combat.defend'));
  assert.ok(core.some((e) => e.type === 'task_resumed' && e.task === 'woodcut.gather'));
  assert.ok(core.some((e) => e.type === 'task_done' && e.task === 'combat.defend' && e.status === 'succeeded'));
  assert.equal(events.filter((e) => e.type === 'task_started' && e.task === 'woodcut.gather').length, 1);
});

test('woodcut.gather 取消：在途移动停止，取消后不再挖掘', async () => {
  const w = createWorld();
  w.addItem('iron_axe', 1, 44);
  w.set(1, 64, 0, 'oak_log');
  const runtime = w.transport();
  w.world.moveGate = (approach) => approach === 1;

  const running = runtime.kernel.submit({
    run_id: 'cancel-1',
    task: 'woodcut.gather',
    params: { region: 'home_yard', count: 1 },
    scope: SCOPE,
  });
  for (let i = 0; i < 100 && !w.world.releaseMove; i += 1) await wait(5);
  assert.ok(w.world.releaseMove, '应停在第一次接近移动');
  const cancelled = await runtime.kernel.cancel('cancel-1', '玩家取消');
  assert.equal(cancelled.cancelled, true);
  const res = await running;
  assert.equal(res.status, 'cancelled');
  await wait(30);
  assert.equal(w.world.calls.filter((c) => c[0] === 'dig').length, 0);
  assert.equal(w.world.blocks.get(keyOf(1, 64, 0)).name, 'oak_log');
  assert.ok(w.world.calls.some((c) => c[0] === 'stop'));
});

test('catalog 在启用 inspect/place/equip/craft 等能力后暴露全部内置任务', () => {
  const w = createWorld();
  const runtime = w.transport({
    capabilities: [
      'move', 'scan', 'dig', 'place', 'select_tool', 'collect',
      'inventory', 'toss', 'inspect', 'equip', 'craft',
    ],
  });
  assert.deepEqual(
    runtime.kernel.catalog().map((t) => t.name).sort(),
    ['build.design', 'build.structure', 'craft.item', 'inventory.unload', 'mine.collect', 'move.to', 'place.station', 'terrain.flatten', 'woodcut.gather'],
  );
  const build = runtime.kernel.catalog().find((t) => t.name === 'build.structure');
  assert.deepEqual(Object.keys(build.params), ['region', 'shape', 'width', 'height', 'length', 'material', 'anchor']);
});

test('woodcut.gather 拾取未确认：重试一次后仍未确认则阻塞 collect_unconfirmed，不算成功', async () => {
  const { createKernel } = require('../src/tasks');
  const w = createWorld();
  w.addItem('iron_axe', 1, 44);
  w.set(1, 64, 0, 'oak_log');
  const runtime = w.transport();
  let collectCalls = 0;
  const kernel = createKernel({
    registry: runtime.registry,
    capabilities: runtime.capabilities,
    act: async (name, params, meta) => {
      if (name === 'collect') {
        collectCalls += 1;
        return { ok: true, reason: null, state: { collected: [], via: 'test', inventory_after: null, confirmed: false } };
      }
      return runtime.executor.act(name, params, meta);
    },
    observe: runtime.observer,
    settleMs: 15,
  });
  const res = await kernel.submit({
    run_id: 'w-unconfirmed',
    task: 'woodcut.gather',
    params: { region: 'home_yard', species: 'oak_log', count: 1 },
    scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'collect_unconfirmed');
  assert.equal(res.data.cut, 1);
  assert.equal(res.data.unconfirmed_collects, 1);
  assert.equal(collectCalls, 2, '未确认时原地重试一次');
});
