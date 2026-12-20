'use strict';

const { TaskError } = require('../tasks/errors');

// 默认保护方块：无论任务如何授权，都不由通用原语破坏/替换。
const DEFAULT_PROTECTED_BLOCKS = Object.freeze([
  'bedrock', 'barrier', 'command_block', 'chain_command_block',
  'repeating_command_block', 'structure_block', 'structure_void', 'jigsaw',
  'end_portal_frame', 'end_portal', 'nether_portal', 'spawner',
]);

function finite(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function readVec(raw, label) {
  if (Array.isArray(raw)) {
    if (raw.length !== 3 || !raw.every(finite)) {
      throw new TaskError('invalid_scope', `${label} 必须是三个数字`);
    }
    return { x: raw[0], y: raw[1], z: raw[2] };
  }
  if (raw && typeof raw === 'object' && finite(raw.x) && finite(raw.y) && finite(raw.z)) {
    return { x: raw.x, y: raw.y, z: raw.z };
  }
  throw new TaskError('invalid_scope', `${label} 坐标无效`);
}

function parseRegion(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TaskError('invalid_scope', `region[${index}] 必须为对象`);
  }
  const a = readVec(raw.min ?? raw.from, `region[${index}].min`);
  const b = readVec(raw.max ?? raw.to, `region[${index}].max`);
  const min = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), z: Math.min(a.z, b.z) };
  const max = { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), z: Math.max(a.z, b.z) };
  const rawId = raw.id ?? raw.name;
  return { id: rawId === undefined ? `region_${index}` : String(rawId), min, max };
}

function parsePlace(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TaskError('invalid_scope', `place[${index}] 必须为对象`);
  }
  const rawId = raw.id ?? raw.name;
  if (rawId === undefined || rawId === null || !String(rawId).trim()) {
    throw new TaskError('invalid_scope', `place[${index}] 缺少 id/name`);
  }
  const x = raw.x ?? (raw.position && raw.position.x);
  const y = raw.y ?? (raw.position && raw.position.y);
  const z = raw.z ?? (raw.position && raw.position.z);
  if (!finite(x) || !finite(y) || !finite(z)) {
    throw new TaskError('invalid_scope', `place[${index}] 坐标无效`);
  }
  const range = raw.range === undefined ? 1 : raw.range;
  if (!Number.isInteger(range) || range < 0 || range > 64) {
    throw new TaskError('invalid_scope', `place[${index}].range 必须为 0–64 的整数`);
  }
  return { id: String(rawId), x, y, z, range };
}

function readStringSet(raw, field) {
  if (!Array.isArray(raw) || raw.some((n) => typeof n !== 'string' || !n.trim())) {
    throw new TaskError('invalid_scope', `${field} 必须为字符串数组`);
  }
  return new Set(raw.map((n) => n.trim()));
}

// 统一解析授权范围。未提供区域时为 null（只读/移动允许；写方块原语会拒绝）。
function normalizeScope(raw) {
  const protectedSet = new Set(DEFAULT_PROTECTED_BLOCKS);
  let allowDiscard = false;
  let attackRange = 4.0;
  let allowedBlocks = null;
  let regions = null;
  let places = [];
  let discardItems = null;
  if (raw === undefined || raw === null) {
    return {
      regions: null, places, protectedBlocks: protectedSet, allowDiscard, discardItems,
      attackRange, allowedBlocks,
    };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TaskError('invalid_scope', 'scope 必须为对象');
  }
  const rawRegions = raw.regions;
  if (rawRegions !== undefined && rawRegions !== null) {
    if (!Array.isArray(rawRegions)) throw new TaskError('invalid_scope', 'scope.regions 必须为数组');
    regions = rawRegions.map((r, i) => parseRegion(r, i));
  }
  const rawPlaces = raw.places;
  if (rawPlaces !== undefined && rawPlaces !== null) {
    if (!Array.isArray(rawPlaces)) throw new TaskError('invalid_scope', 'scope.places 必须为数组');
    places = rawPlaces.map((p, i) => parsePlace(p, i));
  }
  const extraProtected = raw.protected_blocks ?? raw.protectedBlocks;
  if (extraProtected !== undefined) {
    if (!Array.isArray(extraProtected) || extraProtected.some((n) => typeof n !== 'string' || !n.trim())) {
      throw new TaskError('invalid_scope', 'protected_blocks 必须为方块名数组');
    }
    for (const name of extraProtected) protectedSet.add(name.trim());
  }
  const discard = raw.allow_discard ?? raw.allowDiscard;
  if (discard !== undefined && typeof discard !== 'boolean') {
    throw new TaskError('invalid_scope', 'allow_discard 必须为布尔值');
  }
  if (discard === true) allowDiscard = true;
  const rawDiscardItems = raw.discard_items ?? raw.discardItems;
  if (rawDiscardItems !== undefined) discardItems = readStringSet(rawDiscardItems, 'discard_items');
  const range = raw.attack_range ?? raw.attackRange;
  if (range !== undefined) {
    if (!finite(range) || range <= 0 || range > 8) {
      throw new TaskError('invalid_scope', 'attack_range 必须在 (0, 8] 内');
    }
    attackRange = range;
  }
  const rawAllowed = raw.allowed_blocks ?? raw.allowedBlocks;
  if (rawAllowed !== undefined) {
    if (!Array.isArray(rawAllowed) || rawAllowed.some((n) => typeof n !== 'string' || !n.trim())) {
      throw new TaskError('invalid_scope', 'allowed_blocks 必须为方块名数组');
    }
    allowedBlocks = new Set(rawAllowed.map((n) => n.trim()));
  }
  return { regions, places, protectedBlocks: protectedSet, allowDiscard, discardItems, attackRange, allowedBlocks };
}

function pointInRegion(region, pos) {
  return (
    pos.x >= region.min.x && pos.x <= region.max.x
    && pos.y >= region.min.y && pos.y <= region.max.y
    && pos.z >= region.min.z && pos.z <= region.max.z
  );
}

function regionsContain(regions, pos) {
  return regions.some((region) => pointInRegion(region, pos));
}

// 写方块/交互必须落在授权区域内；无区域一律拒绝（fail-closed）。
function assertWritable(scope, pos, action) {
  if (!scope || !Array.isArray(scope.regions) || scope.regions.length === 0) {
    throw new TaskError('out_of_scope', `${action} 需要授权区域`, { action });
  }
  if (!regionsContain(scope.regions, pos)) {
    throw new TaskError('out_of_scope', `${action} 目标超出授权区域`, {
      action, target: { x: pos.x, y: pos.y, z: pos.z },
    });
  }
}

function assertBlockWritable(scope, pos, blockName, action) {
  assertWritable(scope, pos, action);
  if (scope.protectedBlocks && scope.protectedBlocks.has(blockName)) {
    throw new TaskError('protected_block', `受保护方块不能${action}: ${blockName}`, {
      action, block: blockName, target: { x: pos.x, y: pos.y, z: pos.z },
    });
  }
  if (scope.allowedBlocks && !scope.allowedBlocks.has(blockName)) {
    throw new TaskError('block_not_allowed', `方块不在允许清单内: ${blockName}`, {
      action, block: blockName,
    });
  }
}

module.exports = {
  DEFAULT_PROTECTED_BLOCKS,
  normalizeScope,
  regionsContain,
  assertWritable,
  assertBlockWritable,
};
