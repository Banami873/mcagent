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
  return { id: raw.id === undefined ? `region_${index}` : String(raw.id), min, max };
}

// 统一解析授权范围。未提供区域时为 null（只读/移动允许；写方块原语会拒绝）。
function normalizeScope(raw) {
  const protectedSet = new Set(DEFAULT_PROTECTED_BLOCKS);
  let allowDiscard = false;
  let attackRange = 4.0;
  let allowedBlocks = null;
  let regions = null;
  if (raw === undefined || raw === null) {
    return { regions: null, protectedBlocks: protectedSet, allowDiscard, attackRange, allowedBlocks };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TaskError('invalid_scope', 'scope 必须为对象');
  }
  const rawRegions = raw.regions;
  if (rawRegions !== undefined && rawRegions !== null) {
    if (!Array.isArray(rawRegions)) throw new TaskError('invalid_scope', 'scope.regions 必须为数组');
    regions = rawRegions.map((r, i) => parseRegion(r, i));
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
  return { regions, protectedBlocks: protectedSet, allowDiscard, attackRange, allowedBlocks };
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
