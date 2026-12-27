'use strict';

// 来源：Embark-Ai（https://github.com/Syrthax/Embark-Ai），提交 67734237187315b668204df94d98be9a1ff2f149
// Copyright (c) 2026 Sarthak G，MIT License（见仓库 LICENSE；上游 package.json 写 ISC，以 LICENSE 为准）
// 本项目改动：CommonJS 化与字符串日志；去掉 LLM/愤怒/任务系统与反击逻辑，统一分类并路由玩家攻击、
// 生物攻击、环境伤害：玩家攻击默认只记录，reaction=evade 时经 onPlayerEvade 交给自保反射避让；
// 生物攻击只记录（自保另按实体检测）；环境伤害记入环境扫描的危险记忆；保留伤害窗口/冷却/状态查询。

const { Vec3 } = require('vec3');
const { isValidVec } = require('./entity_liveness');
const { HAZARD_BLOCKS } = require('./hazard_blocks');
const { HOSTILE_MOBS } = require('./capabilities');
const { describeAttacker } = require('./resilience');

const DAMAGE_WINDOW_MS = 1500;
const REACTION_COOLDOWN_MS = 3000;
const HAZARD_MEMORY_MS = 60000;
const DEFAULT_PROCESS_INTERVAL_MS = 500;

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function num(v) {
  return isFiniteNumber(v) ? v : null;
}

function blockName(block) {
  return block && block.name ? String(block.name).replace(/^minecraft:/, '') : '';
}

