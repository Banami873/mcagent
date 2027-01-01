'use strict';

// 原子能力层（“肌肉记忆”）：把会话动作适配为可取消、带范围校验和写后核对的调用。
// 不包含任务目标逻辑，不调用模型，不维护队列；身体仲裁由 TaskKernel 负责。

const { TaskError } = require('../tasks/errors');
const { normalizeScope, regionsContain, assertWritable, assertBlockWritable } = require('./scope');
const { selectTool, harvestRequirement, noToolError } = require('../primitives/tool');
const { attack: attackPrimitive } = require('../primitives/combat');
const { collectDrops } = require('../primitives/collect');
const { eat: eatPrimitive } = require('../primitives/food');
const { lookAt } = require('../primitives/look');
const { craftItem } = require('../primitives/craft');
const { smeltInFurnace } = require('../primitives/smelt');
const { normalizeBlockName, FURNACE_BLOCKS } = require('../primitives/container');
const { planCraftInventory } = require('../primitives/craftplan');
const { createContainerCapabilities } = require('./container');
const { CONTRACTS, evaluateContract } = require('./contract');
const journal = require('./journal');
const {
  CROP_INFO,
  CROP_BY_BLOCK,
  PLANTABLE_BY_ITEM,
  cropStateInBox,
  tillSoil,
  plantCrop,
  normalizeName: normalizeCropName,
} = require('../primitives/farm');
const { isReplaceableBlock } = require('../primitives/replaceable');
const {
  BREEDABLE_ANIMALS,
  defaultFoodFor,
  findEntityById,
  readEntityState,
  listEntities,
  feedAnimal,
  shearSheep,
} = require('../primitives/livestock');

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
// inspect 是只读方块表读取（限授权区域内、有格数上限）；craft 复用 primitives/craft 的窗口点击合成；
// smelt 用熔炉烧炼（湿海绵→海绵等），复用 mineflayer 的熔炉窗口。
// entities/feed_animal/shear 为畜牧薄能力：只读授权区域实体、按 entity_id 投喂繁殖、给羊剪毛并回读状态。
// craft_plan 为只读规划能力：用 mineflayer-crafting-util 生成多级合成计划，执行仍走 craft 能力。
// give_item 为交付薄能力：只对显式指定的玩家、在可交付距离内面向对方丢出并回读自己背包；不读对方背包。
const NEW_CAPABILITIES = Object.freeze([
  'scan', 'dig', 'place', 'collect', 'attack', 'select_tool', 'look_at', 'inspect', 'craft', 'smelt',
  'container_open', 'container_take', 'container_put', 'container_close',
  'crop_state', 'till', 'plant',
  'entities', 'feed_animal', 'shear',
  'craft_plan', 'give_item',
]);
const ALL_CAPABILITIES = Object.freeze([...BASE_CAPABILITIES, ...NEW_CAPABILITIES]);
const DEFAULT_ENABLED_CAPABILITIES = BASE_CAPABILITIES;

const HOSTILE_MOBS = new Set([
  'zombie', 'husk', 'drowned', 'skeleton', 'stray', 'wither_skeleton', 'creeper',
  'spider', 'cave_spider', 'enderman', 'witch', 'pillager', 'vindicator', 'evoker',
  'ravager', 'vex', 'blaze', 'ghast', 'magma_cube', 'slime', 'phantom', 'silverfish',
  'guardian', 'elder_guardian', 'shulker', 'piglin_brute', 'hoglin', 'zoglin', 'warden',
]);

const MAX_INSPECT_CELLS = 65536;

// 动作返回后等待物理结果的短窗口：足够覆盖服务端晚一两个 tick 的同步包，又不会拖住调用方。
const COLLECT_VERIFY_MS = 500;
// 刚挖掉方块时掉落物实体的生成包会晚到；开捡前若视野内暂无掉落物，短暂等待其出现。
const DROP_APPEAR_WAIT_MS = 600;
const DROP_APPEAR_POLL_MS = 50;
const INTERACT_VERIFY_MS = 500;
const FOLLOW_VERIFY_MS = 1500;
const VERIFY_POLL_MS = 50;
const GIVE_REACH = 3;
const GIVE_MAX_COUNT = 64;
const TOSS_VERIFY_MS = 500;

// 受重力影响、放入水中会下沉的方块（放置后目标格可能被水回填，需要向下核对落点）。
const GRAVITY_BLOCKS = new Set(['gravel', 'sand', 'red_sand', 'anvil', 'chipped_anvil', 'damaged_anvil']);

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

async function abortable(meta, run, { stopOnAbort = false, onAbort = null } = {}) {
  const signal = meta && meta.signal;
  throwIfAborted(signal);
  const handleAbort = () => {
    if (onAbort) {
      try {
        onAbort();
      } catch (_) {
        // 取消回调失败不应掩盖取消结果
      }
    }
    if (stopOnAbort) safeStop(meta.session);
  };
  if (signal) signal.addEventListener('abort', handleAbort, { once: true });
  try {
    const result = await run();
    if (signal && signal.aborted) throw abortError(signal);
    return result;
  } catch (err) {
    if (signal && signal.aborted) throw abortError(signal);
    throw err;
  } finally {
    if (signal) signal.removeEventListener('abort', handleAbort);
  }
}

