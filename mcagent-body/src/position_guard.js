'use strict';

// 来源：Embark-Ai（https://github.com/Syrthax/Embark-Ai），提交 67734237187315b668204df94d98be9a1ff2f149
// Copyright (c) 2026 Sarthak G，MIT License（见仓库 LICENSE；上游 package.json 写 ISC，以 LICENSE 为准）
// 本项目改动：CommonJS 化；把位置异常从仅 NaN/非有限扩展为同时校验世界边界；修复时支持整格回退锚点
// （供移动入口守卫复用），并支持 onRestore 回调与 stop() 解除监听；连续异常超限时只上报恢复仲裁，
// 不自行退出或重连。

const { isValidVec, isValidPosition, isFiniteNumber } = require('./entity_liveness');

const RECONNECT_AFTER_TICKS = 100;
const DEFAULT_WORLD_LIMIT = 30000000;
const DEFAULT_MIN_Y = -2048;
const DEFAULT_MAX_Y = 4096;

function normalizeLimits(options = {}) {
  return {
    worldLimit: isFiniteNumber(options.worldLimit) && options.worldLimit > 0
      ? options.worldLimit : DEFAULT_WORLD_LIMIT,
    minY: isFiniteNumber(options.minY) ? options.minY : DEFAULT_MIN_Y,
    maxY: isFiniteNumber(options.maxY) ? options.maxY : DEFAULT_MAX_Y,
  };
}

function inBounds(x, y, z, limits) {
  return isFiniteNumber(x) && isFiniteNumber(y) && isFiniteNumber(z)
    && Math.abs(x) <= limits.worldLimit
    && Math.abs(z) <= limits.worldLimit
    && y >= limits.minY && y <= limits.maxY;
}

function normalizeAnchor(anchor, options = {}) {
  if (!anchor || typeof anchor !== 'object') return null;
  const limits = normalizeLimits(options);
  if (!inBounds(anchor.x, anchor.y, anchor.z, limits)) return null;
  const out = { x: anchor.x, y: anchor.y, z: anchor.z };
  if (isFiniteNumber(anchor.yaw)) out.yaw = anchor.yaw;
  if (isFiniteNumber(anchor.pitch)) out.pitch = anchor.pitch;
  return out;
}

function snapshotVector(v) {
  if (!v || typeof v !== 'object') return null;
  return { x: v.x, y: v.y, z: v.z };
}

function writeVector(target, x, y, z) {
  if (target && typeof target.set === 'function') {
    target.set(x, y, z);
    return target;
  }
  if (target && typeof target === 'object') {
    target.x = x;
    target.y = y;
    target.z = z;
    return target;
  }
  return { x, y, z };
}

// 检查 bot 实体是否可继续用于寻路与任务：实体存在、位置在有限值且在世界范围内、朝向/速度有限。
function inspectEntityState(bot, options = {}) {
  const limits = normalizeLimits(options);
  const issues = [];
  const entity = bot && bot.entity;
  if (!entity || typeof entity !== 'object') {
    return { ok: false, issues: ['entity_missing'], entity: null };
  }
  const p = entity.position;
  if (!p || typeof p !== 'object') {
    issues.push('position_missing');
  } else if (!isFiniteNumber(p.x) || !isFiniteNumber(p.y) || !isFiniteNumber(p.z)) {
    issues.push('position_invalid');
  } else if (!inBounds(p.x, p.y, p.z, limits)) {
    issues.push('position_out_of_range');
  }
  if (entity.yaw !== undefined && !isFiniteNumber(entity.yaw)) issues.push('yaw_invalid');
  if (entity.pitch !== undefined && !isFiniteNumber(entity.pitch)) issues.push('pitch_invalid');
  if (entity.velocity !== undefined && !isValidVec(entity.velocity)) issues.push('velocity_invalid');
  return { ok: issues.length === 0, issues, entity };
}

