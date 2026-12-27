'use strict';

// 来源：Embark-Ai（https://github.com/Syrthax/Embark-Ai），提交 67734237187315b668204df94d98be9a1ff2f149
// Copyright (c) 2026 Sarthak G，MIT License（见仓库 LICENSE；上游 package.json 写 ISC，以 LICENSE 为准）
// 本项目改动：CommonJS 化与字符串日志；轮询器自行推进 liveness.tick()，保证独立于会话看门狗也能判定；
// 去掉上报失败时的 bot.quit() 兜底（本项目退出/重连只由恢复仲裁执行）；返回 stop() 便于断线清理。

const CHECK_INTERVAL_MS = 1000;

function createFatalDesyncRecovery(bot, liveness, log, onDesync, options = {}) {
  const intervalMs = Number.isFinite(options.intervalMs) && options.intervalMs > 0
    ? options.intervalMs : CHECK_INTERVAL_MS;
  const setIntervalFn = typeof options.setInterval === 'function' ? options.setInterval : setInterval;
  const clearIntervalFn = typeof options.clearInterval === 'function' ? options.clearInterval : clearInterval;
  let reported = false;

  function check() {
    if (reported) return;
    try {
      if (liveness && typeof liveness.tick === 'function') liveness.tick();
    } catch (_) {
      // liveness tick 失败按未失同步处理，下一轮再判
      return;
    }
    if (!liveness || typeof liveness.isDesynced !== 'function' || !liveness.isDesynced()) return;
    reported = true;
    stop();
    const ctx = {
      source: 'fatal_desync',
      invalidMs: liveness.getInvalidMs(),
      cachedPos: liveness.getCachedPos(),
      livenessState: liveness.getState(),
    };
    if (typeof log === 'function') {
      log(`fatal_desync_quit invalidMs=${ctx.invalidMs} livenessState=${ctx.livenessState}`);
    }
    try {
      onDesync(ctx);
    } catch (err) {
      if (typeof log === 'function') {
        log(`fatal_desync_report_error ${err && err.message ? err.message : String(err)}`);
      }
    }
  }

  let interval = setIntervalFn(check, intervalMs);
  if (interval && typeof interval.unref === 'function') interval.unref();

  function stop() {
    if (interval != null) {
      clearIntervalFn(interval);
      interval = null;
    }
  }

  return { get interval() { return interval; }, stop, hasReported: () => reported, check };
}

module.exports = { createFatalDesyncRecovery, CHECK_INTERVAL_MS };
