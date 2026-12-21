// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-20): TypeScript → CommonJS; types stripped; logic unchanged.

const test = require("node:test");
const assert = require("node:assert/strict");
const { BuildingDesignSchema } = require("../src/building/schema.js");
const { BUILDING_COMPILER_VERSION, DEFAULT_BLUEPRINT_CHUNK_SIZE, compileBuildingDesign, createBlueprintPhases } = require("../src/building/compiler.js");
const { validateBuildingDesign } = require("../src/building/validation.js");

// No upstream cases were portable: every test in building.test.ts imports
// landmarkTemplate or recognizeLandmark from templates.js, which is outside
// the migration scope. The excluded case names are listed in the report.
// The cases below are hand-written against the ported compiler's actual behaviour.

const ORIGIN = { x: 10, y: 64, z: -4, dimension: "overworld" };

// A hollow 4x4x3 shell plus a 1x2 doorway: 36 shell blocks, and the door replaces
// the two shell blocks at (0,0,0) and (0,1,0) after the shell phase.
const DESIGN = {
  name: "compiler-fixture",
  description: "hand written minimal design for compiler tests",
  anchor: "owner",
  orientation: "north",
  scale: "small",
  palette: {
    foundation: "cobblestone",
    primary: "stone_bricks",
    secondary: "smooth_stone",
    frame: "dark_oak_planks",
    glass: "glass",
    roof: "stone_bricks",
    floor: "oak_planks",
    accent: "cyan_concrete",
    lighting: "torch",
    furniture: "bookshelf",
  },
  components: [
    { type: "cuboid", id: "shell", width: 4, depth: 4, height: 3, mode: "hollow" },
    { type: "door", id: "doorway", width: 1, height: 2 },
  ],
};

test("同一设计同一原点编译两次：操作表、hash 与分块完全一致，且 id 连续、absolute 由原点加相对坐标得出", () => {
  const first = compileBuildingDesign(DESIGN, ORIGIN);
  const second = compileBuildingDesign(DESIGN, ORIGIN);

  assert.deepEqual(first.operations, second.operations);
  assert.deepEqual(first.phases, second.phases);
  assert.equal(first.hash, second.hash);
  assert.equal(first.hash.length, 64);

  assert.equal(first.operations.length, 38);
  first.operations.forEach((operation, index) => {
    assert.equal(operation.id, `op-${String(index).padStart(5, "0")}`);
    assert.deepEqual(operation.absolute, {
      x: ORIGIN.x + operation.x,
      y: ORIGIN.y + operation.y,
      z: ORIGIN.z + operation.z,
      dimension: "overworld",
    });
  });

  // 每个阶段内同一坐标只出现一次
  const byPhase = new Map();
  for (const operation of first.operations) {
    if (!byPhase.has(operation.phase)) byPhase.set(operation.phase, []);
    byPhase.get(operation.phase).push(`${operation.x},${operation.y},${operation.z}`);
  }
  for (const [phase, keys] of byPhase) {
    assert.equal(new Set(keys).size, keys.length, `阶段 ${phase} 内坐标重复`);
  }
});

test("编译结果带上版本、包围盒与材料估算，数值与手算一致", () => {
  const compiled = compileBuildingDesign(DESIGN, ORIGIN);

  assert.equal(compiled.compilerVersion, BUILDING_COMPILER_VERSION);
  assert.equal(compiled.schemaVersion, "1.0.0");
  assert.deepEqual(compiled.origin, ORIGIN);
  assert.deepEqual(compiled.footprint, { width: 7, depth: 7, height: 3 });
  assert.equal(compiled.estimates.blocks, 38);
  assert.deepEqual(compiled.estimates.materials, { stone_bricks: 36, oak_door: 2 });
  assert.equal(compiled.operations.filter((operation) => operation.phase === "structural_shell").length, 36);
  assert.equal(compiled.operations.filter((operation) => operation.phase === "doors_windows").length, 2);
});

