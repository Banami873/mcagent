// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-20): TypeScript → CommonJS; types stripped; normalizeDimension imported from local dimension.js; logic unchanged.

const { equal, throws } = require("node:assert/strict");
const test = require("node:test");
const { ExcavateVolumeSpecSchema, MineshaftSpecSchema, terrainGeometryHash } = require("../src/terrain/schema.js");
const { resolveExcavationBounds } = require("../src/terrain/geometry.js");

const anchor = { x: 0, y: 10, z: 0, dimension: "overworld" };

test("terrain schemas enforce volume and mineshaft XOR limits", () => {
  throws(() => ExcavateVolumeSpecSchema.parse({ kind: "excavate", anchor: "owner", width: 32, length: 32, depth: 9 }), /8192/);
  throws(() => MineshaftSpecSchema.parse({ kind: "mineshaft", anchor: "owner_front", width: 1, height: 2 }), /exactly one/);
  throws(() => MineshaftSpecSchema.parse({ kind: "mineshaft", anchor: "owner_front", width: 1, height: 2, targetY: -40, depth: 30 }), /exactly one/);
  equal(MineshaftSpecSchema.parse({ kind: "mineshaft", anchor: "owner_front", width: 2, height: 3, targetY: -40 }).targetY, -40);
});

test("geometry hashes use canonical frozen fields and ignore runtime fields", () => {
  const base = { world: "world-1", dimension: "minecraft:overworld", anchor, bounds: resolveExcavationBounds(anchor, 2, 2, 2), specification: { kind: "excavate", anchor: "owner", width: 2, length: 2, depth: 2 } };
  const equivalent = { ...base, dimension: "overworld", specification: { depth: 2, length: 2, width: 2, anchor: "owner", kind: "excavate" }, runtimeCursor: 99 };
  equal(terrainGeometryHash(base), terrainGeometryHash(equivalent));
});