// 修复非法实体状态：位置类问题重置到 fallback（最近合法位置/重生点），朝向与速度非法时归零或恢复。
// partial=true 时只重置出问题的分量（位置守护用）；默认整体重置位置（移动入口用）。
function repairEntityState(bot, options = {}) {
  const check = inspectEntityState(bot, options);
  if (check.ok) return { repaired: false, issues: [], reason: 'ok' };
  if (check.issues.includes('entity_missing')) {
    return { repaired: false, issues: check.issues, reason: 'entity_missing' };
  }
  const entity = check.entity;
  const from = {
    position: snapshotVector(entity.position),
    yaw: entity.yaw,
    pitch: entity.pitch,
    velocity: snapshotVector(entity.velocity),
  };
  const positionBad = check.issues.some((issue) => issue === 'position_missing'
    || issue === 'position_invalid' || issue === 'position_out_of_range');
  const fallback = normalizeAnchor(options.fallback, options);
  let source;
  if (positionBad) {
    const anchor = fallback || { x: 0, y: 64, z: 0 };
    source = fallback ? 'safe_anchor' : 'default';
    if (options.partial && entity.position && typeof entity.position === 'object') {
      const limits = normalizeLimits(options);
      const p = entity.position;
      if (!isFiniteNumber(p.x) || Math.abs(p.x) > limits.worldLimit) p.x = anchor.x;
      if (!isFiniteNumber(p.y) || p.y < limits.minY || p.y > limits.maxY) p.y = anchor.y;
      if (!isFiniteNumber(p.z) || Math.abs(p.z) > limits.worldLimit) p.z = anchor.z;
    } else {
      const next = writeVector(entity.position, anchor.x, anchor.y, anchor.z);
      if (entity.position !== next) entity.position = next;
    }
  }
  if (check.issues.includes('yaw_invalid')) {
    entity.yaw = isFiniteNumber(options.fallback && options.fallback.yaw) ? options.fallback.yaw : 0;
  }
  if (check.issues.includes('pitch_invalid')) {
    entity.pitch = isFiniteNumber(options.fallback && options.fallback.pitch) ? options.fallback.pitch : 0;
  }
  if (check.issues.includes('velocity_invalid')) {
    if (!entity.velocity || typeof entity.velocity !== 'object') {
      entity.velocity = { x: 0, y: 0, z: 0 };
    } else if (options.partial) {
      const v = entity.velocity;
      if (!isFiniteNumber(v.x)) v.x = 0;
      if (!isFiniteNumber(v.y)) v.y = 0;
      if (!isFiniteNumber(v.z)) v.z = 0;
    } else {
      writeVector(entity.velocity, 0, 0, 0);
    }
  }
  return {
    repaired: true,
    issues: check.issues,
    from,
    to: {
      position: snapshotVector(entity.position),
      yaw: entity.yaw,
      pitch: entity.pitch,
      velocity: snapshotVector(entity.velocity),
    },
    ...(positionBad ? { source } : {}),
  };
}

