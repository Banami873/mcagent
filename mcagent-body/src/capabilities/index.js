'use strict';

// 原子能力层（“肌肉记忆”）：把会话动作适配为可取消、带范围校验和写后核对的调用。
// 不包含任务目标逻辑，不调用模型，不维护队列；身体仲裁由 TaskKernel 负责。

const { TaskError } = require('../tasks/errors');
const { normalizeScope, regionsContain, assertWritable, assertBlockWritable } = require('./scope');

let Vec3 = null;
try {
  ({ Vec3 } = require('vec3'));
} catch (_) {
  Vec3 = null;
}

function vec(x, y, z) {
  return Vec3 ? new Vec3(x, y, z) : { x, y, z };
}

const BASE_CAPABILITIES = Object.freeze([
  'move', 'follow', 'flee', 'swim', 'walk_through_door', 'turn', 'shield', 'interact',
  'inventory', 'sort', 'equip', 'toss', 'eat',
]);
// 新原语默认关闭（fail-closed），需在隔离服逐项冒烟后通过 MCAGENT_CAPABILITIES 显式启用。
const NEW_CAPABILITIES = Object.freeze(['scan', 'dig', 'place', 'collect', 'attack', 'select_tool']);
const ALL_CAPABILITIES = Object.freeze([...BASE_CAPABILITIES, ...NEW_CAPABILITIES]);
const DEFAULT_ENABLED_CAPABILITIES = BASE_CAPABILITIES;

const HOSTILE_MOBS = new Set([
  'zombie', 'husk', 'drowned', 'skeleton', 'stray', 'wither_skeleton', 'creeper',
  'spider', 'cave_spider', 'enderman', 'witch', 'pillager', 'vindicator', 'evoker',
  'ravager', 'vex', 'blaze', 'ghast', 'magma_cube', 'slime', 'phantom', 'silverfish',
  'guardian', 'elder_guardian', 'shulker', 'piglin_brute', 'hoglin', 'zoglin', 'warden',
]);

const FACES = Object.freeze({
  down: { support: [0, -1, 0], face: [0, 1, 0] },
  up: { support: [0, 1, 0], face: [0, -1, 0] },
  north: { support: [0, 0, -1], face: [0, 0, 1] },
  south: { support: [0, 0, 1], face: [0, 0, -1] },
  west: { support: [-1, 0, 0], face: [1, 0, 0] },
  east: { support: [1, 0, 0], face: [-1, 0, 0] },
});

function finite(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function invalid(message, detail) {
  return new TaskError('invalid_params', message, detail);
}

function abortError(signal) {
  const reason = signal && signal.aborted ? signal.reason : null;
  if (reason === 'preempted') return new TaskError('preempted', '原语被抢占');
  if (reason === 'timeout') return new TaskError('timeout', '原语超时');
  return new TaskError('cancelled', '原语已取消');
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError(signal);
}

function readTarget(params, label = '目标') {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw invalid(`${label}参数必须为对象`);
  }
  if (!finite(params.x) || !finite(params.y) || !finite(params.z)) {
    throw invalid(`${label}坐标无效`);
  }
  return { x: params.x, y: params.y, z: params.z };
}

function readBlockPos(params, label = '方块') {
  const t = readTarget(params, label);
  return { x: Math.floor(t.x), y: Math.floor(t.y), z: Math.floor(t.z) };
}

function readPositive(params, key, fallback, max) {
  const value = params[key] === undefined ? fallback : params[key];
  if (!finite(value) || value <= 0) throw invalid(`${key} 必须为正数`);
  return max ? Math.min(value, max) : value;
}

function readCount(params, key, fallback, max) {
  const value = params[key] === undefined ? fallback : params[key];
  if (!Number.isInteger(value) || value < 1) throw invalid(`${key} 必须为正整数`);
  return Math.min(value, max);
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortError(signal));
      return;
    }
    let timer = null;
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function safeStop(session) {
  try {
    if (typeof session.stop === 'function') session.stop();
  } catch (_) {
    // 停止失败不应掩盖取消结果
  }
}