test("分块：每块长度不超过 chunk 上限，且块内所有操作属于同一阶段", () => {
  const compiled = compileBuildingDesign(DESIGN, ORIGIN);
  assert.equal(compiled.phases.length, 2);
  for (const chunk of compiled.phases) {
    assert.ok(chunk.operationEnd - chunk.operationStart <= DEFAULT_BLUEPRINT_CHUNK_SIZE, chunk.id);
    const slice = compiled.operations.slice(chunk.operationStart, chunk.operationEnd);
    assert.ok(slice.length > 0);
    assert.equal(new Set(slice.map((operation) => operation.phase)).size, 1, chunk.id);
    assert.equal(slice[0].phase, chunk.phase);
  }

  const small = createBlueprintPhases(compiled.operations, 5);
  for (const chunk of small) {
    assert.ok(chunk.operationEnd - chunk.operationStart <= 5, chunk.id);
  }
  assert.equal(small.filter((chunk) => chunk.phase === "structural_shell").length, 8);
});

test("门替换：门操作标记为可替换的非结构件，同一坐标保留更早的墙块操作", () => {
  const compiled = compileBuildingDesign(DESIGN, ORIGIN);
  const doors = compiled.operations.filter((operation) => operation.material === "oak_door");
  assert.equal(doors.length, 2);
  for (const door of doors) {
    assert.equal(door.structural, false);
    assert.equal(door.replaceExisting, true);
    assert.equal(door.phase, "doors_windows");
    const key = `${door.x},${door.y},${door.z}`;
    const sameCell = compiled.operations
      .map((operation, index) => ({ operation, index }))
      .filter((entry) => `${entry.operation.x},${entry.operation.y},${entry.operation.z}` === key);
    assert.equal(sameCell.length, 2, key);
    const earlier = sameCell[0];
    assert.equal(earlier.operation.phase, "structural_shell");
    assert.equal(earlier.operation.structural, true);
    assert.equal(earlier.operation.material, "stone_bricks");
    assert.ok(earlier.index < sameCell[1].index);
  }
});

test("旧设计没有组件 id 时按顺序补成 component-001、component-002", () => {
  const parsed = BuildingDesignSchema.parse(DESIGN);
  assert.deepEqual(parsed.components.map((component) => component.id), ["shell", "doorway"]);

  const legacy = {
    ...DESIGN,
    components: [
      { type: "cuboid", width: 2, depth: 2, height: 1 },
      { type: "column", height: 2 },
    ],
  };
  const normalized = BuildingDesignSchema.parse(legacy);
  assert.deepEqual(normalized.components.map((component) => component.id), ["component-001", "component-002"]);
});

test("createBlueprintPhases 对同样输入结果一致，非法 chunk 大小直接报错", () => {
  const compiled = compileBuildingDesign(DESIGN, ORIGIN);
  assert.deepEqual(
    createBlueprintPhases(compiled.operations, 7),
    createBlueprintPhases(compiled.operations, 7),
  );
  for (const bad of [0, -1, 1.5]) {
    assert.throws(() => createBlueprintPhases(compiled.operations, bad), /positive integer/);
  }
});

test("失败关闭：未批准材料、超限额、同格冲突与未知组件都不进入编译结果", () => {
  assert.throws(
    () => validateBuildingDesign({ ...DESIGN, palette: { ...DESIGN.palette, primary: "diamond_block" } }),
    /not approved/,
  );
  assert.throws(
    () => validateBuildingDesign({
      ...DESIGN,
      components: [{ type: "column", height: 1, material: "tnt" }],
    }),
    /not approved/,
  );

  assert.throws(() => compileBuildingDesign(DESIGN, ORIGIN, { maxWidth: 4 }), /exceeds configured building limits/);
  assert.throws(() => compileBuildingDesign(DESIGN, ORIGIN, { maxOperations: 10 }), /exceeds configured building limits/);

  const conflict = {
    ...DESIGN,
    components: [
      { type: "column", id: "left", height: 1, material: "stone_bricks" },
      { type: "column", id: "right", height: 1, material: "oak_planks" },
    ],
  };
  assert.throws(() => compileBuildingDesign(conflict, ORIGIN), /conflicting components/);

  assert.equal(BuildingDesignSchema.safeParse({ ...DESIGN, components: [{ type: "javascript" }] }).success, false);
  assert.equal(BuildingDesignSchema.safeParse({ ...DESIGN, components: [] }).success, false);
});
