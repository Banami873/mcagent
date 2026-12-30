'use strict';

// L1 attack：优先用 @nxg-org/mineflayer-custom-pvp 的 bot.swordpvp.attack（走位、跳劈、连击、
// 受击后撤用插件默认打法）；插件不可用时退回 mineflayer 内置 bot.attack 轮询。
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

async function swordPvpRun(bot, entity, opts) {
  const { signal, timeoutMs, intervalMs, findEntity } = opts;
  const sp = bot && bot.swordpvp;
  if (!sp || typeof sp.attack !== 'function') {
    throw new TaskError('capability_unavailable', '高级 PvP 插件不可用');
  }
  const stop = async () => {
    try {
      if (typeof sp.stop === 'function') await sp.stop();
    } catch (_) {
      // 停止失败不掩盖取消结果
    }
  };
  let swings = 0;
  const onAttack = () => { swings += 1; };
  const canListen = typeof sp.on === 'function' && typeof sp.off === 'function';
  if (canListen) sp.on('attackedTarget', onAttack);
  // 击杀瞬间目标实体先消失；若此时自保已中止会走 catch，按击杀回报而不是取消。
  const killedOnClear = () => {
    if (!signal || !signal.aborted || signal.reason !== 'clear') return false;
    const cur = findEntity ? findEntity() : entity;
    return isDead(cur);
  };
  try {
    try {
      await sp.attack(entity);
    } catch (err) {
      throw new TaskError('capability_unavailable', `攻击启动失败: ${err && err.message ? err.message : 'unknown'}`);
    }
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (signal && signal.aborted) break;
      const cur = findEntity ? findEntity() : entity;
      if (isDead(cur)) {
        await stop();
        return { killed: true, swings, via: 'pvp' };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleepAbortable(Math.min(intervalMs, remaining), signal);
    }
  } catch (err) {
    await stop();
    if (killedOnClear()) return { killed: true, swings, via: 'pvp' };
    throw err;
  } finally {
    if (canListen) sp.off('attackedTarget', onAttack);
  }
  await stop();
  if (signal && signal.aborted) {
    if (killedOnClear()) return { killed: true, swings, via: 'pvp' };
    throw new TaskError('cancelled', '原语已取消');
  }
  throw new TaskError('target_alive', '攻击超时目标仍存活', { swings });
}

async function attackWithSwordPvp(bot, entity, opts) {
  // 反击期间暂停自动进食：mineflayer-auto-eat 会在被击中时切到食物占住主手，挥击会变成拿食物砍。
  const ae = bot && bot.autoEat;
  const hadAuto = Boolean(ae && ae.enabled && typeof ae.disableAuto === 'function');
  if (hadAuto) {
    try { ae.disableAuto(); } catch (_) { /* ignore */ }
  }
  try {
    return await swordPvpRun(bot, entity, opts);
  } finally {
    if (hadAuto && typeof ae.enableAuto === 'function') {
      try { ae.enableAuto(); } catch (_) { /* ignore */ }
    }
  }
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
  if (bot.swordpvp && typeof bot.swordpvp.attack === 'function') {
    return attackWithSwordPvp(bot, entity, opts);
  }
  if (typeof bot.attack !== 'function') {
    throw new TaskError('capability_unavailable', '执行器不支持攻击');
  }
  return attackWithBuiltin(bot, entity, opts);
}

module.exports = { attack, sleepAbortable };
