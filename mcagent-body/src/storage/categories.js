'use strict';

// Ported from Blockhead (MIT): src/skills/organize-storage.ts
// (category mapping and expansion decision sections)
// Repo: https://github.com/hollowc2/Blockhead
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey
// Changes: TypeScript types stripped; STORAGE_CATEGORIES imported from the
// local ledger module; logic unchanged.

const { STORAGE_CATEGORIES, normalizeCategory } = require('./ledger');

/** Wall-clock budget for one home/site trip. */
const TRAVEL_TIMEOUT_MS = 120000;
/** Wall-clock budget for one wood-collection pass. */
const COLLECT_TIMEOUT_MS = 240000;
/** Initial log-search radius; expands by 2x up to MAX_SEARCH_RADIUS. */
const LOG_SEARCH_RADIUS = 48;
/** Largest radius a log search reaches before giving up. */
const MAX_SEARCH_RADIUS = 256;
/** Candidate blocks considered per log-search radius. */
const CANDIDATES_PER_RADIUS = 24;
/** Planks one chest recipe consumes (spec 22 / bootstrap STORAGE). */
const CHEST_PLANK_COST = 8;
/** Planks one crafting-table recipe consumes (2x2). */
const TABLE_PLANK_COST = 4;
/** Slot utilization at which a single registered chest counts as full. */
const CHEST_FULL_RATIO = 0.9;
/** Overall slot utilization at which the system creates a general chest. */
const STORAGE_FULL_RATIO = 0.8;
/** Items of a category (with no chest yet) that justify creating one. */
const CATEGORY_CHEST_MIN_ITEMS = 12;
/** New chests one organize run creates (bounds a single task). */
const MAX_CHESTS_PER_RUN = 2;
/** Items one organize run moves before re-measuring (bounds the task). */
const MAX_MOVES_PER_RUN = 128;

const FOOD_ITEM_NAMES = new Set([
  'apple',
  'bread',
  'carrot',
  'potato',
  'baked_potato',
  'pumpkin_pie',
  'cake',
  'cookie',
  'melon',
  'pumpkin',
  'beef',
  'porkchop',
  'mutton',
  'chicken',
  'rabbit',
  'fish',
  'salmon',
  'cooked_beef',
  'cooked_porkchop',
  'cooked_mutton',
  'cooked_chicken',
  'cooked_rabbit',
  'cooked_fish',
  'cooked_salmon',
]);

function isValuableItemName(name) {
  return name === 'diamond'
    || name === 'emerald'
    || name.startsWith('diamond_')
    || name.startsWith('emerald_')
    || name.startsWith('netherite_')
    || name.startsWith('enchanted_');
}

function isEquipmentItemName(name) {
  return name === 'bow'
    || name === 'arrow'
    || name === 'shield'
    || name === 'fishing_rod'
    || /_(axe|pickaxe|shovel|hoe|sword|helmet|chestplate|leggings|boots)$/.test(name);
}

function isWoodItemName(name) {
  return name === 'stick' || /_(log|wood|planks|fence|door|boat|sapling)$/.test(name);
}

const STONE_ITEM_NAMES = new Set([
  'stone',
  'cobblestone',
  'granite',
  'diorite',
  'andesite',
  'basalt',
  'sandstone',
  'red_sandstone',
  'gravel',
  'brick',
  'bricks',
  'stone_bricks',
]);

function isOreItemName(name) {
  return name === 'coal'
    || name === 'charcoal'
    || name === 'redstone'
    || name === 'lapis_lazuli'
    || name === 'quartz'
    || name.startsWith('raw_')
    || /_(ore|ingot|nugget)$/.test(name);
}

const MOB_DROP_ITEM_NAMES = new Set([
  'leather',
  'feather',
  'bone',
  'bone_meal',
  'string',
  'gunpowder',
  'slime_ball',
  'egg',
  'rotten_flesh',
  'rabbit_foot',
  'rabbit_hide',
]);

