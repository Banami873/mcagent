'use strict';

// 常驻自保反射（G05 / G09 / TASK-FRAMEWORK §7 的 safety / self_preserve / defense 优先级带）。
// 来源说明：自保读取 Embark environmentPerception 扫描结果作为补充数据源（提交 67734237187315b668204df94d98be9a1ff2f149，MIT，Copyright (c) 2026 Sarthak G）。
// 与 autoEat、hazardGuard 并列为 L0/L1 后台：不调用模型、不依赖命令、不依赖任务内核是否在跑。
// 每 checkMs 读真实 bot 状态；发现威胁时先抢占身体（暂停内核任务 + 停在途移动），再走确定性脚本撤离。
// 自动反击骨架（默认关闭，需显式 counterAttack 且能力集含 attack）：复用 capabilities.attack 的
// 玩家/被动生物/攻击距离校验与取消语义，带牵引半径、超时与失败冷却；失败或无法取胜时回退撤离。
// 不挖不放不传送，不改变权限。

const { HOSTILE_MOBS } = require('./capabilities');
const { PRIORITY_BANDS } = require('./tasks/registry');
const { HAZARD_BLOCKS, LIQUID_BLOCKS, WATER_BLOCK_NAMES } = require('./hazard_blocks');

const DEFAULT_CHECK_MS = 200;
const DEFAULT_COOLDOWN_MS = 1000;
const DEFAULT_RESUME_DELAY_MS = 2000; // 威胁解除后观察窗口：连续无威胁这么久才归还原任务
const DEFAULT_HOSTILE_RADIUS = 8;
const DEFAULT_ESCAPE_DISTANCE = 16;
const DEFAULT_LOW_HEALTH = 12;
const DEFAULT_ENGAGE_HEALTH = 14; // 评估反击门槛：生命低于此值不接战
const DEFAULT_CRITICAL_HEALTH = 6;
const DEFAULT_LOW_OXYGEN = 8;
const DEFAULT_OXYGEN_FULL_MS = 15000; // 原版水下 300 tick 耗尽空气，oxygenLevel 量程 0..20
const FALLBACK_SCAN_DEPTH = 64; // fallback 向下找地面时的最大下探格数
const FALLBACK_MAX_DROP = 4; // fallback 落点最多允许比脚底低多少格，更深会把人引向深谷

