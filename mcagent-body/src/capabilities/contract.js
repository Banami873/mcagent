'use strict';

// 动作契约：封闭的世界谓词表与能力契约表。
// 谓词只读真实世界（方块/背包/位置），读不到按不成立处理；失败原因映射到现有 reasons.js 枚举。

const { harvestRequirement, toolKindFor } = require('../primitives/tool');
const { normalizeBlockName } = require('../primitives/container');
const { assertWritable, assertBlockWritable } = require('./scope');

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
  if (!block) return false;
  const name = nameOf(block);
  if (isAir(name)) return true;
  if (isFluid(name)) return false;
  return block.boundingBox === 'empty';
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
        const expected = normalizeBlockName(ctx.params && ctx.params.item);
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
});

// 会改变方块/背包/世界的写能力清单；新写能力未声明契约且未显式豁免时 checkContracts 报 missing。
const WRITE_CAPABILITIES = Object.freeze([
  'dig', 'place', 'till', 'plant', 'interact', 'toss', 'craft', 'smelt',
  'container_take', 'container_put', 'feed_animal', 'shear', 'give_item', 'equip', 'eat', 'sort',
]);

// 尚未迁移契约的旧写能力显式豁免清单，按能力分批迁移后逐项移出。
const LEGACY_PENDING = Object.freeze([
  'till', 'plant', 'interact', 'toss', 'craft', 'smelt',
  'container_take', 'container_put', 'feed_animal', 'shear', 'give_item', 'equip', 'eat', 'sort',
]);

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
