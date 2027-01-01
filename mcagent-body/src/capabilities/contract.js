'use strict';

// 动作契约：封闭的世界谓词表与能力契约表。
// 谓词只读真实世界（方块/背包/位置），读不到按不成立处理；失败原因映射到现有 reasons.js 枚举。

const { harvestRequirement, toolKindFor } = require('../primitives/tool');
const { normalizeBlockName, FURNACE_BLOCKS } = require('../primitives/container');
const { TILLABLE_BLOCKS, HOE_PREFERENCE, PLANTABLE_BY_ITEM } = require('../primitives/farm');
const { isReplaceableBlock } = require('../primitives/replaceable');
const {
  BREEDABLE_ANIMALS,
  SHEAR_TOOL,
  defaultFoodFor,
  findEntityById,
  readEntityState,
} = require('../primitives/livestock');
const { ALWAYS_CONSUMABLES } = require('../primitives/food');
const { FUEL_PREFERENCE, FUEL_BURN_ITEMS } = require('../primitives/smelt');
const { containerItemCount } = require('./container');
const { assertWritable, assertBlockWritable, regionsContain } = require('./scope');

let Vec3 = null;
try {
  ({ Vec3 } = require('vec3'));
} catch (_) {
  Vec3 = null;
}

function vec(x, y, z) {
  return Vec3 ? new Vec3(x, y, z) : { x, y, z };
}