// 反击评估：武器等级、敌人强度。capacity = 武器强度 * 2 + (生命 - 接战门槛) / 2。
const WEAPON_POWERS = { netherite: 6, diamond: 5, iron: 4, stone: 3, golden: 2, wooden: 2 };
const MOB_STRENGTH = {
  zombie: 2, husk: 2, drowned: 2, spider: 2, cave_spider: 2, silverfish: 2, slime: 2, magma_cube: 2, phantom: 2, vex: 2,
  skeleton: 3, stray: 3, pillager: 3, vindicator: 4, wither_skeleton: 4, evoker: 4, hoglin: 3, zoglin: 4,
  witch: 5, blaze: 5, enderman: 6, piglin_brute: 6, guardian: 5, shulker: 6,
  ravager: 8, elder_guardian: 8, ghast: 6, warden: 40,
};
const CREEPER_STRENGTH = 99; // 苦力怕不近战：爆炸伤害不可控，出现即撤离
const DEFAULT_MOB_STRENGTH = 4;
const DEFAULT_SHORE_SCAN = 8; // 溺水找岸：水平向外扫描的最大半径（格）
const DEFAULT_SHORE_MAX_DROP = 6; // 溺水找岸：岸格最多可比水面低多少格（更低通常是水底，不算岸）
const DEFAULT_ATTACK_TIMEOUT_MS = 5000; // 单次反击最长持续时间（能力层上限 60000）
const DEFAULT_LEASH_RADIUS = 4; // 牵引半径：目标超出不反击，bot 被拖出该半径中止反击（≤8，与 scope.attack_range 一致）
const DEFAULT_ATTACK_RETRY_MS = 10000; // 反击失败后的冷却，期间只撤离不重复反击
const DEFAULT_PLAYER_ATTACK_WINDOW_MS = 8000; // 被玩家攻击后的避让观察窗口（仅 reaction=evade 时生效）

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function distance3(a, b) {
  if (!a || !b) return null;
  const dx = (a.x || 0) - (b.x || 0);
  const dy = (a.y || 0) - (b.y || 0);
  const dz = (a.z || 0) - (b.z || 0);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function nearestHostile(bot, radius) {
  const entities = bot && bot.entities;
  if (!entities || typeof entities !== 'object') return null;
  const p = bot.entity && bot.entity.position;
  if (!p) return null;
  let best = null;
  for (const ent of Object.values(entities)) {
    if (!ent || !HOSTILE_MOBS.has(ent.name)) continue;
    if (ent.dead === true || (typeof ent.health === 'number' && ent.health <= 0)) continue;
    const d = distance3(p, ent.position);
    if (d === null || d > radius) continue;
    if (!best || d < best.distance) {
      best = { id: ent.id, name: ent.name, position: ent.position, distance: d };
    }
  }
  return best;
}

function listHostiles(bot, radius) {
  const entities = bot && bot.entities;
  if (!entities || typeof entities !== 'object') return [];
  const p = bot.entity && bot.entity.position;
  if (!p) return [];
  const out = [];
  for (const ent of Object.values(entities)) {
    if (!ent || !HOSTILE_MOBS.has(ent.name)) continue;
    if (ent.dead === true || (typeof ent.health === 'number' && ent.health <= 0)) continue;
    const d = distance3(p, ent.position);
    if (d === null || d > radius) continue;
    out.push({ id: ent.id, name: ent.name, position: ent.position, distance: d });
  }
  out.sort((a, b) => a.distance - b.distance);
  return out;
}

function weaponPowerOf(name) {
  if (!name) return 1;
  const m = /^(netherite|diamond|iron|stone|golden|wooden)_(sword|axe)$/.exec(String(name).replace(/^minecraft:/, ''));
  return m ? (WEAPON_POWERS[m[1]] || 1) : 1;
}

function bestWeapon(bot) {
  const inv = bot && bot.inventory;
  if (!inv) return null;
  let items = [];
  try {
    items = typeof inv.items === 'function' ? inv.items() : (Array.isArray(inv.slots) ? inv.slots.filter(Boolean) : []);
  } catch (_) {
    items = [];
  }
  let best = null;
  for (const it of items) {
    const name = it && it.name;
    if (!name) continue;
    const power = weaponPowerOf(name);
    if (power <= 1) continue;
    if (!best || power > best.power) best = { name, power };
  }
  return best;
}

// 纯函数：评估这一仗能不能打。返回武器、生命、敌人强度与容量，供 tick 决定反击还是撤离。
function evaluateEngagement(bot, threat, options = {}) {
  const hostileRadius = options.hostileRadius ?? DEFAULT_HOSTILE_RADIUS;
  const engageHealth = options.engageHealth ?? DEFAULT_ENGAGE_HEALTH;
  const health = num(bot && bot.health);
  const hostiles = listHostiles(bot, hostileRadius);
  let weapon = null;
  if (options.weapon) {
    weapon = { name: String(options.weapon), power: weaponPowerOf(options.weapon) };
  } else {
    weapon = bestWeapon(bot);
  }
  const weaponPower = weapon ? weapon.power : 1;
  const fallbackNearest = threat && threat.nearest ? [{ id: threat.nearest.id, name: threat.nearest.name }] : [];
  const enemies = hostiles.length > 0 ? hostiles : fallbackNearest;
  const enemyStrength = enemies.reduce((sum, h) => {
    const n = String(h.name || '').replace(/^minecraft:/, '').toLowerCase();
    if (n === 'creeper') return sum + CREEPER_STRENGTH;
    return sum + (MOB_STRENGTH[n] ?? DEFAULT_MOB_STRENGTH);
  }, 0);
  const capacity = weaponPower * 2 + Math.floor(Math.max(0, (health ?? 0) - engageHealth) / 2);
  const base = {
    weapon: weapon ? weapon.name : null,
    weaponPower,
    health,
    enemyCount: enemies.length,
    enemyStrength,
    capacity,
  };
  if (!threat || threat.reason !== 'hostile_nearby') {
    return { ...base, engage: false, reason: threat && threat.reason ? threat.reason : 'no_threat' };
  }
  if (health === null) return { ...base, engage: false, reason: 'health_unknown' };
  if (health < engageHealth) return { ...base, engage: false, reason: 'low_health' };
  const hasCreeper = enemies.some((h) => String(h.name || '').replace(/^minecraft:/, '').toLowerCase() === 'creeper');
  if (hasCreeper) return { ...base, engage: false, reason: 'creeper' };
  if (enemyStrength > capacity) return { ...base, engage: false, reason: 'outmatched' };
  return { ...base, engage: true, reason: 'ok' };
}

// 纯函数：读 bot 快照，按 safety > self_preserve > defense 返回最高威胁；安全返回 null。
// environment 为环境扫描结果（补充数据源，缺失/无效时忽略，不改变原有判定）。
function assessThreat(bot, options = {}) {
  const cfg = {
    lowHealth: options.lowHealth ?? DEFAULT_LOW_HEALTH,
    criticalHealth: options.criticalHealth ?? DEFAULT_CRITICAL_HEALTH,
    lowOxygen: options.lowOxygen ?? DEFAULT_LOW_OXYGEN,
    hostileRadius: options.hostileRadius ?? DEFAULT_HOSTILE_RADIUS,
  };
  if (!bot) return null;
  const health = num(bot.health);
  const oxygen = num(options.oxygenLevel) ?? num(bot.oxygenLevel);
  const p = bot.entity && bot.entity.position;
  const hostile = nearestHostile(bot, cfg.hostileRadius);
  const env = options.environment && options.environment.valid === true ? options.environment : null;

  if (oxygen !== null && oxygen < cfg.lowOxygen) {
    return { level: 'safety', priority: PRIORITY_BANDS.safety, reason: 'drowning', nearest: hostile };
  }
  if (health !== null && health <= cfg.criticalHealth) {
    return { level: 'safety', priority: PRIORITY_BANDS.safety, reason: 'critical_health', nearest: hostile };
  }
  if (env) {
    const hazards = Array.isArray(env.hazards) ? env.hazards : [];
    const fatalNear = env.lavaNearby === true
      || hazards.some((h) => h && h.severity >= 3 && Number(h.dist) <= 2);
    if (fatalNear) {
      return { level: 'safety', priority: PRIORITY_BANDS.safety, reason: 'environment_hazard', nearest: hostile };
    }
  }
  if (health !== null && health <= cfg.lowHealth) {
    return { level: 'self_preserve', priority: PRIORITY_BANDS.self_preserve, reason: 'low_health', nearest: hostile };
  }
  if (hostile) {
    return { level: 'defense', priority: PRIORITY_BANDS.defense, reason: 'hostile_nearby', nearest: hostile };
  }
  return null;
}

// 轻量落点校验：只查候选格脚/头/脚底三格是否危险或有实心支撑，不评估路径可达性。
// 真实 mineflayer 方块没有 solid 字段，用 boundingBox（'block'/'empty'）判定；替身只给 solid 时兼容回退。
// bot 无 blockAt（替身/无世界信息）时给出 unchecked，不阻塞逃生。
function blockName(b) {
  return b && b.name ? String(b.name).replace(/^minecraft:/, '') : '';
}

function isPassableBlock(b) {
  if (!b) return false;
  if (typeof b.boundingBox === 'string') return b.boundingBox === 'empty';
  if (typeof b.solid === 'boolean') return !b.solid;
  return false;
}

function isSolidSupport(b) {
  if (!b) return false;
  const name = blockName(b);
  if (HAZARD_BLOCKS.has(name) || LIQUID_BLOCKS.has(name)) return false;
  if (typeof b.boundingBox === 'string') return b.boundingBox === 'block';
  if (typeof b.solid === 'boolean') return b.solid;
  return true;
}

function landingSafe(bot, x, y, z) {
  if (!bot || typeof bot.blockAt !== 'function') return 'unchecked';
  let Vec3;
  try {
    ({ Vec3 } = require('vec3'));
  } catch (_) {
    return 'unchecked';
  }
  const at = (dx, dy, dz) => {
    try {
      return bot.blockAt(new Vec3(x + dx, y + dy, z + dz));
    } catch (_) {
      return null;
    }
  };
  const feet = at(0, 0, 0);
  const head = at(0, 1, 0);
  const support = at(0, -1, 0);
  // 脚/头必须可站立：非实心（不卡墙）、非液体（不落水）、非危险方块、区块已加载
  for (const b of [feet, head]) {
    if (!isPassableBlock(b)) return false;
    const name = blockName(b);
    if (LIQUID_BLOCKS.has(name) || HAZARD_BLOCKS.has(name)) return false;
  }
  // 脚底必须实心支撑且非危险/液体（不往坑、岩浆、水里跳）
  return isSolidSupport(support);
}

// fallback 专用：目标水平位置 8 格外悬空时，从候选 y 向下找第一处可站立地面。
// 复用 landingSafe 的判定（脚/头可站立、脚底实心支撑，均排除液体与危险方块）；找不到或不可读返回 null。
function groundBelow(bot, x, y, z) {
  if (!bot || typeof bot.blockAt !== 'function') return null;
  const startY = Math.round(y);
  for (let yy = startY; yy >= startY - FALLBACK_SCAN_DEPTH; yy--) {
    if (landingSafe(bot, x, yy, z) === true) return yy;
  }
  return null;
}

// 溺水找岸：以水面高度为基准，按环从近到远找第一处可站立、且上方通空（非液体/非实心/非危险）的干爽岸格。
// 复用 landingSafe（脚/头可站、脚底实心支撑、排除液体与危险方块）与 hazard_blocks 常量；找不到返回 null。
function shoreTarget(bot, options = {}) {
  if (!bot || typeof bot.blockAt !== 'function') return null;
  const p = bot.entity && bot.entity.position;
  if (!p) return null;
  let Vec3;
  try {
    ({ Vec3 } = require('vec3'));
  } catch (_) {
    return null;
  }
  const surfaceY = Number.isFinite(options.surfaceY) ? Math.floor(options.surfaceY) : Math.floor(p.y);
  const maxDistance = options.maxShoreDistance ?? DEFAULT_SHORE_SCAN;
  const maxDrop = options.maxShoreDrop ?? DEFAULT_SHORE_MAX_DROP;
  const fx = Math.floor(p.x);
  const fz = Math.floor(p.z);
  const openAbove = (x, y, z) => {
    for (let yy = y + 2; yy <= surfaceY + 1; yy += 1) {
      let b;
      try {
        b = bot.blockAt(new Vec3(x, yy, z));
      } catch (_) {
        return false;
      }
      if (!b) return false;
      const name = blockName(b);
      if (LIQUID_BLOCKS.has(name) || HAZARD_BLOCKS.has(name)) return false;
      if (!isPassableBlock(b)) return false;
    }
    return true;
  };
  let best = null;
  for (let r = 1; r <= maxDistance; r += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      for (let dz = -r; dz <= r; dz += 1) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const cx = fx + dx;
        const cz = fz + dz;
        for (let y = surfaceY; y >= surfaceY - maxDrop; y -= 1) {
          if (landingSafe(bot, cx, y, cz) !== true) continue;
          if (!openAbove(cx, y, cz)) break;
          const dist = Math.hypot(dx, dz);
          if (!best || dist < best.dist) best = { x: cx, y, z: cz, dist };
          break;
        }
      }
    }
    if (best) break; // 最近一圈找到即停
  }
  return best ? { x: best.x, y: best.y, z: best.z } : null;
}

