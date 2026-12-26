'use strict';

// L1 农业原语：读取作物成熟度、用锄耕地、在耕地/灵魂沙上播种。
// 只包薄外壳，底层用 mineflayer 的 blockAt / getProperties / activateBlock / placeBlock；
// 写动作完成后回读真实方块与背包，核对不一致抛 verification_failed。

const { TaskError } = require('../tasks/errors');

let Vec3 = null;
try {
  ({ Vec3 } = require('vec3'));
} catch (_) {
  Vec3 = null;
}
function vec(x, y, z) {
  return Vec3 ? new Vec3(x, y, z) : { x, y, z };
}

const CROP_INFO = Object.freeze({
  wheat: Object.freeze({ crop: 'wheat', block: 'wheat', max_age: 7, product: 'wheat', seed: 'wheat_seeds', soil: 'farmland' }),
  carrots: Object.freeze({ crop: 'carrots', block: 'carrots', max_age: 7, product: 'carrot', seed: 'carrot', soil: 'farmland' }),
  potatoes: Object.freeze({ crop: 'potatoes', block: 'potatoes', max_age: 7, product: 'potato', seed: 'potato', soil: 'farmland' }),
  beetroots: Object.freeze({ crop: 'beetroots', block: 'beetroots', max_age: 7, product: 'beetroot', seed: 'beetroot_seeds', soil: 'farmland' }),
  nether_wart: Object.freeze({ crop: 'nether_wart', block: 'nether_wart', max_age: 3, product: 'nether_wart', seed: 'nether_wart', soil: 'soul_sand' }),
});

const CROP_BY_BLOCK = new Map(Object.values(CROP_INFO).map((info) => [info.block, info]));
const PLANTABLE_BY_ITEM = new Map(Object.values(CROP_INFO).map((info) => [info.seed, info]));

const HOE_PREFERENCE = Object.freeze([
  'netherite_hoe', 'diamond_hoe', 'iron_hoe', 'golden_hoe', 'stone_hoe', 'wooden_hoe',
]);
const TILLABLE_BLOCKS = new Set(['dirt', 'grass_block', 'dirt_path']);

function normalizeName(name) {
  return String(name || '').toLowerCase().replace(/^minecraft:/, '');
}

function abortError(signal) {
  const reason = signal && signal.aborted ? signal.reason : null;
  if (reason === 'preempted') return new TaskError('preempted', '原语被抢占');
  if (reason === 'timeout') return new TaskError('timeout', '原语超时');
  return new TaskError('cancelled', '原语已取消');
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError(signal);
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortError(signal));
      return;
    }
    let timer = null;
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function blockAt(bot, pos) {
  if (!bot || typeof bot.blockAt !== 'function') return null;
  return bot.blockAt(vec(pos.x, pos.y, pos.z));
}

function readAge(block) {
  if (!block) return null;
  let raw;
  if (typeof block.getProperties === 'function') {
    try {
      const props = block.getProperties();
      if (props && props.age !== undefined) raw = props.age;
    } catch (_) {
      // 取不到属性时退到 metadata
    }
  }
  if (raw === undefined && block.metadata !== undefined && block.metadata !== null) raw = block.metadata;
  if (raw === undefined || raw === null) return null;
  const age = Number(raw);
  return Number.isFinite(age) ? age : null;
}

function cropEntryAt(bot, pos) {
  const block = blockAt(bot, pos);
  if (!block) return null;
  const name = normalizeName(block.name);
  const info = CROP_BY_BLOCK.get(name);
  if (!info) return null;
  const age = readAge(block);
  return {
    x: pos.x,
    y: pos.y,
    z: pos.z,
    crop: info.crop,
    block: name,
    age,
    max_age: info.max_age,
    mature: age !== null && age >= info.max_age,
  };
}

function inventoryItems(session) {
  try {
    const inv = session && typeof session.inventory === 'function' ? session.inventory() : null;
    return inv && Array.isArray(inv.items) ? inv.items : [];
  } catch (_) {
    return [];
  }
}

