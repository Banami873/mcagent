'use strict';

// L1 容器/站点：打开箱子、熔炉、附魔台、工作台并读写窗口；只包薄外壳，
// 底层全部用 mineflayer 内置 openContainer/openFurnace/openEnchantmentTable/openBlock 与
// window.withdraw/deposit。

const { TaskError } = require('../tasks/errors');

const CONTAINER_BLOCKS = new Set([
  'chest', 'trapped_chest', 'barrel', 'ender_chest', 'hopper', 'dispenser', 'dropper',
  'shulker_box', 'white_shulker_box', 'orange_shulker_box', 'magenta_shulker_box',
  'light_blue_shulker_box', 'yellow_shulker_box', 'lime_shulker_box', 'pink_shulker_box',
  'gray_shulker_box', 'light_gray_shulker_box', 'cyan_shulker_box', 'purple_shulker_box',
  'blue_shulker_box', 'brown_shulker_box', 'green_shulker_box', 'red_shulker_box',
  'black_shulker_box',
]);
const FURNACE_BLOCKS = new Set(['furnace', 'blast_furnace', 'smoker']);
const STATION_BLOCKS = new Set(['enchanting_table', 'crafting_table']);

function normalizeBlockName(name) {
  return String(name || '').toLowerCase().replace(/^minecraft:/, '');
}

function windowItems(window) {
  if (!window || !Array.isArray(window.slots)) return [];
  const limit = Number.isInteger(window.inventoryStart) ? window.inventoryStart : window.slots.length;
  const out = [];
  for (let i = 0; i < limit; i += 1) {
    const it = window.slots[i];
    if (it && it.name && it.count > 0) out.push({ slot: i, name: it.name, count: it.count });
  }
  return out;
}

function summarizeWindow(window) {
  if (!window) return null;
  return {
    type: window.type || null,
    title: window.title || null,
    items: windowItems(window),
    slots: Array.isArray(window.slots) ? window.slots.length : 0,
  };
}

async function openBlockWindow(bot, block, position) {
  const name = normalizeBlockName(block && block.name);
  if (!name) throw new TaskError('target_not_found', '目标方块不存在或未加载', { position });
  try {
    if (FURNACE_BLOCKS.has(name) && typeof bot.openFurnace === 'function') {
      return await bot.openFurnace(block);
    }
    if (name === 'enchanting_table' && typeof bot.openEnchantmentTable === 'function') {
      return await bot.openEnchantmentTable(block);
    }
    if (CONTAINER_BLOCKS.has(name) && typeof bot.openContainer === 'function') {
      return await bot.openContainer(block);
    }
    if (STATION_BLOCKS.has(name)) {
      if (typeof bot.openBlock !== 'function') {
        throw new TaskError('capability_unavailable', '执行器不支持直接打开站点');
      }
      return await bot.openBlock(block);
    }
  } catch (err) {
    if (err instanceof TaskError) throw err;
    throw new TaskError('not_interactable', `无法打开 ${name}: ${err && err.message ? err.message : 'unknown'}`, { position });
  }
  throw new TaskError('unsupported_target', `方块 ${name} 不是可打开的容器或站点`, { position });
}

function countInInventory(inventory, itemName) {
  const items = (inventory && inventory.items) || [];
  return items.filter((it) => it && it.name === itemName)
    .reduce((sum, it) => sum + (Number(it.count) || 0), 0);
}

function countInWindow(window, itemName) {
  return windowItems(window).filter((it) => it.name === itemName)
    .reduce((sum, it) => sum + it.count, 0);
}

function firstWindowStack(window, itemName) {
  if (!window || !Array.isArray(window.slots)) return null;
  const limit = Number.isInteger(window.inventoryStart) ? window.inventoryStart : window.slots.length;
  for (let i = 0; i < limit; i += 1) {
    const it = window.slots[i];
    if (it && it.name === itemName && it.count > 0) return it;
  }
  return null;
}

function firstInventoryStack(inventory, itemName) {
  return ((inventory && inventory.items) || []).find((it) => it && it.name === itemName) || null;
}

async function takeFromWindow(bot, session, window, itemName, count) {
  if (!window) throw new TaskError('no_open_window', '没有已打开的容器或站点');
  if (typeof window.withdraw !== 'function') {
    throw new TaskError('capability_unavailable', '当前窗口不支持取出物品');
  }
  const have = countInWindow(window, itemName);
  if (have <= 0) throw new TaskError('item_not_found', `容器中没有 ${itemName}`, { item: itemName });
  const n = Math.min(count, have);
  const stack = firstWindowStack(window, itemName);
  if (!stack) throw new TaskError('item_not_found', `容器中没有 ${itemName}`, { item: itemName });
  const before = countInInventory(session.inventory(), itemName);
  try {
    await window.withdraw(stack.type, stack.metadata ?? null, n);
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (/full/i.test(msg)) throw new TaskError('inventory_full', '背包已满，无法取出');
    throw new TaskError('verification_failed', `取出失败: ${msg}`);
  }
  const after = countInInventory(session.inventory(), itemName);
  if (after !== before + n) {
    throw new TaskError('verification_failed', '取出后背包数量与预期不符', {
      item: itemName, expected: before + n, actual: after,
    });
  }
  return { item: itemName, taken: n, remaining: have - n };
}

async function putToWindow(bot, session, window, itemName, count) {
  if (!window) throw new TaskError('no_open_window', '没有已打开的容器或站点');
  if (typeof window.deposit !== 'function') {
    throw new TaskError('capability_unavailable', '当前窗口不支持存入物品');
  }
  const have = countInInventory(session.inventory(), itemName);
  if (have <= 0) throw new TaskError('item_not_found', `背包中没有 ${itemName}`, { item: itemName });
  const n = Math.min(count, have);
  const stack = firstInventoryStack(session.inventory(), itemName);
  if (!stack) throw new TaskError('item_not_found', `背包中没有 ${itemName}`, { item: itemName });
  try {
    await window.deposit(stack.type, stack.metadata ?? null, n);
  } catch (err) {
    throw new TaskError('verification_failed', `存入失败: ${err && err.message ? err.message : 'unknown'}`);
  }
  const after = countInInventory(session.inventory(), itemName);
  if (after !== have - n) {
    throw new TaskError('verification_failed', '存入后背包数量与预期不符', {
      item: itemName, expected: have - n, actual: after,
    });
  }
  return { item: itemName, put: n, remaining: have - n };
}

module.exports = {
  CONTAINER_BLOCKS,
  FURNACE_BLOCKS,
  STATION_BLOCKS,
  normalizeBlockName,
  summarizeWindow,
  windowItems,
  openBlockWindow,
  takeFromWindow,
  putToWindow,
};