function finite(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function roundTo(value, digits = 2) {
  const p = 10 ** digits;
  return Math.round(value * p) / p;
}

function readPos(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
  if (!finite(params.x) || !finite(params.y) || !finite(params.z)) return null;
  return { x: Math.floor(params.x), y: Math.floor(params.y), z: Math.floor(params.z) };
}

function blockAt(bot, pos) {
  if (!bot || typeof bot.blockAt !== 'function') return null;
  try {
    return bot.blockAt(vec(pos.x, pos.y, pos.z)) || null;
  } catch (_) {
    return null;
  }
}

function nameOf(block) {
  if (!block || !block.name) return null;
  return normalizeBlockName(block.name);
}

function isAir(name) {
  return name === 'air' || name === 'cave_air' || name === 'void_air';
}

function isFluid(name) {
  return name === 'water' || name === 'flowing_water' || name === 'lava' || name === 'flowing_lava';
}

function isReplaceable(block) {
  return isReplaceableBlock(block);
}

function isSolid(block) {
  if (!block) return false;
  const name = nameOf(block);
  if (name === null || isAir(name)) return false;
  if (block.boundingBox === 'empty') return false;
  return true;
}

function selfPosition(bot) {
  const p = bot && bot.entity && bot.entity.position;
  if (!p || !finite(p.x) || !finite(p.y) || !finite(p.z)) return null;
  return p;
}

const EYE_HEIGHT = 1.62;

function distanceToBlock(bot, pos) {
  const p = selfPosition(bot);
  if (!p) return null;
  const dx = p.x - (pos.x + 0.5);
  const dy = p.y - (pos.y + 0.5);
  const dz = p.z - (pos.z + 0.5);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function eyeDistanceToBlock(bot, pos) {
  const p = selfPosition(bot);
  if (!p) return null;
  const e = { x: p.x, y: p.y + EYE_HEIGHT, z: p.z };
  const dx = e.x - (pos.x + 0.5);
  const dy = e.y - (pos.y + 0.5);
  const dz = e.z - (pos.z + 0.5);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

const FACES = Object.freeze({
  down: { support: [0, -1, 0], face: [0, 1, 0] },
  up: { support: [0, 1, 0], face: [0, -1, 0] },
  north: { support: [0, 0, -1], face: [0, 0, 1] },
  south: { support: [0, 0, 1], face: [0, 0, -1] },
  west: { support: [-1, 0, 0], face: [1, 0, 0] },
  east: { support: [1, 0, 0], face: [-1, 0, 0] },
});

const GRAVITY_BLOCKS = new Set(['gravel', 'sand', 'red_sand', 'anvil', 'chipped_anvil', 'damaged_anvil']);

function readFaces(params) {
  if (params.against === undefined) return ['down'];
  const raw = Array.isArray(params.against) ? params.against : [params.against];
  const faces = raw.map((f) => String(f).toLowerCase());
  if (faces.length === 0 || faces.some((f) => !FACES[f])) return null;
  return faces;
}

function botOf(ctx) {
  return ctx && ctx.session && ctx.session.bot ? ctx.session.bot : null;
}

function inventoryItemsOf(session) {
  try {
    const inv = session && typeof session.inventory === 'function' ? session.inventory() : null;
    if (!inv || !Array.isArray(inv.items)) return null;
    return inv.items;
  } catch (_) {
    return null;
  }
}

function countItemIn(items, itemName) {
  let total = 0;
  for (const it of items) {
    if (!it || !it.name) continue;
    if (normalizeBlockName(it.name) !== itemName) continue;
    total += Number(it.count) || 0;
  }
  return total;
}

function itemNameOf(raw) {
  if (typeof raw !== 'string') return '';
  const name = normalizeBlockName(raw.trim());
  return /^[a-z0-9_]+$/.test(name) ? name : '';
}

function readEntityId(params) {
  const rawId = params ? params.entity_id : undefined;
  const valid = (typeof rawId === 'number' && Number.isFinite(rawId))
    || (typeof rawId === 'string' && rawId.trim() !== '');
  return valid ? rawId : null;
}

function readStationPos(params) {
  const st = params && params.station;
  if (!st || typeof st !== 'object' || Array.isArray(st)) return null;
  if (!finite(st.x) || !finite(st.y) || !finite(st.z)) return null;
  return { x: Math.floor(st.x), y: Math.floor(st.y), z: Math.floor(st.z) };
}

function selfDistanceTo(bot, pos) {
  const p = selfPosition(bot);
  if (!p) return null;
  const dx = p.x - pos.x;
  const dy = p.y - pos.y;
  const dz = p.z - pos.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

// 封闭谓词表：每条有 id、默认失败原因与检查函数。
// 检查函数返回 true / false / { ok, reason, detail }；返回 false 时用默认 reason。
const PREDICATES = Object.freeze({
  in_scope: {
    reason: 'out_of_scope',
    check(ctx) {
      const pos = readPos(ctx.params);
      if (!pos) return true;
      try {
        assertWritable(ctx.scope, pos, ctx.action || '动作');
        return true;
      } catch (err) {
        return { ok: false, reason: err && err.code ? err.code : 'out_of_scope', detail: err && err.detail };
      }
    },
  },

  block_writable: {
    reason: 'protected_block',
    check(ctx) {
      const pos = readPos(ctx.params);
      if (!pos) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const block = blockAt(bot, pos);
      const name = nameOf(block);
      if (name === null || isAir(name) || isFluid(name)) return true;
      try {
        assertBlockWritable(ctx.scope, pos, String(block.name || ''), ctx.action || '动作');
        return true;
      } catch (err) {
        return { ok: false, reason: err && err.code ? err.code : 'protected_block', detail: err && err.detail };
      }
    },
  },

  block_loaded: {
    reason: 'block_missing',
    check(ctx) {
      const pos = readPos(ctx.params);
      if (!pos) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const block = blockAt(bot, pos);
      if (!block) return { ok: false, reason: 'block_missing', detail: { target: pos } };
      return true;
    },
  },

  block_not_air: {
    reason: 'block_missing',
    check(ctx) {
      const pos = readPos(ctx.params);
      if (!pos) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const block = blockAt(bot, pos);
      if (!block) return { ok: false, reason: 'block_missing', detail: { target: pos } };
      const name = nameOf(block);
      if (name === null || isAir(name)) return { ok: false, reason: 'block_missing', detail: { target: pos } };
      return true;
    },
  },

  target_replaceable: {
    reason: 'target_occupied',
    check(ctx) {
      const pos = readPos(ctx.params);
      if (!pos) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const block = blockAt(bot, pos);
      if (!block) return { ok: false, reason: 'block_missing', detail: { target: pos } };
      const name = nameOf(block);
      const allowFluid = ctx.params && ctx.params.allow_fluid === true;
      const fluidOk = allowFluid && (name === 'water' || name === 'flowing_water');
      if (!isReplaceable(block) && !fluidOk) {
        return { ok: false, reason: 'target_occupied', detail: { target: pos, block: block.name } };
      }
      return true;
    },
  },

  within_reach: {
    reason: 'out_of_range',
    check(ctx) {
      const pos = readPos(ctx.params);
      if (!pos) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const foot = distanceToBlock(bot, pos);
      const eye = eyeDistanceToBlock(bot, pos);
      if (foot === null || eye === null) return { ok: false, reason: 'not_connected' };
      if (ctx.capability === 'plant') {
        // 播种与 plantCrop 一致：只按眼距到放置目标判定触及。
        const plantLimit = ctx.placeReach === undefined ? 5.3 : ctx.placeReach;
        if (eye > plantLimit) {
          return {
            ok: false,
            reason: 'out_of_range',
            detail: { target: pos, distance: roundTo(eye), reach: plantLimit },
          };
        }
        return true;
      }
      const limit = ctx.reach === undefined ? 4.5 : ctx.reach;
      if (foot > limit && eye > limit) {
        return {
          ok: false,
          reason: 'out_of_range',
          detail: { target: pos, distance: roundTo(Math.min(foot, eye)), reach: limit },
        };
      }
      return true;
    },
  },

  has_harvest_tool: {
    reason: 'no_tool',
    check(ctx) {
      const pos = readPos(ctx.params);
      if (!pos) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const block = blockAt(bot, pos);
      if (!block) return true;
      const requirement = harvestRequirement(bot, block);
      if (requirement && !requirement.canHarvest) {
        return {
          ok: false,
          reason: 'no_tool',
          detail: { block: String(block.name || ''), required: requirement.required },
        };
      }
      return true;
    },
  },

  tool_available: {
    reason: 'no_tool',
    check(ctx) {
      const pos = readPos(ctx.params);
      if (!pos) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const block = blockAt(bot, pos);
      if (!block) return true;
      const requirement = harvestRequirement(bot, block);
      if (!requirement || requirement.canHarvest) return true;
      const kind = requirement.required || toolKindFor(block.name) || 'pickaxe';
      let inv = null;
      try {
        inv = ctx.session && typeof ctx.session.inventory === 'function' ? ctx.session.inventory() : null;
      } catch (_) {
        inv = null;
      }
      const items = inv && Array.isArray(inv.items) ? inv.items : [];
      const has = items.some((it) => {
        if (!it) return false;
        if (it.type !== undefined && it.type !== null && block.harvestTools && block.harvestTools[it.type]) {
          return true;
        }
        const name = normalizeBlockName(it.name);
        if (!name) return false;
        return name === kind || name.endsWith(`_${kind}`);
      });
      if (!has) {
        return {
          ok: false,
          reason: 'no_tool',
          detail: { block: String(block.name || ''), required: kind },
        };
      }
      return true;
    },
  },

  has_support: {
    reason: 'invalid_support',
    check(ctx) {
      const pos = readPos(ctx.params);
      if (!pos) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const faces = readFaces(ctx.params || {});
      if (!faces) return true;
      const candidates = [];
      let firstInvalid = null;
      for (const face of faces) {
        const dir = FACES[face];
        const supportPos = {
          x: pos.x + dir.support[0],
          y: pos.y + dir.support[1],
          z: pos.z + dir.support[2],
        };
        const support = blockAt(bot, supportPos);
        if (!isSolid(support)) {
          if (!firstInvalid) firstInvalid = { face, supportPos };
          continue;
        }
        const dist = eyeDistanceToBlock(bot, supportPos);
        if (dist === null) return { ok: false, reason: 'not_connected' };
        candidates.push({ face, supportPos, dist });
      }
      if (candidates.length === 0) {
        return {
          ok: false,
          reason: 'invalid_support',
          detail: { support: firstInvalid ? firstInvalid.supportPos : null, tried: faces },
        };
      }
      candidates.sort((a, b) => a.dist - b.dist);
      const limit = ctx.placeReach === undefined ? 5.3 : ctx.placeReach;
      const chosen = candidates.find((c) => c.dist <= limit) || candidates[0];
      if (chosen.dist > limit) {
        return {
          ok: false,
          reason: 'out_of_range',
          detail: {
            target: pos,
            support: chosen.supportPos,
            face: chosen.face,
            distance: roundTo(chosen.dist),
            reach: limit,
          },
        };
      }
      return true;
    },
  },

  held_matches_item: {
    reason: 'wrong_item',
    check(ctx) {
      const raw = ctx.params ? ctx.params.item : undefined;
      if (raw === undefined || raw === null) return true;
      const item = String(raw).trim();
      if (!item) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const held = bot.heldItem && bot.heldItem.name ? String(bot.heldItem.name) : '';
      if (normalizeBlockName(held) !== normalizeBlockName(item)) {
        return { ok: false, reason: 'wrong_item', detail: { item, held } };
      }
      return true;
    },
  },

  // 写后：目标方块已变为预期。dig 核对方块已与写前不同；place 核对目标格变为所放物品。
  target_block_matches: {
    reason: 'verification_failed',
    check(ctx) {
      const pos = readPos(ctx.params);
      if (!pos) return { ok: false, reason: 'verification_failed' };
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'verification_failed' };
      const block = blockAt(bot, pos);
      const name = nameOf(block);
      if (ctx.capability === 'place') {
        const raw = ctx.params && ctx.params.item;
        const info = PLANTABLE_BY_ITEM.get(itemNameOf(raw));
        const expected = info ? info.block : normalizeBlockName(raw);
        if (!expected) return { ok: false, reason: 'verification_failed' };
        if (name === expected) return true;
        if (expected === 'sponge' && name === 'wet_sponge') return true;
        if (GRAVITY_BLOCKS.has(expected) && (name === null || isAir(name) || name === 'water' || name === 'flowing_water')) {
          for (let dy = 1; dy <= 32; dy += 1) {
            const below = blockAt(bot, { x: pos.x, y: pos.y - dy, z: pos.z });
            const belowName = nameOf(below);
            if (belowName === null) break;
            if (isAir(belowName) || belowName === 'water' || belowName === 'flowing_water') continue;
            return belowName === expected;
          }
        }
        return { ok: false, reason: 'verification_failed' };
      }
      if (ctx.capability === 'till') {
        return name === 'farmland' ? true : { ok: false, reason: 'verification_failed' };
      }
      if (ctx.capability === 'plant') {
        const info = PLANTABLE_BY_ITEM.get(itemNameOf(ctx.params && ctx.params.item));
        const expected = info ? info.block : null;
        if (!expected) return { ok: false, reason: 'verification_failed' };
        return name === expected ? true : { ok: false, reason: 'verification_failed' };
      }
      if (ctx.before === null || ctx.before === undefined) return { ok: false, reason: 'verification_failed' };
      if (name === null) return { ok: false, reason: 'verification_failed' };
      return name !== ctx.before;
    },
  },

  // 写后：拾取物品已进背包（沿用 collect 原语按真实背包回读得出的 confirmed）。
  collect_confirmed: {
    reason: 'verification_failed',
    check(ctx) {
      const res = ctx.result;
      if (!res || typeof res !== 'object') return { ok: false, reason: 'verification_failed' };
      if (res.confirmed === true) return true;
      return { ok: false, reason: 'verification_failed' };
    },
  },

  block_tillable: {
    reason: 'unsupported_target',
    check(ctx) {
      const pos = readPos(ctx.params);
      if (!pos) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const block = blockAt(bot, pos);
      if (!block) return { ok: false, reason: 'block_missing', detail: { target: pos } };
      const name = nameOf(block);
      if (!TILLABLE_BLOCKS.has(name)) {
        return { ok: false, reason: 'unsupported_target', detail: { target: pos, block: block.name } };
      }
      return true;
    },
  },

  hoe_available: {
    reason: 'no_tool',
    check(ctx) {
      const items = inventoryItemsOf(ctx.session);
      if (items === null) return { ok: false, reason: 'not_connected' };
      const has = items.some((it) => it && it.name && HOE_PREFERENCE.includes(normalizeBlockName(it.name)));
      if (!has) return { ok: false, reason: 'no_tool', detail: { item: 'hoe' } };
      return true;
    },
  },

  seed_plantable: {
    reason: 'invalid_params',
    check(ctx) {
      const raw = ctx.params ? ctx.params.item : undefined;
      if (typeof raw !== 'string' || !raw.trim()) return true;
      const item = itemNameOf(raw);
      if (!item || !PLANTABLE_BY_ITEM.has(item)) {
        return { ok: false, reason: 'invalid_params', detail: { item: raw } };
      }
      return true;
    },
  },

  soil_for_crop: {
    reason: 'invalid_support',
    check(ctx) {
      const pos = readPos(ctx.params);
      if (!pos) return true;
      const raw = ctx.params ? ctx.params.item : undefined;
      if (typeof raw !== 'string') return true;
      const info = PLANTABLE_BY_ITEM.get(itemNameOf(raw));
      if (!info) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const below = blockAt(bot, { x: pos.x, y: pos.y - 1, z: pos.z });
      if (!below) return { ok: false, reason: 'block_missing', detail: { target: pos } };
      const soil = nameOf(below);
      if (soil !== info.soil) {
        return {
          ok: false,
          reason: 'invalid_support',
          detail: { target: pos, support: { x: pos.x, y: pos.y - 1, z: pos.z }, block: soil, required: info.soil },
        };
      }
      return true;
    },
  },

  // 背包里有指定物品且数量足够；参数非法时交给 impl 报 invalid_params。
  item_available: {
    reason: 'item_not_found',
    check(ctx) {
      const p = ctx.params || {};
      const item = itemNameOf(p.item);
      if (!item) return true;
      const cap = ctx.capability;
      let count = 1;
      if (cap === 'toss' || cap === 'give_item' || cap === 'container_put') {
        const rawCount = p.count === undefined ? 1 : p.count;
        const max = cap === 'give_item' ? 64 : 2304;
        if (!Number.isInteger(rawCount) || rawCount < 1 || rawCount > max) return true;
        count = rawCount;
      }
      const items = inventoryItemsOf(ctx.session);
      if (items === null) return { ok: false, reason: 'not_connected' };
      const have = countItemIn(items, item);
      if (have < count) {
        const reason = (cap === 'plant' || cap === 'feed_animal') ? 'missing_materials' : 'item_not_found';
        return { ok: false, reason, detail: { item, need: count, have } };
      }
      return true;
    },
  },

  discard_allowed: {
    reason: 'discard_not_allowed',
    check(ctx) {
      if (!ctx.scope || ctx.scope.allowDiscard !== true) {
        return { ok: false, reason: 'discard_not_allowed', detail: { item: ctx.params ? ctx.params.item : null } };
      }
      return true;
    },
  },

  station_in_scope: {
    reason: 'out_of_scope',
    check(ctx) {
      const pos = readStationPos(ctx.params);
      if (!pos) return true;
      try {
        assertWritable(ctx.scope, pos, '使用工作台');
        return true;
      } catch (err) {
        return { ok: false, reason: err && err.code ? err.code : 'out_of_scope', detail: err && err.detail };
      }
    },
  },

  station_is_table: {
    reason: 'station_not_found',
    check(ctx) {
      const pos = readStationPos(ctx.params);
      if (!pos) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const block = blockAt(bot, pos);
      if (!block || nameOf(block) !== 'crafting_table') {
        return { ok: false, reason: 'station_not_found', detail: { station: pos } };
      }
      return true;
    },
  },

  furnace_block: {
    reason: 'invalid_support',
    check(ctx) {
      const pos = readPos(ctx.params);
      if (!pos) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const block = blockAt(bot, pos);
      if (!block) return { ok: false, reason: 'block_missing', detail: { target: pos } };
      if (!FURNACE_BLOCKS.has(nameOf(block))) {
        return { ok: false, reason: 'invalid_support', detail: { target: pos, block: block.name } };
      }
      return true;
    },
  },

  fuel_available: {
    reason: 'missing_fuel',
    check(ctx) {
      const p = ctx.params || {};
      if (p.fuel !== undefined && (typeof p.fuel !== 'string' || !p.fuel.trim())) return true;
      const item = itemNameOf(p.item);
      if (!item) return true;
      const rawCount = p.count === undefined ? 1 : p.count;
      if (!Number.isInteger(rawCount) || rawCount < 1 || rawCount > 64) return true;
      const items = inventoryItemsOf(ctx.session);
      if (items === null) return { ok: false, reason: 'not_connected' };
      const have = countItemIn(items, item);
      if (have <= 0) return true;
      const n = Math.min(rawCount, have);
      const fuelName = p.fuel
        ? normalizeBlockName(p.fuel.trim())
        : (FUEL_PREFERENCE.find((name) => countItemIn(items, name) > 0) || null);
      if (!fuelName) return { ok: false, reason: 'missing_fuel', detail: { item } };
      const perFuel = FUEL_BURN_ITEMS[fuelName] || 1;
      const need = Math.max(1, Math.ceil(n / perFuel));
      const fuelHave = countItemIn(items, fuelName);
      if (fuelHave < need) {
        return { ok: false, reason: 'missing_fuel', detail: { fuel: fuelName, need, have: fuelHave } };
      }
      return true;
    },
  },

  window_open: {
    reason: 'no_open_window',
    check(ctx) {
      const raw = ctx.params ? ctx.params.window_id : undefined;
      if (raw === undefined || raw === null || !String(raw).trim()) return true;
      const bot = botOf(ctx);
      if (!bot || !bot.currentWindow) return { ok: false, reason: 'no_open_window' };
      return true;
    },
  },

  container_has_item: {
    reason: 'item_not_found',
    check(ctx) {
      const p = ctx.params || {};
      const item = itemNameOf(p.item);
      if (!item) return true;
      const rawCount = p.count === undefined ? 1 : p.count;
      if (!Number.isInteger(rawCount) || rawCount < 1 || rawCount > 2304) return true;
      const bot = botOf(ctx);
      if (!bot || !bot.currentWindow) return true;
      if (containerItemCount(bot.currentWindow, item) <= 0) {
        return { ok: false, reason: 'item_not_found', detail: { item } };
      }
      return true;
    },
  },

  entity_in_reach: {
    reason: 'target_not_found',
    check(ctx) {
      const rawId = readEntityId(ctx.params);
      if (rawId === null) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const entity = findEntityById(bot, rawId);
      if (!entity) return { ok: false, reason: 'target_not_found', detail: { entity_id: rawId } };
      const pos = entity.position;
      if (!pos || !finite(pos.x) || !finite(pos.y) || !finite(pos.z)) {
        return { ok: false, reason: 'target_not_found', detail: { entity_id: rawId } };
      }
      const action = ctx.capability === 'shear' ? '剪毛' : '投喂';
      try {
        assertWritable(ctx.scope, {
          x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z),
        }, action);
      } catch (err) {
        return { ok: false, reason: err && err.code ? err.code : 'out_of_scope', detail: err && err.detail };
      }
      const dist = selfDistanceTo(bot, pos);
      if (dist === null) return { ok: false, reason: 'not_connected' };
      const limit = ctx.reach === undefined ? 4.5 : ctx.reach;
      if (dist > limit) {
        return {
          ok: false,
          reason: 'out_of_range',
          detail: { entity_id: rawId, distance: roundTo(dist), reach: limit },
        };
      }
      return true;
    },
  },

  breedable_target: {
    reason: 'unsupported_target',
    check(ctx) {
      const rawId = readEntityId(ctx.params);
      if (rawId === null) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const entity = findEntityById(bot, rawId);
      if (!entity) return true;
      const info = readEntityState(entity, bot);
      if (!info) return true;
      if (!BREEDABLE_ANIMALS.has(info.species)) {
        return { ok: false, reason: 'unsupported_target', detail: { entity_id: rawId, species: info.species } };
      }
      if (info.baby) {
        return { ok: false, reason: 'unsupported_target', detail: { entity_id: rawId, species: info.species } };
      }
      return true;
    },
  },

  feed_food: {
    reason: 'missing_materials',
    check(ctx) {
      const p = ctx.params || {};
      const rawId = readEntityId(p);
      if (rawId === null) return true;
      let item = null;
      if (p.item !== undefined && p.item !== null) {
        const normalized = typeof p.item === 'string' ? normalizeBlockName(p.item.trim()) : '';
        if (!/^[a-z0-9_]+$/.test(normalized)) return true;
        item = normalized;
      }
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const entity = findEntityById(bot, rawId);
      if (!entity) return true;
      const info = readEntityState(entity, bot);
      if (!info || !BREEDABLE_ANIMALS.has(info.species) || info.baby) return true;
      const food = item || defaultFoodFor(info.species);
      if (!food) {
        return { ok: false, reason: 'unsupported_target', detail: { entity_id: rawId, species: info.species } };
      }
      const items = inventoryItemsOf(ctx.session);
      if (items === null) return { ok: false, reason: 'not_connected' };
      if (countItemIn(items, food) < 1) {
        return { ok: false, reason: 'missing_materials', detail: { item: food, need: 1, have: 0 } };
      }
      return true;
    },
  },

  shearable_target: {
    reason: 'unsupported_target',
    check(ctx) {
      const rawId = readEntityId(ctx.params);
      if (rawId === null) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const entity = findEntityById(bot, rawId);
      if (!entity) return true;
      const info = readEntityState(entity, bot);
      if (!info) return true;
      if (info.species !== 'sheep') {
        return { ok: false, reason: 'unsupported_target', detail: { entity_id: rawId, species: info.species } };
      }
      if (info.baby) {
        return { ok: false, reason: 'unsupported_target', detail: { entity_id: rawId, species: info.species } };
      }
      if (info.sheared) {
        return { ok: false, reason: 'unsupported_target', detail: { entity_id: rawId, already_sheared: true } };
      }
      return true;
    },
  },

  shears_available: {
    reason: 'no_tool',
    check(ctx) {
      const items = inventoryItemsOf(ctx.session);
      if (items === null) return { ok: false, reason: 'not_connected' };
      if (countItemIn(items, SHEAR_TOOL) < 1) {
        return { ok: false, reason: 'no_tool', detail: { item: SHEAR_TOOL, need: 1, have: 0 } };
      }
      return true;
    },
  },

  player_in_reach: {
    reason: 'player_not_found',
    check(ctx) {
      const p = ctx.params || {};
      const player = typeof p.player === 'string' ? p.player.trim() : '';
      if (!player || !/^[A-Za-z0-9_]{1,32}$/.test(player)) return true;
      if (!itemNameOf(p.item)) return true;
      const rawCount = p.count === undefined ? 1 : p.count;
      if (!Number.isInteger(rawCount) || rawCount < 1 || rawCount > 64) return true;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const entry = bot.players && bot.players[player];
      const entity = entry && entry.entity;
      const pos = entity && entity.position;
      if (!entity || !pos || !finite(pos.x) || !finite(pos.y) || !finite(pos.z)) {
        return { ok: false, reason: 'player_not_found', detail: { player } };
      }
      const dist = selfDistanceTo(bot, pos);
      if (dist === null) return { ok: false, reason: 'not_connected' };
      if (dist > 3) {
        return {
          ok: false,
          reason: 'out_of_range',
          detail: {
            player,
            distance: roundTo(dist),
            reach: 3,
            position: { x: roundTo(pos.x), y: roundTo(pos.y), z: roundTo(pos.z) },
          },
        };
      }
      return true;
    },
  },

  player_region: {
    reason: 'out_of_scope',
    check(ctx) {
      const p = ctx.params || {};
      if (p.region === undefined) return true;
      const player = typeof p.player === 'string' ? p.player.trim() : '';
      if (!player || !/^[A-Za-z0-9_]{1,32}$/.test(player)) return true;
      if (!itemNameOf(p.item)) return true;
      const rawCount = p.count === undefined ? 1 : p.count;
      if (!Number.isInteger(rawCount) || rawCount < 1 || rawCount > 64) return true;
      const regionId = typeof p.region === 'string' ? p.region.trim() : '';
      if (!regionId) return true;
      const regions = ctx.scope && Array.isArray(ctx.scope.regions) ? ctx.scope.regions : [];
      const region = regions.find((r) => r.id === regionId);
      if (!region) return { ok: false, reason: 'region_not_authorized', detail: { region: regionId } };
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const entry = bot.players && bot.players[player];
      const entity = entry && entry.entity;
      const pos = entity && entity.position;
      if (!entity || !pos || !finite(pos.x) || !finite(pos.y) || !finite(pos.z)) {
        return { ok: false, reason: 'player_not_found', detail: { player } };
      }
      if (!regionsContain([region], {
        x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z),
      })) {
        return {
          ok: false,
          reason: 'out_of_scope',
          detail: {
            player,
            region: region.id,
            position: { x: roundTo(pos.x), y: roundTo(pos.y), z: roundTo(pos.z) },
          },
        };
      }
      return true;
    },
  },

  destination_valid: {
    reason: 'invalid_params',
    check(ctx) {
      const raw = ctx.params ? ctx.params.destination : undefined;
      const dest = raw === undefined ? 'hand' : String(raw).trim().toLowerCase();
      const allowed = ['hand', 'head', 'torso', 'legs', 'feet', 'off-hand', 'offhand'];
      if (!allowed.includes(dest)) {
        return { ok: false, reason: 'invalid_params', detail: { destination: raw } };
      }
      return true;
    },
  },

  food_available: {
    reason: 'no_food',
    check(ctx) {
      const p = ctx.params || {};
      const raw = p.item;
      if (raw !== undefined && raw !== null && (typeof raw !== 'string' || !raw.trim())) return true;
      const items = inventoryItemsOf(ctx.session);
      if (items === null) return { ok: false, reason: 'not_connected' };
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'not_connected' };
      const foodsByName = bot.registry && bot.registry.foodsByName ? bot.registry.foodsByName : null;
      const isFood = (it) => it && it.name
        && (ALWAYS_CONSUMABLES.has(normalizeBlockName(it.name)) || (foodsByName ? Boolean(foodsByName[it.name]) : false));
      let chosen = null;
      if (raw !== undefined && raw !== null) {
        const name = raw.trim();
        chosen = items.find((it) => it && it.name === name) || null;
        if (!chosen) return { ok: false, reason: 'item_not_found', detail: { item: name } };
        if (foodsByName && !isFood(chosen)) {
          return { ok: false, reason: 'not_food', detail: { item: name } };
        }
      } else {
        chosen = foodsByName ? items.find(isFood) : (items.find((it) => it && it.name) || null);
        if (!chosen) return { ok: false, reason: 'no_food', detail: { item: null } };
      }
      const gameMode = bot.game && bot.game.gameMode;
      const always = ALWAYS_CONSUMABLES.has(normalizeBlockName(chosen.name));
      if (gameMode !== 'creative' && !always && typeof bot.food === 'number' && bot.food >= 20) {
        return { ok: false, reason: 'food_full', detail: { food: bot.food } };
      }
      return true;
    },
  },

  equipped_matches: {
    reason: 'verification_failed',
    check(ctx) {
      const p = ctx.params || {};
      const item = itemNameOf(p.item);
      if (!item) return { ok: false, reason: 'verification_failed' };
      const rawDest = p.destination === undefined ? 'hand' : String(p.destination).trim().toLowerCase();
      const dest = rawDest === 'offhand' ? 'off-hand' : rawDest;
      const bot = botOf(ctx);
      if (!bot) return { ok: false, reason: 'verification_failed' };
      if (dest === 'hand') {
        const held = bot.heldItem && bot.heldItem.name ? normalizeBlockName(bot.heldItem.name) : '';
        if (held === item) return true;
        const res = ctx.result;
        if (res && res.equipped && itemNameOf(res.equipped.name) === item) return true;
        return { ok: false, reason: 'verification_failed', detail: { item, held } };
      }
      const slotIndex = typeof bot.getEquipmentDestSlot === 'function' ? bot.getEquipmentDestSlot(dest) : null;
      if (Number.isInteger(slotIndex) && bot.inventory && Array.isArray(bot.inventory.slots)) {
        const landed = bot.inventory.slots[slotIndex];
        if (landed && itemNameOf(landed.name) === item) return true;
        return { ok: false, reason: 'verification_failed', detail: { item, destination: dest } };
      }
      const res = ctx.result;
      if (res && res.equipped && itemNameOf(res.equipped.name) === item) return true;
      return { ok: false, reason: 'verification_failed', detail: { item, destination: dest } };
    },
  },

  // 写后：背包里该物品数量相对调用前减少（丢弃/交付）。
  inventory_delta: {
    reason: 'verification_failed',
    check(ctx) {
      const p = ctx.params || {};
      const item = itemNameOf(p.item);
      if (!item) return { ok: false, reason: 'verification_failed' };
      const rawCount = p.count === undefined ? 1 : p.count;
      if (!Number.isInteger(rawCount) || rawCount < 1) return true;
      const before = ctx.inventoryBefore;
      if (!before || typeof before.get !== 'function') return { ok: false, reason: 'verification_failed' };
      const items = inventoryItemsOf(ctx.session);
      if (items === null) return { ok: false, reason: 'verification_failed' };
      const expected = (before.get(item) || 0) - rawCount;
      const actual = countItemIn(items, item);
      if (actual === expected) return true;
      return { ok: false, reason: 'verification_failed', detail: { item, expected, actual } };
    },
  },

  result_verified: {
    reason: 'verification_failed',
    check(ctx) {
      const res = ctx.result;
      if (!res || typeof res !== 'object') return { ok: false, reason: 'verification_failed' };
      if (res.verified === true) return true;
      if (Number(res.smelted) >= 1) return true;
      return { ok: false, reason: 'verification_failed' };
    },
  },

  craft_produced: {
    reason: 'verification_failed',
    check(ctx) {
      const res = ctx.result;
      if (!res || typeof res !== 'object') return { ok: false, reason: 'verification_failed' };
      if (Number(res.crafted) >= 1 && Number(res.produced) >= 1) return true;
      return { ok: false, reason: 'verification_failed' };
    },
  },

  container_transfer: {
    reason: 'verification_failed',
    check(ctx) {
      const res = ctx.result;
      if (!res || typeof res !== 'object') return { ok: false, reason: 'verification_failed' };
      if (ctx.capability === 'container_take') {
        return Number(res.taken) >= 1 ? true : { ok: false, reason: 'verification_failed' };
      }
      return Number(res.put) >= 1 ? true : { ok: false, reason: 'verification_failed' };
    },
  },
});

