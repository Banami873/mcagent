'use strict';

// L1 collect：优先用 mineflayer-collectblock 的 bot.collectBlock.collect（接近→拾取）；
// 插件不可用时退回 session.move 逐掉落接近（T2 旧行为）。

const { TaskError } = require('../tasks/errors');

function distanceBetween(a, b) {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2);
}

function abortError(signal) {
  const reason = signal && signal.aborted ? signal.reason : null;
  if (reason === 'preempted') return new TaskError('preempted', '原语被抢占');
  if (reason === 'timeout') return new TaskError('timeout', '原语超时');
  return new TaskError('cancelled', '原语已取消');
}

async function collectDrops(bot, session, opts) {
  const { center, radius, count, timeoutMs, signal, listDrops } = opts;
  const deadline = Date.now() + timeoutMs;
  if (signal && signal.aborted) throw abortError(signal);

  if (bot.collectBlock && typeof bot.collectBlock.collect === 'function'
    && bot.pathfinder && bot.tool) {
    const targets = listDrops().slice(0, count);
    if (targets.length === 0) return { collected: [], via: 'collectblock' };
    const onAbort = () => {
      try {
        if (typeof bot.collectBlock.cancelTask === 'function') bot.collectBlock.cancelTask();
      } catch (_) {
        // ignore
      }
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
      await bot.collectBlock.collect(targets, { append: false });
    } catch (err) {
      if (signal && signal.aborted) throw abortError(signal);
      const name = err && err.name;
      if (name === 'PathStopped') throw new TaskError('cancelled', '拾取被中止');
      if (name === 'NoPath' || /no path/i.test(String(err && err.message))) {
        throw new TaskError('no_path', '无法到达掉落物');
      }
      throw new TaskError('verification_failed', `拾取失败: ${err && err.message ? err.message : 'unknown'}`);
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    if (signal && signal.aborted) throw abortError(signal);
    const remaining = new Set(listDrops().map((e) => String(e.id)));
    const collected = targets.filter((e) => !remaining.has(String(e.id))).map((e) => e.id);
    return { collected, via: 'collectblock' };
  }

  // 回退：逐个靠近掉落物（旧实现）
  const collected = [];
  const visited = new Set();
  for (let n = 0; n < count; n += 1) {
    if (signal && signal.aborted) throw abortError(signal);
    if (Date.now() >= deadline) break;
    const drops = listDrops().filter((e) => !visited.has(String(e.id)));
    if (drops.length === 0) break;
    const botPos = bot.entity && bot.entity.position ? bot.entity.position : center;
    drops.sort((a, b) => distanceBetween(a.position, botPos) - distanceBetween(b.position, botPos));
    const target = drops[0];
    visited.add(String(target.id));
    const remaining = Math.max(200, deadline - Date.now());
    await session.move({
      x: target.position.x,
      y: target.position.y,
      z: target.position.z,
      range: 1,
      timeout_ms: Math.min(remaining, 5000),
      request_id: `collect:${target.id}`,
    });
    if (signal && signal.aborted) throw abortError(signal);
    const still = listDrops().some((e) => String(e.id) === String(target.id));
    if (!still) collected.push(target.id);
  }
  return { collected, via: 'move' };
}

module.exports = { collectDrops };
