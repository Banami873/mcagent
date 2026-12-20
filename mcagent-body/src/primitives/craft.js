'use strict';

// L1 craft：基于 mineflayer 内置 recipesFor/recipesAll/craft 的薄包装；
// 负责定位工作台、计算缺料与写后核对（不搬 Blockhead/mc_claw 的完整配方树，缺料树后续按需补）。

const { TaskError } = require('../tasks/errors');

function itemByName(bot, name) {
  const key = String(name || '').replace(/^minecraft:/, '');
  const reg = bot.registry || (() => {
    try {
      return require('minecraft-data')(bot.version);
    } catch (_) {
      return null;
    }
  })();
  const item = reg && reg.itemsByName ? reg.itemsByName[key] : null;
  if (!item) throw new TaskError('item_not_found', `未知物品: ${name}`, { item: name });
  return item;
}

function inventoryCount(session, itemName) {
  return ((session.inventory() || {}).items || [])
    .filter((it) => it && it.name === itemName)
    .reduce((sum, it) => sum + (Number(it.count) || 0), 0);
}

function missingFor(recipe, session, count) {
  const missing = [];
  const delta = Array.isArray(recipe && recipe.delta) ? recipe.delta : [];
  for (const entry of delta) {
    if (!entry || typeof entry.count !== 'number' || entry.count >= 0) continue;
    const need = -entry.count * count;
    const have = inventoryCount(session, entry.name);
    if (have < need) missing.push({ item: entry.name, need: need - have, required: need, have });
  }
  return missing;
}

function findNearbyTable(bot, radius) {
  if (!bot || typeof bot.findBlock !== 'function') return null;
  try {
    return bot.findBlock({
      matching: (b) => b && String(b.name || '').replace(/^minecraft:/, '') === 'crafting_table',
      maxDistance: radius,
    }) || null;
  } catch (_) {
    return null;
  }
}

function blockName(block) {
  return String(block && block.name || '').replace(/^minecraft:/, '');
}

async function craftItem(bot, session, params = {}) {
  const itemName = String(params.item || '').trim();
  if (!itemName) throw new TaskError('invalid_params', 'craft 需要 item');
  const count = params.count === undefined ? 1 : params.count;
  if (!Number.isInteger(count) || count < 1 || count > 64) {
    throw new TaskError('invalid_params', 'count 必须为 1–64 的整数');
  }
  if (typeof bot.recipesFor !== 'function' || typeof bot.craft !== 'function') {
    throw new TaskError('capability_unavailable', '执行器不支持合成');
  }
  const item = itemByName(bot, itemName);

  // 工作台：显式给定优先；否则只在附近（近距）有工作台时使用，不自动长途寻路（移动由上层计划负责）。
  let table = null;
  if (params.station && typeof params.station.x === 'number') {
    const pos = { x: Math.floor(params.station.x), y: Math.floor(params.station.y), z: Math.floor(params.station.z) };
    table = typeof bot.blockAt === 'function' ? bot.blockAt(pos) : null;
    if (!table || blockName(table) !== 'crafting_table') {
      throw new TaskError('station_not_found', '指定位置不是工作台', { station: pos });
    }
  } else {
    table = findNearbyTable(bot, params.station_radius === undefined ? 4 : params.station_radius);
  }

  let recipes = bot.recipesFor(item.id, null, 1, table || null) || [];
  if (recipes.length === 0 && !table) {
    const allWithTable = typeof bot.recipesAll === 'function' ? (bot.recipesAll(item.id, null, true) || []) : [];
    if (allWithTable.length > 0 && allWithTable.some((r) => r && r.requiresTable)) {
      throw new TaskError('station_required', `合成 ${itemName} 需要工作台，但附近没有可用的工作台`, { item: itemName });
    }
  }

  if (recipes.length === 0) {
    const candidates = typeof bot.recipesAll === 'function'
      ? (bot.recipesAll(item.id, null, Boolean(table)) || [])
      : [];
    if (candidates.length === 0) {
      throw new TaskError('missing_materials', `没有可用的 ${itemName} 配方或材料不足`, {
        item: itemName, count, missing: [],
      });
    }
    let best = null;
    for (const r of candidates) {
      const missing = missingFor(r, session, count);
      if (!best || missing.reduce((s, m) => s + m.need, 0) < best.missing.reduce((s, m) => s + m.need, 0)) {
        best = { recipe: r, missing };
      }
    }
    throw new TaskError('missing_materials', `材料不足，无法合成 ${itemName}`, {
      item: itemName, count, missing: best ? best.missing : [],
    });
  }

  // 多配方时选缺料最少的；都够料就取第一个。
  let chosen = null;
  for (const r of recipes) {
    const missing = missingFor(r, session, count);
    if (missing.length === 0) { chosen = { recipe: r, missing }; break; }
    if (!chosen || missing.reduce((s, m) => s + m.need, 0) < chosen.missing.reduce((s, m) => s + m.need, 0)) {
      chosen = { recipe: r, missing };
    }
  }
  if (!chosen || chosen.missing.length > 0) {
    throw new TaskError('missing_materials', `材料不足，无法合成 ${itemName}`, {
      item: itemName, count, missing: chosen ? chosen.missing : [],
    });
  }

  const recipe = chosen.recipe;
  const perCraft = recipe && recipe.result && Number(recipe.result.count) ? Number(recipe.result.count) : 1;
  const before = inventoryCount(session, itemName);
  try {
    await bot.craft(recipe, count, table || null);
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (/missing|not enough|require/i.test(msg)) {
      throw new TaskError('missing_materials', `合成失败（材料不足）: ${msg}`);
    }
    throw new TaskError('verification_failed', `合成失败: ${msg}`);
  }
  const after = inventoryCount(session, itemName);
  const expectedMin = before + count * perCraft;
  if (after < expectedMin) {
    throw new TaskError('verification_failed', '合成后背包数量与预期不符', {
      item: itemName, expected: expectedMin, actual: after,
    });
  }
  return { item: itemName, crafted: count, produced: after - before, station: table ? (table.position || null) : null, via: 'mineflayer' };
}

module.exports = { craftItem, itemByName, inventoryCount, missingFor };