function safeStopFollow(session) {
  try {
    if (!session) return;
    if (typeof session.stopFollow === 'function') {
      session.stopFollow();
      return;
    }
    // 真实会话的 motion 是单槽位；只在当前确实是跟随时才叫停，避免误伤其他动作。
    if ('motion' in session) {
      const motion = session.motion;
      if (!motion || motion.type !== 'follow') return;
      if (typeof session.stop === 'function') session.stop();
      return;
    }
    if (typeof session.stop === 'function') session.stop();
  } catch (_) {
    // 停止失败不应掩盖取消结果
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

// 服务端放置校验用的是“眼睛→被点击的依托方块中心”；眼高 1.62。
const EYE_HEIGHT = 1.62;

function eyePosition(bot) {
  const p = selfPosition(bot);
  return { x: p.x, y: p.y + EYE_HEIGHT, z: p.z };
}

function eyeDistanceToBlock(bot, pos) {
  const e = eyePosition(bot);
  const dx = e.x - (pos.x + 0.5);
  const dy = e.y - (pos.y + 0.5);
  const dz = e.z - (pos.z + 0.5);
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function roundTo(value, digits = 2) {
  const p = 10 ** digits;
  return Math.round(value * p) / p;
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
  return isReplaceableBlock(block);
}

function selfOccupiesBlock(bot, pos) {
  const entity = bot && bot.entity;
  const p = entity && entity.position;
  if (!p || !finite(p.x) || !finite(p.y) || !finite(p.z)) return false;
  const w = finite(entity.width) && entity.width > 0 ? entity.width : 0.6;
  const h = finite(entity.height) && entity.height > 0 ? entity.height : 1.8;
  return p.x - w / 2 < pos.x + 1 && p.x + w / 2 > pos.x
    && p.y < pos.y + 1 && p.y + h > pos.y
    && p.z - w / 2 < pos.z + 1 && p.z + w / 2 > pos.z;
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

function normalizeItemName(name) {
  return String(name || '').replace(/^minecraft:/, '');
}

function readInventorySafe(session) {
  try {
    return typeof session.inventory === 'function' ? session.inventory() : null;
  } catch (_) {
    return null;
  }
}

function inventoryCounts(inv) {
  const counts = new Map();
  const items = inv && Array.isArray(inv.items) ? inv.items : [];
  for (const it of items) {
    if (!it || !it.name) continue;
    const name = normalizeItemName(it.name);
    counts.set(name, (counts.get(name) || 0) + (Number(it.count) || 0));
  }
  return counts;
}

function inventoryTotals(inv) {
  const totals = new Map();
  const items = inv && Array.isArray(inv.items) ? inv.items : [];
  for (const it of items) {
    if (!it || !it.name) continue;
    const key = `${normalizeItemName(it.name)}#${it.metadata ?? ''}`;
    totals.set(key, (totals.get(key) || 0) + (Number(it.count) || 0));
  }
  return totals;
}

function sameTotals(a, b) {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

function inventorySignature(inv) {
  const items = inv && Array.isArray(inv.items) ? inv.items : [];
  return items
    .map((it) => [
      it && it.slot !== undefined && it.slot !== null ? it.slot : '',
      normalizeItemName(it && it.name),
      Number(it && it.count) || 0,
      it && it.metadata !== undefined && it.metadata !== null ? it.metadata : '',
    ])
    .sort((a, b) => {
      const ka = `${a[0]}|${a[1]}|${a[3]}`;
      const kb = `${b[0]}|${b[1]}|${b[3]}`;
      if (ka !== kb) return ka < kb ? -1 : 1;
      return a[2] - b[2];
    })
    .map((a) => a.join(':'))
    .join('|');
}

function droppedItemInfo(entity) {
  if (!entity) return null;
  try {
    if (typeof entity.getDroppedItem === 'function') {
      const it = entity.getDroppedItem();
      if (it && it.name) {
        return { name: normalizeItemName(it.name), count: Math.max(1, Number(it.count) || 1) };
      }
    }
  } catch (_) {
    // 取不到掉落物元数据时退到实体上的兜底字段
  }
  const raw = entity.droppedItem || entity.item;
  if (raw && raw.name) {
    return { name: normalizeItemName(raw.name), count: Math.max(1, Number(raw.count) || 1) };
  }
  if (entity.itemName) {
    return { name: normalizeItemName(entity.itemName), count: Math.max(1, Number(entity.itemCount) || 1) };
  }
  return null;
}

function collectEvidenceMet(inv, beforeCounts, expected, unknownCount) {
  if (expected.size === 0 && unknownCount === 0) return true;
  if (!inv) return false;
  const counts = inventoryCounts(inv);
  for (const [name, increment] of expected) {
    if ((counts.get(name) || 0) < (beforeCounts.get(name) || 0) + increment) return false;
  }
  if (unknownCount > 0) {
    let beforeTotal = 0;
    let afterTotal = 0;
    for (const n of beforeCounts.values()) beforeTotal += n;
    for (const n of counts.values()) afterTotal += n;
    let knownIncrement = 0;
    for (const n of expected.values()) knownIncrement += n;
    if (afterTotal < beforeTotal + knownIncrement + unknownCount) return false;
  }
  return true;
}

function blockStateSnapshot(block) {
  if (!block) return null;
  if (typeof block.getProperties === 'function') {
    try {
      const props = block.getProperties();
      if (props && typeof props === 'object') return { ...props };
    } catch (_) {
      // 取不到属性时退到 stateId/metadata
    }
  }
  if (block.stateId !== undefined && block.stateId !== null) return { stateId: block.stateId };
  if (block.metadata !== undefined && block.metadata !== null) return { metadata: block.metadata };
  return {};
}

function stateDiffers(before, after) {
  if (!before || !after) return false;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (String(before[key]) !== String(after[key])) return true;
  }
  return false;
}

function playerDistance(bot, player) {
  const p = bot && bot.entity && bot.entity.position;
  const target = bot && bot.players && bot.players[player];
  const tp = target && target.entity && target.entity.position;
  if (!p || !tp) return null;
  if (!finite(p.x) || !finite(p.y) || !finite(p.z)
    || !finite(tp.x) || !finite(tp.y) || !finite(tp.z)) return null;
  return distanceBetween(p, tp);
}

function playerEntity(bot, player) {
  const entry = bot && bot.players && bot.players[player];
  const entity = entry && entry.entity;
  const p = entity && entity.position;
  if (!p || !finite(p.x) || !finite(p.y) || !finite(p.z)) return null;
  return entity;
}

function createCapabilityExecutor(options = {}) {
  const session = options.session;
  if (!session) throw new TaskError('invalid_kernel', 'createCapabilityExecutor 需要 session');
  const reach = options.reach === undefined ? 4.5 : options.reach;
  // 放置按“眼睛→依托方块中心”校验；服务端上限 4.5+1 格容差，留 0.2 余量。
  const placeReach = options.placeReach === undefined ? 5.3 : options.placeReach;
  const attackIntervalMs = options.attackIntervalMs === undefined ? 600 : options.attackIntervalMs;
  const capOptions = { ...options, session };

  const impl = {
    async move(params, meta) {
      const t = readTarget(params);
      const range = params.range === undefined ? 1 : params.range;
      if (!Number.isInteger(range) || range < 0) throw invalid('range 必须为非负整数');
      if (params.sneak !== undefined && typeof params.sneak !== 'boolean') throw invalid('sneak 必须为布尔值');
      if (params.avoid_water !== undefined && typeof params.avoid_water !== 'boolean') throw invalid('avoid_water 必须为布尔值');
      if (meta.scope && meta.scope.regions && meta.scope.regions.length > 0) {
        // 目标可以给方块中心（如 x+0.5），按所在方块格判断是否在授权区域内。
        const cell = { x: Math.floor(t.x), y: Math.floor(t.y), z: Math.floor(t.z) };
        if (!regionsContain(meta.scope.regions, cell)) {
          throw new TaskError('out_of_scope', '移动目标超出授权区域', { target: t });
        }
      }
      // 调用方（如 /l2/run）可在 meta.timeout_ms 给出本次动作的总时限；参数显式给定时以参数为准。
      const requestedTimeout = params.timeout_ms === undefined
        ? (meta ? meta.timeout_ms : undefined)
        : params.timeout_ms;
      const timeoutMs = requestedTimeout === undefined
        ? undefined
        : readPositive({ timeout_ms: requestedTimeout }, 'timeout_ms', 30000, 600000);
      return abortable(meta, async () => {
        const res = await session.move({
          x: t.x,
          y: t.y,
          z: t.z,
          range,
          sneak: params.sneak === true,
          ...(params.avoid_water === true ? { avoid_water: true } : {}),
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
        await session.follow(player, { range, timeout_ms: timeoutMs });
        throwIfAborted(meta.signal);
        const bot = session.bot;
        const before = playerDistance(bot, player);
        let distanceBefore = before;
        let distanceAfter = before;
        let arrived = before !== null && before <= range;
        let confirmed = arrived;
        const windowMs = Math.min(FOLLOW_VERIFY_MS, timeoutMs);
        const deadline = Date.now() + windowMs;
        while (!confirmed && Date.now() < deadline) {
          await sleepAbortable(Math.min(VERIFY_POLL_MS, Math.max(1, deadline - Date.now())), meta.signal);
          const current = playerDistance(bot, player);
          if (current === null) continue;
          distanceAfter = current;
          if (current <= range) {
            arrived = true;
            confirmed = true;
            break;
          }
          if (distanceBefore !== null && distanceBefore - current >= 1) {
            confirmed = true;
            break;
          }
        }
        if (distanceAfter === null) {
          const current = playerDistance(bot, player);
          if (current !== null) distanceAfter = current;
        }
        arrived = distanceAfter !== null && distanceAfter <= range;
        return {
          ok: true,
          following: true,
          player,
          range,
          distance_before: distanceBefore === null ? null : roundTo(distanceBefore),
          distance_after: distanceAfter === null ? null : roundTo(distanceAfter),
          arrived,
          confirmed,
        };
      }, { onAbort: () => safeStopFollow(session) });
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
      const stateBefore = blockStateSnapshot(block);
      return abortable(meta, async () => {
        const res = await session.interact(pos.x, pos.y, pos.z);
        throwIfAborted(meta.signal);
        let stateAfter = null;
        let changed = false;
        let confirmed = false;
        const deadline = Date.now() + INTERACT_VERIFY_MS;
        const sample = () => {
          const current = blockAt(bot, pos);
          const snap = blockStateSnapshot(current);
          if (snap && stateDiffers(stateBefore, snap)) {
            stateAfter = snap;
            changed = true;
            confirmed = true;
            return true;
          }
          if (snap) stateAfter = snap;
          return false;
        };
        sample();
        while (!confirmed && Date.now() < deadline) {
          await sleepAbortable(Math.min(VERIFY_POLL_MS, Math.max(1, deadline - Date.now())), meta.signal);
          sample();
        }
        return { ok: true, ...res, state_before: stateBefore, state_after: stateAfter, changed, confirmed };
      });
    },

    async inventory(_params, meta) {
      throwIfAborted(meta && meta.signal);
      const res = session.inventory();
      return { ok: true, ...res };
    },

    async sort(_params, meta) {
      return abortable(meta, async () => {
        const before = readInventorySafe(session);
        const res = await session.sortInventory();
        throwIfAborted(meta.signal);
        const after = readInventorySafe(session);
        const expected = res && res.inventory ? res.inventory : before;
        const confirmed = Boolean(before && after)
          && inventorySignature(after) === inventorySignature(expected)
          && sameTotals(inventoryTotals(before), inventoryTotals(after));
        return { ok: true, ...res, confirmed };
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
        return { ok: true, ...res };
      });
    },

    async give_item(params, meta) {
      const player = typeof params.player === 'string' ? params.player.trim() : '';
      if (!player) throw invalid('give_item 需要 player');
      if (!/^[A-Za-z0-9_]{1,32}$/.test(player)) throw invalid('player 必须是玩家名');
      const rawItem = typeof params.item === 'string' ? params.item.trim() : '';
      if (!rawItem) throw invalid('give_item 需要 item');
      const item = normalizeItemName(rawItem);
      if (!/^[a-z0-9_]+$/.test(item)) throw invalid('item 必须是物品 ID');
      const count = params.count === undefined ? 1 : params.count;
      if (!Number.isInteger(count) || count < 1 || count > GIVE_MAX_COUNT) {
        throw invalid(`count 必须为 1–${GIVE_MAX_COUNT} 的整数`);
      }
      const scope = meta.scope || normalizeScope(null);
      let region = null;
      if (params.region !== undefined) {
        const regionId = typeof params.region === 'string' ? params.region.trim() : '';
        if (!regionId) throw invalid('region 必须为非空字符串');
        region = (scope.regions || []).find((r) => r.id === regionId) || null;
        if (!region) throw new TaskError('region_not_authorized', '未授权区域', { region: regionId });
      }
      const bot = requireBot(session);
      return abortable(meta, async () => {
        const entity = playerEntity(bot, player);
        if (!entity) throw new TaskError('player_not_found', '看不到该玩家', { player });
        const p = entity.position;
        const playerPos = { x: roundTo(p.x), y: roundTo(p.y), z: roundTo(p.z) };
        if (region && !regionsContain([region], {
          x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z),
        })) {
          throw new TaskError('out_of_scope', '玩家不在授权区域内', {
            player, region: region.id, position: playerPos,
          });
        }
        const dist = distanceBetween(selfPosition(bot), p);
        if (dist > GIVE_REACH) {
          throw new TaskError('out_of_range', '玩家超出可交付距离', {
            player, distance: roundTo(dist), reach: GIVE_REACH, position: playerPos,
          });
        }
        const before = readInventorySafe(session);
        const beforeCount = inventoryCounts(before).get(item) || 0;
        if (beforeCount < count) {
          throw new TaskError('item_not_found', `背包中 ${item} 数量不足`, {
            item, requested: count, have: beforeCount,
          });
        }
        throwIfAborted(meta.signal);
        await lookAt(bot, { x: p.x, y: p.y + 1.5, z: p.z }, { force: true });
        let left = count;
        while (left > 0) {
          const inv = readInventorySafe(session);
          const stack = ((inv && inv.items) || []).find((it) => it
            && normalizeItemName(it.name) === item && Number(it.count) > 0);
          if (!stack) {
            throw new TaskError('item_not_found', `背包中 ${item} 数量不足`, {
              item, requested: count, tossed: count - left,
            });
          }
          const take = Math.min(left, Number(stack.count));
          await session.toss(item, take);
          left -= take;
        }
        let afterCount = 0;
        const deadline = Date.now() + TOSS_VERIFY_MS;
        for (;;) {
          throwIfAborted(meta.signal);
          afterCount = inventoryCounts(readInventorySafe(session)).get(item) || 0;
          if (afterCount === beforeCount - count) break;
          if (Date.now() >= deadline) {
            throw new TaskError('verification_failed', '交付后背包数量与预期不符', {
              item, player, expected: beforeCount - count, actual: afterCount,
            });
          }
          await sleepAbortable(25, meta.signal);
        }
        return {
          ok: true,
          tossed: { name: item, count },
          player: { name: player, ...playerPos },
          distance: roundTo(dist),
        };
      });
    },

    async eat(params, meta) {
      const item = typeof params.item === 'string' && params.item.trim() ? params.item.trim() : null;
      return abortable(meta, async () => {
        const res = await eatPrimitive(session.bot, session, item, { signal: meta.signal });
        return { ok: true, ...res, confirmed: Boolean(res && res.confirmed === true) };
      });
    },

    async look_at(params, meta) {
      const t = readTarget(params, '看向');
      if (params.force !== undefined && typeof params.force !== 'boolean') throw invalid('force 必须为布尔值');
      const bot = requireBot(session);
      return abortable(meta, async () => {
        await lookAt(bot, t, { force: params.force === true });
        return { ok: true, looked_at: t };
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
      // 触及按“脚底或眼睛到方块中心”任一 ≤ 4.5 判定：高处方块（树冠）从地面举眼可挖，和原版服务端一致。
      if (distanceToBlock(bot, pos) > reach && eyeDistanceToBlock(bot, pos) > reach) {
        throw new TaskError('out_of_range', '挖掘目标超出触及范围', { target: pos });
      }
      if (typeof bot.dig !== 'function') throw new TaskError('capability_unavailable', '执行器不支持破坏方块');
      // 需要工具的方块（如石头）：主手不能收获就拒绝，即使调用方没先 select_tool。
      const requirement = harvestRequirement(bot, block);
      if (requirement && !requirement.canHarvest) throw noToolError(block, requirement.required);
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
        return { ok: true, dig: { x: pos.x, y: pos.y, z: pos.z, before: name, after: after.name } };
      });
    },

    async place(params, meta) {
      const pos = readBlockPos(params, '放置');
      let faces;
      if (params.against === undefined) {
        faces = ['down'];
      } else if (Array.isArray(params.against)) {
        if (params.against.length === 0) throw invalid('against 必须为非空面列表');
        faces = params.against.map((f) => String(f).toLowerCase());
      } else {
        faces = [String(params.against).toLowerCase()];
      }
      for (const face of faces) {
        if (!FACES[face]) throw invalid('against 必须为 down/up/north/south/east/west');
      }
      if (params.allow_fluid !== undefined && typeof params.allow_fluid !== 'boolean') {
        throw invalid('allow_fluid 必须为布尔值');
      }
      const allowFluid = params.allow_fluid === true;
      const bot = requireBot(session);
      assertWritable(meta.scope, pos, '放置');
      const existing = blockAt(bot, pos);
      if (!existing) throw new TaskError('block_missing', '目标位置未加载', { target: pos });
      const existingName = normalizeBlockName(existing.name);
      const existingFluid = existingName === 'water' || existingName === 'flowing_water';
      if (!isReplaceable(existing) && !(allowFluid && existingFluid)) {
        throw new TaskError('target_occupied', '目标位置已被占用', { target: pos, block: existing.name });
      }
      // 依次检查候选依托面：必须实心；取第一个在眼距内的，都不在则报最接近的那个。
      const candidates = [];
      let firstInvalidSupport = null;
      for (const face of faces) {
        const dir = FACES[face];
        const supportPos = {
          x: pos.x + dir.support[0],
          y: pos.y + dir.support[1],
          z: pos.z + dir.support[2],
        };
        const support = blockAt(bot, supportPos);
        if (!isSolid(support)) {
          if (!firstInvalidSupport) firstInvalidSupport = { face, supportPos };
          continue;
        }
        candidates.push({ face, dir, support, supportPos, dist: eyeDistanceToBlock(bot, supportPos) });
      }
      if (candidates.length === 0) {
        throw new TaskError('invalid_support', '放置依托方块不存在或不实心', {
          support: firstInvalidSupport ? firstInvalidSupport.supportPos : null,
          tried: faces,
        });
      }
      candidates.sort((a, b) => a.dist - b.dist);
      const chosen = candidates.find((c) => c.dist <= placeReach) || candidates[0];
      if (chosen.dist > placeReach) {
        throw new TaskError('out_of_range', '放置依托方块超出触及范围', {
          target: pos,
          support: chosen.supportPos,
          face: chosen.face,
          distance: roundTo(chosen.dist),
          reach: placeReach,
        });
      }
      const held = bot.heldItem && bot.heldItem.name ? String(bot.heldItem.name) : '';
      const item = params.item === undefined || params.item === null ? '' : String(params.item).trim();
      if (!item) throw invalid('place 需要显式 item');
      if (normalizeBlockName(held) !== normalizeBlockName(item)) {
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
          await bot.placeBlock(chosen.support, vec(chosen.dir.face[0], chosen.dir.face[1], chosen.dir.face[2]));
        } catch (err) {
          const msg = err && err.message ? String(err.message) : '';
          const refused = msg.match(/Server refused to place .*: the block is still (\S+)/);
          if (refused) {
            const detail = { target: pos, block: refused[1], refused: true };
            if (selfOccupiesBlock(bot, pos)) {
              detail.entity = 'self';
              throw new TaskError('target_occupied', '放置被服务端拒绝：角色正站在目标位置', detail);
            }
            throw new TaskError('target_occupied', `放置被服务端拒绝：目标位置仍是 ${refused[1]}`, detail);
          }
          throw err;
        } finally {
          if (signal) signal.removeEventListener('abort', onAbort);
        }
        throwIfAborted(signal);
        const after = blockAt(bot, pos);
        const afterName = after ? normalizeBlockName(after.name) : '';
        const itemName = normalizeBlockName(item);
        const plantable = PLANTABLE_BY_ITEM.get(itemName);
        const expectedBlock = plantable ? plantable.block : itemName;
        let placedOk = Boolean(after) && afterName === expectedBlock;
        let landedAt = null;
        if (!placedOk && GRAVITY_BLOCKS.has(itemName)) {
          // 重力方块落入水中会沉底：向下找第一格非空气非水的方块核对落点
          for (let dy = 1; dy <= 32; dy += 1) {
            const below = blockAt(bot, { x: pos.x, y: pos.y - dy, z: pos.z });
            if (!below) break;
            const bn = normalizeBlockName(below.name);
            if (bn === 'air' || bn === 'cave_air' || bn === 'void_air' || bn === 'water' || bn === 'flowing_water') continue;
            if (bn === expectedBlock) {
              placedOk = true;
              landedAt = { x: pos.x, y: pos.y - dy, z: pos.z };
            }
            break;
          }
        }
        // 海绵放入水中会立刻吸水变成湿海绵
        if (!placedOk && itemName === 'sponge' && afterName === 'wet_sponge') placedOk = true;
        if (!placedOk) {
          throw new TaskError('verification_failed', '放置后目标方块未变为预期物品', {
            target: pos, expected: item, expected_block: expectedBlock, actual: after ? after.name : null,
          });
        }
        return {
          ok: true,
          placed: {
            x: pos.x,
            y: pos.y,
            z: pos.z,
            item: itemName,
            face: chosen.face,
            support: chosen.supportPos,
            distance: roundTo(chosen.dist),
            ...(landedAt ? { landed_at: landedAt } : {}),
          },
        };
      });
    },

    async inspect(params, meta) {
      const box = readBox(params);
      const scope = meta.scope || normalizeScope(null);
      const regions = Array.isArray(scope.regions) ? scope.regions : [];
      const authorized = regions.some((r) => (
        box.min.x >= r.min.x && box.min.y >= r.min.y && box.min.z >= r.min.z
        && box.max.x <= r.max.x && box.max.y <= r.max.y && box.max.z <= r.max.z
      ));
      if (!authorized) {
        throw new TaskError('out_of_scope', '检查区域超出授权区域', { min: box.min, max: box.max });
      }
      const total = (box.max.x - box.min.x + 1) * (box.max.y - box.min.y + 1) * (box.max.z - box.min.z + 1);
      if (total > MAX_INSPECT_CELLS) {
        throw new TaskError('region_too_large', '检查区域过大，请拆分授权区域', { cells: total, max: MAX_INSPECT_CELLS });
      }
      const bot = requireBot(session);
      if (typeof bot.blockAt !== 'function') {
        throw new TaskError('capability_unavailable', '执行器不支持方块读取');
      }
      return abortable(meta, async () => {
        const cells = [];
        const unobserved = [];
        for (let y = box.min.y; y <= box.max.y; y += 1) {
          for (let z = box.min.z; z <= box.max.z; z += 1) {
            for (let x = box.min.x; x <= box.max.x; x += 1) {
              throwIfAborted(meta.signal);
              const block = blockAt(bot, { x, y, z });
              if (!block) {
                unobserved.push({ x, y, z });
                continue;
              }
              const name = String(block.name || '');
              if (name === 'air' || name === 'cave_air' || name === 'void_air') continue;
              const entry = {
                x,
                y,
                z,
                name,
                boundingBox: typeof block.boundingBox === 'string' ? block.boundingBox : 'block',
              };
              if (block.diggable === false) entry.diggable = false;
              // 含水方块（水草/海带/水logged 方块）：挖掘会释放水，供 terrain 排水判断。
              let waterlogged = block.waterlogged === true;
              if (!waterlogged && typeof block.getProperties === 'function') {
                try {
                  const props = block.getProperties();
                  if (props && String(props.waterlogged) === 'true') waterlogged = true;
                } catch (_) {
                  // 取不到属性时按不含水处理
                }
              }
              if (waterlogged) entry.waterlogged = true;
              // 水源识别（level=0 且非下落水）：挖开含水方块放出的地表水要堵源而不是逐格填。
              const bareName = name.replace(/^minecraft:/, '');
              if ((bareName === 'water' || bareName === 'flowing_water') && typeof block.getProperties === 'function') {
                try {
                  const props = block.getProperties();
                  if (props && props.level !== undefined) {
                    entry.water_source = String(props.level) === '0' && String(props.falling) !== 'true';
                  }
                } catch (_) {
                  // 取不到属性时不标水源
                }
              }
              cells.push(entry);
            }
          }
        }
        throwIfAborted(meta.signal);
        return {
          ok: true,
          bounds: box,
          cells,
          unobserved,
          count: cells.length,
          total,
          complete: unobserved.length === 0,
        };
      });
    },

    async craft(params, meta) {
      const item = typeof params.item === 'string' ? params.item.trim() : '';
      if (!item) throw invalid('craft 需要 item');
      const count = params.count === undefined ? 1 : params.count;
      if (!Number.isInteger(count) || count < 1 || count > 64) throw invalid('count 必须为 1–64 的整数');
      let station = null;
      if (params.station !== undefined && params.station !== null) {
        if (typeof params.station !== 'object' || Array.isArray(params.station)) {
          throw invalid('station 必须为 {x,y,z}');
        }
        station = readBlockPos(params.station, '工作台');
        assertWritable(meta.scope, station, '使用工作台');
        const bot = requireBot(session);
        const block = blockAt(bot, station);
        if (!block || String(block.name || '').replace(/^minecraft:/, '') !== 'crafting_table') {
          throw new TaskError('station_not_found', '指定位置不是工作台', { station });
        }
      }
      if (params.station_radius !== undefined) {
        if (!finite(params.station_radius) || params.station_radius < 0 || params.station_radius > 16) {
          throw invalid('station_radius 必须为 0–16 的数字');
        }
      }
      const bot = requireBot(session);
      return abortable(meta, async () => {
        const res = await craftItem(bot, session, {
          item,
          count,
          station,
          station_radius: params.station_radius,
          signal: meta.signal,
        });
        return { ok: true, ...res };
      });
    },

    async craft_plan(params, meta) {
      const item = normalizeItemName(typeof params.item === 'string' ? params.item.trim() : '');
      if (!item) throw invalid('craft_plan 需要 item（物品 ID）');
      const count = params.count === undefined ? 1 : params.count;
      if (!Number.isInteger(count) || count < 1 || count > 64) throw invalid('count 必须为 1–64 的整数');
      const bot = requireBot(session);
      return abortable(meta, async () => {
        const plan = planCraftInventory(bot, item, count);
        return { ok: true, ...plan };
      });
    },

    async smelt(params, meta) {
      const pos = readBlockPos(params, '熔炉');
      assertWritable(meta.scope, pos, '使用熔炉');
      const item = typeof params.item === 'string' ? params.item.trim() : '';
      if (!item) throw invalid('smelt 需要 item（待烧炼物品）');
      const count = params.count === undefined ? 1 : params.count;
      if (!Number.isInteger(count) || count < 1 || count > 64) throw invalid('count 必须为 1–64 的整数');
      if (params.fuel !== undefined && (typeof params.fuel !== 'string' || !params.fuel.trim())) {
        throw invalid('fuel 必须为物品 ID');
      }
      const timeoutMs = params.timeout_ms === undefined
        ? Math.min(600000, Math.max(30000, count * 11000 + 10000))
        : readPositive(params, 'timeout_ms', 30000, 600000);
      const bot = requireBot(session);
      const block = blockAt(bot, pos);
      if (!block) throw new TaskError('block_missing', '熔炉方块不存在或未加载', { target: pos });
      if (!FURNACE_BLOCKS.has(normalizeBlockName(block.name))) {
        throw new TaskError('invalid_support', '目标方块不是熔炉类方块', { target: pos, block: block.name });
      }
      if (eyeDistanceToBlock(bot, pos) > reach) {
        throw new TaskError('out_of_range', '熔炉超出触及范围', { target: pos, distance: roundTo(eyeDistanceToBlock(bot, pos)), reach });
      }
      return abortable(meta, async () => {
        const res = await smeltInFurnace(bot, session, {
          block,
          position: pos,
          item,
          fuel: params.fuel === undefined ? undefined : String(params.fuel).trim(),
          count,
          timeoutMs,
          signal: meta.signal,
        });
        return { ok: true, ...res };
      }, { stopOnAbort: true });
    },

    async entities(params, meta) {
      const region = params.region === undefined
        ? null
        : (typeof params.region === 'string' ? params.region.trim() : '');
      if (params.region !== undefined && !region) throw invalid('region 必须为非空字符串');
      let radius = null;
      if (params.radius !== undefined) {
        if (!finite(params.radius) || params.radius < 0 || params.radius > 64) {
          throw invalid('radius 必须为 0–64 的数字');
        }
        radius = params.radius;
      }
      let species = null;
      if (params.species !== undefined) {
        const raw = Array.isArray(params.species) ? params.species : [params.species];
        if (raw.length === 0 || raw.some((s) => typeof s !== 'string' || !s.trim())) {
          throw invalid('species 必须为非空字符串或非空字符串数组');
        }
        species = raw.map((s) => normalizeItemName(s.trim().toLowerCase()));
      }
      if (params.baby !== undefined && typeof params.baby !== 'boolean') throw invalid('baby 必须为布尔值');
      const limit = params.limit === undefined ? 64 : readCount(params, 'limit', 64, 128);
      const bot = requireBot(session);
      const scope = meta.scope || normalizeScope(null);
      return abortable(meta, async () => {
        const res = listEntities(bot, {
          regions: scope.regions,
          region,
          radius,
          species,
          baby: params.baby,
          limit,
        });
        return { ok: true, ...res };
      });
    },

    async feed_animal(params, meta) {
      const rawId = params.entity_id;
      const validId = (typeof rawId === 'number' && Number.isFinite(rawId))
        || (typeof rawId === 'string' && rawId.trim() !== '');
      if (!validId) throw invalid('feed_animal 需要 entity_id');
      let item = null;
      if (params.item !== undefined && params.item !== null) {
        const normalized = typeof params.item === 'string' ? normalizeItemName(params.item.trim()) : '';
        if (!/^[a-z0-9_]+$/.test(normalized)) throw invalid('item 必须为物品 ID');
        item = normalized;
      }
      const timeoutMs = params.timeout_ms === undefined
        ? undefined
        : readPositive(params, 'timeout_ms', 5000, 60000);
      const bot = requireBot(session);
      const scope = meta.scope || normalizeScope(null);
      const entity = findEntityById(bot, rawId);
      if (!entity) throw new TaskError('target_not_found', '目标实体不存在', { entity_id: rawId });
      const pos = entity.position;
      if (!pos || !finite(pos.x) || !finite(pos.y) || !finite(pos.z)) {
        throw new TaskError('target_not_found', '目标实体位置无效', { entity_id: rawId });
      }
      assertWritable(scope, {
        x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z),
      }, '投喂');
      const distance = distanceBetween(selfPosition(bot), pos);
      if (distance > reach) {
        throw new TaskError('out_of_range', '投喂目标超出触及范围', {
          entity_id: rawId, distance: roundTo(distance), reach,
        });
      }
      const info = readEntityState(entity, bot);
      if (!BREEDABLE_ANIMALS.has(info.species)) {
        throw new TaskError('unsupported_target', `目标不是可繁殖动物: ${info.species || '未知'}`, {
          entity_id: rawId, species: info.species,
        });
      }
      if (info.baby) {
        throw new TaskError('unsupported_target', '幼崽不能投喂繁殖', {
          entity_id: rawId, species: info.species,
        });
      }
      const food = item || defaultFoodFor(info.species);
      if (!food) {
        throw new TaskError('unsupported_target', `该动物没有默认繁殖食物: ${info.species}`, {
          entity_id: rawId, species: info.species,
        });
      }
      return abortable(meta, async () => {
        const res = await feedAnimal(bot, session, {
          entity, rawId, food, signal: meta.signal, timeoutMs,
          verifyMs: timeoutMs === undefined ? undefined : Math.min(timeoutMs, 60000),
        });
        return { ok: true, ...res };
      });
    },

    async shear(params, meta) {
      const rawId = params.entity_id;
      const validId = (typeof rawId === 'number' && Number.isFinite(rawId))
        || (typeof rawId === 'string' && rawId.trim() !== '');
      if (!validId) throw invalid('shear 需要 entity_id');
      const timeoutMs = params.timeout_ms === undefined
        ? undefined
        : readPositive(params, 'timeout_ms', 5000, 60000);
      const bot = requireBot(session);
      const scope = meta.scope || normalizeScope(null);
      const entity = findEntityById(bot, rawId);
      if (!entity) throw new TaskError('target_not_found', '目标实体不存在', { entity_id: rawId });
      const pos = entity.position;
      if (!pos || !finite(pos.x) || !finite(pos.y) || !finite(pos.z)) {
        throw new TaskError('target_not_found', '目标实体位置无效', { entity_id: rawId });
      }
      assertWritable(scope, {
        x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z),
      }, '剪毛');
      const distance = distanceBetween(selfPosition(bot), pos);
      if (distance > reach) {
        throw new TaskError('out_of_range', '剪毛目标超出触及范围', {
          entity_id: rawId, distance: roundTo(distance), reach,
        });
      }
      const info = readEntityState(entity, bot);
      if (info.species !== 'sheep') {
        throw new TaskError('unsupported_target', `目标不是羊: ${info.species || '未知'}`, {
          entity_id: rawId, species: info.species,
        });
      }
      if (info.baby) {
        throw new TaskError('unsupported_target', '幼崽不能剪毛', {
          entity_id: rawId, species: info.species,
        });
      }
      if (info.sheared) {
        throw new TaskError('unsupported_target', '羊已经被剪过毛', {
          entity_id: rawId, already_sheared: true,
        });
      }
      return abortable(meta, async () => {
        const res = await shearSheep(bot, session, {
          entity, rawId, signal: meta.signal, timeoutMs,
          verifyMs: timeoutMs === undefined ? undefined : Math.min(timeoutMs, 60000),
        });
        return { ok: true, ...res };
      });
    },

    async select_tool(params, meta) {
      const pos = readBlockPos(params, '选工具');
      const bot = requireBot(session);
      const block = blockAt(bot, pos);
      if (!block) throw new TaskError('block_missing', '目标方块不存在或未加载', { target: pos });
      const requireHarvest = params.require_harvest === true;
      return abortable(meta, async () => {
        const result = await selectTool(bot, session, block, { requireHarvest });
        const failed = requireHarvest && !result.tool;
        return {
          ok: !failed,
          ...(failed ? { reason: 'no_tool' } : {}),
          tool: result.tool,
          changed: result.changed === true,
          block: block.name,
          ...(result.inventory ? { inventory: result.inventory } : {}),
        };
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
      const signal = meta.signal;
      return abortable(meta, async () => {
        const res = await attackPrimitive(bot, initial, {
          signal,
          timeoutMs,
          intervalMs: attackIntervalMs,
          findEntity,
          checkRange(cur, swings) {
            const pos = selfPosition(bot);
            if (!cur.position || distanceBetween(pos, cur.position) > scope.attackRange) {
              throw new TaskError('out_of_range', '目标已离开防御半径', { entity_id: rawId, swings });
            }
          },
        });
        return {
          ok: true,
          killed: res.killed === true,
          entity_id: rawId,
          species,
          swings: res.swings || 0,
          via: res.via || 'builtin',
        };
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
      return abortable(meta, async () => {
        const local = new AbortController();
        const onAbort = () => local.abort(meta.signal && meta.signal.aborted ? meta.signal.reason : 'cancelled');
        if (meta.signal) {
          if (meta.signal.aborted) onAbort();
          else meta.signal.addEventListener('abort', onAbort, { once: true });
        }
        const timer = setTimeout(() => local.abort('timeout'), timeoutMs);
        try {
          const waitDeadline = Date.now() + Math.min(DROP_APPEAR_WAIT_MS, timeoutMs);
          while (listDrops().length === 0 && Date.now() < waitDeadline) {
            await sleepAbortable(Math.min(DROP_APPEAR_POLL_MS, Math.max(1, waitDeadline - Date.now())), local.signal);
          }
          const beforeInv = readInventorySafe(session);
          const beforeCounts = inventoryCounts(beforeInv);
          const dropInfo = new Map();
          for (const entity of listDrops()) {
            const info = droppedItemInfo(entity);
            if (info) dropInfo.set(String(entity.id), info);
          }
          const res = await collectDrops(bot, session, {
            center, radius, count, timeoutMs, signal: local.signal, listDrops,
          });
          const collectedIds = Array.isArray(res.collected) ? res.collected : [];
          const expected = new Map();
          let unknownCount = 0;
          for (const id of collectedIds) {
            const info = dropInfo.get(String(id));
            if (!info) {
              unknownCount += 1;
              continue;
            }
            expected.set(info.name, (expected.get(info.name) || 0) + info.count);
          }
          let inventoryAfter = readInventorySafe(session);
          let confirmed = collectEvidenceMet(inventoryAfter, beforeCounts, expected, unknownCount);
          const deadline = Date.now() + COLLECT_VERIFY_MS;
          while (!confirmed && Date.now() < deadline) {
            await sleepAbortable(Math.min(VERIFY_POLL_MS, Math.max(1, deadline - Date.now())), meta.signal);
            inventoryAfter = readInventorySafe(session);
            confirmed = collectEvidenceMet(inventoryAfter, beforeCounts, expected, unknownCount);
          }
          return {
            ok: true,
            collected: res.collected,
            via: res.via,
            inventory_after: inventoryAfter,
            confirmed,
          };
        } catch (err) {
          if (local.signal.aborted && local.signal.reason === 'timeout') {
            throw new TaskError('timeout', '拾取超时');
          }
          throw err;
        } finally {
          clearTimeout(timer);
          if (meta.signal) meta.signal.removeEventListener('abort', onAbort);
        }
      }, { stopOnAbort: true });
    },

    async crop_state(params, meta) {
      const box = readBox(params);
      let filter = null;
      if (params.crops !== undefined) {
        if (!Array.isArray(params.crops) || params.crops.length === 0
          || params.crops.some((n) => typeof n !== 'string' || !n.trim())) {
          throw invalid('crops 必须为非空作物名数组');
        }
        filter = new Set();
        for (const raw of params.crops) {
          const name = normalizeCropName(raw);
          if (CROP_INFO[name]) {
            filter.add(name);
            continue;
          }
          const byBlock = CROP_BY_BLOCK.get(name);
          if (!byBlock) throw invalid(`未知作物: ${raw}`, { crop: raw });
          filter.add(byBlock.crop);
        }
      }
      const scope = meta.scope || normalizeScope(null);
      const regions = Array.isArray(scope.regions) ? scope.regions : [];
      const authorized = regions.some((r) => (
        box.min.x >= r.min.x && box.min.y >= r.min.y && box.min.z >= r.min.z
        && box.max.x <= r.max.x && box.max.y <= r.max.y && box.max.z <= r.max.z
      ));
      if (!authorized) {
        throw new TaskError('out_of_scope', '作物读取区域超出授权区域', { min: box.min, max: box.max });
      }
      const total = (box.max.x - box.min.x + 1) * (box.max.y - box.min.y + 1) * (box.max.z - box.min.z + 1);
      if (total > MAX_INSPECT_CELLS) {
        throw new TaskError('region_too_large', '作物读取区域过大，请拆分授权区域', { cells: total, max: MAX_INSPECT_CELLS });
      }
      const bot = requireBot(session);
      if (typeof bot.blockAt !== 'function') {
        throw new TaskError('capability_unavailable', '执行器不支持方块读取');
      }
      return abortable(meta, async () => {
        const res = await cropStateInBox(bot, box, { crops: filter, signal: meta.signal });
        const crops = res.crops;
        return {
          ok: true,
          bounds: box,
          crops,
          count: crops.length,
          mature_count: crops.filter((c) => c && c.mature === true).length,
          unobserved: res.unobserved,
          complete: res.unobserved.length === 0,
        };
      });
    },

    async till(params, meta) {
      const pos = readBlockPos(params, '耕地');
      assertWritable(meta.scope, pos, '耕地');
      const timeoutMs = params.timeout_ms === undefined ? 1000 : readPositive(params, 'timeout_ms', 1000, 15000);
      const bot = requireBot(session);
      const block = blockAt(bot, pos);
      if (!block) throw new TaskError('block_missing', '目标方块不存在或未加载', { target: pos });
      assertBlockWritable(meta.scope, pos, String(block.name || ''), '耕地');
      if (distanceToBlock(bot, pos) > reach && eyeDistanceToBlock(bot, pos) > reach) {
        throw new TaskError('out_of_range', '耕地目标超出触及范围', { target: pos });
      }
      return abortable(meta, async () => {
        const res = await tillSoil(bot, session, { position: pos, timeoutMs, signal: meta.signal });
        return { ok: true, ...res };
      }, { stopOnAbort: true });
    },

    async plant(params, meta) {
      const pos = readBlockPos(params, '播种');
      const item = typeof params.item === 'string' ? params.item.trim() : '';
      if (!item) throw invalid('plant 需要 item（种子或作物）');
      assertWritable(meta.scope, pos, '播种');
      assertWritable(meta.scope, { x: pos.x, y: pos.y - 1, z: pos.z }, '播种');
      const timeoutMs = params.timeout_ms === undefined ? 1500 : readPositive(params, 'timeout_ms', 1500, 15000);
      const bot = requireBot(session);
      if (eyeDistanceToBlock(bot, pos) > placeReach) {
        throw new TaskError('out_of_range', '播种目标超出触及范围', { target: pos });
      }
      return abortable(meta, async () => {
        const res = await plantCrop(bot, session, { position: pos, item, timeoutMs, signal: meta.signal });
        return { ok: true, ...res };
      }, { stopOnAbort: true });
    },
  };

  // 容器存取原子能力（独立窗口状态）：默认关闭，需经 MCAGENT_CAPABILITIES 显式启用。
  Object.assign(impl, createContainerCapabilities({ session, reach, ledger: options.ledger || null }));

  function readTargetBlockName(params) {
    const bot = session && session.bot;
    if (!bot || typeof bot.blockAt !== 'function') return null;
    if (!params || typeof params !== 'object' || Array.isArray(params)) return null;
    if (!finite(params.x) || !finite(params.y) || !finite(params.z)) return null;
    try {
      const block = bot.blockAt(vec(Math.floor(params.x), Math.floor(params.y), Math.floor(params.z)));
      if (!block || !block.name) return null;
      return normalizeBlockName(block.name);
    } catch (_) {
      return null;
    }
  }

  // 写前日志：dig/place/plant 在调用前后各读一次目标方块名，成功变化且有 run_id 时记一条。
  function recordWorldChange(name, params, callMeta, before) {
    if (name !== 'dig' && name !== 'place' && name !== 'plant') return;
    const runId = callMeta && callMeta.run_id;
    if (typeof runId !== 'string' || !runId) return;
    if (!params || !finite(params.x) || !finite(params.y) || !finite(params.z)) return;
    const after = readTargetBlockName(params);
    if (!before || !after || before === after) return;
    journal.record(runId, {
      pos: { x: Math.floor(params.x), y: Math.floor(params.y), z: Math.floor(params.z) },
      before,
      after,
      capability: name,
      task: callMeta.task || null,
    });
  }

  // 测试与目录只认可已实现的函数名；session 缺方法时仍暴露（调用时报错可核对）。
  function act(name, params, meta = {}) {
    if (typeof name !== 'string' || !impl[name]) {
      throw new TaskError('capability_unavailable', `未知原子能力: ${String(name)}`, { name });
    }
    const scope = normalizeScope(meta.scope);
    const callMeta = { ...meta, scope, session };
    const args = params === undefined ? {} : params;
    const hasContract = Boolean(CONTRACTS[name]);
    const ctx = { session, scope, params: args, meta: callMeta, action: name, reach, placeReach };
    if (hasContract) {
      if (name === 'dig' || name === 'place' || name === 'plant') ctx.before = readTargetBlockName(args);
      if (Array.isArray(CONTRACTS[name].post) && CONTRACTS[name].post.includes('inventory_delta')) {
        const inv = readInventorySafe(session);
        ctx.inventoryBefore = inv ? inventoryCounts(inv) : null;
      }
      const pre = evaluateContract(name, 'pre', ctx);
      if (!pre.ok) {
        // 前置不成立直接拒绝，不调用 impl；沿用现有 TaskError 码，调用方按既有 reason 处理。
        return Promise.reject(new TaskError(
          pre.reason || 'unknown_error',
          `动作前置不成立: ${name} (${pre.id})`,
          pre.detail,
        ));
      }
    }
    return Promise.resolve(impl[name](args, callMeta)).then((res) => {
      if (hasContract) {
        if (name === 'dig' || name === 'place' || name === 'plant') recordWorldChange(name, args, callMeta, ctx.before);
        ctx.result = res;
        const post = evaluateContract(name, 'post', ctx);
        if (!post.ok) {
          const src = res && typeof res === 'object' ? res : {};
          const state = { ...src };
          delete state.ok;
          delete state.reason;
          delete state.verified;
          return { ok: false, reason: 'verification_failed', state };
        }
      }
      const src = res && typeof res === 'object' ? res : {};
      const ok = src.ok !== false;
      const state = { ...src };
      delete state.ok;
      delete state.reason;
      delete state.verified;
      return {
        ok,
        reason: ok ? null : (typeof src.reason === 'string' && src.reason ? src.reason : 'unknown_error'),
        state,
      };
    }, (err) => {
      // 写入世界后才被中止或报错的（如叫停打断 place），仍按真实方块变化记写前日志，供后续恢复。
      if (hasContract && (name === 'dig' || name === 'place' || name === 'plant')) recordWorldChange(name, args, callMeta, ctx.before);
      throw err;
    });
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