async function abortable(meta, run, { stopOnAbort = false } = {}) {
  const signal = meta && meta.signal;
  throwIfAborted(signal);
  const onAbort = () => {
    if (stopOnAbort) safeStop(meta.session);
  };
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  try {
    const result = await run();
    if (signal && signal.aborted) throw abortError(signal);
    return result;
  } catch (err) {
    if (signal && signal.aborted) throw abortError(signal);
    throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

function requireBot(session) {
  const bot = session && session.bot;
  if (!bot) throw new TaskError('not_connected', '角色未连接');
  return bot;
}

function selfPosition(bot) {
  const p = bot && bot.entity && bot.entity.position;
  if (!p || !finite(p.x) || !finite(p.y) || !finite(p.z)) {
    throw new TaskError('not_connected', '读不到角色位置');
  }
  return p;
}

function distanceToBlock(bot, pos) {
  const p = selfPosition(bot);
  const dx = p.x - (pos.x + 0.5);
  const dy = p.y - (pos.y + 0.5);
  const dz = p.z - (pos.z + 0.5);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function distanceBetween(a, b) {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2 + (a.z - b.z) ** 2);
}

function blockAt(bot, pos) {
  if (typeof bot.blockAt !== 'function') return null;
  return bot.blockAt(vec(pos.x, pos.y, pos.z));
}

function readBoxPos(raw, label) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid(`${label}必须为 {x,y,z}`);
  if (!finite(raw.x) || !finite(raw.y) || !finite(raw.z)) throw invalid(`${label}坐标无效`);
  return { x: raw.x, y: raw.y, z: raw.z };
}

function readBox(params) {
  const a = readBoxPos(params.min, '扫描 min');
  const b = readBoxPos(params.max, '扫描 max');
  return {
    min: { x: Math.floor(Math.min(a.x, b.x)), y: Math.floor(Math.min(a.y, b.y)), z: Math.floor(Math.min(a.z, b.z)) },
    max: { x: Math.floor(Math.max(a.x, b.x)), y: Math.floor(Math.max(a.y, b.y)), z: Math.floor(Math.max(a.z, b.z)) },
  };
}

function pointInBox(pos, box, pad = 0) {
  return pos && finite(pos.x) && finite(pos.y) && finite(pos.z)
    && pos.x >= box.min.x - pad && pos.x <= box.max.x + pad
    && pos.y >= box.min.y - pad && pos.y <= box.max.y + pad
    && pos.z >= box.min.z - pad && pos.z <= box.max.z + pad;
}

function isReplaceable(block) {
  if (!block) return false;
  const name = String(block.name || '');
  if (name === 'air' || name === 'cave_air' || name === 'void_air') return true;
  return block.boundingBox === 'empty' && name !== 'lava' && name !== 'water';
}

function isSolid(block) {
  if (!block) return false;
  const name = String(block.name || '');
  if (name === 'air' || name === 'cave_air' || name === 'void_air') return false;
  if (block.boundingBox === 'empty') return false;
  return true;
}

function itemView(it) {
  return it ? { name: String(it.name || ''), count: Number(it.count) || 0 } : null;
}

function createCapabilityExecutor(options = {}) {
  const session = options.session;
  if (!session) throw new TaskError('invalid_kernel', 'createCapabilityExecutor 需要 session');
  const reach = options.reach === undefined ? 4.5 : options.reach;
  const attackIntervalMs = options.attackIntervalMs === undefined ? 600 : options.attackIntervalMs;
  const capOptions = { ...options, session };

  const impl = {
    async move(params, meta) {
      const t = readTarget(params);
      const range = params.range === undefined ? 1 : params.range;
      if (!Number.isInteger(range) || range < 0) throw invalid('range 必须为非负整数');
      if (params.sneak !== undefined && typeof params.sneak !== 'boolean') throw invalid('sneak 必须为布尔值');
      if (meta.scope && meta.scope.regions && meta.scope.regions.length > 0
        && !regionsContain(meta.scope.regions, t)) {
        throw new TaskError('out_of_scope', '移动目标超出授权区域', { target: t });
      }
      const timeoutMs = params.timeout_ms === undefined
        ? undefined
        : readPositive(params, 'timeout_ms', 30000, 600000);
      return abortable(meta, async () => {
        const res = await session.move({
          x: t.x,
          y: t.y,
          z: t.z,
          range,
          sneak: params.sneak === true,
          ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
          ...(params.request_id ? { request_id: String(params.request_id) } : {}),
        });
        return { ok: true, moved: t, result: res };
      }, { stopOnAbort: true });
    },

    async follow(params, meta) {
      const player = typeof params.player === 'string' ? params.player.trim() : '';
      if (!player) throw invalid('follow 需要 player');
      const range = params.range === undefined ? 2 : params.range;
      if (!Number.isInteger(range) || range < 1) throw invalid('range 必须为正整数');
      const timeoutMs = params.timeout_ms === undefined ? 60000 : readPositive(params, 'timeout_ms', 60000, 600000);
      return abortable(meta, async () => {
        const res = await session.follow(player, { range, timeout_ms: timeoutMs });
        return { ok: true, ...res };
      });
    },

    async flee(params, meta) {
      return abortable(meta, async () => {
        const res = await session.flee({
          timeout_ms: params.timeout_ms === undefined ? undefined : readPositive(params, 'timeout_ms', 5000, 60000),
        });
        return { ok: true, ...res };
      }, { stopOnAbort: true });
    },

    async swim(params, meta) {
      const t = readBlockPos(params, '游泳');
      if (meta.scope && meta.scope.regions && meta.scope.regions.length > 0
        && !regionsContain(meta.scope.regions, t)) {
        throw new TaskError('out_of_scope', '游泳目标超出授权区域', { target: t });
      }
      const range = params.range === undefined ? 1 : params.range;
      if (!Number.isInteger(range) || range < 0) throw invalid('range 必须为非负整数');
      const timeoutMs = params.timeout_ms === undefined ? 20000 : readPositive(params, 'timeout_ms', 20000, 600000);
      return abortable(meta, async () => {
        const res = await session.swim({ x: t.x, y: t.y, z: t.z, range, timeout_ms: timeoutMs });
        return { ok: true, ...res };
      }, { stopOnAbort: true });
    },

    async walk_through_door(params, meta) {
      const t = readBlockPos(params, '门');
      const to = readTarget({ x: params.to_x, y: params.to_y, z: params.to_z }, '终点');
      assertWritable(meta.scope, t, '开门');
      if (meta.scope && meta.scope.regions && !regionsContain(meta.scope.regions, to)) {
        throw new TaskError('out_of_scope', '过门终点超出授权区域', { target: to });
      }
      const timeoutMs = params.timeout_ms === undefined ? 4000 : readPositive(params, 'timeout_ms', 4000, 15000);
      return abortable(meta, async () => {
        const res = await session.walkThroughDoor({
          x: t.x, y: t.y, z: t.z, to_x: to.x, to_y: to.y, to_z: to.z, timeout_ms: timeoutMs,
        });
        return { ok: true, ...res };
      }, { stopOnAbort: true });
    },

    async turn(params, meta) {
      const t = readTarget(params, '转向');
      return abortable(meta, async () => {
        const res = await session.turn(t.x, t.y, t.z);
        return { ok: true, ...res };
      });
    },

    async shield(params, meta) {
      const holdMs = params.hold_ms === undefined ? 1200 : params.hold_ms;
      if (!Number.isInteger(holdMs) || holdMs < 0 || holdMs > 60000) throw invalid('hold_ms 必须为 0–60000 的整数');
      if (params.offhand !== undefined && typeof params.offhand !== 'boolean') throw invalid('offhand 必须为布尔值');
      return abortable(meta, async () => {
        const res = await session.shield({ hold_ms: holdMs, offhand: params.offhand === true });
        return { ok: true, ...res };
      }, { stopOnAbort: true });
    },

    async interact(params, meta) {
      const pos = readBlockPos(params, '交互');
      assertWritable(meta.scope, pos, '交互');
      const bot = requireBot(session);
      const block = blockAt(bot, pos);
      if (!block) throw new TaskError('block_missing', '目标方块不存在', { target: pos });
      assertBlockWritable(meta.scope, pos, String(block.name || ''), '交互');
      if (distanceToBlock(bot, pos) > reach) {
        throw new TaskError('out_of_range', '交互目标超出触及范围', { target: pos });
      }
      return abortable(meta, async () => {
        const res = await session.interact(pos.x, pos.y, pos.z);
        const after = blockAt(bot, pos);
        if (!after) throw new TaskError('verification_failed', '交互后无法核对目标方块', { target: pos });
        return { ok: true, ...res, verified: true };
      });
    },

    async inventory(_params, meta) {
      throwIfAborted(meta && meta.signal);
      const res = session.inventory();
      return { ok: true, ...res };
    },

    async sort(_params, meta) {
      return abortable(meta, async () => {
        const res = await session.sortInventory();
        return { ok: true, ...res };
      });
    },

    async equip(params, meta) {
      const item = typeof params.item === 'string' ? params.item.trim() : '';
      if (!item) throw invalid('equip 需要 item');
      const destination = params.destination === undefined ? 'hand' : String(params.destination);
      return abortable(meta, async () => {
        const res = await session.equip(item, destination);
        const held = res && res.equipped ? res.equipped.name : item;
        return { ok: true, equipped: { name: held, destination }, inventory: res && res.inventory };
      });
    },

    async toss(params, meta) {
      const item = typeof params.item === 'string' ? params.item.trim() : '';
      if (!item) throw invalid('toss 需要 item');
      if (!Number.isInteger(params.count) || params.count < 1) throw invalid('count 必须为正整数');
      const scope = meta.scope || normalizeScope(null);
      if (!scope.allowDiscard) {
        throw new TaskError('discard_not_allowed', '未获授权丢弃物品', { item });
      }
      return abortable(meta, async () => {
        const before = session.inventory();
        const res = await session.toss(item, params.count);
        const after = session.inventory();
        const countOf = (inv) => ((inv && inv.items) || [])
          .filter((it) => it.name === item)
          .reduce((sum, it) => sum + (Number(it.count) || 0), 0);
        const expected = Math.max(0, countOf(before) - params.count);
        if (countOf(after) !== expected) {
          throw new TaskError('verification_failed', '丢弃后背包数量与预期不符', {
            item, expected, actual: countOf(after),
          });
        }
        return { ok: true, ...res, verified: true };
      });
    },

    async eat(params, meta) {
      const item = typeof params.item === 'string' && params.item.trim() ? params.item.trim() : null;
      return abortable(meta, async () => {
        const res = await session.eat(item);
        return { ok: true, ...res };
      });
    },

    async scan(params, meta) {
      const box = readBox(params);
      let names = null;
      if (params.blocks !== undefined) {
        if (!Array.isArray(params.blocks) || params.blocks.length === 0
          || params.blocks.some((n) => typeof n !== 'string' || !n.trim())) {
          throw invalid('blocks 必须为非空字符串数组');
        }
        names = new Set(params.blocks.map((n) => n.trim()));
      }
      let regex = null;
      if (params.pattern !== undefined) {
        if (typeof params.pattern !== 'string' || !params.pattern.trim() || params.pattern.length > 128) {
          throw invalid('pattern 必须为非空字符串（不超过 128 字符）');
        }
        try {
          regex = new RegExp(params.pattern);
        } catch (_) {
          throw invalid('pattern 不是合法正则');
        }
      }
      if (!names && !regex) throw invalid('scan 需要 blocks 或 pattern');
      const count = params.count === undefined ? 64 : readCount(params, 'count', 64, 256);
      const scope = meta.scope || normalizeScope(null);
      const regions = Array.isArray(scope.regions) ? scope.regions : [];
      const authorized = regions.some((r) => (
        box.min.x >= r.min.x && box.min.y >= r.min.y && box.min.z >= r.min.z
        && box.max.x <= r.max.x && box.max.y <= r.max.y && box.max.z <= r.max.z
      ));
      if (!authorized) {
        throw new TaskError('out_of_scope', '扫描区域超出授权区域', { min: box.min, max: box.max });
      }
      const center = {
        x: (box.min.x + box.max.x) / 2,
        y: (box.min.y + box.max.y) / 2,
        z: (box.min.z + box.max.z) / 2,
      };
      const radius = Math.ceil(Math.hypot(
        (box.max.x - box.min.x) / 2, (box.max.y - box.min.y) / 2, (box.max.z - box.min.z) / 2,
      )) + 1;
      if (radius > 64) throw new TaskError('region_too_large', '扫描区域过大，请拆分授权区域', { radius });
      const bot = requireBot(session);
      if (typeof bot.findBlocks !== 'function') {
        throw new TaskError('capability_unavailable', '执行器不支持方块扫描');
      }
      const matchName = (name) => (names ? names.has(name) : false) || (regex ? regex.test(name) : false);
      return abortable(meta, async () => {
        let positions = [];
        try {
          positions = bot.findBlocks({
            point: vec(center.x, center.y, center.z),
            matching: (block) => {
              const name = String(block && block.name || '');
              if (!matchName(name)) return false;
              const pos = block && (block.position || block.pos);
              return !pos || pointInBox(pos, box);
            },
            maxDistance: radius,
            count,
          });
        } catch (err) {
          throw new TaskError('scan_failed', `方块扫描失败: ${err && err.message ? err.message : 'unknown'}`);
        }
        throwIfAborted(meta.signal);
        const seen = new Set();
        const found = [];
        for (const rawPos of Array.isArray(positions) ? positions : []) {
          if (!rawPos || !finite(rawPos.x) || !finite(rawPos.y) || !finite(rawPos.z)) continue;
          const pos = { x: Math.floor(rawPos.x), y: Math.floor(rawPos.y), z: Math.floor(rawPos.z) };
          const key = `${pos.x},${pos.y},${pos.z}`;
          if (seen.has(key)) continue;
          const block = blockAt(bot, pos) || { name: matchName(String(rawPos.name || '')) ? rawPos.name : '' };
          const name = String(block && block.name || rawPos.name || '');
          if (!name || !matchName(name)) continue;
          seen.add(key);
          found.push({ ...pos, name });
        }
        let selfPos = null;
        try {
          selfPos = selfPosition(bot);
        } catch (_) {
          selfPos = null;
        }
        if (selfPos) {
          const dist2 = (b) => (b.x + 0.5 - selfPos.x) ** 2 + (b.y + 0.5 - selfPos.y) ** 2 + (b.z + 0.5 - selfPos.z) ** 2;
          found.sort((a, b) => dist2(a) - dist2(b));
        }
        return { ok: true, blocks: found, count: found.length, complete: found.length < count };
      });
    },

    async dig(params, meta) {
      const pos = readBlockPos(params, '挖掘');
      assertWritable(meta.scope, pos, '破坏');
      const bot = requireBot(session);
      const block = blockAt(bot, pos);
      if (!block) throw new TaskError('block_missing', '目标方块不存在或未加载', { target: pos });
      const name = String(block.name || '');
      if (name === 'air' || name === 'cave_air' || name === 'void_air') {
        throw new TaskError('block_missing', '目标位置没有方块', { target: pos });
      }
      assertBlockWritable(meta.scope, pos, name, '破坏');
      if (distanceToBlock(bot, pos) > reach) {
        throw new TaskError('out_of_range', '挖掘目标超出触及范围', { target: pos });
      }
      if (typeof bot.dig !== 'function') throw new TaskError('capability_unavailable', '执行器不支持破坏方块');
      const signal = meta.signal;
      return abortable(meta, async () => {
        const onAbort = () => {
          try {
            if (typeof bot.stopDigging === 'function') bot.stopDigging();
          } catch (_) {
            // ignore
          }
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        try {
          await bot.dig(block, true);
        } finally {
          if (signal) signal.removeEventListener('abort', onAbort);
        }
        throwIfAborted(signal);
        const after = blockAt(bot, pos);
        if (!after || String(after.name || '') === name) {
          throw new TaskError('verification_failed', '破坏后方块未发生变化', {
            target: pos, before: name, after: after ? after.name : null,
          });
        }
        return { ok: true, dig: { x: pos.x, y: pos.y, z: pos.z, before: name, after: after.name }, verified: true };
      });
    },

    async place(params, meta) {
      const pos = readBlockPos(params, '放置');
      const against = params.against === undefined ? 'down' : String(params.against).toLowerCase();
      const dir = FACES[against];
      if (!dir) throw invalid('against 必须为 down/up/north/south/east/west');
      const bot = requireBot(session);
      assertWritable(meta.scope, pos, '放置');
      const existing = blockAt(bot, pos);
      if (!existing) throw new TaskError('block_missing', '目标位置未加载', { target: pos });
      if (!isReplaceable(existing)) {
        throw new TaskError('target_occupied', '目标位置已被占用', { target: pos, block: existing.name });
      }
      const supportPos = {
        x: pos.x + dir.support[0],
        y: pos.y + dir.support[1],
        z: pos.z + dir.support[2],
      };
      const support = blockAt(bot, supportPos);
      if (!isSolid(support)) {
        throw new TaskError('invalid_support', '放置依托方块不存在或不实心', { support: supportPos });
      }
      if (distanceToBlock(bot, pos) > reach) {
        throw new TaskError('out_of_range', '放置目标超出触及范围', { target: pos });
      }
      const held = bot.heldItem && bot.heldItem.name ? String(bot.heldItem.name) : '';
      const item = params.item === undefined ? held : String(params.item).trim();
      if (!item) throw new TaskError('no_held_item', '主手没有可放置物品');
      if (params.item !== undefined && held !== item) {
        throw new TaskError('wrong_item', `主手物品 ${held || '(空)'} 不是要放置的 ${item}`, { item, held });
      }
      if (typeof bot.placeBlock !== 'function') throw new TaskError('capability_unavailable', '执行器不支持放置方块');
      const signal = meta.signal;
      return abortable(meta, async () => {
        const onAbort = () => {
          try {
            if (bot.pathfinder && typeof bot.pathfinder.stop === 'function') bot.pathfinder.stop();
          } catch (_) {
            // ignore
          }
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        try {
          await bot.placeBlock(support, vec(dir.face[0], dir.face[1], dir.face[2]));
        } finally {
          if (signal) signal.removeEventListener('abort', onAbort);
        }
        throwIfAborted(signal);
        const after = blockAt(bot, pos);
        if (!after || isReplaceable(after) || String(after.name || '') !== item) {
          throw new TaskError('verification_failed', '放置后目标方块未变为预期物品', {
            target: pos, expected: item, actual: after ? after.name : null,
          });
        }
        return { ok: true, placed: { x: pos.x, y: pos.y, z: pos.z, item }, verified: true };
      });
    },

    async select_tool(params, meta) {
      const pos = readBlockPos(params, '选工具');
      const bot = requireBot(session);
      const block = blockAt(bot, pos);
      if (!block) throw new TaskError('block_missing', '目标方块不存在或未加载', { target: pos });
      if (!bot.pathfinder || typeof bot.pathfinder.bestHarvestTool !== 'function') {
        throw new TaskError('capability_unavailable', '上游寻路插件未提供 bestHarvestTool');
      }
      return abortable(meta, async () => {
        const tool = bot.pathfinder.bestHarvestTool(block);
        if (!tool || !tool.name) {
          return { ok: true, tool: null, changed: false, block: block.name };
        }
        const held = bot.heldItem && bot.heldItem.name ? String(bot.heldItem.name) : '';
        if (held === tool.name) {
          return { ok: true, tool: tool.name, changed: false, block: block.name };
        }
        const res = await session.equip(tool.name, 'hand');
        const afterHeld = bot.heldItem && bot.heldItem.name ? String(bot.heldItem.name) : '';
        if (afterHeld !== tool.name) {
          throw new TaskError('verification_failed', '切换工具后主手与预期不符', {
            expected: tool.name, actual: afterHeld || null,
          });
        }
        return { ok: true, tool: tool.name, changed: true, block: block.name, inventory: res && res.inventory };
      });
    },

    async attack(params, meta) {
      const rawId = params.entity_id;
      if ((typeof rawId !== 'number' && typeof rawId !== 'string') || String(rawId).trim() === '') {
        throw invalid('attack 需要 entity_id');
      }
      const targetId = String(rawId);
      const bot = requireBot(session);
      const scope = meta.scope || normalizeScope(null);
      const timeoutMs = params.timeout_ms === undefined ? 5000 : readPositive(params, 'timeout_ms', 5000, 60000);
      const findEntity = () => {
        const entities = bot.entities && typeof bot.entities === 'object'
          ? (Array.isArray(bot.entities) ? bot.entities : Object.values(bot.entities))
          : [];
        return entities.find((e) => e && String(e.id) === targetId) || null;
      };
      const initial = findEntity();
      if (!initial) throw new TaskError('entity_not_found', '目标实体不存在', { entity_id: rawId });
      if (initial.type === 'player' || initial.username || initial.name === 'player') {
        throw new TaskError('protected_target', '不能攻击玩家', { entity_id: rawId });
      }
      const species = String(initial.name || initial.displayName || '').toLowerCase().replace(/^minecraft:/, '');
      if (!HOSTILE_MOBS.has(species)) {
        throw new TaskError('protected_target', `目标不是敌对生物: ${species || '未知'}`, { entity_id: rawId });
      }
      const startPos = selfPosition(bot);
      if (distanceBetween(startPos, initial.position) > scope.attackRange) {
        throw new TaskError('out_of_range', '目标超出防御半径', {
          entity_id: rawId, distance: distanceBetween(startPos, initial.position), range: scope.attackRange,
        });
      }
      if (typeof bot.attack !== 'function') throw new TaskError('capability_unavailable', '执行器不支持攻击');
      const signal = meta.signal;
      return abortable(meta, async () => {
        const deadline = Date.now() + timeoutMs;
        let swings = 0;
        for (;;) {
          throwIfAborted(signal);
          const cur = findEntity();
          if (!cur || cur.dead === true || (finite(cur.health) && cur.health <= 0)) {
            return { ok: true, killed: true, entity_id: cur ? cur.id : rawId, species, swings, verified: true };
          }
          const pos = selfPosition(bot);
          if (!cur.position || distanceBetween(pos, cur.position) > scope.attackRange) {
            throw new TaskError('out_of_range', '目标已离开防御半径', { entity_id: rawId, swings });
          }
          bot.attack(cur);
          swings += 1;
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await sleepAbortable(Math.min(attackIntervalMs, remaining), signal);
        }
        throw new TaskError('target_alive', '攻击超时目标仍存活', { entity_id: rawId, swings });
      });
    },

    async collect(params, meta) {
      const center = readBlockPos(params, '拾取中心');
      const radius = params.radius === undefined ? 4 : readPositive(params, 'radius', 4, 16);
      const count = params.count === undefined ? 8 : readCount(params, 'count', 8, 32);
      const timeoutMs = params.timeout_ms === undefined ? 8000 : readPositive(params, 'timeout_ms', 8000, 120000);
      if (meta.scope && meta.scope.regions && meta.scope.regions.length > 0
        && !regionsContain(meta.scope.regions, center)) {
        throw new TaskError('out_of_scope', '拾取中心超出授权区域', { target: center });
      }
      const bot = requireBot(session);
      const listDrops = () => {
        const entities = bot.entities && typeof bot.entities === 'object'
          ? (Array.isArray(bot.entities) ? bot.entities : Object.values(bot.entities))
          : [];
        return entities.filter((e) => e && e.name === 'item' && e.position
          && distanceBetween(e.position, center) <= radius);
      };
      const deadline = Date.now() + timeoutMs;
      return abortable(meta, async () => {
        const collected = [];
        const visited = new Set();
        for (let n = 0; n < count; n += 1) {
          throwIfAborted(meta.signal);
          if (Date.now() >= deadline) break;
          const drops = listDrops().filter((e) => !visited.has(String(e.id)));
          if (drops.length === 0) break;
          const botPos = selfPosition(bot);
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
          throwIfAborted(meta.signal);
          const still = listDrops().some((e) => String(e.id) === String(target.id));
          if (!still) collected.push(target.id);
        }
        return { ok: true, collected, verified: true };
      }, { stopOnAbort: true });
    },
  };

  // 测试与目录只认可已实现的函数名；session 缺方法时仍暴露（调用时报错可核对）。
  function act(name, params, meta = {}) {
    if (typeof name !== 'string' || !impl[name]) {
      throw new TaskError('capability_unavailable', `未知原子能力: ${String(name)}`, { name });
    }
    const scope = normalizeScope(meta.scope);
    const callMeta = { ...meta, scope, session };
    return impl[name](params === undefined ? {} : params, callMeta);
  }

  return { act, names: Object.keys(impl), reach };
}

function createObserver(options = {}) {
  const session = options.session;
  if (!session) throw new TaskError('invalid_kernel', 'createObserver 需要 session');
  return async function observe(meta = {}) {
    if (meta.signal && meta.signal.aborted) throw abortError(meta.signal);
    let inventory = null;
    try {
      inventory = session.inventory();
    } catch (_) {
      inventory = null;
    }
    return {
      observed_at: Date.now(),
      status: session.status(),
      inventory,
    };
  };
}

module.exports = {
  BASE_CAPABILITIES,
  NEW_CAPABILITIES,
  ALL_CAPABILITIES,
  DEFAULT_ENABLED_CAPABILITIES,
  HOSTILE_MOBS,
  createCapabilityExecutor,
  createObserver,
  normalizeScope,
};
