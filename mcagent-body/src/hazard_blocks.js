'use strict';

// 危险方块集合：session 的移动危险守卫、flee 与 self_defense 的落点校验共用单一来源。
const HAZARD_BLOCKS = new Set([
  'lava', 'fire', 'soul_fire', 'cactus', 'magma_block', 'campfire', 'soul_campfire',
  'powder_snow', 'sweet_berry_bush', 'wither_rose',
]);

// 液体与非实心方块（不能作为落脚支撑）。
const WATER_BLOCK_NAMES = ['water', 'flowing_water', 'bubble_column'];
const LIQUID_BLOCKS = new Set([...WATER_BLOCK_NAMES, 'lava', 'flowing_lava']);

module.exports = { HAZARD_BLOCKS, WATER_BLOCK_NAMES, LIQUID_BLOCKS };
