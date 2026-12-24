'use strict';

// L1 collect：优先用 mineflayer-collectblock 的 bot.collectBlock.collect（接近→拾取）；
// 它对悬浮的物品实体常卡在 GoalFollow(range=0) 到不了，失败/超时/没捡到时回退到
// “走到实体所在格等自动拾取”（session.move 逐掉落接近，T2 旧行为）。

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

  const gone = (id) => !listDrops().some((e) => String(e.id) === String(id));

  // 走近拾取：物品实体悬浮在方块上方，直接走到实体所在格等自动拾取（最多等 900ms），
  // 没捡到再贴近一次（range 0）。已确认消失的跳过。
  const approach = async (skipIds) => {
    const collected = [];
    const visited = new Set(skipIds || []);
    for (let n = 0; n < count; n += 1) {
      if (signal && signal.aborted) throw abortError(signal);
      if (Date.now() >= deadline) break;
      const drops = listDrops().filter((e) => !visited.has(String(e.id)));
      if (drops.length === 0) break;
      const botPos = bot.entity && bot.entity.position ? bot.entity.position : center;
      drops.sort((a, b) => distanceBetween(a.position, botPos) - distanceBetween(b.position, botPos));
      const target = drops[0];
      visited.add(String(target.id));
      for (const range of [1, 0]) {
        if (signal && signal.aborted) throw abortError(signal);
        if (gone(target.id)) break;
        const remaining = Math.max(200, deadline - Date.now());
        await session.move({
          x: target.position.x,
          y: target.position.y,
          z: target.position.z,
          range,
          timeout_ms: Math.min(remaining, 5000),
          avoid_water: true,
          request_id: `collect:${target.id}:${range}`,
        });
        if (signal && signal.aborted) throw abortError(signal);
        const waitUntil = Date.now() + 900;
        while (Date.now() < waitUntil && !gone(target.id)) {
          if (signal && signal.aborted) throw abortError(signal);
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
      }
      if (gone(target.id)) collected.push(target.id);
    }
    return collected;
  };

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
    let timer = null;
    let failed = false;
    try {
      // 给 collectBlock 一个短时限；超时就取消并回退走近拾取，避免把整段拾取时限耗光。
      const limitMs = Math.min(1800, Math.max(300, Math.floor(timeoutMs / 2)));
      await Promise.race([
        bot.collectBlock.collect(targets, { append: false }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('collectblock_timeout')), limitMs);
        }),
      ]);
    } catch (err) {
      if (signal && signal.aborted) throw abortError(signal);
      failed = true;
      try {
        if (typeof bot.collectBlock.cancelTask === 'function') bot.collectBlock.cancelTask();
      } catch (_) {
        // ignore
      }
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    if (signal && signal.aborted) throw abortError(signal);
    if (!failed) {
      const remaining = new Set(listDrops().map((e) => String(e.id)));
      const collected = targets.filter((e) => !remaining.has(String(e.id))).map((e) => e.id);
      if (collected.length === targets.length) return { collected, via: 'collectblock' };
      if (collected.length > 0) {
        const more = await approach(targets.map((e) => String(e.id)));
        return { collected: [...collected, ...more], via: 'collectblock+move' };
      }
    }
    // collectBlock 失败或一个都没捡到：回退走近拾取。
  }

  const collected = await approach();
  return { collected, via: 'move' };
}

module.exports = { collectDrops };
