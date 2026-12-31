'use strict';

// L2 observe 的世界感知部分：脚边方块、可见方块摘要、可见实体过滤、附近地标存在性。
// 可见性判定来自 ./perception（移植自 minecraft-agent-harness，MIT）：隔墙不可见。
// 只读；不缓存世界状态，每次调用现算。

const { Vec3 } = require('vec3');
const perception = require('./perception');

const AIR_NAMES = new Set(['air', 'cave_air', 'void_air']);
const MAX_VISIBLE_KINDS = 16;
const MAX_VISIBLE_SCAN = 512;
const MAX_VISIBLE_ENTITIES = 32;
const MAX_FILTER_POSITIONS = 5;
const LANDMARK_RADIUS = 32;
const LANDMARK_SCAN = 64;

// 照 Blockhead inspectArea 的 8 类地标，只报存在性；树按全部原木类型匹配（排除去皮原木）。
// 管家场景补农田/庄稼、木桶、潜影盒，并把高炉/烟熏炉并入熔炉一类。
const LANDMARK_DEFS = [
  { id: 'tree', match: (name) => /_log$/.test(name) && !name.startsWith('stripped_') },
  { id: 'iron_ore', match: (name) => name === 'iron_ore' || name === 'deepslate_iron_ore' },
  { id: 'coal_ore', match: (name) => name === 'coal_ore' || name === 'deepslate_coal_ore' },
  { id: 'water', match: (name) => name === 'water' || name === 'flowing_water' },
  { id: 'crafting_table', match: (name) => name === 'crafting_table' },
  { id: 'furnace', match: (name) => ['furnace', 'lit_furnace', 'blast_furnace', 'smoker'].includes(name) },
  { id: 'bed', match: (name) => /_bed$/.test(name) },
  { id: 'chest', match: (name) => name === 'chest' || name === 'trapped_chest' },
  { id: 'barrel', match: (name) => name === 'barrel' },
  { id: 'shulker_box', match: (name) => /_shulker_box$/.test(name) },
  { id: 'crops', match: (name) => ['wheat', 'carrots', 'potatoes', 'beetroots', 'nether_wart'].includes(name) },
];

function distanceBetween(a, b) {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2);
}

function bruteForceFind(bot, matching, maxDistance, count) {
  const origin = bot.entity.position;
  const cx = Math.floor(origin.x);
  const cy = Math.floor(origin.y);
  const cz = Math.floor(origin.z);
  const r = Math.ceil(maxDistance);
  const found = [];
  for (let dx = -r; dx <= r; dx += 1) {
    for (let dy = -r; dy <= r; dy += 1) {
      for (let dz = -r; dz <= r; dz += 1) {
        const pos = new Vec3(cx + dx, cy + dy, cz + dz);
        const d = distanceBetween(origin, pos);
        if (d > maxDistance) continue;
        const block = bot.blockAt(pos);
        if (!block || !block.name || !matching(block)) continue;
        found.push({ pos, d });
      }
    }
  }
  found.sort((a, b) => a.d - b.d);
  return found.slice(0, count).map((item) => item.pos);
}

// 用 mineflayer 的 findBlocks 按距离取最近的匹配方块位置；没有该方法时退回逐格扫描。
function findPositions(bot, matching, maxDistance, count) {
  if (typeof bot.findBlocks === 'function') {
    try {
      const found = bot.findBlocks({ point: bot.entity.position, matching, maxDistance, count });
      if (Array.isArray(found)) return found;
    } catch (_) {
      // 退回逐格扫描
    }
  }
  return bruteForceFind(bot, matching, maxDistance, count);
}

function isVisible(bot, block, maxDistance) {
  try {
    return Boolean(perception.isBlockVisible(bot, block, maxDistance));
  } catch (_) {
    return false;
  }
}

// 脚下（脚站的那一格下面）、腿（脚所在格）、头（眼睛附近那一格）。
function nearBlocks(bot) {
  const p = bot.entity.position;
  const x = Math.floor(p.x);
  const y = Math.floor(p.y);
  const z = Math.floor(p.z);
  const nameAt = (dy) => {
    const block = bot.blockAt(new Vec3(x, y + dy, z));
    return block && block.name ? String(block.name) : 'unknown';
  };
  return { below: nameAt(-1), legs: nameAt(0), head: nameAt(1) };
}