function inventoryCount(session, itemName) {
  const target = normalizeName(itemName);
  let total = 0;
  for (const it of inventoryItems(session)) {
    if (!it || normalizeName(it.name) !== target) continue;
    const count = Number(it.count) || 0;
    if (count > 0) total += count;
  }
  return total;
}

function findHoe(session) {
  const owned = new Set(inventoryItems(session)
    .filter((it) => it && (Number(it.count) || 0) > 0)
    .map((it) => normalizeName(it.name)));
  for (const name of HOE_PREFERENCE) {
    if (owned.has(name)) return name;
  }
  for (const name of owned) {
    if (name.endsWith('_hoe')) return name;
  }
  return null;
}

async function equipFor(session, bot, itemName, action) {
  if (!session || typeof session.equip !== 'function') {
    throw new TaskError('capability_unavailable', '执行器不支持切换主手物品');
  }
  const want = normalizeName(itemName);
  const held = bot && bot.heldItem && bot.heldItem.name ? normalizeName(bot.heldItem.name) : '';
  if (held === want) return;
  await session.equip(want, 'hand');
  const after = bot && bot.heldItem && bot.heldItem.name ? normalizeName(bot.heldItem.name) : '';
  if (after && after !== want) {
    throw new TaskError('wrong_item', `${action}后主手物品与预期不符`, { expected: want, actual: after });
  }
}

async function waitFor(predicate, timeoutMs, signal, pollMs = 50) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    throwIfAborted(signal);
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    await sleepAbortable(Math.min(pollMs, Math.max(1, deadline - Date.now())), signal);
  }
}

// 读取盒子内作物（只读）。crops 为作物名集合时只返回这些作物。
async function cropStateInBox(bot, box, options = {}) {
  const filter = options.crops instanceof Set ? options.crops : null;
  const signal = options.signal || null;
  const crops = [];
  const unobserved = [];
  for (let y = box.min.y; y <= box.max.y; y += 1) {
    for (let z = box.min.z; z <= box.max.z; z += 1) {
      for (let x = box.min.x; x <= box.max.x; x += 1) {
        throwIfAborted(signal);
        const block = blockAt(bot, { x, y, z });
        if (!block) {
          unobserved.push({ x, y, z });
          continue;
        }
        const name = normalizeName(block.name);
        const info = CROP_BY_BLOCK.get(name);
        if (!info) continue;
        if (filter && !filter.has(info.crop) && !filter.has(name)) continue;
        const age = readAge(block);
        crops.push({
          x,
          y,
          z,
          crop: info.crop,
          block: name,
          age,
          max_age: info.max_age,
          mature: age !== null && age >= info.max_age,
        });
      }
    }
  }
  throwIfAborted(signal);
  return { crops, unobserved };
}

// 用锄把泥土/草方块耕成耕地，回读目标格确认为 farmland。
async function tillSoil(bot, session, options = {}) {
  const position = options.position;
  const signal = options.signal || null;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 1000;
  if (!position) throw new TaskError('invalid_params', 'till 需要目标位置');
  const block = blockAt(bot, position);
  if (!block) throw new TaskError('block_missing', '目标方块不存在或未加载', { target: position });
  const before = normalizeName(block.name);
  if (!TILLABLE_BLOCKS.has(before)) {
    throw new TaskError('unsupported_target', `方块 ${before || '未知'} 不能耕地`, { target: position, block: before });
  }
  const hoe = findHoe(session);
  if (!hoe) throw new TaskError('no_tool', '背包里没有锄头', { action: 'till' });
  if (typeof bot.activateBlock !== 'function') {
    throw new TaskError('capability_unavailable', '执行器不支持使用物品交互方块');
  }
  await equipFor(session, bot, hoe, '选锄');
  throwIfAborted(signal);
  try {
    await bot.activateBlock(block);
  } catch (err) {
    if (err instanceof TaskError) throw err;
    throw new TaskError('verification_failed', `耕地失败: ${err && err.message ? err.message : 'unknown'}`, {
      target: position, block: before,
    });
  }
  throwIfAborted(signal);
  const confirmed = await waitFor(
    () => {
      const cur = blockAt(bot, position);
      return Boolean(cur) && normalizeName(cur.name) === 'farmland';
    },
    timeoutMs,
    signal,
  );
  const cur = blockAt(bot, position);
  const after = cur ? normalizeName(cur.name) : null;
  if (!confirmed) {
    throw new TaskError('verification_failed', '耕地后方块未变为耕地', {
      target: position, before, after,
    });
  }
  return {
    tilled: { x: position.x, y: position.y, z: position.z, before, after, hoe },
    confirmed: true,
  };
}

