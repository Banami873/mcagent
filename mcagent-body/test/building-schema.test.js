// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-20): TypeScript → CommonJS; types stripped; logic unchanged.

const { equal, throws } = require("node:assert/strict");
const test = require("node:test");
const { BuildingDesignSchema } = require("../src/building/schema.js");
const { DEFAULT_BUILDING_LIMITS, validateBuildingDesign } = require("../src/building/validation.js");

const minimalDesign = {
  name: "minimal-design",
  description: "a minimal valid building design",
  anchor: "owner",
  palette: { foundation: "cobblestone", primary: "stone_bricks", glass: "glass", lighting: "torch", furniture: "bookshelf" },
  components: [{ type: "cuboid", width: 4, depth: 4, height: 3 }],
};

test("minimal design validates and gets a generated component id", () => {
  const design = validateBuildingDesign(minimalDesign, DEFAULT_BUILDING_LIMITS);
  equal(design.components[0].id, "component-001");
});

test("unapproved palette material is rejected", () => {
  throws(() => validateBuildingDesign({ ...minimalDesign, palette: { ...minimalDesign.palette, primary: "diamond_block" } }), /not approved/);
});

test("empty components array fails schema parse", () => {
  throws(() => BuildingDesignSchema.parse({ ...minimalDesign, components: [] }));
});
