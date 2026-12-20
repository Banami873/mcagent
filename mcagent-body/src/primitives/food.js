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

function countOf(bot, name) {
  const items = bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : [];
  return items.filter((it) => it && it.name === name).reduce((sum, it) => sum + (Number(it.count) || 0), 0);
}

async function eat(bot, session, item, opts = {}) {
  if (!bot || !bot.autoEat || typeof bot.autoEat.eat !== 'function') {
    return session.eat(item);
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
  // 写后核对：吃一口后该食物数量应减少 1（创造模式不掉消耗，跳过）。
  let countAfter = countOf(bot, chosen.name);
  if (gameMode !== 'creative') {
    const deadline = Date.now() + 600;
    while (countAfter >= countBefore && Date.now() < deadline) {
      await sleep(50);
      countAfter = countOf(bot, chosen.name);
    }
    if (countAfter >= countBefore) {
      throw new TaskError('verification_failed', '进食后食物数量未减少', {
        item: chosen.name, before: countBefore, after: countAfter,
      });
    }
  }
  return {
    ate: { name: chosen.name, count: 1 },
    via: 'auto-eat',
    food_before: foodBefore,
    food_after: typeof bot.food === 'number' ? bot.food : null,
  };
}

module.exports = { eat, ALWAYS_CONSUMABLES };
