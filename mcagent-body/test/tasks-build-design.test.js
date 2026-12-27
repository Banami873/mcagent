'use strict';

// 高层任务 build.design 的测试：村庄小屋逐块建造与核对、缺料、场地被占、模板规划、
// 超限模板、区域/锚点/朝向约束，以及勘测计划（成功、勘测条件变化、缺失、损坏、越界）。

const test = require('node:test');
const assert = require('node:assert');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createTaskRuntime } = require('../src/tasks/runtime');
const { validateBuildDesign } = require('../src/tasks/builtins/build-design');
const { listBlueprints } = require('../src/building/catalog');

const CAPS = [
  'move', 'inspect', 'dig', 'place', 'equip', 'inventory', 'select_tool', 'collect', 'scan', 'craft', 'toss',
];
const PAD = { id: 'pad', min: { x: 0, y: 63, z: 0 }, max: { x: 6, y: 70, z: 6 } };
const SCOPE = { regions: [PAD] };
const FIELD = { id: 'field', min: { x: 0, y: 63, z: 0 }, max: { x: 17, y: 72, z: 11 } };

function keyOf(x, y, z) {
  return `${x},${y},${z}`;
}

function createWorld() {
  const blocks = new Map();
  const calls = [];
  const stacks = new Map();

  const world = { blocks, calls };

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
    entity: { position: { x: 1, y: 64, z: 1 } },
    heldItem: null,
    inventory: {
      items: () => [...stacks.values()].filter((it) => it.count > 0).map((it) => ({ ...it })),
    },
    blockAt(pos) {
      const found = blocks.get(keyOf(pos.x, pos.y, pos.z));
      if (found) return found;
      return { name: 'air', position: { x: pos.x, y: pos.y, z: pos.z }, boundingBox: 'empty' };
    },
    async dig(block) {
      calls.push(['dig', block.position.x, block.position.y, block.position.z, block.name]);
      set(block.position.x, block.position.y, block.position.z, 'air');
    },
    async placeBlock(support, face) {
      const x = support.position.x + face.x;
      const y = support.position.y + face.y;
      const z = support.position.z + face.z;
      const name = bot.heldItem ? bot.heldItem.name : 'unknown';
      calls.push(['placeBlock', x, y, z, name]);
      set(x, y, z, name);
      if (name.endsWith('_door')) set(x, y + 1, z, name);
    },
    stopDigging() {},
    pathfinder: {
      bestHarvestTool() {
        return null;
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
      return { stopped: true };
    },
  };

  function transport(options = {}) {
    return createTaskRuntime({
      session,
      capabilities: new Set(CAPS),
      settleMs: 5,
      buildPlansDir: options.buildPlansDir,
    });
  }

  return { world, bot, session, stacks, set, addItem, transport };
}

function setupPad(w, region = PAD) {
  for (let x = region.min.x; x <= region.max.x; x += 1) {
    for (let z = region.min.z; z <= region.max.z; z += 1) {
      w.set(x, region.min.y, z, 'stone');
    }
  }
  w.bot.entity.position = { x: 1, y: 64, z: 1 };
}

function hutPlan(overrides = {}) {
  return {
    home: { x: 0, y: 64, z: 0, dimension: 'overworld' },
    design: {
      name: 'Test hut',
      description: 'Minimal 3x3 hollow hut',
      anchor: 'home',
      palette: {},
      components: [{ type: 'cuboid', width: 3, depth: 3, height: 3, mode: 'hollow' }],
    },
    preconditions: [{ x: 0, y: -1, z: 0, names: ['stone'] }],
    ...overrides,
  };
}

test('build.design 参数校验与目录：kind 与目标字段一致，plan 名合法', () => {
  const bad = [
    { region: 'pad', kind: 'castle' },
    { region: 'pad', kind: 'template' },
    { region: 'pad', kind: 'template', template: 'nope' },
    { region: 'pad', kind: 'village' },
    { region: 'pad', kind: 'village', village: 'castle' },
    { region: 'pad', kind: 'plan' },
    { region: 'pad', kind: 'plan', plan: 'Bad Name' },
  ];
  for (const params of bad) {
    assert.throws(() => validateBuildDesign(params), (err) => err.code === 'invalid_params', JSON.stringify(params));
  }
  assert.doesNotThrow(() => validateBuildDesign({ region: 'pad', kind: 'template', template: 'greenhouse' }));
  assert.doesNotThrow(() => validateBuildDesign({ region: 'pad', kind: 'village', village: 'cottage' }));
  assert.doesNotThrow(() => validateBuildDesign({ region: 'pad', kind: 'plan', plan: 'my-hut' }));
});