function createPositionGuard(bot, liveness, log, recoveryEngine, options = {}) {
  const reconnectAfterTicks = isFiniteNumber(options.reconnectAfterTicks)
    ? options.reconnectAfterTicks : RECONNECT_AFTER_TICKS;
  const limits = normalizeLimits(options);
  const onRestore = typeof options.onRestore === 'function' ? options.onRestore : null;
  let restoreCount = 0;
  let consecutiveBad = 0;
  let reconnectRequested = false;

  function handler() {
    const e = bot && bot.entity;
    if (!e) return;
    const p = e.position;
    const v = e.velocity;

    const pBad = !p || !isValidPosition(p, limits);
    const vBad = !!v && !isValidVec(v);
    if (!pBad && !vBad) {
      consecutiveBad = 0;
      reconnectRequested = false;
      return;
    }

    consecutiveBad += 1;

    let restoredTo = null;
    if (pBad) {
      const cached = liveness.getCachedPos();
      if (!cached) return;
      restoredTo = cached;
    }

    // 位置修复也是恢复动作：走恢复仲裁（优先级默认 1100，高于自保撤离、低于死亡），
    // 被更高优先级挡住时本次不修，等下一次物理 tick 再试。
    let token = null;
    if (recoveryEngine && typeof recoveryEngine.acquire === 'function') {
      const priority = isFiniteNumber(options.positionRepairPriority)
        ? options.positionRepairPriority : 1100;
      const decision = recoveryEngine.acquire('position_repair', {
        priority,
        reason: pBad ? 'position_invalid' : 'velocity_invalid',
        key: 'position_repair',
        detail: { source: 'position_guard' },
      });
      if (!decision || decision.accepted !== true) return;
      token = decision.token || null;
    }

    try {
      if (pBad) {
        const ePos = e.position;
        if (!ePos || typeof ePos !== 'object') {
          e.position = { x: restoredTo.x, y: restoredTo.y, z: restoredTo.z };
        } else {
          if (!isFiniteNumber(ePos.x) || Math.abs(ePos.x) > limits.worldLimit) ePos.x = restoredTo.x;
          if (!isFiniteNumber(ePos.y) || ePos.y < limits.minY || ePos.y > limits.maxY) ePos.y = restoredTo.y;
          if (!isFiniteNumber(ePos.z) || Math.abs(ePos.z) > limits.worldLimit) ePos.z = restoredTo.z;
        }
      }
      if (vBad && v) {
        if (!isFiniteNumber(v.x)) v.x = 0;
        if (!isFiniteNumber(v.y)) v.y = 0;
        if (!isFiniteNumber(v.z)) v.z = 0;
      }
    } finally {
      if (token && recoveryEngine && typeof recoveryEngine.release === 'function') {
        recoveryEngine.release(token);
      }
    }

    restoreCount += 1;
    if (restoreCount === 1 || restoreCount % 20 === 0) {
      if (typeof log === 'function') {
        log(`position_guard_restored restoreCount=${restoreCount} consecutiveBad=${consecutiveBad} pBad=${pBad} vBad=${vBad} restoredTo=${restoredTo ? `${restoredTo.x},${restoredTo.y},${restoredTo.z}` : 'none'}`);
      }
    }
    if (onRestore) {
      try {
        onRestore({
          restore_count: restoreCount,
          consecutive_bad: consecutiveBad,
          p_bad: pBad,
          v_bad: vBad,
          from: { position: restoredTo ? null : snapshotVector(e.position), velocity: snapshotVector(v) },
          to: { position: snapshotVector(e.position), velocity: snapshotVector(v) },
          restored_to: restoredTo,
        });
      } catch (err) {
        if (typeof log === 'function') log(`position_guard_onRestore_failed ${err && err.message ? err.message : String(err)}`);
      }
    }

    if (consecutiveBad > reconnectAfterTicks && !reconnectRequested) {
      reconnectRequested = true;
      if (typeof log === 'function') {
        log(`position_guard_giving_up consecutiveBad=${consecutiveBad} restoreCount=${restoreCount}`);
      }
      try {
        if (recoveryEngine && typeof recoveryEngine.report === 'function') {
          recoveryEngine.report('DESYNC', { source: 'position_guard_unrecoverable', consecutiveBad });
        }
      } catch (_) {
        // 上报失败不在此处直接退出；恢复仲裁仍由上层负责
      }
    }
  }

  if (bot && typeof bot.on === 'function') bot.on('physicsTick', handler);

  function stop() {
    if (bot && typeof bot.removeListener === 'function') {
      try { bot.removeListener('physicsTick', handler); } catch (_) { /* ignore */ }
    }
  }

  return { getRestoreCount: () => restoreCount, stop };
}

module.exports = {
  createPositionGuard,
  inspectEntityState,
  repairEntityState,
  normalizeAnchor,
  RECONNECT_AFTER_TICKS,
};
