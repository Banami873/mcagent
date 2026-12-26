'use strict';

// L1 eat：优先用 mineflayer-auto-eat 的 bot.autoEat.eat（自动挑食物/进食动画）；
// 插件不可用时退回 session.eat（mineflayer 内置 consume，旧行为）。
// 自动进食反射由 session 在 spawn 后通过 autoEat.enableAuto() 开启。
//
// 实测 auto-eat 插件自身不做业务校验：
// - 指定食物不在背包时会悄悄改吃背包里其它食物（normalizeFoodChoice 返回 undefined 后回退最优食物）；
// - 指定非食物/饱食度已满时仍会尝试进食，3 秒后抛 "Eating timed out"。
// 因此这里先自行校验（存在/是食物/饱食度未满）并显式传物品对象，进食后再核对数量变化。

const { TaskError } = require('../tasks/errors');

const ALWAYS_CONSUMABLES = new Set(['potion', 'milk_bucket', 'enchanted_golden_apple', 'golden_apple']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const EAT_VERIFY_MS = 600;

function countOf(bot, name) {
  const items = bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : [];
  return items.filter((it) => it && it.name === name).reduce((sum, it) => sum + (Number(it.count) || 0), 0);
}

function inventoryCountsMap(bot) {
  const items = bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : [];
  const counts = new Map();
  for (const it of items || []) {
    if (!it || !it.name) continue;
    counts.set(it.name, (counts.get(it.name) || 0) + (Number(it.count) || 0));
  }
  return counts;
}

async function eatViaSession(bot, session, item) {
  const beforeCounts = inventoryCountsMap(bot);
  const foodBefore = bot && typeof bot.food === 'number' ? bot.food : null;
  const res = await session.eat(item);
  const chosenName = res && res.ate && res.ate.name
    ? String(res.ate.name)
    : (typeof item === 'string' && item.trim() ? item.trim() : null);
  const gameMode = bot && bot.game && bot.game.gameMode;
  const foodStart = foodBefore !== null ? foodBefore : (res && typeof res.food_before === 'number' ? res.food_before : null);
  const countBefore = chosenName ? (beforeCounts.get(chosenName) || 0) : 0;
  const consumed = () => {
    if (!chosenName) return false;
    if (countOf(bot, chosenName) < countBefore) return true;
    if (foodStart !== null && typeof bot.food === 'number' && bot.food > foodStart) return true;
    if (res && typeof res.food_before === 'number' && typeof res.food_after === 'number'
      && res.food_after > res.food_before) return true;
    return false;
  };
  let confirmed;
  if (gameMode === 'creative') {
    confirmed = true;
  } else {
    confirmed = consumed();
    const canObserve = Boolean(bot && ((bot.inventory && typeof bot.inventory.items === 'function')
      || typeof bot.food === 'number'))
      || Boolean(res && (typeof res.food_before === 'number' || typeof res.food_after === 'number'));
    const deadline = Date.now() + EAT_VERIFY_MS;
    while (!confirmed && canObserve && Date.now() < deadline) {
      await sleep(50);
      confirmed = consumed();
    }
  }
  const foodAfter = bot && typeof bot.food === 'number'
    ? bot.food
    : (res && res.food_after !== undefined ? res.food_after : null);
  return { ...res, food_after: foodAfter, confirmed };
}

async function eat(bot, session, item, opts = {}) {
  if (!bot || !bot.autoEat || typeof bot.autoEat.eat !== 'function') {
    return eatViaSession(bot, session, item);
  }
  const name = typeof item === 'string' && item.trim() ? item.trim() : null;
  const inv = bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : [];
  const foodsByName = bot.registry && bot.registry.foodsByName ? bot.registry.foodsByName : null;
  const isFood = (it) => ALWAYS_CONSUMABLES.has(it.name)
    || (foodsByName ? Boolean(foodsByName[it.name]) : false);
  let chosen;
  if (name) {
    chosen = inv.find((it) => it && it.name === name);
    if (!chosen) throw new TaskError('item_not_found', `背包里没有 ${name}`, { item: name });
    if (!isFood(chosen)) throw new TaskError('not_food', `${name} 不是食物`, { item: name });
  } else {
    chosen = inv.find((it) => it && isFood(it));
    if (!chosen) throw new TaskError('no_food', '背包里没有可吃的食物', { item: null });
  }
  const gameMode = bot.game && bot.game.gameMode;
  if (gameMode !== 'creative' && !ALWAYS_CONSUMABLES.has(chosen.name)
    && typeof bot.food === 'number' && bot.food >= 20) {
    throw new TaskError('food_full', '饱食度已满，不需要进食', { food: bot.food });
  }
  const foodBefore = typeof bot.food === 'number' ? bot.food : null;
  const countBefore = countOf(bot, chosen.name);
  const signal = opts.signal;
  const onAbort = () => {
    try {
      if (typeof bot.autoEat.cancelEat === 'function') bot.autoEat.cancelEat();
    } catch (_) {
      // ignore
    }
  };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  try {
    // 传物品对象：插件会直接吃这一格，不会回退去吃别的食物。
    await bot.autoEat.eat({ food: chosen });
  } catch (err) {
    if (signal && signal.aborted) {
      const reason = signal.reason;
      if (reason === 'preempted') throw new TaskError('preempted', '原语被抢占');
      if (reason === 'timeout') throw new TaskError('timeout', '原语超时');
      throw new TaskError('cancelled', '原语已取消');
    }
    const msg = String(err && err.message ? err.message : err);
    if (/no food|not.*food|cannot find/i.test(msg)) {
      throw new TaskError('no_food', '没有可吃的食物', { item: item || null });
    }
    if (/full/i.test(msg)) throw new TaskError('food_full', '饱食度已满');
    if (/already eating/i.test(msg)) throw new TaskError('capability_unavailable', '正在进食中');
    throw new TaskError('capability_unavailable', `进食失败: ${msg}`);
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }
  // 写后核对：吃一口后该食物数量应减少或饱食度上升（创造模式不掉消耗，跳过）。
  // 服务端重画背包槽会晚一两个 tick，给一个短窗口轮询；等不到只标未确认，不当作失败。
  let confirmed;
  if (gameMode === 'creative') {
    confirmed = true;
  } else {
    const consumed = () => {
      if (countOf(bot, chosen.name) < countBefore) return true;
      if (foodBefore !== null && typeof bot.food === 'number' && bot.food > foodBefore) return true;
      return false;
    };
    confirmed = consumed();
    const deadline = Date.now() + EAT_VERIFY_MS;
    while (!confirmed && Date.now() < deadline) {
      await sleep(50);
      confirmed = consumed();
    }
  }
  return {
    ate: { name: chosen.name, count: 1 },
    via: 'auto-eat',
    food_before: foodBefore,
    food_after: typeof bot.food === 'number' ? bot.food : null,
    confirmed,
  };
}

module.exports = { eat, ALWAYS_CONSUMABLES };