function createDamagePipeline(deps = {}) {
  const {
    bot,
    log = () => {},
    liveness = null,
    envPerception = null,
    getEnvPerception = () => envPerception,
    onPlayerEvade = null,
    options = {},
  } = deps;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const playerAttackReaction = options.playerAttackReaction === 'evade' ? 'evade' : 'record';
  const processIntervalMs = Number.isFinite(options.processIntervalMs) && options.processIntervalMs > 0
    ? options.processIntervalMs : DEFAULT_PROCESS_INTERVAL_MS;

  const damageWindow = [];
  const hazardZones = [];
  let damageState = 'safe';
  let lastReactionAt = 0;
  let lastRawDamageAt = 0;
  let damageCorrelationCounter = 0;
  let criticalHpFlag = null;
  let prevHp = null;

  let attackCount = 0;
  let playerAttackCount = 0;
  let lastAttack = null;
  const recentAttacks = [];

  function findNearbyHazard(radius = 2) {
    const ent = bot && bot.entity;
    const pos = ent && ent.position;
    if (!pos || typeof bot.blockAt !== 'function') return null;
    if (!isValidVec(pos)) return null;
    const bx = Math.floor(pos.x);
    const by = Math.floor(pos.y);
    const bz = Math.floor(pos.z);
    let nearest = null;
    let minDist = Infinity;
    for (let dx = -radius; dx <= radius; dx += 1) {
      for (let dy = -1; dy <= 2; dy += 1) {
        for (let dz = -radius; dz <= radius; dz += 1) {
          let block;
          try {
            block = bot.blockAt(new Vec3(bx + dx, by + dy, bz + dz));
          } catch (_) {
            block = null;
          }
          if (!block || !HAZARD_BLOCKS.has(blockName(block))) continue;
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d < minDist) {
            minDist = d;
            nearest = {
              name: blockName(block),
              position: { x: bx + dx, y: by + dy, z: bz + dz },
              dist: d,
            };
          }
        }
      }
    }
    return nearest;
  }

  function getNearestNonBotPlayerWithin(maxDist) {
    const ent = bot && bot.entity;
    const pos = ent && ent.position;
    if (!pos || !isValidVec(pos) || !bot.players) return null;
    let nearest = null;
    let minDist = maxDist;
    for (const name of Object.keys(bot.players)) {
      const pl = bot.players[name];
      const e = pl && pl.entity;
      if (!e || !e.position || !isValidVec(e.position)) continue;
      if (e === ent) continue;
      const d = Math.sqrt((e.position.x - pos.x) ** 2 + (e.position.y - pos.y) ** 2 + (e.position.z - pos.z) ** 2);
      if (d < minDist) {
        minDist = d;
        nearest = { name, entity: e, dist: d };
      }
    }
    return nearest;
  }

  function getNearestHostileMobWithin(maxDist) {
    const ent = bot && bot.entity;
    const pos = ent && ent.position;
    if (!pos || !isValidVec(pos) || !bot.entities) return null;
    let nearest = null;
    let minDist = maxDist;
    for (const e of Object.values(bot.entities)) {
      if (!e || e === ent) continue;
      if (!e.name || !HOSTILE_MOBS.has(e.name)) continue;
      if (!e.position || !isValidVec(e.position)) continue;
      const d = Math.sqrt((e.position.x - pos.x) ** 2 + (e.position.y - pos.y) ** 2 + (e.position.z - pos.z) ** 2);
      if (d < minDist) {
        minDist = d;
        nearest = e;
      }
    }
    return nearest;
  }

  function captureDamageEvent(source) {
    const rawPos = bot && bot.entity && bot.entity.position;
    let usingCached = false;
    let pos = rawPos;
    if (!isValidVec(rawPos)) {
      const best = liveness && typeof liveness.getBestPosition === 'function' ? liveness.getBestPosition() : null;
      if (!best) {
        log(`damage_capture_skipped reason=no_position_available livenessState=${liveness && liveness.getState ? liveness.getState() : 'unknown'}`);
        return null;
      }
      pos = best.pos;
      usingCached = best.source !== 'live';
    }
    const ent = bot.entity;
    const velocity = ent && isValidVec(ent.velocity)
      ? { x: Number(ent.velocity.x.toFixed(2)), y: Number(ent.velocity.y.toFixed(2)), z: Number(ent.velocity.z.toFixed(2)) }
      : null;
    return {
      at: nowFn(),
      hp: num(bot.health),
      hurtTime: ent && ent.hurtTime !== undefined ? ent.hurtTime : null,
      pos: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
      posSource: usingCached ? 'cached' : 'live',
      velocity,
      attacker: describeAttacker(bot, source),
      nearestPlayer: getNearestNonBotPlayerWithin(5),
      nearestHostileMob: getNearestHostileMobWithin(6),
      hazard: findNearbyHazard(2),
      inWater: Boolean(ent && ent.isInWater),
      inLava: Boolean(ent && ent.isInLava),
    };
  }

  function recordAttack(event) {
    const attacker = event.attacker;
    const entry = { ts: event.at, attacker, health: event.hp };
    attackCount += 1;
    if (attacker && attacker.is_player) playerAttackCount += 1;
    lastAttack = entry;
    recentAttacks.push(entry);
    if (recentAttacks.length > 20) recentAttacks.shift();
    if (attacker && attacker.is_player) {
      const idText = attacker.id !== null && attacker.id !== undefined ? `#${attacker.id}` : '';
      log(`attacked by player ${attacker.name}${idText}`);
      if (playerAttackReaction === 'evade' && typeof onPlayerEvade === 'function') {
        try { onPlayerEvade(attacker); } catch (err) {
          log(`player_evade_notify_failed ${err && err.message ? err.message : String(err)}`);
        }
      }
    } else if (attacker) {
      const idText = attacker.id !== null && attacker.id !== undefined ? `#${attacker.id}` : '';
      log(`hurt by ${attacker.name}${idText}`);
    } else {
      log('hurt by unknown source');
    }
  }

  function processDamageWindow() {
    const now = nowFn();
    const cutoff = now - DAMAGE_WINDOW_MS;
    while (damageWindow.length > 0 && damageWindow[0].at < cutoff) damageWindow.shift();
    const hzCutoff = now - HAZARD_MEMORY_MS;
    while (hazardZones.length > 0 && hazardZones[0].ts < hzCutoff) hazardZones.shift();

    if (damageWindow.length === 0) {
      if (damageState !== 'safe') {
        log(`damage_state_change from=${damageState} to=safe`);
        damageState = 'safe';
      }
      return;
    }
    if (damageState === 'safe') {
      log('damage_state_change from=safe to=hurt');
      damageState = 'hurt';
    }

    const sinceReaction = now - lastReactionAt;
    if (sinceReaction < REACTION_COOLDOWN_MS) {
      if (!criticalHpFlag || criticalHpFlag.at <= lastReactionAt) return;
      log(`critical_hp_bypass hp=${criticalHpFlag.hp} sinceReaction=${sinceReaction}`);
      criticalHpFlag = null;
    }

    const incident = classifyIncident(damageWindow);
    const cid = ++damageCorrelationCounter;
    log(`damage_incident type=${incident.type} hits=${damageWindow.length} hp=${num(bot.health)} cid=${cid}`);
    lastReactionAt = now;
    damageState = 'reacting';
    reactToIncident(incident);
  }

  function classifyIncident(events) {
    const playerNames = events.map((e) => (e.attacker && e.attacker.is_player ? e.attacker.name : null)).filter(Boolean);
    if (playerNames.length === events.length && new Set(playerNames).size === 1) {
      const attacker = events[events.length - 1].attacker;
      return { type: 'player', attacker, summary: { player: attacker.name } };
    }
    const mobNames = events.map((e) => (e.attacker && !e.attacker.is_player ? e.attacker.name : null)).filter(Boolean);
    if (mobNames.length === events.length && new Set(mobNames).size === 1) {
      const attacker = events[events.length - 1].attacker;
      return { type: 'mob', attacker, summary: { mob: attacker.name } };
    }
    if (events.some((e) => e.inLava)) {
      return { type: 'environmental', hazard: { name: 'lava', position: null }, summary: { hazard: 'lava' } };
    }
    const hazards = events.map((e) => e.hazard).filter(Boolean);
    if (hazards.length > 0) {
      const hz = hazards[hazards.length - 1];
      return { type: 'environmental', hazard: hz, summary: { hazard: hz.name } };
    }
    return { type: 'unknown', summary: {} };
  }

  function rememberHazard(hazard) {
    if (!hazard || !hazard.position) return;
    const p = hazard.position;
    hazardZones.push({
      x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z),
      type: hazard.name,
      ts: nowFn(),
    });
    while (hazardZones.length > 50) hazardZones.shift();
  }

  function reactToIncident(incident) {
    switch (incident.type) {
      case 'player':
        // 默认只记录；evade 在捕获时已通知自保，这里仅记路由日志。
        log(`damage_route type=player player=${incident.attacker ? incident.attacker.name : 'unknown'} reaction=${playerAttackReaction}`);
        return;
      case 'mob':
        log(`damage_route type=mob mob=${incident.attacker ? incident.attacker.name : 'unknown'}`);
        return;
      case 'environmental': {
        const hazard = incident.hazard;
        rememberHazard(hazard);
        const envPerception = typeof getEnvPerception === 'function' ? getEnvPerception() : null;
        if (hazard && hazard.position && envPerception && typeof envPerception.recordHazardPosition === 'function') {
          try {
            envPerception.recordHazardPosition(hazard.position.x, hazard.position.y, hazard.position.z, 'damage');
          } catch (_) { /* ignore */ }
        }
        log(`hazard_detected name=${hazard && hazard.name ? hazard.name : 'unknown'} knownZones=${hazardZones.length}`);
        return;
      }
      default:
        log(`damage_route type=unknown hp=${num(bot.health)}`);
    }
  }

  function onEntityHurt(entity, source) {
    const self = bot && bot.entity;
    if (!self || !entity) return;
    const same = entity === self
      || (entity.id !== undefined && entity.id !== null
        && self.id !== undefined && entity.id === self.id);
    if (!same) return;
    const evt = captureDamageEvent(source);
    if (!evt) return;
    lastRawDamageAt = evt.at;
    damageWindow.push(evt);
    recordAttack(evt);
    log(`damage_raw hp=${evt.hp} attacker=${evt.attacker ? evt.attacker.name : 'unknown'} hazard=${evt.hazard ? evt.hazard.name : 'none'} inLava=${evt.inLava}`);
  }

  function onHealthUpdate() {
    const hp = num(bot && bot.health);
    if (hp === null) return;
    const prev = prevHp === null ? hp : prevHp;
    prevHp = hp;
    const now = nowFn();
    const sharpDrop = (prev - hp) >= 2;
    const critical = hp <= 4;
    if ((sharpDrop || critical) && (!criticalHpFlag || criticalHpFlag.at < now - 500)) {
      criticalHpFlag = { at: now, hp };
      log(`critical_hp_queued hp=${hp} prev=${prev} sharpDrop=${sharpDrop} critical=${critical}`);
    }
  }

  function flushDamageState() {
    damageWindow.length = 0;
    damageState = 'safe';
    criticalHpFlag = null;
  }

  if (bot && typeof bot.on === 'function') {
    bot.on('entityHurt', onEntityHurt);
    bot.on('health', onHealthUpdate);
  }
  let interval = setInterval(processDamageWindow, processIntervalMs);
  if (interval && typeof interval.unref === 'function') interval.unref();

  function stop() {
    if (interval) clearInterval(interval);
    interval = null;
    if (bot && typeof bot.removeListener === 'function') {
      try { bot.removeListener('entityHurt', onEntityHurt); } catch (_) { /* ignore */ }
      try { bot.removeListener('health', onHealthUpdate); } catch (_) { /* ignore */ }
    }
  }

  function status() {
    return {
      player_attack_reaction: playerAttackReaction,
      attack_count: attackCount,
      player_attack_count: playerAttackCount,
      last_attack: lastAttack,
      recent_attacks: recentAttacks.slice(-10),
      damage_state: damageState,
      damage_window_size: damageWindow.length,
      last_reaction_at: lastReactionAt,
      hazard_zones: hazardZones.length,
    };
  }

  return {
    flushDamageState,
    processDamageWindow,
    stop,
    getDamageState: () => damageState,
    getDamageWindowSize: () => damageWindow.length,
    // 事件流捕获到伤害即视为“已反应”，避免生命看门狗把正常受击误报为静默掉血
    getLastReactionAt: () => Math.max(lastReactionAt, lastRawDamageAt),
    getHazardZonesCount: () => hazardZones.length,
    getCooldowns: () => ({
      reaction: Math.max(0, REACTION_COOLDOWN_MS - (nowFn() - lastReactionAt)),
    }),
    status,
    REACTION_COOLDOWN_MS,
    _interval: interval,
  };
}

module.exports = {
  createDamagePipeline,
  DAMAGE_WINDOW_MS,
  REACTION_COOLDOWN_MS,
  HAZARD_MEMORY_MS,
};
