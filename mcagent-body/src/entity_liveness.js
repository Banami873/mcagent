'use strict';

// 来源：Embark-Ai（https://github.com/Syrthax/Embark-Ai），提交 67734237187315b668204df94d98be9a1ff2f149
// Copyright (c) 2026 Sarthak G，MIT License（见仓库 LICENSE；上游 package.json 写 ISC，以 LICENSE 为准）
// 本项目改动：ESM/风格改为 CommonJS 与字符串日志；位置有效性补充世界边界校验（沿用我方原有范围）；
// 阈值与时钟可注入以便定向测试；导出 isValidVec / isValidPosition 供位置守护与环境扫描共用。

const TRANSIENT_MS = 500;
const CACHE_MAX_MS = 5000;
const FATAL_THRESHOLD_MS = 8000;
const DESYNC_HARD_MS = 5000;

const DEFAULT_WORLD_LIMIT = 30000000;
const DEFAULT_MIN_Y = -2048;
const DEFAULT_MAX_Y = 4096;

const STATES = Object.freeze({
  LIVE_VALID: 'LIVE_VALID',
  LIVE_TRANSIENT_INVALID: 'LIVE_TRANSIENT_INVALID',
  LIVE_STALE_USING_CACHE: 'LIVE_STALE_USING_CACHE',
  LIVE_RECOVERING: 'LIVE_RECOVERING',
  LIVE_FATAL: 'LIVE_FATAL',
});

function isFiniteNumber(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

function isValidVec(v) {
  return v != null
    && isFiniteNumber(v.x) && isFiniteNumber(v.y) && isFiniteNumber(v.z);
}

function normalizeLimits(options = {}) {
  return {
    worldLimit: isFiniteNumber(options.worldLimit) && options.worldLimit > 0
      ? options.worldLimit : DEFAULT_WORLD_LIMIT,
    minY: isFiniteNumber(options.minY) ? options.minY : DEFAULT_MIN_Y,
    maxY: isFiniteNumber(options.maxY) ? options.maxY : DEFAULT_MAX_Y,
  };
}

function isValidPosition(pos, options = {}) {
  if (!isValidVec(pos)) return false;
  const limits = normalizeLimits(options);
  return Math.abs(pos.x) <= limits.worldLimit
    && Math.abs(pos.z) <= limits.worldLimit
    && pos.y >= limits.minY && pos.y <= limits.maxY;
}

function logLine(log, msg) {
  if (typeof log === 'function') log(msg);
}

function createEntityLivenessMonitor(bot, log, options = {}) {
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const transientMs = isFiniteNumber(options.transientMs) ? options.transientMs : TRANSIENT_MS;
  const cacheMaxMs = isFiniteNumber(options.cacheMaxMs) ? options.cacheMaxMs : CACHE_MAX_MS;
  const fatalThresholdMs = isFiniteNumber(options.fatalThresholdMs) ? options.fatalThresholdMs : FATAL_THRESHOLD_MS;
  const desyncHardMs = isFiniteNumber(options.desyncHardMs) ? options.desyncHardMs : DESYNC_HARD_MS;
  const limits = normalizeLimits(options);

  let currentState = STATES.LIVE_VALID;
  let lastValidPos = null;
  let lastValidAt = null;
  let invalidSince = null;

  function tick() {
    const livePos = bot && bot.entity && bot.entity.position;
    const now = nowFn();

    if (isValidPosition(livePos, limits)) {
      const wasInvalid = currentState !== STATES.LIVE_VALID;
      const recoveredAfterMs = invalidSince != null ? now - invalidSince : null;
      lastValidPos = { x: livePos.x, y: livePos.y, z: livePos.z };
      lastValidAt = now;
      invalidSince = null;
      if (wasInvalid) {
        logLine(log, `liveness_state_change from=${currentState} to=${STATES.LIVE_VALID} recoveredAfterMs=${recoveredAfterMs}`);
      }
      currentState = STATES.LIVE_VALID;
      return;
    }

    if (invalidSince == null) invalidSince = now;
    const invalidMs = now - invalidSince;
    const cacheAgeMs = lastValidAt !== null ? now - lastValidAt : Infinity;

    let next;
    if (invalidMs < transientMs) {
      next = STATES.LIVE_TRANSIENT_INVALID;
    } else if (cacheAgeMs < cacheMaxMs) {
      next = STATES.LIVE_STALE_USING_CACHE;
    } else if (invalidMs < fatalThresholdMs) {
      next = STATES.LIVE_RECOVERING;
    } else {
      next = STATES.LIVE_FATAL;
    }

    if (next !== currentState) {
      logLine(log, `liveness_state_change from=${currentState} to=${next} invalidMs=${invalidMs} cacheAgeMs=${cacheAgeMs}`);
      currentState = next;
    }
  }

  function getBestPosition() {
    const livePos = bot && bot.entity && bot.entity.position;
    if (isValidPosition(livePos, limits)) {
      return { pos: { x: livePos.x, y: livePos.y, z: livePos.z }, source: 'live' };
    }
    if (lastValidPos) {
      const cacheAgeMs = lastValidAt !== null ? nowFn() - lastValidAt : Infinity;
      if (cacheAgeMs < cacheMaxMs) return { pos: lastValidPos, source: 'cached' };
      return { pos: lastValidPos, source: 'unknown' };
    }
    return null;
  }

  function getState() { return currentState; }
  function getCachedPos() { return lastValidPos; }
  function getCachedAge() { return lastValidAt !== null ? nowFn() - lastValidAt : Infinity; }
  function getInvalidMs() { return invalidSince != null ? nowFn() - invalidSince : 0; }
  function isDesynced() {
    return invalidSince != null && (nowFn() - invalidSince) > desyncHardMs;
  }

  return { tick, getState, getBestPosition, getCachedPos, getCachedAge, getInvalidMs, isDesynced, STATES };
}

module.exports = {
  createEntityLivenessMonitor,
  isValidVec,
  isValidPosition,
  isFiniteNumber,
  normalizeLimits,
  STATES,
  TRANSIENT_MS,
  CACHE_MAX_MS,
  FATAL_THRESHOLD_MS,
  DESYNC_HARD_MS,
};