// 半径内、视线可见、非空气方块按名称去重：数量与最近距离，按最近距离排序，最多 MAX_VISIBLE_KINDS 种。
function visibleBlockSummary(bot, radius, filterName) {
  const matcher = filterName
    ? (block) => Boolean(block && block.name === filterName)
    : (block) => Boolean(block && block.name && !AIR_NAMES.has(block.name));
  const foundPositions = findPositions(bot, matcher, radius, MAX_VISIBLE_SCAN + 1);
  const capped = foundPositions.length > MAX_VISIBLE_SCAN;
  const scanned = capped ? foundPositions.slice(0, MAX_VISIBLE_SCAN) : foundPositions;
  const origin = bot.entity.position;
  const kinds = new Map();
  const spots = [];
  for (const pos of scanned) {
    const block = bot.blockAt(pos);
    if (!block || !block.name || AIR_NAMES.has(block.name)) continue;
    if (filterName && block.name !== filterName) continue;
    if (!isVisible(bot, block, radius)) continue;
    const d = distanceBetween(origin, { x: pos.x + 0.5, y: pos.y + 0.5, z: pos.z + 0.5 });
    if (filterName) {
      spots.push({ x: pos.x, y: pos.y, z: pos.z, distance: Number(d.toFixed(1)) });
    }
    const entry = kinds.get(block.name);
    if (entry) {
      entry.count += 1;
      if (d < entry.nearest) entry.nearest = d;
    } else {
      kinds.set(block.name, { name: block.name, count: 1, nearest: d });
    }
  }
  const all = [...kinds.values()].sort(
    (a, b) => (a.nearest - b.nearest) || (b.count - a.count) || a.name.localeCompare(b.name),
  );
  let blocks = all.slice(0, MAX_VISIBLE_KINDS).map((item) => ({
    name: item.name,
    count: item.count,
    nearest: Number(item.nearest.toFixed(1)),
  }));
  if (filterName && blocks.length > 0) {
    // 过滤查询给出最近几处坐标，供 open/dig_block/place_block 精确寻址。
    spots.sort((a, b) => a.distance - b.distance);
    blocks = blocks.map((item, index) => (
      index === 0 ? { ...item, positions: spots.slice(0, MAX_FILTER_POSITIONS) } : item
    ));
  }
  return {
    blocks,
    kinds: all.length,
    truncated: capped || all.length > MAX_VISIBLE_KINDS,
  };
}

function visibleEntities(bot, radius) {
  const origin = bot.entity.position;
  const found = [];
  for (const entity of Object.values(bot.entities || {})) {
    if (!entity || !entity.position || entity === bot.entity) continue;
    const d = distanceBetween(origin, entity.position);
    if (d > radius) continue;
    let ok = false;
    try {
      ok = Boolean(perception.isEntityVisible(bot, entity, radius));
    } catch (_) {
      ok = false;
    }
    if (!ok) continue;
    found.push({
      id: entity.id,
      name: entity.name || entity.username || entity.displayName || 'unknown',
      type: entity.type || null,
      distance: Number(d.toFixed(2)),
      ...(typeof entity.health === 'number' ? { health: entity.health } : {}),
    });
  }
  found.sort((a, b) => a.distance - b.distance);
  const truncated = found.length > MAX_VISIBLE_ENTITIES;
  return { entities: found.slice(0, MAX_VISIBLE_ENTITIES), truncated };
}

function landmarks(bot) {
  const seen = [];
  for (const def of LANDMARK_DEFS) {
    const positions = findPositions(
      bot,
      (block) => Boolean(block && block.name && def.match(block.name)),
      LANDMARK_RADIUS,
      LANDMARK_SCAN,
    );
    for (const pos of positions) {
      const block = bot.blockAt(pos);
      if (!block || !block.name || !def.match(block.name)) continue;
      if (isVisible(bot, block, LANDMARK_RADIUS)) {
        seen.push(def.id);
        break;
      }
    }
  }
  return seen;
}

function observeWorld(bot, radius, filterName) {
  const result = {
    near: null,
    visible_blocks: [],
    visible_kinds: 0,
    landmarks: [],
    entities: [],
    truncated: false,
  };
  if (!bot || !bot.entity || !bot.entity.position) return result;
  try {
    result.near = nearBlocks(bot);
  } catch (_) {
    result.near = null;
  }
  try {
    const summary = visibleBlockSummary(bot, radius, filterName || null);
    result.visible_blocks = summary.blocks;
    result.visible_kinds = summary.kinds;
    result.truncated = result.truncated || summary.truncated;
  } catch (_) {
    // 保留空摘要
  }
  try {
    result.landmarks = landmarks(bot);
  } catch (_) {
    result.landmarks = [];
  }
  try {
    const visible = visibleEntities(bot, radius);
    result.entities = visible.entities;
    result.truncated = result.truncated || visible.truncated;
  } catch (_) {
    // 保留空实体表
  }
  return result;
}

module.exports = {
  observeWorld,
  MAX_VISIBLE_KINDS,
  MAX_VISIBLE_ENTITIES,
  LANDMARK_RADIUS,
  LANDMARK_DEFS,
};
