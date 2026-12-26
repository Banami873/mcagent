'use strict';

// 高层任务 breed.animals / shear.sheep 与畜牧薄能力的定向测试：
// 注册与目录可见性、语义参数校验、越权/缺料/缺工具阻塞、正常回读核对、
// 动作成功但世界未变化不得谎报、取消/超时如实返回。用替身会话走真实 runtime/kernel。

const test = require('node:test');
const assert = require('node:assert');
const { createTaskRuntime } = require('../src/tasks/runtime');
const { createCapabilityExecutor } = require('../src/capabilities');
const { validateBreed, validateShear } = require('../src/tasks/builtins/livestock');

const BREED_CAPS = ['move', 'entities', 'feed_animal'];
const SHEAR_CAPS = ['move', 'entities', 'shear', 'collect'];
const ALL_CAPS = ['move', 'entities', 'feed_animal', 'shear', 'collect'];
const REGION = { id: 'pen', min: { x: -4, y: 63, z: -4 }, max: { x: 4, y: 67, z: 4 } };
const SCOPE = { regions: [REGION] };
const WIDE_SCOPE = { regions: [{ id: 'wide', min: { x: -20, y: 60, z: -20 }, max: { x: 20, y: 70, z: 20 } }] };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createWorld(options = {}) {
  const calls = [];
  const stacks = new Map();
  const botEntities = {};
  let nextEntityId = 100;
  const world = {
    calls,
    botEntities,
    spawnBaby: options.spawnBaby !== false,
    babyDelayMs: options.babyDelayMs || 0,
    noEffectOnShear: options.noEffectOnShear === true,
    noFeedEffect: options.noFeedEffect === true,
    feedCount: 0,
    shearCount: 0,
    babiesSpawned: 0,
    moveGate: null,
    releaseMove: null,
  };

  function addItem(name, count, slot) {
    let s = slot;
    if (s === undefined) {
      s = 9;
      while (stacks.has(s)) s += 1;
      if (s > 44) throw new Error('fake inventory full');
    }
    stacks.set(s, { slot: s, name, count, metadata: null });
  }

  function removeItems(name, count) {
    let left = count;
    for (const it of stacks.values()) {
      if (it.name !== name || it.count <= 0 || left <= 0) continue;
      const used = Math.min(it.count, left);
      it.count -= used;
      left -= used;
      if (it.count <= 0) stacks.delete(it.slot);
    }
  }

  function inventoryCount(name) {
    return [...stacks.values()]
      .filter((it) => it.name === name && it.count > 0)
      .reduce((sum, it) => sum + it.count, 0);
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

  function addEntity(spec) {
    const id = spec.id === undefined ? nextEntityId++ : spec.id;
    const entity = {
      id,
      name: spec.name,
      type: spec.type || 'animal',
      position: { ...spec.position },
      metadata: { baby: 0, sheared: 0, wool: 0, ...(spec.metadata || {}) },
      isValid: true,
    };
    botEntities[id] = entity;
    return entity;
  }

  function spawnBabyFor(parent) {
    const id = nextEntityId++;
    botEntities[id] = {
      id,
      name: parent.name,
      type: 'animal',
      position: { x: parent.position.x, y: parent.position.y, z: parent.position.z + 0.5 },
      metadata: { baby: 1, sheared: 0, wool: 0 },
      isValid: true,
    };
    world.babiesSpawned += 1;
    return botEntities[id];
  }

  function maybeSpawnBaby(species) {
    if (!world.spawnBaby) return;
    const adults = Object.values(botEntities).filter((e) => e
      && e.name === species && e.metadata.baby !== 1 && e.metadata.in_love === 1);
    if (adults.length < 2) return;
    if (adults.some((e) => e.metadata.breed_done === 1)) return;
    for (const e of adults) e.metadata.breed_done = 1;
    const parent = adults[0];
    if (world.babyDelayMs > 0) {
      const timer = setTimeout(() => spawnBabyFor(parent), world.babyDelayMs);
      if (typeof timer.unref === 'function') timer.unref();
    } else {
      spawnBabyFor(parent);
    }
  }

  const FOOD_FOR = { cow: 'wheat', sheep: 'wheat', pig: 'carrot', chicken: 'wheat_seeds', rabbit: 'carrot' };

  const bot = {
    entity: { position: { x: 0, y: 64, z: 0 } },
    heldItem: null,
    entities: botEntities,
    inventory: {
      items: () => [...stacks.values()].filter((it) => it.count > 0).map((it) => ({ ...it })),
    },
    async activateEntity(entity) {
      const held = bot.heldItem && bot.heldItem.name ? bot.heldItem.name : '';
      calls.push(['activateEntity', entity.id, entity.name, held]);
      if (entity.name === 'sheep' && held === 'shears') {
        if (world.noEffectOnShear) return;
        if (entity.metadata.sheared === 1) return;
        entity.metadata.sheared = 1;
        world.shearCount += 1;
        addItem('white_wool', 1);
        return;
      }
      if (held && FOOD_FOR[entity.name] === held && entity.metadata.baby !== 1) {
        if (world.noFeedEffect) return;
        if (inventoryCount(held) < 1) return;
        removeItems(held, 1);
        entity.metadata.in_love = 1;
        world.feedCount += 1;
        maybeSpawnBaby(entity.name);
      }
    },
    pathfinder: { stop() { calls.push(['pathfinder_stop']); } },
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
    async equip(item, destination = 'hand') {
      calls.push(['equip', item, destination]);
      const found = [...stacks.values()].find((it) => it.name === item && it.count > 0);
      if (!found) throw Object.assign(new Error('item_not_found'), { code: 'item_not_found' });
      bot.heldItem = { name: item, count: 1 };
      return { equipped: { name: item, destination }, inventory: inventoryView() };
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

  function transport(caps = ALL_CAPS) {
    return createTaskRuntime({ session, capabilities: new Set(caps), settleMs: 5 });
  }

  return {
    world, bot, session, stacks, addItem, addEntity, inventoryCount, inventoryView, transport,
  };
}

test('breed.animals 与 shear.sheep 注册、参数与目录可见性：能力齐备才显示，缺任一能力隐藏', () => {
  const w = createWorld();
  const runtime = w.transport();
  const names = runtime.kernel.catalog().map((t) => t.name);
  assert.ok(names.includes('breed.animals'));
  assert.ok(names.includes('shear.sheep'));

  const breed = runtime.registry.get('breed.animals');
  assert.equal(breed.version, 1);
  assert.equal(breed.priority, 500);
  assert.equal(breed.preempt, 'restart-step');
  assert.deepEqual(Object.keys(breed.params), ['region', 'animal', 'count', 'item']);
  assert.deepEqual([...breed.requires].sort(), ['entities', 'feed_animal', 'move']);

  const shear = runtime.registry.get('shear.sheep');
  assert.equal(shear.version, 1);
  assert.equal(shear.priority, 500);
  assert.equal(shear.preempt, 'restart-step');
  assert.deepEqual(Object.keys(shear.params), ['region', 'count']);
  assert.deepEqual([...shear.requires].sort(), ['collect', 'entities', 'move', 'shear']);

  for (const missing of BREED_CAPS) {
    const partial = w.transport(ALL_CAPS.filter((c) => c !== missing));
    assert.ok(
      !partial.kernel.catalog().some((t) => t.name === 'breed.animals'),
      `缺少能力 ${missing} 时 breed.animals 不应出现在目录`,
    );
  }
  for (const missing of SHEAR_CAPS) {
    const partial = w.transport(ALL_CAPS.filter((c) => c !== missing));
    assert.ok(
      !partial.kernel.catalog().some((t) => t.name === 'shear.sheep'),
      `缺少能力 ${missing} 时 shear.sheep 不应出现在目录`,
    );
  }
  const legacy = w.transport([
    'move', 'scan', 'dig', 'place', 'select_tool', 'collect',
    'inventory', 'toss', 'inspect', 'equip', 'craft',
  ]);
  assert.ok(!legacy.kernel.catalog().some((t) => t.name === 'breed.animals'));
  assert.ok(!legacy.kernel.catalog().some((t) => t.name === 'shear.sheep'));
});

test('畜牧任务只接受语义参数：缺 region/animal、非法 count/animal/item、原始坐标被拒', async () => {
  const w = createWorld();
  const runtime = w.transport();

  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p1', task: 'breed.animals', params: { animal: 'cow' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p2', task: 'breed.animals', params: { region: 'pen' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p3', task: 'breed.animals', params: { region: 'pen', animal: 'dragon' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p4', task: 'breed.animals', params: { region: 'pen', animal: 'cow', count: 0 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p5', task: 'breed.animals', params: { region: 'pen', animal: 'cow', count: 1.5 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p6', task: 'breed.animals', params: { region: 'pen', animal: 'cow', count: 99 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 'p7', task: 'breed.animals', params: { region: 'pen', animal: 'cow', item: 'Wheat' }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 'p8', task: 'breed.animals', params: { region: 'pen', animal: 'cow', coords: [[1, 64, 0]] }, scope: SCOPE,
    }),
    (err) => err.code === 'raw_coordinates_rejected',
  );

  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 's1', task: 'shear.sheep', params: { count: 1 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 's2', task: 'shear.sheep', params: { region: 'pen', count: 0 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({ run_id: 's3', task: 'shear.sheep', params: { region: 'pen', count: 65 }, scope: SCOPE }),
    (err) => err.code === 'invalid_params',
  );
  await assert.rejects(
    () => runtime.kernel.submit({
      run_id: 's4', task: 'shear.sheep', params: { region: 'pen', cells: [[1, 64, 0]] }, scope: SCOPE,
    }),
    (err) => err.code === 'raw_coordinates_rejected',
  );

  assert.throws(() => validateBreed({ animal: 'cow', item: 'bad name' }), (err) => err.code === 'invalid_params');
  assert.throws(() => validateBreed({ animal: 'cow', count: 17 }), (err) => err.code === 'invalid_params');
  assert.doesNotThrow(() => validateBreed({ animal: 'cow', count: 1, item: 'wheat' }));
  assert.throws(() => validateShear({ count: 0 }), (err) => err.code === 'invalid_params');
  assert.throws(() => validateShear({ count: 65 }), (err) => err.code === 'invalid_params');
  assert.doesNotThrow(() => validateShear({ count: 64 }));
});

test('未授权 region 返回 blocked region_not_authorized 且不读取实体、不移动', async () => {
  const w = createWorld();
  w.addEntity({ id: 1, name: 'cow', position: { x: 1, y: 64, z: 0 } });
  w.addEntity({ id: 2, name: 'cow', position: { x: 2, y: 64, z: 0 } });
  w.addItem('wheat', 2);
  w.addEntity({ id: 10, name: 'sheep', position: { x: 1, y: 64, z: 0 } });
  w.addItem('shears', 1);
  const runtime = w.transport();

  const breedRes = await runtime.kernel.submit({
    run_id: 'u1', task: 'breed.animals', params: { region: 'ghost', animal: 'cow' }, scope: SCOPE,
  });
  assert.equal(breedRes.status, 'blocked');
  assert.equal(breedRes.reason, 'region_not_authorized');
  assert.equal(breedRes.data.region, 'ghost');

  const shearRes = await runtime.kernel.submit({
    run_id: 'u2', task: 'shear.sheep', params: { region: 'ghost' }, scope: SCOPE,
  });
  assert.equal(shearRes.status, 'blocked');
  assert.equal(shearRes.reason, 'region_not_authorized');

  const noScope = await runtime.kernel.submit({
    run_id: 'u3', task: 'shear.sheep', params: { region: 'pen' },
  });
  assert.equal(noScope.status, 'blocked');
  assert.equal(noScope.reason, 'region_not_authorized');
  assert.equal(w.world.calls.filter((c) => c[0] === 'move').length, 0);
  assert.equal(w.world.calls.filter((c) => c[0] === 'activateEntity').length, 0);
});

test('breed.animals 动物不足与缺食物分别返回 blocked，不投喂不移动', async () => {
  const few = createWorld();
  few.addEntity({ id: 1, name: 'cow', position: { x: 1, y: 64, z: 0 } });
  few.addItem('wheat', 2);
  const rt1 = few.transport(BREED_CAPS);
  const res1 = await rt1.kernel.submit({
    run_id: 'b1', task: 'breed.animals', params: { region: 'pen', animal: 'cow', count: 1 }, scope: SCOPE,
  });
  assert.equal(res1.status, 'blocked');
  assert.equal(res1.reason, 'target_not_found');
  assert.equal(res1.data.adults, 1);
  assert.equal(res1.data.need_adults, 2);
  assert.equal(few.world.feedCount, 0);
  assert.equal(few.world.calls.filter((c) => c[0] === 'move').length, 0);
  assert.equal(few.world.calls.filter((c) => c[0] === 'activateEntity').length, 0);

  const noFood = createWorld();
  noFood.addEntity({ id: 1, name: 'cow', position: { x: 1, y: 64, z: 0 } });
  noFood.addEntity({ id: 2, name: 'cow', position: { x: 2, y: 64, z: 0 } });
  const rt2 = noFood.transport(BREED_CAPS);
  const res2 = await rt2.kernel.submit({
    run_id: 'b2', task: 'breed.animals', params: { region: 'pen', animal: 'cow', count: 1 }, scope: SCOPE,
  });
  assert.equal(res2.status, 'blocked');
  assert.equal(res2.reason, 'missing_materials');
  assert.deepEqual(res2.data.missing, [{ item: 'wheat', need: 2, have: 0 }]);
  assert.equal(res2.data.material_request.items[0].item, 'wheat');
  assert.equal(noFood.world.feedCount, 0);
  assert.equal(noFood.world.calls.filter((c) => c[0] === 'move').length, 0);
});

test('breed.animals 成功路径：靠近投喂一对→等待幼崽出现→回读核对后 succeeded', async () => {
  const w = createWorld({ babyDelayMs: 40 });
  w.addEntity({ id: 1, name: 'cow', position: { x: 1, y: 64, z: 0 } });
  w.addEntity({ id: 2, name: 'cow', position: { x: 2, y: 64, z: 0 } });
  w.addItem('wheat', 2);
  const runtime = w.transport(BREED_CAPS);

  const res = await runtime.kernel.submit({
    run_id: 'ok1', task: 'breed.animals', params: { region: 'pen', animal: 'cow', count: 1 }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.region, 'pen');
  assert.equal(res.data.animal, 'cow');
  assert.equal(res.data.item, 'wheat');
  assert.equal(res.data.target, 1);
  assert.equal(res.data.fed_pairs, 1);
  assert.equal(res.data.pairs.length, 1);
  assert.equal(res.data.pairs[0].parents.length, 2);
  assert.equal(res.data.babies_before, 0);
  assert.equal(res.data.babies_after, 1);
  assert.equal(res.data.baby_delta, 1);
  assert.equal(res.data.verified, true);
  assert.equal(res.progress.step, 'bred');

  assert.equal(w.inventoryCount('wheat'), 0);
  assert.equal(w.world.feedCount, 2);
  assert.equal(w.world.babiesSpawned, 1);
  const babies = Object.values(w.bot.entities).filter((e) => e.name === 'cow' && e.metadata.baby === 1);
  assert.equal(babies.length, 1);
  assert.ok(w.world.calls.some((c) => c[0] === 'equip' && c[1] === 'wheat'));
  assert.equal(w.world.calls.filter((c) => c[0] === 'activateEntity').length, 2);
  assert.ok(w.world.calls.some((c) => c[0] === 'move'));
});

test('breed.animals 按动物自动选食物：猪用 carrot，鸡用 wheat_seeds', async () => {
  const pig = createWorld();
  pig.addEntity({ id: 1, name: 'pig', position: { x: 1, y: 64, z: 0 } });
  pig.addEntity({ id: 2, name: 'pig', position: { x: 2, y: 64, z: 0 } });
  pig.addItem('carrot', 2);
  const rt1 = pig.transport(BREED_CAPS);
  const res1 = await rt1.kernel.submit({
    run_id: 'pig1', task: 'breed.animals', params: { region: 'pen', animal: 'pig' }, scope: SCOPE,
  });
  assert.equal(res1.status, 'succeeded');
  assert.equal(res1.data.item, 'carrot');
  assert.equal(res1.data.babies_after, 1);

  const chicken = createWorld();
  chicken.addEntity({ id: 1, name: 'chicken', position: { x: 1, y: 64, z: 0 } });
  chicken.addEntity({ id: 2, name: 'chicken', position: { x: 2, y: 64, z: 0 } });
  chicken.addItem('wheat_seeds', 2);
  const rt2 = chicken.transport(BREED_CAPS);
  const res2 = await rt2.kernel.submit({
    run_id: 'chick1', task: 'breed.animals', params: { region: 'pen', animal: 'chicken', count: 1, item: 'wheat_seeds' }, scope: SCOPE,
  });
  assert.equal(res2.status, 'succeeded');
  assert.equal(res2.data.item, 'wheat_seeds');
});

test('breed.animals 投喂动作成功但幼崽未出现时不得报 succeeded', async () => {
  const prev = process.env.MCAGENT_BREED_WAIT_MS;
  process.env.MCAGENT_BREED_WAIT_MS = '120';
  try {
    const w = createWorld({ spawnBaby: false });
    w.addEntity({ id: 1, name: 'cow', position: { x: 1, y: 64, z: 0 } });
    w.addEntity({ id: 2, name: 'cow', position: { x: 2, y: 64, z: 0 } });
    w.addItem('wheat', 2);
    const runtime = w.transport(BREED_CAPS);

    const res = await runtime.kernel.submit({
      run_id: 'fail1', task: 'breed.animals', params: { region: 'pen', animal: 'cow', count: 1 }, scope: SCOPE,
    });
    assert.notEqual(res.status, 'succeeded');
    assert.equal(res.status, 'failed');
    assert.equal(res.reason, 'verification_failed');
    assert.equal(res.data.verified, false);
    assert.equal(res.data.fed_pairs, 1);
    assert.equal(res.data.babies_before, 0);
    assert.equal(res.data.babies_after, 0);
    assert.equal(res.data.baby_delta, 0);
    assert.equal(w.world.feedCount, 2);
    assert.equal(Object.values(w.bot.entities).filter((e) => e.metadata.baby === 1).length, 0);
  } finally {
    if (prev === undefined) delete process.env.MCAGENT_BREED_WAIT_MS;
    else process.env.MCAGENT_BREED_WAIT_MS = prev;
  }
});

test('shear.sheep 缺剪刀返回 blocked no_tool，不移动不剪毛', async () => {
  const w = createWorld();
  w.addEntity({ id: 10, name: 'sheep', position: { x: 1, y: 64, z: 0 } });
  const runtime = w.transport(SHEAR_CAPS);
  const res = await runtime.kernel.submit({
    run_id: 'st1', task: 'shear.sheep', params: { region: 'pen', count: 1 }, scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'no_tool');
  assert.deepEqual(res.data.missing, [{ item: 'shears', need: 1, have: 0 }]);
  assert.equal(w.world.calls.filter((c) => c[0] === 'move').length, 0);
  assert.equal(w.world.calls.filter((c) => c[0] === 'activateEntity').length, 0);
});

test('shear.sheep 区域内没有可剪毛的羊时返回 blocked target_not_found', async () => {
  const w = createWorld();
  w.addItem('shears', 1);
  w.addEntity({ id: 10, name: 'sheep', position: { x: 1, y: 64, z: 0 }, metadata: { sheared: 1 } });
  w.addEntity({ id: 11, name: 'sheep', position: { x: 2, y: 64, z: 0 }, metadata: { baby: 1 } });
  w.addEntity({ id: 12, name: 'sheep', position: { x: 10, y: 64, z: 0 } }); // 区域外
  const runtime = w.transport(SHEAR_CAPS);
  const res = await runtime.kernel.submit({
    run_id: 'st2', task: 'shear.sheep', params: { region: 'pen', count: 1 }, scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'target_not_found');
  assert.equal(res.data.found, 2);
  assert.equal(res.data.sheared, 0);
  assert.equal(w.world.calls.filter((c) => c[0] === 'activateEntity').length, 0);
});

test('shear.sheep 成功路径：靠近→剪毛→回读羊状态与背包羊毛增量→succeeded', async () => {
  const w = createWorld();
  w.addItem('shears', 1);
  w.addEntity({ id: 10, name: 'sheep', position: { x: 1, y: 64, z: 0 } });
  const runtime = w.transport(SHEAR_CAPS);

  const res = await runtime.kernel.submit({
    run_id: 'ok2', task: 'shear.sheep', params: { region: 'pen', count: 1 }, scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.data.region, 'pen');
  assert.equal(res.data.target, 1);
  assert.equal(res.data.sheared, 1);
  assert.equal(res.data.sheep.length, 1);
  const entry = res.data.sheep[0];
  assert.equal(entry.entity_id, 10);
  assert.equal(entry.sheared_before, false);
  assert.equal(entry.sheared_after, true);
  assert.equal(entry.wool_before, 0);
  assert.equal(entry.wool_after, 1);
  assert.equal(entry.wool_delta, 1);
  assert.ok(entry.verified_by.includes('inventory'));
  assert.equal(res.data.wool_before, 0);
  assert.equal(res.data.wool_after, 1);
  assert.equal(res.data.wool_increased, 1);
  assert.equal(res.data.verified, true);
  assert.equal(res.progress.step, 'sheared');

  assert.equal(w.inventoryCount('white_wool'), 1);
  assert.equal(w.bot.entities[10].metadata.sheared, 1);
  assert.ok(w.world.calls.some((c) => c[0] === 'equip' && c[1] === 'shears'));
  assert.equal(w.world.calls.filter((c) => c[0] === 'activateEntity').length, 1);
  assert.ok(w.world.calls.some((c) => c[0] === 'move'));
});

test('shear.sheep 剪毛动作成功但羊状态与背包均未变化时不得报 succeeded', async () => {
  const w = createWorld({ noEffectOnShear: true });
  w.addItem('shears', 1);
  w.addEntity({ id: 10, name: 'sheep', position: { x: 1, y: 64, z: 0 } });
  const runtime = w.transport(SHEAR_CAPS);

  const res = await runtime.kernel.submit({
    run_id: 'fail2', task: 'shear.sheep', params: { region: 'pen', count: 1 }, scope: SCOPE,
  });
  assert.notEqual(res.status, 'succeeded');
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'verification_failed');
  assert.equal(res.data.verified, false);
  assert.equal(res.data.sheared, 0);
  assert.equal(res.data.sheep.length, 0);
  assert.equal(w.bot.entities[10].metadata.sheared, 0);
  assert.equal(w.inventoryCount('white_wool'), 0);
  assert.equal(w.world.calls.filter((c) => c[0] === 'activateEntity').length, 1);
});

test('取消与超时如实返回：等待幼崽期间可取消，靠近超时返回 blocked timeout', async () => {
  const prev = process.env.MCAGENT_BREED_WAIT_MS;
  process.env.MCAGENT_BREED_WAIT_MS = '5000';
  try {
    const w = createWorld({ spawnBaby: false });
    w.addEntity({ id: 1, name: 'cow', position: { x: 1, y: 64, z: 0 } });
    w.addEntity({ id: 2, name: 'cow', position: { x: 2, y: 64, z: 0 } });
    w.addItem('wheat', 2);
    const runtime = w.transport(BREED_CAPS);

    const running = runtime.kernel.submit({
      run_id: 'c1', task: 'breed.animals', params: { region: 'pen', animal: 'cow', count: 1 }, scope: SCOPE,
    });
    for (let i = 0; i < 200 && w.world.feedCount < 2; i += 1) await wait(5);
    assert.equal(w.world.feedCount, 2, '应已完成投喂进入等待幼崽');
    const cancelled = await runtime.kernel.cancel('c1', '玩家取消');
    assert.equal(cancelled.cancelled, true);
    const res = await running;
    assert.equal(res.status, 'cancelled');
    await wait(30);
    assert.equal(w.world.babiesSpawned, 0);
  } finally {
    if (prev === undefined) delete process.env.MCAGENT_BREED_WAIT_MS;
    else process.env.MCAGENT_BREED_WAIT_MS = prev;
  }

  const slow = createWorld();
  slow.addItem('shears', 1);
  slow.addEntity({ id: 10, name: 'sheep', position: { x: 1, y: 64, z: 0 } });
  slow.world.moveGate = () => true;
  const runtime2 = slow.transport(SHEAR_CAPS);
  const timedOut = await runtime2.kernel.submit({
    run_id: 'to1', task: 'shear.sheep', params: { region: 'pen', count: 1 }, scope: SCOPE, timeoutMs: 80,
  });
  assert.equal(timedOut.status, 'blocked');
  assert.equal(timedOut.reason, 'timeout');
  assert.equal(slow.world.calls.filter((c) => c[0] === 'activateEntity').length, 0);
});

test('能力层 entities/feed_animal/shear 的范围、距离、缺料与回读契约', async () => {
  const w = createWorld();
  w.addEntity({ id: 1, name: 'cow', position: { x: 1, y: 64, z: 0 } });
  w.addEntity({ id: 2, name: 'sheep', position: { x: 2, y: 64, z: 0 }, metadata: { baby: 1 } });
  w.addEntity({ id: 3, name: 'cow', position: { x: 10, y: 64, z: 0 } });
  const exec = createCapabilityExecutor({ session: w.session });
  const meta = { scope: SCOPE };

  const listed = await exec.act('entities', { region: 'pen', species: 'cow' }, meta);
  assert.equal(listed.ok, true);
  assert.equal(listed.reason, null);
  assert.equal(listed.state.entities.length, 1);
  assert.equal(listed.state.entities[0].id, 1);
  assert.equal(listed.state.entities[0].baby, false);
  assert.equal(listed.state.entities[0].breedable, true);
  assert.ok(!('ok' in listed.state) && !('reason' in listed.state) && !('verified' in listed.state));

  await assert.rejects(
    () => exec.act('entities', { region: 'ghost' }, meta),
    (err) => err.code === 'out_of_scope',
  );
  await assert.rejects(
    () => exec.act('entities', {}, { scope: null }),
    (err) => err.code === 'out_of_scope',
  );
  const sheepOnly = await exec.act('entities', { region: 'pen', species: 'sheep' }, meta);
  assert.equal(sheepOnly.state.entities[0].baby, true);
  assert.equal(sheepOnly.state.entities[0].shearable, false);

  await assert.rejects(
    () => exec.act('feed_animal', { entity_id: 3, item: 'wheat' }, meta),
    (err) => err.code === 'out_of_scope',
  );
  await assert.rejects(
    () => exec.act('feed_animal', { entity_id: 3, item: 'wheat' }, { scope: WIDE_SCOPE }),
    (err) => err.code === 'out_of_range',
  );
  await assert.rejects(
    () => exec.act('feed_animal', { entity_id: 2, item: 'wheat' }, meta),
    (err) => err.code === 'unsupported_target',
  );
  await assert.rejects(
    () => exec.act('feed_animal', { entity_id: 1, item: 'wheat' }, meta),
    (err) => err.code === 'missing_materials',
  );
  await assert.rejects(
    () => exec.act('feed_animal', { entity_id: 999, item: 'wheat' }, meta),
    (err) => err.code === 'target_not_found',
  );

  w.addItem('wheat', 1);
  w.world.noFeedEffect = true;
  const noEffect = await exec.act('feed_animal', { entity_id: 1, item: 'wheat', timeout_ms: 120 }, meta);
  assert.equal(noEffect.ok, true);
  assert.equal(noEffect.state.confirmed, false);
  assert.equal(noEffect.state.consumed, 0);
  assert.ok(!('ok' in noEffect.state) && !('reason' in noEffect.state) && !('verified' in noEffect.state));

  w.world.noFeedEffect = false;
  const fed = await exec.act('feed_animal', { entity_id: 1, item: 'wheat', timeout_ms: 200 }, meta);
  assert.equal(fed.ok, true);
  assert.equal(fed.state.confirmed, true);
  assert.equal(fed.state.consumed, 1);
  assert.equal(fed.state.love_after, true);

  await assert.rejects(
    () => exec.act('shear', { entity_id: 1 }, meta),
    (err) => err.code === 'unsupported_target',
  );
  await assert.rejects(
    () => exec.act('shear', { entity_id: 2 }, meta),
    (err) => err.code === 'unsupported_target',
  );
  w.addEntity({ id: 4, name: 'sheep', position: { x: 1, y: 64, z: 1 } });
  await assert.rejects(
    () => exec.act('shear', { entity_id: 4 }, meta),
    (err) => err.code === 'no_tool',
  );
  w.addItem('shears', 1);
  const sheared = await exec.act('shear', { entity_id: 4, timeout_ms: 200 }, meta);
  assert.equal(sheared.ok, true);
  assert.equal(sheared.state.confirmed, true);
  assert.equal(sheared.state.sheared_before, false);
  assert.equal(sheared.state.sheared_after, true);
  assert.equal(sheared.state.wool_delta, 1);
  assert.ok(!('ok' in sheared.state) && !('reason' in sheared.state) && !('verified' in sheared.state));
});

test('26.3 实体元数据数组缺少 metadataKeys 时按实测索引识别幼年与羊剪毛', () => {
  const { readEntityState } = require('../src/primitives/livestock');
  const bot = { registry: { entitiesByName: { cow: { name: 'cow' }, sheep: { name: 'sheep' } } } };
  const pos = { x: 0, y: 64, z: 0 };
  const cowMeta = [null, null, null, null, null, null, null, null, null, 10, null, null, null, null, null, null, null, null, 2, 1];
  const adultCow = readEntityState({ id: 1, name: 'cow', position: pos, metadata: cowMeta }, bot);
  assert.equal(adultCow.baby, false);
  const babyCowMeta = cowMeta.slice();
  babyCowMeta[16] = true;
  const babyCow = readEntityState({ id: 2, name: 'cow', position: pos, metadata: babyCowMeta }, bot);
  assert.equal(babyCow.baby, true);
  assert.equal(babyCow.breedable, false);

  const sheepMeta = [null, null, null, null, null, null, null, null, null, 8, null, null, null, null, null, null, null, null, 12];
  const sheep = readEntityState({ id: 3, name: 'sheep', position: pos, metadata: sheepMeta }, bot);
  assert.equal(sheep.sheared, false);
  assert.equal(sheep.wool_color, 12);
  assert.equal(sheep.shearable, true);
  const shearedMeta = sheepMeta.slice();
  shearedMeta[18] = 28;
  const sheared = readEntityState({ id: 4, name: 'sheep', position: pos, metadata: shearedMeta }, bot);
  assert.equal(sheared.sheared, true);
  assert.equal(sheared.wool_color, 12);
  assert.equal(sheared.shearable, false);
  const babySheepMeta = sheepMeta.slice();
  babySheepMeta[16] = true;
  const babySheep = readEntityState({ id: 5, name: 'sheep', position: pos, metadata: babySheepMeta }, bot);
  assert.equal(babySheep.baby, true);
  assert.equal(babySheep.shearable, false);
});
