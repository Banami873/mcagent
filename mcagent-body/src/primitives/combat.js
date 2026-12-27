'use strict';

// L1 attack：优先用 mineflayer-pvp 的 bot.pvp.attack（自动跟随与攻击间隔）；
// 插件不可用时退回 mineflayer 内置 bot.attack 轮询（与 T2 旧实现一致）。
// 玩家/非敌对/越界拒止与写后核对仍由 capabilities 外壳负责。

const { TaskError } = require('../tasks/errors');

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(signal.reason === 'preempted'
        ? new TaskError('preempted', '原语被抢占')
        : signal.reason === 'timeout' ? new TaskError('timeout', '原语超时') : new TaskError('cancelled', '原语已取消'));
      return;
    }
    let timer = null;
    const onAbort = () => {
      clearTimeout(timer);
      reject(new TaskError('cancelled', '原语已取消'));
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isDead(entity) {
  return !entity || entity.dead === true || (typeof entity.health === 'number' && entity.health <= 0);
}

async function attackWithPvp(bot, entity, opts) {
  const { signal, timeoutMs, intervalMs } = opts;
  const stop = async () => {
    try {
      if (bot.pvp && typeof bot.pvp.stop === 'function') await bot.pvp.stop();
    } catch (_) {
      // 停止失败不掩盖取消结果
    }
  };
  // 击杀瞬间目标实体先消失，自保会先以 clear 中止在途攻击；此时按击杀回报而不是取消。
  const killedOnClear = () => {
    if (!signal || !signal.aborted || signal.reason !== 'clear') return false;
    const cur = opts.findEntity ? opts.findEntity() : entity;
    return isDead(cur);
  };
  try {
    await bot.pvp.attack(entity);
  } catch (err) {
    throw new TaskError('capability_unavailable', `攻击启动失败: ${err && err.message ? err.message : 'unknown'}`);
  }
  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      if (signal && signal.aborted) break;
      const cur = opts.findEntity ? opts.findEntity() : entity;
      if (isDead(cur)) {
        await stop();
        return { killed: true, via: 'pvp' };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleepAbortable(Math.min(intervalMs, remaining), signal);
    }
  } catch (err) {
    if (killedOnClear()) {
      await stop();
      return { killed: true, via: 'pvp' };
    }
    await stop();
    throw err;
  }
  await stop();
  if (signal && signal.aborted) {
    if (killedOnClear()) return { killed: true, via: 'pvp' };
    throw new TaskError('cancelled', '原语已取消');
  }
  throw new TaskError('target_alive', '攻击超时目标仍存活');
}

async function attackWithBuiltin(bot, entity, opts) {
  const { signal, timeoutMs, intervalMs, findEntity, checkRange } = opts;
  const deadline = Date.now() + timeoutMs;
  let swings = 0;
  const current = () => (findEntity ? findEntity() : entity);
  for (;;) {
    const cur = current();
    if (isDead(cur)) return { killed: true, swings, via: 'builtin' };
    if (signal && signal.aborted) {
      if (signal.reason === 'clear' && isDead(current())) return { killed: true, swings, via: 'builtin' };
      const reason = signal.reason;
      if (reason === 'preempted') throw new TaskError('preempted', '原语被抢占');
      if (reason === 'timeout') throw new TaskError('timeout', '原语超时');
      throw new TaskError('cancelled', '原语已取消');
    }
    if (checkRange) checkRange(cur, swings);
    bot.attack(cur);
    swings += 1;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      await sleepAbortable(Math.min(intervalMs, remaining), signal);
    } catch (err) {
      if (signal && signal.aborted && signal.reason === 'clear' && isDead(current())) {
        return { killed: true, swings, via: 'builtin' };
      }
      throw err;
    }
  }
  throw new TaskError('target_alive', '攻击超时目标仍存活', { swings });
}

function attack(bot, entity, opts = {}) {
  if (bot.pvp && typeof bot.pvp.attack === 'function') {
    return attackWithPvp(bot, entity, opts);
  }
  if (typeof bot.attack !== 'function') {
    throw new TaskError('capability_unavailable', '执行器不支持攻击');
  }
  return attackWithBuiltin(bot, entity, opts);
}

module.exports = { attack, sleepAbortable };
