const { deepStrictEqual, equal } = require("node:assert/strict");
const test = require("node:test");
const { deterministicSerpentine, mineshaftSegment, resolveExcavationBounds, resolveFootprintBounds, snapCardinalYaw } = require("../src/terrain/geometry.js");

const anchor = { x: 0, y: 10, z: 0, dimension: "overworld" };

test("footprints use the existing negative bias for even dimensions", () => {
  deepStrictEqual(resolveFootprintBounds(anchor, 10, 10, 10, 10), { minX: -5, maxX: 4, minY: 10, maxY: 10, minZ: -5, maxZ: 4 });
  deepStrictEqual(resolveFootprintBounds(anchor, 3, 5, 10, 12), { minX: -2, maxX: 0, minY: 10, maxY: 12, minZ: -3, maxZ: 1 });
});

test("excavation bounds are an explicit range below the anchor", () => {
  deepStrictEqual(resolveExcavationBounds(anchor, 10, 10, 5), { minX: -5, maxX: 4, minY: 5, maxY: 9, minZ: -5, maxZ: 4 });
});

test("cardinal yaw snapping follows Mineflayer's 0=north convention (yaw = PI - notchian yaw)", () => {
  equal(snapCardinalYaw(0), "north");
  equal(snapCardinalYaw(Math.PI / 2), "west");
  equal(snapCardinalYaw(Math.PI), "south");
  equal(snapCardinalYaw(-Math.PI / 2), "east");
});

test("mineshaft segments descend one walking level per forward segment", () => {
  deepStrictEqual(mineshaftSegment(anchor, "south", 2, 3, 4), { minX: -1, maxX: 0, minY: 7, maxY: 9, minZ: 4, maxZ: 4 });
});

test("serpentine traversal is deterministic and reverses each row", () => {
  deepStrictEqual([...deterministicSerpentine({ minX: 0, maxX: 1, minY: 0, maxY: 0, minZ: 0, maxZ: 1 })], [
    { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 1, y: 0, z: 1 }, { x: 0, y: 0, z: 1 },
  ]);
});