test('build.design 目录暴露条件：需要 inspect/place/dig/equip/select_tool', () => {
  const w = createWorld();
  const full = w.transport();
  assert.ok(full.kernel.catalog().some((t) => t.name === 'build.design'));
  const partial = createTaskRuntime({
    session: w.session,
    capabilities: new Set(['move', 'inspect', 'place', 'equip', 'inventory']),
    settleMs: 5,
  });
  assert.ok(!partial.kernel.catalog().some((t) => t.name === 'build.design'));
});

test('build.design 村庄瞭望塔：居中定位、逐块放置并核对，重复提交跳过已建部分', async () => {
  const w = createWorld();
  setupPad(w);
  w.addItem('oak_planks', 64);
  w.addItem('cobblestone', 16);
  w.addItem('oak_door', 4);
  const runtime = w.transport();

  const res = await runtime.kernel.submit({
    run_id: 'd1',
    task: 'build.design',
    params: { region: 'pad', kind: 'village', village: 'watchtower' },
    scope: SCOPE,
  });
  assert.equal(res.status, 'succeeded', JSON.stringify(res));
  assert.deepEqual(res.data.origin, { x: 2, y: 64, z: 2, dimension: 'overworld' });
  assert.equal(res.data.kind, 'village');
  assert.equal(res.data.village, 'watchtower');
  assert.equal(res.data.orientation, 'north');
  assert.deepEqual(res.data.footprint, { width: 3, depth: 3, height: 7 });
  assert.equal(res.data.blocks, 52);
  assert.equal(res.data.satisfied, 50, '门洞的两块墙体被门替换，按最终状态核对');
  assert.equal(res.data.verified, true);
  assert.equal(w.world.blocks.get(keyOf(2, 64, 2)).name, 'oak_planks');
  assert.equal(w.world.blocks.get(keyOf(3, 70, 3)).name, 'cobblestone');
  assert.equal(w.world.blocks.get(keyOf(3, 64, 2)).name, 'oak_door');
  assert.equal(w.world.blocks.get(keyOf(3, 65, 2)).name, 'oak_door', '下半门放置后上半同格应是门');
  assert.equal(w.world.blocks.get(keyOf(2, 64, 2)).name, 'oak_planks');
  const placements = w.world.calls.filter((c) => c[0] === 'placeBlock');
  assert.ok(placements.length > 0);
  const equips = w.world.calls.filter((c) => c[0] === 'equip').map((c) => c[1]);
  assert.ok(equips.includes('oak_planks') && equips.includes('cobblestone') && equips.includes('oak_door'));

  const again = await w.transport().kernel.submit({
    run_id: 'd2',
    task: 'build.design',
    params: { region: 'pad', kind: 'village', village: 'watchtower' },
    scope: SCOPE,
  });
  assert.equal(again.status, 'succeeded', JSON.stringify(again));
  assert.equal(again.data.placed, 0);
  assert.equal(again.data.satisfied, 50);
  assert.equal(again.data.verified, true);
  assert.equal(w.world.calls.filter((c) => c[0] === 'placeBlock').length, placements.length, '再次提交不再放置');
});

