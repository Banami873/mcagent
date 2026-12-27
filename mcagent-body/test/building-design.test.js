'use strict';

// 蓝图模块（移植自 Blockhead）的单元测试：模板/村庄设计编译、朝向旋转、蓝图目录、勘测计划与分段执行辅助。

const test = require('node:test');
const assert = require('node:assert');
const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Vec3 } = require('vec3');
const { LANDMARK_TEMPLATES, landmarkTemplate, recognizeLandmark } = require('../src/building/templates');
const { VILLAGE_ORDER, villageDesign } = require('../src/building/village');
const { compileBuildingDesign, compileOrientedDesign } = require('../src/building/compiler');
const { validateBuildingDesign } = require('../src/building/validation');
const { listBlueprints, VILLAGE_KINDS } = require('../src/building/catalog');
const { readSavedPlan, loadSavedBuildPlan } = require('../src/building/saved-plan');
const {
  materialMatches,
  isInteractableBlock,
  verifyDesignOperations,
  bodyOverlapsCell,
  simpleBuildApproaches,
  findReferenceFor,
} = require('../src/building/slice');

const ORIGIN = { x: 0, y: 0, z: 0, dimension: 'overworld' };

function hutPlan(overrides = {}) {
  return {
    home: { x: 0, y: 64, z: 0, dimension: 'overworld' },
    design: {
      name: 'Test hut',
      description: 'Minimal 3x3 hollow hut for tests',
      anchor: 'home',
      palette: {},
      components: [{ type: 'cuboid', width: 3, depth: 3, height: 3, mode: 'hollow' }],
    },
    preconditions: [{ x: 0, y: -1, z: 0, names: ['stone'] }],
    ...overrides,
  };
}

test('地标模板：8 个模板可识别，可用模板通过白名单并编译，超限模板报错', () => {
  assert.deepEqual([...LANDMARK_TEMPLATES], [
    'pentagon_complex', 'bundled_tube_skyscraper', 'castle', 'cathedral',
    'mansion', 'greenhouse', 'bridge', 'museum',
  ]);
  assert.equal(recognizeLandmark('build a castle please'), 'castle');
  assert.equal(recognizeLandmark('nothing here'), null);

  for (const name of ['pentagon_complex', 'mansion', 'greenhouse']) {
    const design = landmarkTemplate(name, 'small');
    assert.doesNotThrow(() => validateBuildingDesign(design));
    const blueprint = compileOrientedDesign(design, ORIGIN, 'north');
    assert.ok(blueprint.operations.length > 0, name);
    assert.deepEqual(blueprint.origin, ORIGIN);
  }
  // 与原版默认上限一致：这两张模板在默认 64 格限制下编译不出来
  for (const name of ['cathedral', 'bridge']) {
    assert.throws(
      () => compileOrientedDesign(landmarkTemplate(name, 'small'), ORIGIN, 'north'),
      /exceeds configured building limits/,
    );
  }
});

test('村庄小屋：5 种可建，7x7 占地且不高于 6，只用可自产材料', () => {
  assert.deepEqual([...VILLAGE_KINDS], ['cottage', 'storage_shed', 'windmill', 'barn', 'watchtower']);
  assert.ok(VILLAGE_ORDER.every((kind) => VILLAGE_KINDS.includes(kind)));
  const makeable = /^(oak_planks|birch_planks|cobblestone|oak_log|oak_fence|oak_door)$/;
  for (const kind of VILLAGE_KINDS) {
    const blueprint = compileOrientedDesign(villageDesign(kind), ORIGIN, 'north');
    assert.ok(blueprint.footprint.width <= 7 && blueprint.footprint.depth <= 7, kind);
    assert.ok(blueprint.footprint.height <= 7, kind);
    for (const material of Object.keys(blueprint.estimates.materials)) {
      assert.match(material, makeable, `${kind} uses ${material}`);
    }
  }
  assert.throws(() => villageDesign('castle'), /unknown village design/);
});

test('朝向编译：旋转后占地互换、最小角归零、操作与哈希随朝向变化', () => {
  const design = villageDesign('storage_shed');
  const north = compileOrientedDesign(design, ORIGIN, 'north');
  const east = compileOrientedDesign(design, ORIGIN, 'east');
  const south = compileOrientedDesign(design, ORIGIN, 'south');
  const west = compileOrientedDesign(design, ORIGIN, 'west');
  assert.deepEqual({ width: north.footprint.width, depth: north.footprint.depth }, { width: 5, depth: 7 });
  assert.deepEqual({ width: east.footprint.width, depth: east.footprint.depth }, { width: 7, depth: 5 });
  assert.deepEqual({ width: south.footprint.width, depth: south.footprint.depth }, { width: 5, depth: 7 });
  assert.deepEqual({ width: west.footprint.width, depth: west.footprint.depth }, { width: 7, depth: 5 });
  assert.equal(north.operations.length, east.operations.length);
  assert.notEqual(north.hash, east.hash);
  for (const blueprint of [east, south, west]) {
    for (const op of blueprint.operations) {
      assert.ok(op.x >= 0 && op.x < blueprint.footprint.width, `${op.id} x=${op.x}`);
      assert.ok(op.z >= 0 && op.z < blueprint.footprint.depth, `${op.id} z=${op.z}`);
      assert.ok(op.y >= 0 && op.y < blueprint.footprint.height, `${op.id} y=${op.y}`);
    }
  }
  // 旋转是刚性变换：同材料的相对布局保留
  const northCounts = north.operations.reduce((m, o) => ({ ...m, [o.material]: (m[o.material] || 0) + 1 }), {});
  const eastCounts = east.operations.reduce((m, o) => ({ ...m, [o.material]: (m[o.material] || 0) + 1 }), {});
  assert.deepEqual(eastCounts, northCounts);
  assert.throws(() => compileOrientedDesign(design, ORIGIN, 'up'), /unknown orientation/);
});

