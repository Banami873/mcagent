// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-20): TypeScript → CommonJS; types stripped; validation logic unchanged.

const { BuildingDesignSchema } = require("./schema");

const DEFAULT_BUILDING_LIMITS = { maxWidth: 64, maxDepth: 64, maxHeight: 64, maxOperations: 12000, maxComponents: 64, maxNestingDepth: 4, maxAnchorDistance: 128, allowedMaterials: ["cobblestone","stone_bricks","smooth_stone","dark_oak_planks","oak_planks","spruce_planks","birch_planks","jungle_planks","acacia_planks","mangrove_planks","cherry_planks","pale_oak_planks","cobbled_deepslate","dirt","glass","glass_pane","iron_bars","stone","torch","lantern","bookshelf","chest","crafting_table","furnace","oak_door","cyan_concrete","magenta_concrete","yellow_concrete","red_carpet","blue_carpet"], allowDemolition: false };

function validateBuildingDesign(input, limits = DEFAULT_BUILDING_LIMITS) {
  const design = BuildingDesignSchema.parse(input);
  if (design.components.length > limits.maxComponents) throw new Error(`design has too many components (maximum ${limits.maxComponents})`);
  for (const material of Object.values(design.palette)) {
    if (!limits.allowedMaterials.includes(material.replace(/^minecraft:/, ""))) throw new Error(`palette material '${material}' is not approved`);
  }
  for (const component of design.components) {
    const material = component.material;
    if (material && !limits.allowedMaterials.includes(material.replace(/^minecraft:/, ""))) throw new Error(`material '${material}' is not approved`);
  }
  return design;
}

module.exports = { DEFAULT_BUILDING_LIMITS, validateBuildingDesign };