// 能力契约表：只声明已迁移的能力，其他能力不在此表内时保持原行为。
const CONTRACTS = Object.freeze({
  dig: {
    pre: ['in_scope', 'block_loaded', 'block_not_air', 'block_writable', 'within_reach', 'has_harvest_tool'],
    post: ['target_block_matches'],
  },
  place: {
    pre: ['in_scope', 'block_loaded', 'target_replaceable', 'block_writable', 'has_support', 'held_matches_item'],
    post: ['target_block_matches'],
  },
  select_tool: {
    pre: ['block_loaded', 'block_not_air', 'in_scope', 'tool_available'],
    post: [],
  },
  collect: {
    pre: ['in_scope'],
    post: ['collect_confirmed'],
  },
  till: {
    pre: ['in_scope', 'block_loaded', 'block_not_air', 'block_writable', 'within_reach', 'block_tillable', 'hoe_available'],
    post: ['target_block_matches'],
  },
  plant: {
    pre: ['in_scope', 'block_loaded', 'target_replaceable', 'block_writable', 'within_reach', 'seed_plantable', 'soil_for_crop', 'item_available'],
    post: ['target_block_matches'],
  },
  interact: {
    pre: ['in_scope', 'block_loaded', 'block_not_air', 'block_writable', 'within_reach'],
    post: [],
  },
  toss: {
    pre: ['discard_allowed', 'item_available'],
    post: ['inventory_delta'],
  },
  give_item: {
    pre: ['player_in_reach', 'player_region', 'item_available'],
    post: ['inventory_delta'],
  },
  equip: {
    pre: ['item_available', 'destination_valid'],
    post: ['equipped_matches'],
  },
  eat: {
    pre: ['food_available'],
    post: [],
  },
  sort: {
    pre: [],
    post: [],
  },
  craft: {
    pre: ['station_in_scope', 'station_is_table'],
    post: ['craft_produced'],
  },
  smelt: {
    pre: ['in_scope', 'block_loaded', 'block_not_air', 'block_writable', 'within_reach', 'furnace_block', 'item_available', 'fuel_available'],
    post: ['result_verified'],
  },
  container_take: {
    pre: ['window_open', 'container_has_item'],
    post: ['container_transfer'],
  },
  container_put: {
    pre: ['window_open', 'item_available'],
    post: ['container_transfer'],
  },
  feed_animal: {
    pre: ['entity_in_reach', 'breedable_target', 'feed_food'],
    post: [],
  },
  shear: {
    pre: ['entity_in_reach', 'shearable_target', 'shears_available'],
    post: [],
  },
});

