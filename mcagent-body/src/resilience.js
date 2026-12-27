'use strict';

// 韧性兼容入口：旧的实体检查/修复/恢复仲裁职责已改由 Embark-Ai 改写模块承担
// （position_guard.js、entity_liveness.js、recovery_engine.js 等，提交 67734237，MIT，
// Copyright (c) 2026 Sarthak G）；本文件保留对外导出名与攻击者描述工具。

const {
  inspectEntityState,
  repairEntityState,
} = require('./position_guard');
const {
  createEntityLivenessMonitor,
  isValidVec,
  isValidPosition,
} = require('./entity_liveness');
const { createRecoveryEngine } = require('./recovery_engine');
const { createPositionGuard } = require('./position_guard');
const { createFatalDesyncRecovery } = require('./fatal_desync_recovery');
const { createHealthIntegrityWatchdog } = require('./health_integrity_watchdog');
const { createLocomotionRecovery } = require('./locomotion_recovery');
const { createEnvironmentPerception } = require('./environment_perception');

// 恢复动作优先级带：数字越大越优先，高优先级可抢占低优先级。
const RECOVERY_PRIORITIES = Object.freeze({
  death: 1200,
  watchdog_reconnect: 1150,
  position_repair: 1100,
  self_defense_safety: 1000,
  self_defense_preserve: 900,
  self_defense_defense: 800,
  player_evade: 800,
  task_preempt: 500,
});

function inspectEntity(bot, options = {}) {
  return inspectEntityState(bot, options);
}

function repairEntity(bot, options = {}) {
  return repairEntityState(bot, options);
}

// 兼容导出：返回同一恢复引擎的优先级租约接口（无回调时仅做仲裁记录）。
function createRecoveryArbiter(options = {}) {
  return createRecoveryEngine({
    log: options.log,
    now: options.now,
    historyLimit: options.historyLimit,
  });
}

function roundCoord(v) {
  return Number(v.toFixed(2));
}

// 从受击事件的 source 实体提取攻击者信息；玩家按 username / players 映射识别，环境伤害返回 null。
function describeAttacker(bot, source) {
  if (!source || typeof source !== 'object') return null;
  const players = bot && bot.players && typeof bot.players === 'object' ? bot.players : {};
  let playerName = null;
  if (typeof source.username === 'string' && source.username) playerName = source.username;
  if (!playerName) {
    for (const [name, pl] of Object.entries(players)) {
      if (!pl) continue;
      if (pl.entity === source || (source.id !== undefined && source.id !== null
        && pl.entity && pl.entity.id !== undefined && pl.entity.id === source.id)) {
        playerName = name;
        break;
      }
    }
  }
  const isPlayer = Boolean(playerName || source.type === 'player');
  if (!playerName && isPlayer) playerName = source.name || source.displayName || 'unknown';
  const name = playerName || source.name || source.displayName || 'unknown';
  const pos = source.position;
  const position = pos && [pos.x, pos.y, pos.z].every((v) => typeof v === 'number' && Number.isFinite(v))
    ? { x: roundCoord(pos.x), y: roundCoord(pos.y), z: roundCoord(pos.z) }
    : null;
  return {
    id: source.id ?? null,
    name: String(name),
    type: source.type || null,
    is_player: isPlayer,
    position,
  };
}

module.exports = {
  RECOVERY_PRIORITIES,
  inspectEntity,
  repairEntity,
  describeAttacker,
  createRecoveryArbiter,
  createRecoveryEngine,
  createEntityLivenessMonitor,
  createPositionGuard,
  createFatalDesyncRecovery,
  createHealthIntegrityWatchdog,
  createLocomotionRecovery,
  createEnvironmentPerception,
  isValidVec,
  isValidPosition,
};