/** Every owned item maps to exactly one storage category. */
function storageCategoryFor(itemName) {
  const name = String(itemName || '').replace(/^minecraft:/, '');
  if (isValuableItemName(name)) return 'valuables';
  if (FOOD_ITEM_NAMES.has(name)) return 'food';
  if (isEquipmentItemName(name)) return 'equipment';
  if (isWoodItemName(name)) return 'wood';
  if (STONE_ITEM_NAMES.has(name)) return 'stone';
  if (isOreItemName(name)) return 'ores';
  if (MOB_DROP_ITEM_NAMES.has(name)) return 'mob_drops';
  return 'misc';
}

/** Reuse measured capacity before expanding; unknown capacity is never proof of fullness. */
function decideStorageWork(measurement, registered) {
  const idle = { expand: false, createCategory: null, reason: null };
  if (registered.length === 0) {
    return { expand: true, createCategory: 'general', reason: 'no storage at home' };
  }
  const complete = measurement.chests.length + measurement.missingChests === registered.length;
  if (!complete) return idle;
  if (!measurement.reachable) {
    return measurement.missingChests === registered.length
      ? { expand: true, createCategory: 'general', reason: 'registered storage is gone' }
      : idle;
  }

  const categories = new Set(measurement.chests.map((chest) => chest.location.category));
  const spare = measurement.chests.find((chest) => chest.location.category === 'general' && chest.usedSlots === 0);
  const nearlyFull = measurement.slotsTotal > 0 && measurement.slotsUsed >= measurement.slotsTotal * STORAGE_FULL_RATIO;
  for (const category of STORAGE_CATEGORIES) {
    if (category === 'general' || categories.has(category)) continue;
    const held = Object.entries(measurement.items).reduce(
      (total, [name, count]) => total + (storageCategoryFor(name) === category ? count : 0), 0,
    );
    if (held < CATEGORY_CHEST_MIN_ITEMS) continue;
    if (spare !== undefined) {
      return { expand: false, reuseChestId: spare.location.id, createCategory: category, reason: `reuse an empty chest for ${category}` };
    }
    if (nearlyFull) {
      return { expand: true, createCategory: category, reason: `${held} ${category} items need a chest` };
    }
  }

  if (nearlyFull) {
    const fullest = [...measurement.chests].sort((a, b) => b.usedSlots / b.capacitySlots - a.usedSlots / a.capacitySlots)[0];
    const category = fullest !== undefined && fullest.usedSlots >= fullest.capacitySlots * CHEST_FULL_RATIO
      ? normalizeCategory(fullest.location.category) : 'general';
    return { expand: true, createCategory: category, reason: 'storage is nearly full' };
  }
  const canBalance = measurement.chests.some((source) => source.usedSlots >= source.capacitySlots * CHEST_FULL_RATIO
    && measurement.chests.some((target) => target.location.id !== source.location.id
      && target.usedSlots < target.capacitySlots * CHEST_FULL_RATIO
      && (target.location.category === source.location.category || target.location.category === 'general')));
  return canBalance ? { ...idle, reason: 'redistribute full chests into existing capacity' } : idle;
}

module.exports = {
  STORAGE_CATEGORIES,
  TRAVEL_TIMEOUT_MS,
  COLLECT_TIMEOUT_MS,
  LOG_SEARCH_RADIUS,
  MAX_SEARCH_RADIUS,
  CANDIDATES_PER_RADIUS,
  CHEST_PLANK_COST,
  TABLE_PLANK_COST,
  CHEST_FULL_RATIO,
  STORAGE_FULL_RATIO,
  CATEGORY_CHEST_MIN_ITEMS,
  MAX_CHESTS_PER_RUN,
  MAX_MOVES_PER_RUN,
  storageCategoryFor,
  normalizeCategory,
  decideStorageWork,
};