// 会改变方块/背包/世界的写能力清单；新写能力未声明契约且未显式豁免时 checkContracts 报 missing。
const WRITE_CAPABILITIES = Object.freeze([
  'dig', 'place', 'till', 'plant', 'interact', 'toss', 'craft', 'smelt',
  'container_take', 'container_put', 'feed_animal', 'shear', 'give_item', 'equip', 'eat', 'sort',
]);

// 尚未迁移契约的旧写能力显式豁免清单，按能力分批迁移后逐项移出（现已全部迁移）。
const LEGACY_PENDING = Object.freeze([]);

function evaluateContract(capability, phase, ctx) {
  const contract = CONTRACTS[capability];
  if (!contract) return { ok: true, skipped: true };
  const ids = Array.isArray(contract[phase]) ? contract[phase] : [];
  for (const id of ids) {
    const predicate = PREDICATES[id];
    if (!predicate) {
      return { ok: false, id, reason: 'verification_failed', detail: { predicate: id } };
    }
    let res;
    try {
      res = predicate.check({ ...ctx, capability });
    } catch (_) {
      res = false;
    }
    if (res === true) continue;
    if (res && typeof res === 'object' && res.ok === true) continue;
    const reason = res && typeof res === 'object' && typeof res.reason === 'string' && res.reason
      ? res.reason
      : predicate.reason;
    const detail = res && typeof res === 'object' ? res.detail : undefined;
    return { ok: false, id, reason, detail };
  }
  return { ok: true };
}

function checkContracts(options = {}) {
  const writeCaps = Array.isArray(options.writeCapabilities) ? options.writeCapabilities : WRITE_CAPABILITIES;
  const contracts = options.contracts && typeof options.contracts === 'object' ? options.contracts : CONTRACTS;
  const legacy = new Set(Array.isArray(options.legacyPending) ? options.legacyPending : LEGACY_PENDING);
  const missing = [];
  for (const name of writeCaps) {
    if (contracts[name]) continue;
    if (legacy.has(name)) continue;
    missing.push(name);
  }
  return { ok: missing.length === 0, missing };
}

module.exports = {
  PREDICATES,
  CONTRACTS,
  WRITE_CAPABILITIES,
  LEGACY_PENDING,
  evaluateContract,
  checkContracts,
};