// 纯函数：根据威胁算确定性撤离目标；溺水向上浮，其余沿远离最近威胁的水平方向。
// 主方向落点危险/悬空时，按 ±45°/±90°/±135°/180° 依次找第一个安全落点；全不安全退回主方向（不阻塞逃生）。
function escapeTarget(bot, threat, options = {}) {
  const cfg = { escapeDistance: options.escapeDistance ?? DEFAULT_ESCAPE_DISTANCE };
  const p = (bot && bot.entity && bot.entity.position) || { x: 0, y: 64, z: 0 };
  if (threat.reason === 'drowning') {
    let targetY = p.y + 4;
    if (bot && typeof bot.blockAt === 'function') {
      let Vec3 = null;
      try {
        ({ Vec3 } = require('vec3'));
      } catch (_) {
        Vec3 = null;
      }
      if (Vec3) {
        const isWaterAt = (yy) => {
          try {
            return WATER_BLOCK_NAMES.includes(blockName(bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(yy), Math.floor(p.z)))));
          } catch (_) {
            return false;
          }
        };
        // 从眼睛所在格向上找第一格非水，直接瞄准水面上方（深水也能一次浮出，最多 24 格）
        let yy = Math.floor(p.y + 1.62);
        for (let i = 0; i < 24 && isWaterAt(yy); i++) yy += 1;
        if (yy > p.y + 4 && !isWaterAt(yy)) targetY = yy;
      }
    }
    // 附近有干爽岸格时直接游向岸（上浮 + 水平到岸，出水后落到岸上）；没有岸才原地垂直上浮。
    const shore = shoreTarget(bot, { surfaceY: Math.floor(targetY) });
    if (shore) {
      return {
        via: 'swim',
        x: shore.x + 0.5,
        y: shore.y,
        z: shore.z + 0.5,
        range: 0.8,
        timeout_ms: 8000,
        request_id: 'self_defense',
        shore,
      };
    }
    return { via: 'swim', x: p.x, y: targetY, z: p.z, range: 1, timeout_ms: 8000, request_id: 'self_defense' };
  }
  const nearest = threat.nearest && threat.nearest.position;
  let dx = 1;
  let dz = 0;
  const env = options.environment && options.environment.valid === true ? options.environment : null;
  const escapeVec = env && env.escapeVector;
  if ((!nearest || threat.reason === 'environment_hazard') && escapeVec && (escapeVec.dx || escapeVec.dz)) {
    dx = escapeVec.dx;
    dz = escapeVec.dz;
  } else if (nearest) {
    dx = p.x - nearest.x;
    dz = p.z - nearest.z;
    const len = Math.sqrt(dx * dx + dz * dz);
    if (len < 0.01) {
      dx = 1;
      dz = 0;
    } else {
      dx /= len;
      dz /= len;
    }
  }
  const candidate = (angle) => {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    return {
      via: 'move',
      x: Math.round(p.x + (dx * c - dz * s) * cfg.escapeDistance),
      y: Math.round(p.y),
      z: Math.round(p.z + (dx * s + dz * c) * cfg.escapeDistance),
      range: 1,
      timeout_ms: 8000,
      request_id: 'self_defense',
    };
  };
  const angles = [0, Math.PI / 4, -Math.PI / 4, Math.PI / 2, -Math.PI / 2, (3 * Math.PI) / 4, -(3 * Math.PI) / 4, Math.PI];
  const primary = candidate(0);
  let fallback = null;
  for (const angle of angles) {
    const t = candidate(angle);
    const verdict = landingSafe(bot, t.x, t.y, t.z);
    if (verdict === 'unchecked') return { ...t, landing: 'unchecked' };
    if (verdict === true) return { ...t, landing: 'safe' };
    if (!fallback) fallback = t;
  }
  const base = fallback || primary;
  const groundY = groundBelow(bot, base.x, base.y, base.z);
  const drop = groundY === null ? null : base.y - groundY;
  return {
    ...base,
    ...(drop !== null && drop >= 0 && drop <= FALLBACK_MAX_DROP ? { y: groundY } : {}),
    landing: 'fallback',
  };
}

