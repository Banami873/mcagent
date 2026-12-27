'use strict';

// 来源：Embark-Ai（https://github.com/Syrthax/Embark-Ai），提交 67734237187315b668204df94d98be9a1ff2f149
// Copyright (c) 2026 Sarthak G，MIT License（见仓库 LICENSE；上游 package.json 写 ISC，以 LICENSE 为准）
// 本项目改动：CommonJS 化与字符串日志；默认扫描半径改为 6（规格约每 3 秒扫 6 格）；方块读取改用 vec3
// 并兼容 boundingBox/solid；危险方块分类复用我方 hazard_blocks.js 表；位置异常（NaN/越界）返回 valid:false
// 而不是“安全”；结果补充 radius/scanned_at/lavaNearby/waterNearby。

const { Vec3 } = require('vec3');
const { HAZARD_BLOCKS, WATER_BLOCK_NAMES } = require('./hazard_blocks');
const { isValidPosition } = require('./entity_liveness');

const SEVERITY = Object.freeze({ FATAL: 3, DAMAGE: 2, SLOW: 1, LIQUID: 1 });

const HAZARD_FATAL = new Set(['lava', 'flowing_lava', 'fire', 'soul_fire']);
const HAZARD_SLOW = new Set(['cobweb', 'soul_sand', 'mud', 'honey_block', 'powder_snow']);
const HAZARD_DAMAGE = new Set([...HAZARD_BLOCKS].filter((n) => !HAZARD_FATAL.has(n) && !HAZARD_SLOW.has(n)));
const HAZARD_LIQUID = new Set(WATER_BLOCK_NAMES);
const AIR_BLOCKS = new Set(['air', 'cave_air', 'void_air']);

const SCAN_RADIUS_DEFAULT = 6;
const HAZARD_TTL_MS = 5 * 60 * 1000;
const HAZARD_MEMORY_MAX = 100;

const DIRECTIONS = Object.freeze({
  N: { dx: 0, dz: -1, label: 'north' },
  S: { dx: 0, dz: 1, label: 'south' },
  E: { dx: 1, dz: 0, label: 'east' },
  W: { dx: -1, dz: 0, label: 'west' },
});

function nameOf(block) {
  return block && block.name ? String(block.name).replace(/^minecraft:/, '') : '';
}

