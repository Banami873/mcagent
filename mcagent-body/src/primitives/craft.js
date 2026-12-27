'use strict';

// L1 craft：配方选择、工作台定位、缺料计算与写后核对都在这里；执行层不走 mineflayer 内置
// bot.craft，而是用窗口点击（bot.clickWindow / bot.openBlock）逐次合成。原因（26.3 实测）：
// 1) bot.craft 连续多次 craftOnce 时基于尚未与服务端对齐的窗口状态继续点击，会出现原料被扣、
//    产物丢失（2 个原木只得到 1 份木板）；这里每次只合成 1 次，随后与服务端同步窗口并核对数量。
// 2) bot.craft 的 grabResult 用 new Item() 造产物，带耐久物品会带 legacy nbt，点击时
//    toHashedSlot 抛 "Cannot hash legacy item NBT as a modern component patch"；这里直接点击
//    服务端放进结果格的产物，并清掉 fork 误挂的 legacy nbt 后再点击/收起。

const { TaskError } = require('../tasks/errors');
const { sanitizeItem } = require('./item_compat');

let Vec3 = null;
try {
  ({ Vec3 } = require('vec3'));
} catch (_) {
  Vec3 = null;
}
function toVec(pos) {
  return Vec3 ? new Vec3(pos.x, pos.y, pos.z) : pos;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

function itemNameById(bot, id) {
  const reg = bot && bot.registry ? bot.registry : null;
  const it = reg && reg.items ? reg.items[id] : null;
  return it && it.name ? String(it.name).replace(/^minecraft:/, '') : null;
}

// recipe.delta 的条目是 {id, metadata, count}（没有 name 字段），缺料计算需按 id 反查物品名。
function missingFor(recipe, session, count, bot) {
  const missing = [];
  const delta = Array.isArray(recipe && recipe.delta) ? recipe.delta : [];
  for (const entry of delta) {
    if (!entry || typeof entry.count !== 'number' || entry.count >= 0) continue;
    const name = entry.name || (bot ? itemNameById(bot, entry.id) : null);
    if (!name) continue;
    const need = -entry.count * count;
    const have = inventoryCount(session, name);
    if (have < need) missing.push({ item: name, need: need - have, required: need, have });
  }
  return missing;
}

// 多配方都缺料时的并列取舍：优先常见原料（例如熔炉优先按圆石报价，而不是深板岩/黑石），
// 避免给补做流程报出区域里根本挖不到的材料。只在缺料总量相同时生效。
const COMMON_INGREDIENTS = new Map([
  ['cobblestone', 0],
  ['cobbled_deepslate', 1],
  ['blackstone', 2],
]);

function missingTotal(missing) {
  return missing.reduce((sum, entry) => sum + (Number(entry.need) || 0), 0);
}

function missingPenalty(missing) {
  return missing.reduce((sum, entry) => {
    const name = String(entry.item || '').replace(/^minecraft:/, '');
    return sum + (COMMON_INGREDIENTS.has(name) ? COMMON_INGREDIENTS.get(name) : 10);
  }, 0);
}

function isBetterMissing(missing, bestMissing) {
  const total = missingTotal(missing);
  const bestTotal = missingTotal(bestMissing);
  if (total !== bestTotal) return total < bestTotal;
  return missingPenalty(missing) < missingPenalty(bestMissing);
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

// 当前活动窗口的背包区里有几个 itemName：工作台窗口打开期间 bot.inventory 是旧快照，
// 服务端只会更新当前窗口的背包槽位（与 primitives/container.js 同一结论）。
function windowInventoryCount(win, itemName) {
  if (!win || !Array.isArray(win.slots)) return 0;
  const start = Number.isInteger(win.inventoryStart) ? win.inventoryStart : 0;
  const end = Number.isInteger(win.inventoryEnd) ? win.inventoryEnd : win.slots.length;
  let sum = 0;
  for (let i = start; i < end; i += 1) {
    const it = win.slots[i];
    if (it && it.name === itemName && it.count > 0) sum += it.count;
  }
  return sum;
}

function productCount(target, session, itemName) {
  return target && target.win ? windowInventoryCount(target.win, itemName) : inventoryCount(session, itemName);
}

// 1.17.1+ 的 clickWindow 是客户端预测（不等服务端确认）；每次合成后用 stateId=-1 的同步点击
// 拿到服务端 window_items 全量快照，再继续下一步，避免在陈旧窗口状态上点击导致丢产物。
async function syncWindow(bot, win, settleMs = 0) {
  if (win && typeof bot._syncWindow === 'function') {
    try {
      await bot._syncWindow(win);
    } catch (_) {
      // 同步失败时仍靠短暂等待 + 数量核对兜底
    }
  }
  if (settleMs > 0) await sleep(settleMs);
}

function abortError(signal) {
  const reason = signal && signal.aborted ? signal.reason : null;
  if (reason === 'timeout') return new TaskError('timeout', '合成超时');
  return new TaskError('cancelled', '合成已取消');
}

// 某些窗口点击（如往合成格放料）需要等服务端重算结果格；加超时避免服务端不回包时永久挂起。
async function clickWindow(bot, slot, mouseButton, mode, timeoutMs = 2500) {
  let timer = null;
  try {
    await Promise.race([
      bot.clickWindow(slot, mouseButton, mode),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new TaskError('verification_failed', `窗口点击无响应 (slot ${slot})`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function dumpCursor(bot, win) {
  let guard = 0;
  while (win.selectedItem && guard < 32) {
    guard += 1;
    const cur = win.selectedItem;
    const stack = typeof win.findItemRange === 'function'
      ? win.findItemRange(win.inventoryStart, win.inventoryEnd, cur.type, cur.metadata, true)
      : null;
    const hasRoom = stack && Number.isFinite(stack.stackSize) && stack.stackSize > 0 && stack.count < stack.stackSize;
    if (stack && hasRoom) {
      await clickWindow(bot, stack.slot, 0, 0);
    } else {
      const empty = typeof win.firstEmptySlotRange === 'function'
        ? win.firstEmptySlotRange(win.inventoryStart, win.inventoryEnd)
        : null;
      if (empty === null || empty === undefined) {
        throw new TaskError('inventory_full', '背包已满，无法收起合成物品');
      }
      await clickWindow(bot, empty, 0, 0);
    }
    await sleep(20);
  }
  if (win.selectedItem) throw new TaskError('verification_failed', '合成后光标上的物品未能放回背包');
}

function recipePlan(recipe, w) {
  const plan = [];
  if (Array.isArray(recipe.inShape) && recipe.inShape.length > 0) {
    for (let y = 0; y < recipe.inShape.length; y += 1) {
      const row = recipe.inShape[y] || [];
      for (let x = 0; x < row.length; x += 1) {
        const ing = row[x];
        if (!ing || ing.id === undefined || ing.id === -1) continue;
        plan.push({ ing, slot: 1 + x + w * y });
      }
    }
  } else if (Array.isArray(recipe.ingredients)) {
    recipe.ingredients.forEach((ing, i) => {
      if (ing && ing.id !== undefined && ing.id !== -1) plan.push({ ing, slot: 1 + i });
    });
  }
  return plan;
}

async function craftOnceByClicks(bot, recipe, win, w) {
  const plan = recipePlan(recipe, w);
  if (plan.length === 0) throw new TaskError('capability_unavailable', '配方没有可放置的原料');
  if (plan.some((p) => p.slot >= 1 + w * w)) {
    throw new TaskError('capability_unavailable', '配方格数与工作台不匹配');
  }
  for (const step of plan) {
    const cur = win.selectedItem;
    if (!cur || cur.type !== step.ing.id || (step.ing.metadata != null && cur.metadata !== step.ing.metadata)) {
      if (cur) await dumpCursor(bot, win);
      const src = win.findInventoryItem(step.ing.id, step.ing.metadata ?? null);
      if (!src) throw new TaskError('missing_materials', '合成失败（材料不足）: missing ingredient', { ingredient: step.ing.id });
      await clickWindow(bot, src.slot, 0, 0);
    }
    await clickWindow(bot, step.slot, 1, 0);
  }
  await dumpCursor(bot, win);

  const want = recipe.result && recipe.result.id;
  const deadline = Date.now() + 1500;
  let result = win.slots[0];
  while ((!result || result.type !== want) && Date.now() < deadline) {
    await sleep(40);
    result = win.slots[0];
  }
  if (!result || result.type !== want) {
    throw new TaskError('verification_failed', '合成格未出现预期产物', {
      expected: want, actual: result ? result.type : null,
    });
  }
  sanitizeItem(result);
  await clickWindow(bot, 0, 0, 0); // 取出产物，服务端同时扣除原料
  await dumpCursor(bot, win);
  return result;
}

async function openCraftWindow(bot, table) {
  if (!table) {
    if (!bot.inventory || !Array.isArray(bot.inventory.slots)) {
      throw new TaskError('capability_unavailable', '执行器不支持背包合成');
    }
    return { win: bot.inventory, w: 2, opened: false };
  }
  if (typeof bot.openBlock !== 'function') {
    throw new TaskError('capability_unavailable', '执行器不支持打开工作台');
  }
  let timer = null;
  let win;
  try {
    win = await Promise.race([
      bot.openBlock(table),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new TaskError('not_interactable', '打开工作台超时（距离过远或无法交互）')), 4000);
      }),
    ]);
  } catch (err) {
    if (err instanceof TaskError) throw err;
    throw new TaskError('not_interactable', `无法打开工作台: ${err && err.message ? err.message : 'unknown'}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!win || String(win.type || '') !== 'minecraft:crafting') {
    try { if (win && typeof bot.closeWindow === 'function') await bot.closeWindow(win); } catch (_) { /* ignore */ }
    throw new TaskError('station_not_found', '指定位置不是可用的工作台', { type: win ? win.type : null });
  }
  return { win, w: 3, opened: true };
}

async function craftItem(bot, session, params = {}) {
  const itemName = String(params.item || '').trim();
  if (!itemName) throw new TaskError('invalid_params', 'craft 需要 item');
  const count = params.count === undefined ? 1 : params.count;
  if (!Number.isInteger(count) || count < 1 || count > 64) {
    throw new TaskError('invalid_params', 'count 必须为 1–64 的整数');
  }
  if (typeof bot.recipesFor !== 'function' || typeof bot.clickWindow !== 'function') {
    throw new TaskError('capability_unavailable', '执行器不支持合成');
  }
  const signal = params.signal || null;
  if (signal && signal.aborted) throw abortError(signal);
  const item = itemByName(bot, itemName);

  // 工作台：显式给定 station 优先；或显式给定 station_radius（>0）时在该半径内找工作台。
  // 两者都不给时不隐式找工作台：2×2 手搓照常，需要工作台的配方走 station_required。
  let table = null;
  if (params.station && typeof params.station.x === 'number') {
    const pos = { x: Math.floor(params.station.x), y: Math.floor(params.station.y), z: Math.floor(params.station.z) };
    table = typeof bot.blockAt === 'function' ? bot.blockAt(toVec(pos)) : null;
    if (!table || blockName(table) !== 'crafting_table') {
      throw new TaskError('station_not_found', '指定位置不是工作台', { station: pos });
    }
  } else if (params.station_radius !== undefined && Number(params.station_radius) > 0) {
    table = findNearbyTable(bot, params.station_radius);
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
      const missing = missingFor(r, session, count, bot);
      if (!best || isBetterMissing(missing, best.missing)) {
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
    const missing = missingFor(r, session, count, bot);
    if (missing.length === 0) { chosen = { recipe: r, missing }; break; }
    if (!chosen || isBetterMissing(missing, chosen.missing)) {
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
  let target = null;
  let done = 0;
  let before = 0;
  let after = 0;
  try {
    target = await openCraftWindow(bot, table);
    await syncWindow(bot, target.win, 0);
    before = productCount(target, session, itemName);
    for (let i = 0; i < count; i += 1) {
      if (signal && signal.aborted) throw abortError(signal);
      try {
        await craftOnceByClicks(bot, recipe, target.win, target.w);
      } catch (err) {
        const actual = productCount(target, session, itemName);
        const expected = before + done * perCraft;
        const msg = err && err.message ? err.message : String(err);
        if (err instanceof TaskError && err.code === 'inventory_full') throw err;
        if (err instanceof TaskError && err.code === 'missing_materials') {
          throw new TaskError('missing_materials', `合成失败（材料不足）: ${msg}`, {
            item: itemName, count, crafted: done, expected, actual,
          });
        }
        if (/missing|not enough|require/i.test(msg) && !(err instanceof TaskError)) {
          throw new TaskError('missing_materials', `合成失败（材料不足）: ${msg}`, {
            item: itemName, count, crafted: done, expected, actual,
          });
        }
        throw new TaskError('verification_failed', `合成失败: ${msg}`, {
          item: itemName, count, crafted: done, expected, actual,
        });
      }
      done += 1;
      await syncWindow(bot, target.win, 50);
      const expected = before + done * perCraft;
      let actual = productCount(target, session, itemName);
      if (actual < expected) {
        await sleep(120);
        await syncWindow(bot, target.win, 60);
        actual = productCount(target, session, itemName);
      }
      if (actual < expected) {
        // 产物没有按预期入库：立刻停下并如实上报，不再继续消耗原料。
        throw new TaskError('verification_failed', '合成后背包数量与预期不符', {
          item: itemName, expected, actual, crafted: done,
        });
      }
    }
    after = productCount(target, session, itemName);
  } finally {
    if (target && target.opened) {
      try {
        if (typeof bot.closeWindow === 'function') await bot.closeWindow(target.win);
      } catch (_) {
        // 关窗失败不影响已核对的结果
      }
      await sleep(30);
    }
  }
  return {
    item: itemName,
    crafted: done,
    produced: after - before,
    station: table ? (table.position || null) : null,
    via: 'window-clicks',
  };
}

module.exports = { craftItem, itemByName, inventoryCount, missingFor };