// 真实 26.3 的 minecraft-data 没有 player 的 metadataKeys，mineflayer 不会设置 bot.oxygenLevel。
// 此时按「眼睛所在格是水」持续时长估算氧气（20 → 0 共 15 秒），供溺水阈值使用。
function headUnderwater(bot) {
  const ent = bot && bot.entity;
  if (!ent) return false;
  const p = ent.position;
  if (!p) return Boolean(ent.isInWater);
  if (ent.isInWater === false) return false;
  if (typeof bot.blockAt !== 'function') return Boolean(ent.isInWater);
  let Vec3;
  try {
    ({ Vec3 } = require('vec3'));
  } catch (_) {
    return Boolean(ent.isInWater);
  }
  try {
    const b = bot.blockAt(new Vec3(Math.floor(p.x), Math.floor(p.y + 1.62), Math.floor(p.z)));
    return WATER_BLOCK_NAMES.includes(blockName(b));
  } catch (_) {
    return Boolean(ent.isInWater);
  }
}

function estimateOxygen(submergedMs) {
  return Math.max(0, 20 * (1 - submergedMs / DEFAULT_OXYGEN_FULL_MS));
}

// 常驻反射控制器：tick() 做一次评估；start()/stop() 管理定时器；status() 暴露最近动作。
function createSelfDefense({ session, kernel = null, getKernel = null, getCapabilities = null, getEnvironment = null, act = null, options = {} } = {}) {
  if (!session) throw new Error('createSelfDefense requires session');
  const rawLeash = num(options.leashRadius);
  const rawAttackTimeout = num(options.attackTimeoutMs);
  const rawAttackRetry = num(options.attackRetryMs);
  const rawPlayerWindow = num(options.playerAttackWindowMs);
  const cfg = {
    checkMs: options.checkMs ?? DEFAULT_CHECK_MS,
    cooldownMs: options.cooldownMs ?? DEFAULT_COOLDOWN_MS,
    resumeDelayMs: options.resumeDelayMs ?? DEFAULT_RESUME_DELAY_MS,
    hostileRadius: options.hostileRadius ?? DEFAULT_HOSTILE_RADIUS,
    escapeDistance: options.escapeDistance ?? DEFAULT_ESCAPE_DISTANCE,
    lowHealth: options.lowHealth ?? DEFAULT_LOW_HEALTH,
    engageHealth: options.engageHealth ?? DEFAULT_ENGAGE_HEALTH,
    criticalHealth: options.criticalHealth ?? DEFAULT_CRITICAL_HEALTH,
    lowOxygen: options.lowOxygen ?? DEFAULT_LOW_OXYGEN,
    counterAttack: options.counterAttack !== false,
    attackTimeoutMs: rawAttackTimeout !== null && rawAttackTimeout > 0
      ? Math.min(rawAttackTimeout, 60000)
      : DEFAULT_ATTACK_TIMEOUT_MS,
    leashRadius: rawLeash !== null && rawLeash > 0 && rawLeash <= 8 ? rawLeash : DEFAULT_LEASH_RADIUS,
    attackRetryMs: rawAttackRetry !== null && rawAttackRetry >= 0 ? rawAttackRetry : DEFAULT_ATTACK_RETRY_MS,
    playerAttackWindowMs: rawPlayerWindow !== null && rawPlayerWindow > 0
      ? rawPlayerWindow : DEFAULT_PLAYER_ATTACK_WINDOW_MS,
    weapon: options.weapon ? String(options.weapon).trim() || null : null,
    now: typeof options.now === 'function' ? options.now : () => Date.now(),
    log: typeof options.log === 'function' ? options.log : () => {},
  };
  let timer = null;
  let last = null;
  let submergedSince = null;
  let paused = null; // 被自保暂停的内核任务 { run_id, task, since }
  let clearSince = null; // 威胁首次解除的时间，用于 resumeDelayMs 观察窗口
  let lastResume = null;
  let attacking = null; // 在途反击 { controller, anchor, target, startedAt }
  let attackResult = null; // 最近一次反击结果（status().attack 与 last.attack 暴露）
  let attackCooldownUntil = 0; // 反击失败后的冷却截止时间（ms）
  let lastActionAt = 0; // 最近一次反击/撤离派发时间；击杀后清零，可立即接下一个目标
  let recoveryToken = null; // 恢复仲裁句柄（Session 提供 requestRecovery/releaseRecovery 时使用）
  let playerThreat = null; // 被玩家攻击触发的临时避让威胁 { nearest, until }（仅 evade 模式写入）

  function notePlayerAttack(attacker) {
    if (!attacker || !attacker.position) return false;
    const pos = attacker.position;
    if (![pos.x, pos.y, pos.z].every((v) => typeof v === 'number' && Number.isFinite(v))) return false;
    const nowMs = cfg.now();
    playerThreat = {
      nearest: {
        id: attacker.id ?? null,
        name: attacker.name || 'player',
        position: { x: pos.x, y: pos.y, z: pos.z },
        is_player: true,
      },
      until: nowMs + cfg.playerAttackWindowMs,
    };
    return true;
  }

  function currentPlayerThreat(bot, nowMs) {
    if (!playerThreat) return null;
    if (nowMs > playerThreat.until) {
      playerThreat = null;
      return null;
    }
    const p = bot && bot.entity && bot.entity.position;
    const nearest = { ...playerThreat.nearest };
    if (p) {
      const d = distance3(p, nearest.position);
      if (d !== null) nearest.distance = d;
    }
    // 只用 defense 级避让；不进入反击分支（反击只针对 hostile_nearby 的敌对生物）。
    return { level: 'defense', priority: PRIORITY_BANDS.defense, reason: 'attacked_by_player', nearest };
  }

  function releaseRecovery() {
    const token = recoveryToken;
    recoveryToken = null;
    if (token && typeof session.releaseRecovery === 'function') {
      try {
        session.releaseRecovery(token);
      } catch (_) {
        // 忽略释放异常
      }
    }
  }

  function acquireRecovery(threat, onPreempt) {
    if (typeof session.requestRecovery !== 'function') return { accepted: true, token: null };
    const decision = session.requestRecovery('self_defense', {
      priority: threat.priority,
      reason: threat.reason,
      key: 'self_defense',
      onPreempt: () => {
        if (typeof onPreempt === 'function') onPreempt();
        if (attacking) abortCounterAttack('preempted');
        if (session.motion && session.motion.requestId === 'self_defense' && typeof session.stop === 'function') {
          try { session.stop(); } catch (_) { /* ignore */ }
        }
        recoveryToken = null;
      },
    });
    if (decision && decision.accepted === true) {
      recoveryToken = decision.token || null;
      return decision;
    }
    return decision || { accepted: false };
  }

  function hasCapability(name) {
    if (typeof getCapabilities !== 'function') return false;
    let caps;
    try {
      caps = getCapabilities();
    } catch (_) {
      return false;
    }
    if (!caps) return false;
    if (caps instanceof Set) return caps.has(name);
    if (Array.isArray(caps)) return caps.includes(name);
    return false;
  }

  function abortCounterAttack(reason) {
    if (!attacking) return;
    const { controller } = attacking;
    if (!controller || controller.signal.aborted) return;
    try {
      controller.abort(reason);
    } catch (_) {
      // 忽略中止异常
    }
  }

  function currentEnvironment() {
    if (typeof getEnvironment !== 'function') return null;
    try {
      return getEnvironment();
    } catch (_) {
      return null;
    }
  }

  function dispatchEscape(bot, threat) {
    const target = escapeTarget(bot, threat, { ...cfg, environment: currentEnvironment() });
    if (target.via === 'swim' && typeof session.swim === 'function') {
      session.swim(target).catch((err) => cfg.log(`self-defense swim failed: ${err && err.message}`));
    } else if (typeof session.move === 'function') {
      session.move(target).catch((err) => cfg.log(`self-defense move failed: ${err && err.message}`));
    }
    return target;
  }

  function startCounterAttack(bot, threat, nowMs, engagement = null) {
    const p = bot && bot.entity && bot.entity.position;
    const target = threat.nearest;
    if (!p || !target || typeof act !== 'function') return null;
    const controller = new AbortController();
    const weaponName = cfg.weapon || (engagement && engagement.weapon) || null;
    const weapon = weaponName ? { name: weaponName, power: weaponPowerOf(weaponName) } : null;
    // 能打赢且在警戒圈内：目标超出牵引半径也要上前打，按当前距离放开攻击/牵引范围（上限 8）。
    const attackRange = Math.min(8, Math.max(cfg.leashRadius, Math.ceil(target.distance) + 1));
    const handle = {
      controller,
      target: { id: target.id, name: target.name },
      startedAt: nowMs,
      weapon,
      attackRange,
    };
    attacking = handle;
    const run = async () => {
      // 选武器复用 session.equip；已在手上不重复切，装备失败不阻塞，用当前手持继续。
      if (weaponName && typeof session.equip === 'function' && !(bot.heldItem && bot.heldItem.name === weaponName)) {
        try {
          await session.equip(weaponName, 'hand');
        } catch (_) {
          // ignore
        }
      }
      // meta.scope 传原始 scope：能力执行器 act 内部会 normalizeScope 成 attackRange 等字段。
      return act('attack', { entity_id: target.id, timeout_ms: cfg.attackTimeoutMs }, {
        signal: controller.signal,
        scope: { attack_range: handle.attackRange },
      });
    };
    Promise.resolve()
      .then(run)
      .then((res) => {
        const st = (res && res.state) || {};
        const killed = Boolean(st.killed === true);
        finishCounterAttack(handle, {
          target: { id: target.id, name: target.name },
          killed,
          swings: typeof st.swings === 'number' ? st.swings : 0,
          via: st.via ? st.via : null,
          outcome: killed ? 'killed' : 'alive',
          ...(weapon ? { weapon } : {}),
          at: cfg.now(),
        });
      })
      .catch((err) => {
        const abortReason = controller.signal.aborted ? (controller.signal.reason || 'cancelled') : null;
        const code = err && err.code ? String(err.code) : null;
        finishCounterAttack(handle, {
          target: { id: target.id, name: target.name },
          killed: false,
          swings: 0,
          via: null,
          outcome: abortReason ? `aborted_${abortReason}` : (code || 'error'),
          ...(weapon ? { weapon } : {}),
          ...(code ? { error: code } : {}),
          at: cfg.now(),
        });
      });
    return { id: target.id, name: target.name };
  }

  function finishCounterAttack(handle, report) {
    if (attacking !== handle) return;
    attacking = null;
    attackResult = report;
    if (last) last.attack = report;
    const nowMs = cfg.now();
    if (report.killed) {
      lastActionAt = 0; // 击杀后清零冷却，下一个 tick 可立即接战下一个目标
      cfg.log(`self-defense counter-attack killed ${handle.target.name}#${handle.target.id} swings=${report.swings} via=${report.via || 'unknown'}`);
      return;
    }
    if (report.outcome === 'target_alive') {
      // 只是单次反击时间到、目标还活着：不算失败，不进失败冷却也不强制撤离，下一 tick 评估后续战。
      cfg.log(`self-defense counter-attack timeout ${handle.target.name}#${handle.target.id}, continue`);
      return;
    }
    attackCooldownUntil = nowMs + cfg.attackRetryMs;
    cfg.log(`self-defense counter-attack failed ${handle.target.name}#${handle.target.id}: ${report.outcome}`);
    // 威胁解除 / 升级由 tick 处理（升级时 tick 会立刻撤离），这里不重复发起。
    if (report.outcome === 'aborted_clear' || report.outcome === 'aborted_escalation' || report.outcome === 'aborted_preempted') return;
    const bot = session.bot;
    if (session.state !== 'connected' || session.dead || !bot) return;
    if (session.motion && session.motion.requestId === 'self_defense') return;
    const cur = assessThreat(bot, { ...cfg, environment: currentEnvironment() });
    if (!cur) return;
    const esc = dispatchEscape(bot, cur);
    if (last) last.escape = esc;
    cfg.log(`self-defense fallback escape after counter-attack failure: ${esc.via} -> ${esc.x},${esc.y},${esc.z}`);
  }

  async function tick() {
    const bot = session.bot;
    if (session.state !== 'connected' || session.dead || !bot) {
      if (attacking) {
        cfg.log(`self-defense abort clear: session not ready state=${session.state} dead=${session.dead}`);
        abortCounterAttack('clear');
      }
      releaseRecovery();
      playerThreat = null;
      submergedSince = null;
      clearSince = null;
      return null;
    }
    let oxygenOverride;
    if (num(bot.oxygenLevel) === null) {
      const nowMs = cfg.now();
      if (headUnderwater(bot)) {
        if (submergedSince === null) submergedSince = nowMs;
        oxygenOverride = estimateOxygen(Math.max(0, nowMs - submergedSince));
      } else {
        submergedSince = null;
      }
    }
    const environment = currentEnvironment();
    const assessed = assessThreat(bot, { ...cfg, oxygenLevel: oxygenOverride, environment });
    const nowMs = cfg.now();
    const threat = assessed || currentPlayerThreat(bot, nowMs);
    // 在途反击的打断检查：威胁解除 / 优先级升级 / 评估不再占优。
    // 不做锚点牵引：近战上前、受击击退、侧移绕后都会离开起点；目标跑出警戒圈(8)后威胁自然解除并 clear 中止。
    if (attacking) {
      const engagementNow = threat && threat.reason === 'hostile_nearby'
        ? evaluateEngagement(bot, threat, cfg)
        : null;
      if (!threat) {
        // 目标已死/消失时别先中止：等能力层轮询按击杀收口（提前中止会被能力层 abortable 覆盖成取消）。
        const target = attacking.target && bot.entities ? bot.entities[attacking.target.id] : null;
        const targetDead = !target || target.dead === true
          || (typeof target.health === 'number' && target.health <= 0);
        if (!targetDead) {
          const p = bot.entity && bot.entity.position;
          cfg.log(`self-defense abort clear: target ${attacking.target.name}#${attacking.target.id} alive at dist=${p && target.position ? distance3(p, target.position).toFixed(1) : '?'} (threat gone)`);
          abortCounterAttack('clear');
        }
      } else if (threat.priority > PRIORITY_BANDS.defense) {
        abortCounterAttack('escalation');
      } else if (engagementNow && !engagementNow.engage) {
        abortCounterAttack('outmatched');
      }
    }
    if (!threat) {
      releaseRecovery();
      // 威胁解除：连续无威胁满 resumeDelayMs 且自保撤离已收口后，归还原任务（内核重新观察后继续）。
      if (clearSince === null) clearSince = nowMs;
      if (paused) {
        const motionBusy = Boolean(session.motion && session.motion.requestId === 'self_defense');
        if (!motionBusy && nowMs - clearSince >= cfg.resumeDelayMs) {
          const activeKernel = typeof getKernel === 'function' ? getKernel() : kernel;
          if (activeKernel && typeof activeKernel.resume === 'function') {
            const res = await activeKernel.resume('self_defense');
            if (res && res.resumed) {
              lastResume = { at: nowMs, run_id: res.run_id || null, task: res.task || null };
              cfg.log(`self-defense resume ${res.task || ''} (${res.run_id || ''})`.trim());
            }
          }
          paused = null;
        }
      }
      return null;
    }
    clearSince = null;
    // 冷却：同/低优先级不重复；更高优先级（如 safety 打断 defense）可立即抢占。
    const escalation = Boolean(last && threat.priority > last.priority);
    if (last && nowMs - lastActionAt < cfg.cooldownMs && threat.priority <= last.priority) return null;
    // 正在执行自保撤离时不重复发起移动；但威胁升级时可打断并重选撤离方向。
    if (session.motion && session.motion.requestId === 'self_defense' && !escalation) return null;
    // 在途反击未结束时不重复发起；升级时已中止并在下方转撤离。
    if (attacking && !escalation) return null;

    // 恢复仲裁：死亡/位置修复/看门狗等更高优先级恢复动作占用身体时让路，不抢任务内核。
    let preemptedByRecovery = false;
    const decision = acquireRecovery(threat, () => { preemptedByRecovery = true; });
    if (!decision || decision.accepted !== true) return null;

    // 抢占身体（TASK-FRAMEWORK §7）：优先暂停内核任务（不取消，威胁解除后恢复并重新观察），
    // 内核不支持 pause 时回退旧的 stopAll 取消语义。
    let preempted = 0;
    let pausedInfo = null;
    const activeKernel = typeof getKernel === 'function' ? getKernel() : kernel;
    if (activeKernel && typeof activeKernel.pause === 'function') {
      const res = await activeKernel.pause('self_defense');
      if (res && res.paused) {
        preempted = 1;
        pausedInfo = { run_id: res.run_id || null, task: res.task || null };
        paused = { ...pausedInfo, since: nowMs };
        clearSince = null;
      }
    } else if (activeKernel && typeof activeKernel.stopAll === 'function') {
      const res = await activeKernel.stopAll('self_defense');
      preempted = res && typeof res.count === 'number' ? res.count : 0;
    }
    if (preemptedByRecovery) return null;
    if (typeof session.stop === 'function') session.stop();

    // 反击评估（默认开启，可用 counterAttack:false 关闭）：按武器、血量、敌人强度决定打或撤。
    // 能打赢且目标在牵引半径内、能力集含 attack、不在失败冷却内时调能力层 attack；其余走撤离。
    const engagement = threat.reason === 'hostile_nearby' ? evaluateEngagement(bot, threat, cfg) : null;
    const engagementInfo = engagement
      ? {
        engage: engagement.engage,
        reason: engagement.reason,
        weapon: engagement.weapon,
        weaponPower: engagement.weaponPower,
        health: engagement.health,
        enemyCount: engagement.enemyCount,
        enemyStrength: engagement.enemyStrength,
        capacity: engagement.capacity,
      }
      : null;
    const canCounterAttack = cfg.counterAttack
      && typeof act === 'function'
      && hasCapability('attack')
      && threat.reason === 'hostile_nearby'
      && threat.nearest
      && threat.nearest.id !== undefined && threat.nearest.id !== null
      && threat.nearest.distance <= cfg.hostileRadius
      && nowMs >= attackCooldownUntil
      && engagement
      && engagement.engage === true;
    if (canCounterAttack) {
      const targetInfo = startCounterAttack(bot, threat, nowMs, engagement);
      if (targetInfo) {
        lastActionAt = nowMs;
        last = {
          at: nowMs,
          level: threat.level,
          priority: threat.priority,
          reason: threat.reason,
          nearest: threat.nearest ? { name: threat.nearest.name, distance: threat.nearest.distance } : null,
          target: null,
          preempted,
          ...(pausedInfo ? { paused: pausedInfo } : {}),
          attack: { target: { id: targetInfo.id, name: targetInfo.name }, in_flight: true },
          ...(engagementInfo ? { engagement: engagementInfo } : {}),
        };
        cfg.log(`self-defense ${threat.level}/${threat.reason}: counter-attack ${targetInfo.name}#${targetInfo.id} weapon=${engagement.weapon || 'fist'}(${engagement.weaponPower}) enemy=${engagement.enemyStrength}/${engagement.capacity}`);
        return last;
      }
    }
    if (engagementInfo && !engagementInfo.engage) {
      cfg.log(`self-defense hostile_nearby: flee (${engagementInfo.reason}) weapon=${engagementInfo.weapon || 'fist'}(${engagementInfo.weaponPower}) health=${engagementInfo.health} enemy=${engagementInfo.enemyStrength}/${engagementInfo.capacity}`);
    }
    const target = dispatchEscape(bot, threat);
    lastActionAt = nowMs;
    last = {
      at: nowMs,
      level: threat.level,
      priority: threat.priority,
      reason: threat.reason,
      nearest: threat.nearest ? { name: threat.nearest.name, distance: threat.nearest.distance } : null,
      target,
      preempted,
      ...(pausedInfo ? { paused: pausedInfo } : {}),
      ...(engagementInfo ? { engagement: engagementInfo } : {}),
    };
    cfg.log(`self-defense ${threat.level}/${threat.reason}: ${target.via} -> ${target.x},${target.y},${target.z}`);
    return last;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch((err) => cfg.log(`self-defense tick failed: ${err && err.message}`));
    }, cfg.checkMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    releaseRecovery();
    if (attacking) {
      const handle = attacking;
      abortCounterAttack('stop');
      attacking = null;
      const report = {
        target: handle.target,
        killed: false,
        swings: 0,
        via: null,
        outcome: 'aborted_stop',
        at: cfg.now(),
      };
      attackResult = report;
      if (last) last.attack = report;
    }
    paused = null;
    clearSince = null;
    submergedSince = null;
    playerThreat = null;
    lastActionAt = 0;
  }

  function status() {
    return {
      enabled: true,
      last,
      paused: paused ? { run_id: paused.run_id, task: paused.task, since: paused.since } : null,
      last_resume: lastResume,
      attack: attackResult,
    };
  }

  return { start, stop, tick, status, notePlayerAttack };
}

module.exports = {
  assessThreat,
  escapeTarget,
  evaluateEngagement,
  createSelfDefense,
  DEFAULT_CHECK_MS,
  DEFAULT_COOLDOWN_MS,
  DEFAULT_RESUME_DELAY_MS,
};
