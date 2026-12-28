'use strict';

// 写前日志（内存最小实现）：按 run_id 记录方块级改动，供任务失败/叫停后按倒序尽力恢复。
// 只覆盖方块级一对一可逆改动，物品、容器内容、流体不承诺恢复；恢复不抛错、不重试。

const { normalizeBlockName } = require('../primitives/container');

const MAX_RUNS = 64;
const MAX_ENTRIES_PER_RUN = 512;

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

function isAir(name) {
  return name === 'air' || name === 'cave_air' || name === 'void_air';
}

function isFluid(name) {
  return name === 'water' || name === 'flowing_water' || name === 'lava' || name === 'flowing_lava';
}

function isSolid(block) {
  if (!block || !block.name) return false;
  const name = normalizeBlockName(block.name);
  if (isAir(name)) return false;
  if (block.boundingBox === 'empty') return false;
  return true;
}

function concreteName(name) {
  if (typeof name !== 'string') return null;
  const normalized = normalizeBlockName(name);
  return normalized ? normalized : null;
}

function isRestorable(entry) {
  if (!entry) return false;
  const before = concreteName(entry.before);
  const after = concreteName(entry.after);
  return Boolean(before && after && before !== after);
}

// 每个 run 一条按时间顺序的日志；Map 保持插入顺序，超容量淘汰最早的 run。
const runs = new Map();

function record(runId, entry) {
  if (typeof runId !== 'string' || !runId) return false;
  if (!entry || typeof entry !== 'object') return false;
  const pos = entry.pos;
  if (!pos || !finite(pos.x) || !finite(pos.y) || !finite(pos.z)) return false;
  const item = {
    pos: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
    before: concreteName(entry.before),
    after: concreteName(entry.after),
    capability: typeof entry.capability === 'string' && entry.capability ? entry.capability : null,
    task: typeof entry.task === 'string' && entry.task ? entry.task : null,
  };
  let list = runs.get(runId);
  if (!list) {
    while (runs.size >= MAX_RUNS) {
      const oldest = runs.keys().next().value;
      runs.delete(oldest);
    }
    list = [];
    runs.set(runId, list);
  }
  if (list.length >= MAX_ENTRIES_PER_RUN) list.shift();
  list.push(item);
  return true;
}

function list(runId) {
  const source = runs.get(runId);
  if (!source) return [];
  return source.map((item) => ({
    pos: { ...item.pos },
    before: item.before,
    after: item.after,
    capability: item.capability,
    task: item.task,
  }));
}

function summary(runId) {
  const source = runs.get(runId) || [];
  let restorable = 0;
  for (const item of source) {
    if (isRestorable(item)) restorable += 1;
  }
  return { changed: source.length, restorable };
}

function clear(runId) {
  return runs.delete(runId);
}

function safeBlockAt(bot, pos) {
  if (!bot || typeof bot.blockAt !== 'function') return null;
  try {
    return bot.blockAt(vec(pos.x, pos.y, pos.z)) || null;
  } catch (_) {
    return null;
  }
}

function safeBlockName(bot, pos) {
  const block = safeBlockAt(bot, pos);
  if (!block || !block.name) return null;
  return normalizeBlockName(block.name);
}

const FACES = Object.freeze([
  { face: [0, 1, 0], support: [0, -1, 0] },
  { face: [0, -1, 0], support: [0, 1, 0] },
  { face: [0, 0, 1], support: [0, 0, -1] },
  { face: [0, 0, -1], support: [0, 0, 1] },
  { face: [1, 0, 0], support: [-1, 0, 0] },
  { face: [-1, 0, 0], support: [1, 0, 0] },
]);

async function restoreEntry(entry, session) {
  const pos = entry && entry.pos ? { ...entry.pos } : null;
  const fail = (error) => ({ pos, ok: false, error });
  if (!pos) return fail('not_restorable');
  if (!isRestorable(entry)) return fail('not_restorable');
  const bot = session && session.bot;
  if (!bot) return fail('not_connected');
  const before = concreteName(entry.before);
  const after = concreteName(entry.after);
  const current = safeBlockName(bot, pos);
  if (current === null) return fail('block_unreadable');
  if (current !== after) return fail('state_changed');

  // 改前是空气：把当前放下的方块挖掉。
  if (isAir(before)) {
    if (typeof bot.dig !== 'function') return fail('restore_unavailable');
    const block = safeBlockAt(bot, pos);
    if (!block) return fail('block_unreadable');
    await bot.dig(block, true);
    const result = safeBlockName(bot, pos);
    if (result === null) return fail('block_unreadable');
    if (result === before) return { pos, ok: true, error: null };
    return fail('verification_failed');
  }

  // 改前是具体方块：把该方块放回原位（先确保主手拿着它）。
  if (typeof bot.placeBlock !== 'function') return fail('restore_unavailable');
  let held = bot.heldItem && bot.heldItem.name ? normalizeBlockName(bot.heldItem.name) : '';
  if (held !== before) {
    if (!session || typeof session.equip !== 'function') return fail('restore_unavailable');
    try {
      await session.equip(entry.before, 'hand');
    } catch (err) {
      return fail(err && (err.code || err.message) ? String(err.code || err.message) : 'equip_failed');
    }
    held = bot.heldItem && bot.heldItem.name ? normalizeBlockName(bot.heldItem.name) : '';
    if (held !== before) return fail('wrong_item');
  }
  let chosen = null;
  for (const dir of FACES) {
    const supportPos = {
      x: pos.x + dir.support[0],
      y: pos.y + dir.support[1],
      z: pos.z + dir.support[2],
    };
    const support = safeBlockAt(bot, supportPos);
    if (!isSolid(support)) continue;
    chosen = { support, supportPos, face: dir.face };
    break;
  }
  if (!chosen) return fail('invalid_support');
  const ref = chosen.support.position
    ? chosen.support
    : { ...chosen.support, position: vec(chosen.supportPos.x, chosen.supportPos.y, chosen.supportPos.z) };
  await bot.placeBlock(ref, vec(chosen.face[0], chosen.face[1], chosen.face[2]));
  const result = safeBlockName(bot, pos);
  if (result === null) return fail('block_unreadable');
  if (result === before) return { pos, ok: true, error: null };
  return fail('verification_failed');
}

// 按日志倒序恢复（先撤销最后一次改动）；逐条返回 { pos, ok, error }，不抛错、不重试。
async function restore(runId, session) {
  const entries = list(runId);
  const results = [];
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    try {
      results.push(await restoreEntry(entry, session));
    } catch (err) {
      results.push({
        pos: entry && entry.pos ? { ...entry.pos } : null,
        ok: false,
        error: err && (err.code || err.message) ? String(err.code || err.message) : 'restore_failed',
      });
    }
  }
  return results;
}

module.exports = {
  MAX_RUNS,
  MAX_ENTRIES_PER_RUN,
  record,
  list,
  summary,
  restore,
  clear,
};
