'use strict';

// L1 eat：优先用 mineflayer-auto-eat 的 bot.autoEat.eat（自动挑食物/进食动画）；
// 插件不可用时退回 session.eat（mineflayer 内置 consume，旧行为）。
// 自动进食反射由 session 在 spawn 后通过 autoEat.enableAuto() 开启。

const { TaskError } = require('../tasks/errors');

async function eat(bot, session, item, opts = {}) {
  if (bot.autoEat && typeof bot.autoEat.eat === 'function') {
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
      await bot.autoEat.eat(item ? { food: item } : {});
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
      throw new TaskError('capability_unavailable', `进食失败: ${msg}`);
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    return { ate: { name: item || null }, via: 'auto-eat' };
  }
  return session.eat(item);
}

module.exports = { eat };
