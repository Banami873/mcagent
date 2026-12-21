// SPDX-License-Identifier: AGPL-3.0-or-later
// Derived from Blockhead (https://github.com/hollowc2/Blockhead)
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey — licensed under MIT
// Adapted for MC Agent (2026-12-20): TypeScript → CommonJS; types stripped; logic unchanged.

const FLUIDS = new Set(["water", "flowing_water", "lava", "flowing_lava"]);
const UNBREAKABLE = new Set(["bedrock", "barrier", "end_portal", "end_gateway", "command_block", "chain_command_block", "repeating_command_block", "structure_block", "structure_void", "jigsaw"]);
const FIXTURES = new Set([
  "chest", "trapped_chest", "barrel", "ender_chest", "shulker_box", "furnace", "smoker", "blast_furnace", "crafting_table", "enchanting_table", "brewing_stand", "smithing_table", "stonecutter", "loom", "cartography_table", "bed", "hopper", "dropper", "dispenser", "beacon", "anvil", "chipped_anvil", "damaged_anvil", "spawner", "decorated_pot",
]);

function bareName(block) {
  return block.name.replace(/^minecraft:/, "");
}

function isFallingBlockName(name) {
  const bare = name.replace(/^minecraft:/, "");
  return bare === "sand" || bare === "red_sand" || bare === "gravel" || bare.endsWith("_concrete_powder") || bare === "anvil" || bare.endsWith("_anvil");
}

function isProtectedFixtureName(name) {
  const bare = name.replace(/^minecraft:/, "");
  return FIXTURES.has(bare) || bare.endsWith("_sign") || bare.endsWith("_hanging_sign") || bare.endsWith("_bed");
}

function classifyObservedBlock(block) {
  if (block === null) return "unobserved";
  const name = bareName(block);
  if (isProtectedFixtureName(name)) return "protectedFixture";
  if (UNBREAKABLE.has(name)) return "unbreakable";
  if (FLUIDS.has(name)) return "fluid";
  if (isFallingBlockName(name)) return "falling";
  if (name === "air" || block.boundingBox !== "block") return "passable";
  if (block.diggable === false) return "unbreakable";
  return "solid";
}

const classifyBlockState = classifyObservedBlock;

module.exports = { isFallingBlockName, isProtectedFixtureName, classifyObservedBlock, classifyBlockState };