test('蓝图目录：列出模板、村庄与 plans 目录中的合法文件名', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcagent-blueprints-'));
  try {
    writeFileSync(join(dir, 'hut.json'), '{}');
    writeFileSync(join(dir, 'Bad Name.json'), '{}');
    writeFileSync(join(dir, 'notes.txt'), 'x');
    mkdirSync(join(dir, 'sub.json'));
    const listed = await listBlueprints({ plansDir: dir });
    assert.deepEqual(listed.templates, [...LANDMARK_TEMPLATES]);
    assert.deepEqual(listed.villages, [...VILLAGE_KINDS]);
    assert.deepEqual(listed.plans, ['hut']);
    const missing = await listBlueprints({ plansDir: join(dir, 'nope') });
    assert.deepEqual(missing.plans, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('勘测计划：名字/大小校验、home 与勘测前置格核对', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcagent-plans-'));
  try {
    writeFileSync(join(dir, 'hut.json'), JSON.stringify(hutPlan()));
    writeFileSync(join(dir, 'far.json'), JSON.stringify(hutPlan({ home: { x: 9, y: 64, z: 0, dimension: 'overworld' } })));
    writeFileSync(join(dir, 'broken.json'), '{');
    const home = { x: 0, y: 64, z: 0, dimension: 'overworld' };
    const stoneView = () => ({ name: 'stone' });

    await assert.rejects(() => readSavedPlan('Bad Name', dir), /letters, numbers and hyphens/);
    await assert.rejects(() => readSavedPlan('broken', dir));
    await assert.rejects(() => readSavedPlan('ghost', dir), (err) => err.code === 'ENOENT');

    const plan = await readSavedPlan('hut', dir);
    assert.deepEqual(plan.home, home);
    const loaded = await loadSavedBuildPlan('hut', home, stoneView, dir);
    assert.equal(loaded.anchor, 'home');
    assert.equal(loaded.design.name, 'Test hut');
    await assert.rejects(() => loadSavedBuildPlan('far', home, stoneView, dir), /home no longer matches the surveyed plan/);
    await assert.rejects(
      () => loadSavedBuildPlan('hut', home, () => ({ name: 'grass_block' }), dir),
      /survey changed at 0,63,0/,
    );
    await assert.rejects(() => loadSavedBuildPlan('hut', home, () => null, dir), /unloaded/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('分段执行辅助：材料家族匹配、可交互方块、操作覆盖与站位', () => {
  assert.ok(materialMatches('birch_planks', 'oak_planks'));
  assert.ok(!materialMatches('stone_bricks', 'oak_planks'));
  assert.ok(materialMatches('spruce_door', 'oak_door'));
  assert.ok(!materialMatches('iron_door', 'oak_door'));
  assert.ok(!materialMatches('oak_trapdoor', 'oak_door'));
  assert.ok(!materialMatches('oak_planks', 'oak_door'));

  assert.ok(isInteractableBlock({ name: 'chest' }));
  assert.ok(isInteractableBlock({ name: 'crafting_table' }));
  assert.ok(isInteractableBlock({ name: 'oak_door' }));
  assert.ok(!isInteractableBlock({ name: 'oak_fence' }));
  assert.ok(!isInteractableBlock({ name: 'oak_planks' }));

  const blueprint = {
    origin: ORIGIN,
    operations: [
      { id: 'op-00000', x: 0, y: 0, z: 0, absolute: { x: 0, y: 64, z: 0, dimension: 'overworld' }, material: 'oak_planks', structural: true, replaceExisting: false },
      { id: 'op-00001', x: 0, y: 0, z: 0, absolute: { x: 0, y: 64, z: 0, dimension: 'overworld' }, material: 'glass', structural: false, replaceExisting: true },
    ],
  };
  const world = new Map([['0,64,0', { name: 'glass' }]]);
  const verified = verifyDesignOperations(blueprint, (pos) => world.get(`${pos.x},${pos.y},${pos.z}`));
  assert.equal(verified.inspected, 1, '被后续操作覆盖的格子不单独核对');
  assert.equal(verified.verified, 1);
  assert.deepEqual(verified.mismatches, []);
  const missing = verifyDesignOperations(blueprint, () => ({ name: 'air' }));
  assert.equal(missing.verified, 0);
  assert.deepEqual(missing.mismatches, [{ operationId: 'op-00001', expected: 'glass', actual: 'air' }]);

  assert.ok(bodyOverlapsCell({ x: 0.5, y: 64, z: 0.5 }, new Vec3(0, 64, 0)));
  assert.ok(!bodyOverlapsCell({ x: 1.5, y: 64, z: 0.5 }, new Vec3(0, 64, 0)));

  const blocks = new Map([
    ['0,64,0', { name: 'stone', boundingBox: 'block' }],
    ['0,65,0', { name: 'air', boundingBox: 'empty' }],
    ['1,64,0', { name: 'oak_planks', boundingBox: 'block' }],
  ]);
  const view = {
    blockAt(pos) {
      const found = blocks.get(`${pos.x},${pos.y},${pos.z}`);
      return found ? { ...found, position: new Vec3(pos.x, pos.y, pos.z) } : null;
    },
  };
  const ref = findReferenceFor(view, new Vec3(0, 65, 0), new Set());
  assert.equal(ref.reference.name, 'stone');
  assert.deepEqual([ref.face.x, ref.face.y, ref.face.z], [0, 1, 0]);
  const approaches = simpleBuildApproaches(view, new Vec3(0, 65, 0));
  assert.deepEqual(approaches[0], { x: 0, y: 64, z: 0 });
});