test('build.design 缺料：返回缺料清单与 material_request，不动工', async () => {
  const w = createWorld();
  setupPad(w);
  const res = await w.transport().kernel.submit({
    run_id: 'd3',
    task: 'build.design',
    params: { region: 'pad', kind: 'village', village: 'watchtower' },
    scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'missing_materials');
  assert.equal(res.data.first_unresolved_operation_id, 'op-00000');
  assert.deepEqual(res.data.missing, [{ item: 'oak_planks', need: 40, have: 0 }]);
  assert.deepEqual(res.data.shortages, [{ material: 'oak_planks', required: 40, available: 0 }]);
  assert.equal(res.data.material_request.kind, 'material_request');
  assert.equal(res.data.material_request.task, 'build.design');
  assert.equal(w.world.calls.filter((c) => c[0] === 'placeBlock').length, 0);
});

test('build.design 场地被占：遇到受保护的箱子阻塞并说明原因', async () => {
  const w = createWorld();
  setupPad(w);
  w.set(2, 64, 2, 'chest');
  w.addItem('oak_planks', 64);
  w.addItem('cobblestone', 16);
  w.addItem('oak_door', 4);
  const res = await w.transport().kernel.submit({
    run_id: 'd4',
    task: 'build.design',
    params: { region: 'pad', kind: 'village', village: 'watchtower' },
    scope: SCOPE,
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'site_not_clear');
  assert.equal(res.data.block, 'chest');
  assert.equal(res.data.op, 'op-00000');
  assert.match(res.data.detail, /protected fixture/);
  assert.equal(w.world.blocks.get(keyOf(2, 64, 2)).name, 'chest');
  assert.equal(w.world.calls.filter((c) => c[0] === 'placeBlock').length, 0);
});

test('build.design 模板：地标模板按区域定位并编译，朝向与锚点生效', async () => {
  const w = createWorld();
  setupPad(w, FIELD);
  const runtime = w.transport();
  const res = await runtime.kernel.submit({
    run_id: 't1',
    task: 'build.design',
    params: { region: 'field', kind: 'template', template: 'greenhouse', scale: 'small', anchor: 'corner' },
    scope: { regions: [FIELD] },
  });
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'missing_materials');
  assert.equal(res.data.kind, 'template');
  assert.equal(res.data.template, 'greenhouse');
  assert.deepEqual(res.data.origin, { x: 0, y: 64, z: 0, dimension: 'overworld' });
  assert.deepEqual(res.data.footprint, { width: 18, depth: 12, height: 8 });
  assert.equal(w.world.calls.filter((c) => c[0] === 'placeBlock').length, 0);

  const w2 = createWorld();
  setupPad(w2);
  const rotated = await w2.transport().kernel.submit({
    run_id: 't2',
    task: 'build.design',
    params: { region: 'pad', kind: 'village', village: 'storage_shed', orientation: 'east', anchor: 'corner' },
    scope: SCOPE,
  });
  assert.equal(rotated.status, 'blocked');
  assert.equal(rotated.reason, 'missing_materials');
  assert.equal(rotated.data.orientation, 'east');
  assert.deepEqual(rotated.data.footprint, { width: 7, depth: 5, height: 4 });
});

test('build.design 超限模板、区域过小、未授权区域与锚点约束', async () => {
  const w = createWorld();
  setupPad(w);
  const runtime = w.transport();
  const tooLarge = await runtime.kernel.submit({
    run_id: 't3',
    task: 'build.design',
    params: { region: 'pad', kind: 'template', template: 'cathedral', scale: 'small' },
    scope: SCOPE,
  });
  assert.equal(tooLarge.status, 'blocked');
  assert.equal(tooLarge.reason, 'blueprint_too_large');
  assert.match(tooLarge.data.detail, /exceeds configured building limits/);

  const tiny = { id: 'tiny', min: { x: 0, y: 63, z: 0 }, max: { x: 4, y: 70, z: 4 } };
  const tooSmall = await runtime.kernel.submit({
    run_id: 't4',
    task: 'build.design',
    params: { region: 'tiny', kind: 'village', village: 'cottage' },
    scope: { regions: [tiny] },
  });
  assert.equal(tooSmall.status, 'blocked');
  assert.equal(tooSmall.reason, 'region_too_small');
  assert.equal(tooSmall.data.width, 7);
  assert.equal(tooSmall.data.region_width, 5);

  const unknown = await runtime.kernel.submit({
    run_id: 't5',
    task: 'build.design',
    params: { region: 'nowhere', kind: 'village', village: 'watchtower' },
    scope: SCOPE,
  });
  assert.equal(unknown.status, 'blocked');
  assert.equal(unknown.reason, 'region_not_authorized');

  const placeScope = { regions: [PAD], places: [{ id: 'spot', x: 1, y: 64, z: 1, range: 1 }] };
  const placed = await runtime.kernel.submit({
    run_id: 't6',
    task: 'build.design',
    params: { region: 'pad', kind: 'village', village: 'watchtower', anchor: 'spot' },
    scope: placeScope,
  });
  assert.equal(placed.status, 'blocked');
  assert.equal(placed.reason, 'missing_materials');
  assert.deepEqual(placed.data.origin, { x: 1, y: 64, z: 1, dimension: 'overworld' });

  const ghost = await runtime.kernel.submit({
    run_id: 't7',
    task: 'build.design',
    params: { region: 'pad', kind: 'village', village: 'watchtower', anchor: 'ghost' },
    scope: placeScope,
  });
  assert.equal(ghost.status, 'blocked');
  assert.equal(ghost.reason, 'place_not_authorized');

  const raw = await runtime.kernel.submit({
    run_id: 't8',
    task: 'build.design',
    params: { region: 'pad', kind: 'plan', plan: 'hut', cells: [[1, 64, 1]] },
    scope: SCOPE,
  }).catch((err) => err);
  assert.equal(raw.code, 'raw_coordinates_rejected');
});

test('build.design 勘测计划：按勘测 home 建造，前置格不符、缺失、损坏与越界分别收口', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcagent-plan-task-'));
  try {
    writeFileSync(join(dir, 'hut.json'), JSON.stringify(hutPlan()));
    writeFileSync(join(dir, 'hut2.json'), JSON.stringify(hutPlan({
      preconditions: [{ x: 0, y: -1, z: 0, names: ['dirt'] }],
    })));
    writeFileSync(join(dir, 'far.json'), JSON.stringify(hutPlan({
      home: { x: 30, y: 64, z: 0, dimension: 'overworld' },
    })));
    writeFileSync(join(dir, 'broken.json'), '{');

    const w = createWorld();
    setupPad(w);
    w.addItem('stone_bricks', 30);
    const runtime = w.transport({ buildPlansDir: dir });
    const listed = await listBlueprints({ plansDir: dir });
    assert.deepEqual(listed.plans, ['broken', 'far', 'hut', 'hut2']);

    const ok = await runtime.kernel.submit({
      run_id: 'p1',
      task: 'build.design',
      params: { region: 'pad', kind: 'plan', plan: 'hut' },
      scope: SCOPE,
    });
    assert.equal(ok.status, 'succeeded', JSON.stringify(ok));
    assert.equal(ok.data.kind, 'plan');
    assert.equal(ok.data.plan, 'hut');
    assert.equal(ok.data.blocks, 24);
    assert.equal(ok.data.placed, 24);
    assert.equal(ok.data.satisfied, 24);
    assert.equal(ok.data.verified, true);
    assert.equal(w.world.blocks.get(keyOf(0, 64, 0)).name, 'stone_bricks');
    assert.equal(w.world.blocks.get(keyOf(0, 66, 2)).name, 'stone_bricks');
    assert.equal((w.world.blocks.get(keyOf(1, 64, 1)) || { name: 'air' }).name, 'air', '中空小屋内部不放块');

    const mismatch = await runtime.kernel.submit({
      run_id: 'p2',
      task: 'build.design',
      params: { region: 'pad', kind: 'plan', plan: 'hut2' },
      scope: SCOPE,
    });
    assert.equal(mismatch.status, 'blocked');
    assert.equal(mismatch.reason, 'plan_mismatch');
    assert.match(mismatch.data.detail, /survey changed at 0,63,0/);

    const missing = await runtime.kernel.submit({
      run_id: 'p3',
      task: 'build.design',
      params: { region: 'pad', kind: 'plan', plan: 'ghost' },
      scope: SCOPE,
    });
    assert.equal(missing.status, 'blocked');
    assert.equal(missing.reason, 'plan_not_found');

    const broken = await runtime.kernel.submit({
      run_id: 'p4',
      task: 'build.design',
      params: { region: 'pad', kind: 'plan', plan: 'broken' },
      scope: SCOPE,
    });
    assert.equal(broken.status, 'blocked');
    assert.equal(broken.reason, 'plan_invalid');

    const far = await runtime.kernel.submit({
      run_id: 'p5',
      task: 'build.design',
      params: { region: 'pad', kind: 'plan', plan: 'far' },
      scope: SCOPE,
    });
    assert.equal(far.status, 'blocked');
    assert.equal(far.reason, 'out_of_scope');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