function createEnvironmentPerception(bot, log, options = {}) {
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const hazardMemory = [];

  function blockAt(x, y, z) {
    if (!bot || typeof bot.blockAt !== 'function') return null;
    try {
      return bot.blockAt(new Vec3(x, y, z));
    } catch (_) {
      return null;
    }
  }

  function isAir(block) {
    return !block || AIR_BLOCKS.has(nameOf(block));
  }

  function isSolid(block) {
    if (!block || AIR_BLOCKS.has(nameOf(block))) return false;
    if (typeof block.boundingBox === 'string') return block.boundingBox === 'block';
    if (typeof block.solid === 'boolean') return block.solid;
    return false;
  }

  function hazardSeverity(block) {
    if (!block) return 0;
    const name = nameOf(block);
    if (HAZARD_FATAL.has(name)) return SEVERITY.FATAL;
    if (HAZARD_DAMAGE.has(name)) return SEVERITY.DAMAGE;
    if (HAZARD_SLOW.has(name)) return SEVERITY.SLOW;
    if (HAZARD_LIQUID.has(name)) return SEVERITY.LIQUID;
    return 0;
  }

  function hazardClass(block) {
    if (!block) return null;
    const name = nameOf(block);
    if (HAZARD_FATAL.has(name)) return 'fatal';
    if (HAZARD_DAMAGE.has(name)) return 'damage';
    if (HAZARD_SLOW.has(name)) return 'slow';
    if (HAZARD_LIQUID.has(name)) return 'liquid';
    return null;
  }

  function coordKey(x, y, z) {
    return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`;
  }

  function pruneMemory() {
    const cutoff = nowFn() - HAZARD_TTL_MS;
    while (hazardMemory.length > 0 && hazardMemory[0].ts < cutoff) hazardMemory.shift();
  }

  function recordHazardPosition(x, y, z, type) {
    const key = coordKey(x, y, z);
    if (!hazardMemory.find((e) => e.key === key)) {
      hazardMemory.push({ key, type, ts: nowFn(), pos: { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) } });
      while (hazardMemory.length > HAZARD_MEMORY_MAX) hazardMemory.shift();
    }
  }

  function isKnownHazard(x, y, z) {
    const key = coordKey(x, y, z);
    return hazardMemory.some((e) => e.key === key);
  }

  function classifyDirection(bx, by, bz, dx, dz) {
    let worstLabel = 'walkable';
    let worstScore = 0;
    for (const step of [1, 2]) {
      const tx = bx + dx * step;
      const tz = bz + dz * step;
      const foot = blockAt(tx, by, tz);
      const head = blockAt(tx, by + 1, tz);
      const floor = blockAt(tx, by - 1, tz);
      const sub1 = blockAt(tx, by - 2, tz);
      const sub2 = blockAt(tx, by - 3, tz);
      let label = 'walkable';
      let score = 0;
      const footName = nameOf(foot);
      const headName = nameOf(head);
      if (HAZARD_FATAL.has(footName) || HAZARD_FATAL.has(headName)) {
        label = (footName === 'lava' || footName === 'flowing_lava'
          || headName === 'lava' || headName === 'flowing_lava') ? 'unsafe_lava' : 'unsafe_fire';
        score = 10;
      } else if (HAZARD_DAMAGE.has(footName) || HAZARD_DAMAGE.has(headName)) {
        label = 'hazardous';
        score = 6;
      } else if (HAZARD_LIQUID.has(footName)) {
        label = 'swim_risk';
        score = 3;
      } else if (isSolid(foot) && isSolid(head)) {
        label = 'blocked';
        score = 7;
      } else if (!isSolid(foot) && isSolid(head)) {
        label = 'low_ceiling';
        score = 2;
      } else if (isAir(foot) && isAir(floor)) {
        const depth = isAir(sub1) ? (isAir(sub2) ? 3 : 2) : 1;
        label = depth >= 3 ? 'fall_risk' : 'step_down';
        score = depth >= 3 ? 7 : 1;
      } else if (isKnownHazard(tx, by, tz)) {
        label = 'hazard_memory';
        score = Math.max(score, 5);
      }
      if (HAZARD_SLOW.has(nameOf(floor))) score += 1;
      if (score > worstScore) {
        worstScore = score;
        worstLabel = label;
      }
      if (worstScore >= 10) break;
    }
    return { label: worstLabel, score: worstScore };
  }

  function detectCliff(bx, by, bz) {
    for (const [key, dir] of Object.entries(DIRECTIONS)) {
      const tx = bx + dir.dx;
      const tz = bz + dir.dz;
      if (isAir(blockAt(tx, by, tz))
        && isAir(blockAt(tx, by - 1, tz))
        && isAir(blockAt(tx, by - 2, tz))) {
        return { hasCliff: true, direction: key, label: dir.label };
      }
    }
    return { hasCliff: false, direction: null, label: null };
  }

  function computeRisk(s) {
    let r = 0;
    if (s.maxSeverity >= SEVERITY.FATAL) r += 5;
    if (s.maxSeverity >= SEVERITY.DAMAGE) r += 2;
    if (s.isEnclosed) r += 2;
    if (s.cliff.hasCliff) r += 1;
    for (const v of Object.values(s.traversability)) {
      if (['unsafe_lava', 'unsafe_fire', 'fall_risk'].includes(v)) r += 1;
    }
    if (HAZARD_FATAL.has(nameOf(s.feetBlock)) || HAZARD_FATAL.has(nameOf(s.headBlock))) r += 4;
    if (HAZARD_DAMAGE.has(nameOf(s.standingOn))) r += 2;
    return Math.min(10, r);
  }

  function classifyStuck({ feetBlock, headBlock, hazards, traversability, locomotionRisk }) {
    if (HAZARD_FATAL.has(nameOf(feetBlock))) return 'lava_immobilization';
    if (HAZARD_FATAL.has(nameOf(headBlock))) return 'suffocation_hazard';
    const blocked = Object.values(traversability).filter((v) => ['blocked', 'unsafe_lava', 'unsafe_fire'].includes(v)).length;
    if (blocked >= 4) return 'collision_deadlock';
    if (locomotionRisk >= 8) return 'terrain_deadlock';
    if (HAZARD_LIQUID.has(nameOf(feetBlock))) return 'liquid_drag';
    if (hazards.some((h) => h.severity === SEVERITY.FATAL && h.dist < 3)) return 'lava_proximity';
    return 'movement_blocked';
  }

  function hazardSummary(hazards) {
    if (!hazards.length) return 'clear';
    const seen = new Set();
    const parts = [];
    for (const h of hazards.slice(0, 5)) {
      if (seen.has(h.type)) continue;
      seen.add(h.type);
      const dir = Math.abs(h.dx) >= Math.abs(h.dz)
        ? (h.dx > 0 ? 'E' : 'W')
        : (h.dz > 0 ? 'S' : 'N');
      parts.push(`${h.type.replace(/_/g, ' ')} ${Math.round(h.dist)}m ${dir}`);
    }
    return parts.join('; ');
  }

  function invalid(reason, radius) {
    return {
      valid: false,
      reason,
      radius,
      scanned_at: nowFn(),
      hazards: [],
      hazardSummary: 'position_invalid',
      traversability: { N: 'unknown', S: 'unknown', E: 'unknown', W: 'unknown' },
      escapeVector: { direction: 'N', label: 'north', dx: 0, dz: -1, score: 0 },
      standingOn: 'unknown',
      feetBlock: 'unknown',
      headBlock: 'unknown',
      locomotionRisk: null,
      isEnclosed: false,
      cliffNearby: false,
      cliffDirection: null,
      stuckClass: 'unknown',
      lavaNearby: null,
      waterNearby: null,
      nearbyBlocksCompact: [],
      hazardMemorySize: hazardMemory.length,
    };
  }

  function scan(radius = SCAN_RADIUS_DEFAULT) {
    const r = Number.isFinite(radius) && radius > 0 ? radius : SCAN_RADIUS_DEFAULT;
    pruneMemory();
    const pos = bot && bot.entity && bot.entity.position;
    if (!pos) return invalid('no_entity', r);
    if (!isValidPosition(pos)) {
      if (typeof log === 'function') log(`perception_position_invalid x=${pos.x} y=${pos.y} z=${pos.z}`);
      return invalid('position_invalid', r);
    }

    const bx = Math.floor(pos.x);
    const by = Math.floor(pos.y);
    const bz = Math.floor(pos.z);
    const hazards = [];
    const nearbyBlocksCompact = [];
    let maxSeverity = 0;

    for (let dx = -r; dx <= r; dx += 1) {
      for (let dy = -2; dy <= 3; dy += 1) {
        for (let dz = -r; dz <= r; dz += 1) {
          if (dx * dx + dz * dz > r * r) continue;
          const block = blockAt(bx + dx, by + dy, bz + dz);
          if (!block) continue;
          const sev = hazardSeverity(block);
          if (sev <= 0) continue;
          const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
          hazards.push({
            type: nameOf(block),
            hazardClass: hazardClass(block),
            severity: sev,
            dx, dy, dz, dist,
          });
          if (sev > maxSeverity) maxSeverity = sev;
          recordHazardPosition(bx + dx, by + dy, bz + dz, hazardClass(block));
          if (Math.abs(dx) <= 4 && Math.abs(dy) <= 2 && Math.abs(dz) <= 4) {
            nearbyBlocksCompact.push({ type: nameOf(block), dx, dy, dz });
          }
        }
      }
    }
    hazards.sort((a, b) => a.dist - b.dist);

    const standingOn = blockAt(bx, by - 1, bz);
    const feetBlock = blockAt(bx, by, bz);
    const headBlock = blockAt(bx, by + 1, bz);

    const traversability = {};
    const dirScores = {};
    for (const [key, dir] of Object.entries(DIRECTIONS)) {
      const result = classifyDirection(bx, by, bz, dir.dx, dir.dz);
      traversability[key] = result.label;
      dirScores[key] = result.score;
    }

    const [bestDir] = Object.entries(dirScores).sort((a, b) => a[1] - b[1]);
    const escapeDir = DIRECTIONS[bestDir[0]];
    const escapeVector = {
      direction: bestDir[0],
      label: escapeDir.label,
      dx: escapeDir.dx,
      dz: escapeDir.dz,
      score: bestDir[1],
    };

    const blockedDirs = Object.values(traversability)
      .filter((v) => ['blocked', 'unsafe_lava', 'unsafe_fire', 'hazardous'].includes(v)).length;
    const isEnclosed = blockedDirs >= 3;
    const cliff = detectCliff(bx, by, bz);
    const locomotionRisk = computeRisk({
      maxSeverity, isEnclosed, cliff, traversability, feetBlock, headBlock, standingOn,
    });
    const stuckClass = classifyStuck({ feetBlock, headBlock, hazards, traversability, locomotionRisk });
    const summary = hazardSummary(hazards);
    const result = {
      valid: true,
      reason: null,
      radius: r,
      scanned_at: nowFn(),
      hazards: hazards.slice(0, 8),
      hazardSummary: summary,
      traversability,
      escapeVector,
      standingOn: nameOf(standingOn) || 'unknown',
      feetBlock: nameOf(feetBlock) || 'air',
      headBlock: nameOf(headBlock) || 'air',
      locomotionRisk,
      isEnclosed,
      cliffNearby: cliff.hasCliff,
      cliffDirection: cliff.label,
      stuckClass,
      lavaNearby: hazards.some((h) => HAZARD_FATAL.has(h.type)),
      waterNearby: hazards.some((h) => HAZARD_LIQUID.has(h.type)),
      nearbyBlocksCompact: nearbyBlocksCompact.slice(0, 12),
      hazardMemorySize: hazardMemory.length,
    };

    if (hazards.length > 0 || isEnclosed || cliff.hasCliff) {
      if (typeof log === 'function') {
        log(`environment_scan hazardCount=${hazards.length} closest=${hazards[0] ? `${hazards[0].type}@(${hazards[0].dx},${hazards[0].dy},${hazards[0].dz})` : 'none'} locomotionRisk=${locomotionRisk} isEnclosed=${isEnclosed} cliffNearby=${cliff.hasCliff} escapeDir=${escapeVector.direction} stuckClass=${stuckClass}`);
      }
    }
    return result;
  }

  function getLLMContext(s) {
    if (!s || !s.traversability) return 'perception: unavailable';
    const travLines = Object.entries(s.traversability).map(([d, v]) => `  ${d}:${v}`).join('  ');
    const flags = [
      s.isEnclosed && 'ENCLOSED',
      s.cliffNearby && `cliff-${s.cliffDirection}`,
      s.locomotionRisk >= 7 && `HIGH-RISK(${s.locomotionRisk})`,
    ].filter(Boolean).join(' ');
    return [
      `standing_on: ${s.standingOn}`,
      `hazards: ${s.hazardSummary}`,
      `risk: ${s.locomotionRisk}/10${flags ? ` ${flags}` : ''}`,
      `movement: ${travLines}`,
      `escape: ${s.escapeVector.label}`,
    ].join(' | ');
  }

  function getHazardMemory() { return [...hazardMemory]; }

  return { scan, getLLMContext, recordHazardPosition, isKnownHazard, getHazardMemory };
}

module.exports = {
  createEnvironmentPerception,
  SCAN_RADIUS_DEFAULT,
  HAZARD_TTL_MS,
  HAZARD_MEMORY_MAX,
  HAZARD_FATAL,
  HAZARD_DAMAGE,
  HAZARD_SLOW,
  HAZARD_LIQUID,
};
