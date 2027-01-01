'use strict';

// 可被直接放置替换的方块：空气与植物类，对应 Minecraft 的 Replaceable 语义。
// 不能只按 boundingBox === 'empty' 判断：旗帜、火把、按钮、铁轨等也是空碰撞箱，但服务端不允许直接替换。

const REPLACEABLE_BLOCKS = new Set([
  'short_grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush', 'seagrass', 'tall_seagrass',
  'fire', 'soul_fire', 'snow', 'vine', 'light', 'structure_void',
  'dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet',
  'red_tulip', 'orange_tulip', 'white_tulip', 'pink_tulip', 'oxeye_daisy',
  'cornflower', 'lily_of_the_valley', 'wither_rose', 'torchflower',
  'closed_eyeblossom', 'open_eyeblossom', 'golden_dandelion', 'wildflowers', 'pink_petals',
  'sunflower', 'lilac', 'rose_bush', 'peony', 'pitcher_plant',
  'oak_sapling', 'spruce_sapling', 'birch_sapling', 'jungle_sapling', 'acacia_sapling',
  'dark_oak_sapling', 'cherry_sapling', 'pale_oak_sapling', 'poplar_sapling',
  'mangrove_propagule', 'bamboo_sapling', 'bush', 'firefly_bush', 'red_shrub',
  'wheat', 'carrots', 'potatoes', 'beetroots', 'nether_wart', 'torchflower_crop',
  'brown_mushroom', 'red_mushroom', 'crimson_fungus', 'warped_fungus',
  'crimson_roots', 'warped_roots', 'nether_sprouts', 'small_dripleaf', 'spore_blossom',
  'hanging_roots', 'pale_hanging_moss', 'short_dry_grass', 'tall_dry_grass',
]);

function isReplaceableBlock(block) {
  if (!block) return false;
  const name = String(block.name || '').toLowerCase().replace(/^minecraft:/, '');
  if (name === 'air' || name === 'cave_air' || name === 'void_air') return true;
  return REPLACEABLE_BLOCKS.has(name);
}

module.exports = { REPLACEABLE_BLOCKS, isReplaceableBlock };