// 在耕地/灵魂沙上播种，回读作物方块出现且背包种子减少 1。
async function plantCrop(bot, session, options = {}) {
  const position = options.position;
  const item = normalizeName(options.item);
  const signal = options.signal || null;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 1500;
  if (!position) throw new TaskError('invalid_params', 'plant 需要目标位置');
  const info = PLANTABLE_BY_ITEM.get(item);
  if (!info) {
    throw new TaskError('invalid_params', `item 不是可播种的种子/作物: ${item || '空'}`, { item });
  }
  const block = blockAt(bot, position);
  if (!block) throw new TaskError('block_missing', '目标位置未加载', { target: position });
  const existing = normalizeName(block.name);
  if (!(existing === 'air' || existing === 'cave_air' || existing === 'void_air')) {
    throw new TaskError('target_occupied', '目标位置已被占用', { target: position, block: existing });
  }
  const belowPos = { x: position.x, y: position.y - 1, z: position.z };
  const below = blockAt(bot, belowPos);
  const soil = below ? normalizeName(below.name) : '';
  if (soil !== info.soil) {
    throw new TaskError('invalid_support', `播种需要下方为 ${info.soil}`, {
      target: position, support: belowPos, block: soil || null, required: info.soil,
    });
  }
  const beforeCount = inventoryCount(session, item);
  if (beforeCount < 1) {
    throw new TaskError('missing_materials', `背包里没有 ${item}`, { item, need: 1, have: beforeCount });
  }
  if (typeof bot.placeBlock !== 'function') {
    throw new TaskError('capability_unavailable', '执行器不支持放置方块');
  }
  await equipFor(session, bot, item, '选种子');
  throwIfAborted(signal);
  try {
    await bot.placeBlock(below, vec(0, 1, 0));
  } catch (err) {
    if (err instanceof TaskError) throw err;
    throw new TaskError('verification_failed', `播种失败: ${err && err.message ? err.message : 'unknown'}`, {
      target: position, item, crop: info.crop,
    });
  }
  throwIfAborted(signal);
  let placed = false;
  let afterCount = beforeCount;
  const confirmed = await waitFor(
    () => {
      const cur = blockAt(bot, position);
      const placedNow = Boolean(cur) && normalizeName(cur.name) === info.block;
      afterCount = inventoryCount(session, item);
      const consumed = afterCount <= beforeCount - 1;
      if (placedNow && consumed) placed = true;
      return placedNow && consumed;
    },
    timeoutMs,
    signal,
  );
  const cur = blockAt(bot, position);
  const afterBlock = cur ? normalizeName(cur.name) : null;
  if (!confirmed) {
    throw new TaskError('verification_failed', placed ? '播种后背包种子数量未减少' : '播种后目标方块未变为作物', {
      target: position, expected: info.block, actual: afterBlock, item,
      inventory_before: beforeCount, inventory_after: afterCount,
    });
  }
  return {
    planted: {
      x: position.x,
      y: position.y,
      z: position.z,
      item,
      crop: info.crop,
      block: info.block,
      age: readAge(cur),
    },
    inventory_before: beforeCount,
    inventory_after: afterCount,
    confirmed: true,
  };
}

module.exports = {
  CROP_INFO,
  CROP_BY_BLOCK,
  PLANTABLE_BY_ITEM,
  HOE_PREFERENCE,
  TILLABLE_BLOCKS,
  normalizeName,
  readAge,
  cropEntryAt,
  inventoryCount,
  cropStateInBox,
  tillSoil,
  plantCrop,
};
