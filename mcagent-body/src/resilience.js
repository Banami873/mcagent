'use strict';

// 身体韧性基础模块：实体状态检查与位置修复、恢复动作仲裁。
// 这里只做确定性判断与状态记录；连接、移动、任务等动作由 Session / 自保反射执行。

const DEFAULT_WORLD_LIMIT = 30000000;
const DEFAULT_MIN_Y = -2048;
const DEFAULT_MAX_Y = 4096;
const DEFAULT_HISTORY_LIMIT = 20;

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

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function inBounds(x, y, z, limits) {
  return isFiniteNumber(x) && isFiniteNumber(y) && isFiniteNumber(z)
    && Math.abs(x) <= limits.worldLimit
    && Math.abs(z) <= limits.worldLimit
    && y >= limits.minY && y <= limits.maxY;
}

function normalizeLimits(options = {}) {
  return {
    worldLimit: isFiniteNumber(options.worldLimit) && options.worldLimit > 0
      ? options.worldLimit : DEFAULT_WORLD_LIMIT,
    minY: isFiniteNumber(options.minY) ? options.minY : DEFAULT_MIN_Y,
    maxY: isFiniteNumber(options.maxY) ? options.maxY : DEFAULT_MAX_Y,
  };
}

// 检查 bot 实体是否可继续用于寻路与任务：实体存在、位置/朝向/速度均为有限值且在合理范围。
function inspectEntity(bot, options = {}) {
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
  if (entity.velocity !== undefined) {
    const v = entity.velocity;
    if (!v || typeof v !== 'object'
      || !isFiniteNumber(v.x) || !isFiniteNumber(v.y) || !isFiniteNumber(v.z)) {
      issues.push('velocity_invalid');
    }
  }
  return { ok: issues.length === 0, issues, entity };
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

// 修复非法实体状态：位置类问题重置到 fallback（最近安全位置/重生点），朝向与速度非法时归零或恢复。
// 只重置出问题的部分；返回修复前后快照供日志与状态记录。
function repairEntity(bot, options = {}) {
  const check = inspectEntity(bot, options);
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
  let anchor = null;
  if (positionBad) {
    anchor = fallback || { x: 0, y: 64, z: 0 };
    const next = writeVector(entity.position, anchor.x, anchor.y, anchor.z);
    if (entity.position !== next) entity.position = next;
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
    ...(positionBad ? { source: fallback ? 'safe_anchor' : 'default' } : {}),
  };
}

function viewRecovery(entry) {
  if (!entry) return null;
  return {
    token: entry.token,
    action: entry.action,
    key: entry.key,
    priority: entry.priority,
    reason: entry.reason,
    since: entry.since,
    updated_at: entry.updated_at,
    ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
  };
}

// 恢复仲裁入口：同一时刻只允许一个恢复动作持有身体；高优先级可抢占低优先级，
// 同动作同 key 视为续期（不重复抢占）。任务抢占等观察型事件走 record 记录到同一流水。
function createRecoveryArbiter(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = typeof options.log === 'function' ? options.log : () => {};
  const historyLimit = Number.isInteger(options.historyLimit) && options.historyLimit > 0
    ? options.historyLimit : DEFAULT_HISTORY_LIMIT;
  let active = null;
  let last = null;
  let seq = 0;
  const history = [];

  function pushHistory(entry) {
    history.push(entry);
    while (history.length > historyLimit) history.shift();
  }

  function acquire(action, opts = {}) {
    if (!action || typeof action !== 'string') throw new Error('recovery action is required');
    const priority = isFiniteNumber(opts.priority) ? opts.priority : 0;
    const reason = opts.reason === undefined || opts.reason === null ? null : String(opts.reason);
    const key = opts.key ? String(opts.key) : action;
    const nowMs = now();
    if (active) {
      if (active.action === action && active.key === key) {
        active.priority = priority;
        active.reason = reason;
        active.updated_at = nowMs;
        return { accepted: true, reentrant: true, token: active.token, active: viewRecovery(active) };
      }
      if (priority > active.priority) {
        const prev = active;
        active = null;
        if (typeof prev.onPreempt === 'function') {
          try {
            prev.onPreempt({ by: action, priority, reason });
          } catch (err) {
            log(`recovery preempt hook failed: ${err && err.message ? err.message : String(err)}`);
          }
        }
        const preempted = viewRecovery(prev);
        last = { ...preempted, kind: 'preempted', preempted_by: action, at: nowMs };
        pushHistory(last);
        log(`recovery preempted ${prev.action} by ${action} (${priority} > ${prev.priority})`);
      } else {
        return { accepted: false, blockedBy: viewRecovery(active) };
      }
    }
    seq += 1;
    const entry = {
      token: `${action}#${seq}`,
      action,
      key,
      priority,
      reason,
      since: nowMs,
      updated_at: nowMs,
      onPreempt: typeof opts.onPreempt === 'function' ? opts.onPreempt : null,
      ...(opts.detail !== undefined ? { detail: opts.detail } : {}),
    };
    active = entry;
    const viewed = viewRecovery(entry);
    last = { ...viewed, kind: 'acquired', at: nowMs };
    pushHistory(last);
    log(`recovery acquire ${action}${reason ? ` (${reason})` : ''} priority=${priority}`);
    return { accepted: true, token: entry.token, active: viewed };
  }

  function release(token) {
    if (!active || !token) return false;
    if (active.token !== token) return false;
    const entry = active;
    active = null;
    last = { ...viewRecovery(entry), kind: 'released', at: now() };
    pushHistory(last);
    return true;
  }

  function record(action, opts = {}) {
    if (!action || typeof action !== 'string') throw new Error('recovery action is required');
    const entry = {
      token: null,
      action,
      key: opts.key ? String(opts.key) : action,
      priority: isFiniteNumber(opts.priority) ? opts.priority : null,
      reason: opts.reason === undefined || opts.reason === null ? null : String(opts.reason),
      since: now(),
      updated_at: now(),
      kind: 'record',
      ...(opts.detail !== undefined ? { detail: opts.detail } : {}),
    };
    last = { ...entry, at: entry.since };
    pushHistory(last);
    return last;
  }

  function releaseAll(reason = 'reset') {
    if (!active) return false;
    const entry = active;
    active = null;
    last = { ...viewRecovery(entry), kind: 'released', reason, at: now() };
    pushHistory(last);
    return true;
  }

  function status() {
    return {
      active: viewRecovery(active),
      last,
      history: history.slice(),
    };
  }

  return { acquire, release, releaseAll, record, status };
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
  const position = pos && [pos.x, pos.y, pos.z].every(isFiniteNumber)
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
  DEFAULT_WORLD_LIMIT,
  DEFAULT_MIN_Y,
  DEFAULT_MAX_Y,
  inspectEntity,
  repairEntity,
  describeAttacker,
  createRecoveryArbiter,
};
