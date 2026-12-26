'use strict';

// L1 畜牧薄能力原语：实体列表读取、投喂繁殖与剪毛。
// 只负责实体状态判定、装备物品、调用 mineflayer 实体交互 API 与短窗口回读；
// 参数校验与授权范围校验由 capabilities 外壳完成。
// 完成判定只认真实世界回读（食物消耗/繁殖状态、羊剪毛状态、背包羊毛增量），
// 不把交互调用没报错当作完成；短窗口内未观察到证据时在 state.confirmed 标 false。

const { TaskError } = require('../tasks/errors');
const { reasonOf } = require('./reasons');
const { regionsContain } = require('../capabilities/scope');

const BREEDABLE_ANIMALS = new Set(['cow', 'sheep', 'pig', 'chicken', 'rabbit']);
const BREEDING_FOOD = Object.freeze({
  cow: 'wheat',
  sheep: 'wheat',
  pig: 'carrot',
  chicken: 'wheat_seeds',
  rabbit: 'carrot',
});
const SHEAR_TOOL = 'shears';
const FEED_VERIFY_MS = 1000;
const SHEAR_VERIFY_MS = 1000;
const INTERACT_TIMEOUT_MS = 5000;
const POLL_MS = 50;

function finite(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function roundTo(value, digits = 2) {
  const p = 10 ** digits;
  return Math.round(value * p) / p;
}

function bareName(name) {
  return String(name || '').replace(/^minecraft:/, '');
}

function defaultFoodFor(species) {
  return BREEDING_FOOD[bareName(species)] || null;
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

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortError(signal));
      return;
    }
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(abortError(signal));
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeTaskError(err, fallback = 'unknown_error') {
  if (err instanceof TaskError) return err;
  if (err && (err.code === 'cancelled' || err.code === 'preempted')) {
    return new TaskError(err.code, (err && err.message) || err.code);
  }
  const reason = reasonOf(err);
  const code = reason === 'unknown_error' ? fallback : reason;
  return new TaskError(code, (err && err.message) || code, {
    cause_code: err && err.code ? err.code : null,
  });
}

function flag(value) {
  if (value === true || value === 1) return true;
  if (typeof value === 'string') return value === 'true' || value === '1';
  return false;
}

function speciesOf(entity) {
  return String((entity && (entity.name || entity.displayName)) || '')
    .toLowerCase()
    .replace(/^minecraft:/, '');
}

// 26.3 的 minecraft-data 缺少实体 metadataKeys，按 26.3 实测索引兜底（成年/幼年与剪毛前后对比）：
// 可繁殖动物幼年标志在 16（只有幼年为 true），羊的毛色/剪毛字节在 18（低 4 位毛色，0x10 为已剪毛）。
const META_FALLBACK = Object.freeze({
  baby: 16,
  sheep_wool: 18,
});

// mineflayer 把实体 metadata 存成数组或数字 key 的对象（部分版本可通过 registry.metadataKeys 映射），
// 测试替身或旧版可能直接给命名 key；这里统一成命名视图，取不到就按 26.3 实测索引兜底。
function metadataView(entity, bot) {
  const out = {};
  const md = entity && entity.metadata;
  const numeric = [];
  if (Array.isArray(md)) {
    md.forEach((value, index) => {
      if (value === null || value === undefined) return;
      if (value && typeof value === 'object' && value.key !== undefined) {
        out[String(value.key)] = value.value;
      } else {
        numeric.push([index, value]);
      }
    });
  } else if (md && typeof md === 'object') {
    for (const [key, value] of Object.entries(md)) {
      if (/^\d+$/.test(key)) numeric.push([Number(key), value]);
      else out[key] = value;
    }
  }
  if (numeric.length > 0) {
    const species = speciesOf(entity);
    const keys = bot && bot.registry && bot.registry.entitiesByName
      && bot.registry.entitiesByName[species]
      && bot.registry.entitiesByName[species].metadataKeys;
    if (Array.isArray(keys)) {
      for (const [index, value] of numeric) {
        const name = keys[index];
        if (name && out[name] === undefined) out[name] = value;
      }
    } else {
      for (const [index, value] of numeric) {
        if (index === META_FALLBACK.baby && value === true && out.baby === undefined) out.baby = true;
        if (species === 'sheep' && index === META_FALLBACK.sheep_wool && out.wool === undefined) out.wool = value;
      }
    }
  }
  return out;
}

function readEntityState(entity, bot) {
  if (!entity) return null;
  const meta = metadataView(entity, bot);
  const species = speciesOf(entity);
  let baby = false;
  if (meta.baby !== undefined) baby = flag(meta.baby);
  else if (entity.isBaby === true || entity.baby === true) baby = true;
  else if (typeof entity.age === 'number' && entity.age < 0) baby = true;
  else if (meta.age !== undefined && Number(meta.age) < 0) baby = true;

  let sheared = false;
  if (meta.sheared !== undefined) sheared = flag(meta.sheared);
  else if (entity.sheared === true) sheared = true;
  let woolColor = null;
  if (meta.wool !== undefined && meta.wool !== null) {
    const n = Number(meta.wool);
    if (Number.isFinite(n)) {
      woolColor = n & 0x0f;
      if ((n & 0x10) !== 0) sheared = true;
    }
  }

  let inLove = null;
  if (meta.in_love !== undefined) inLove = flag(meta.in_love);
  else if (meta.inLove !== undefined) inLove = flag(meta.inLove);
  else if (meta.love !== undefined) inLove = flag(meta.love);
  else if (entity.inLove !== undefined) inLove = Boolean(entity.inLove);
  else if (entity.in_love !== undefined) inLove = Boolean(entity.in_love);
  else if (typeof entity.loveTime === 'number') inLove = entity.loveTime > 0;
  else if (typeof entity.love_time === 'number') inLove = entity.love_time > 0;

  const pos = entity.position;
  const healthRaw = meta.health !== undefined ? meta.health : entity.health;
  return {
    id: entity.id,
    species,
    type: entity.type || null,
    x: pos && finite(pos.x) ? roundTo(pos.x) : null,
    y: pos && finite(pos.y) ? roundTo(pos.y) : null,
    z: pos && finite(pos.z) ? roundTo(pos.z) : null,
    baby,
    adult: !baby,
    sheared,
    wool_color: woolColor,
    in_love: inLove,
    health: finite(Number(healthRaw)) ? Number(healthRaw) : null,
    breedable: BREEDABLE_ANIMALS.has(species) && !baby,
    shearable: species === 'sheep' && !baby && !sheared,
  };
}

function findEntityById(bot, rawId) {
  const map = bot && bot.entities;
  if (!map || typeof map !== 'object') return null;
  const list = Array.isArray(map) ? map : Object.values(map);
  return list.find((e) => e && String(e.id) === String(rawId)) || null;
}

function listEntities(bot, opts = {}) {
  const map = bot && bot.entities;
  if (!map || typeof map !== 'object') {
    throw new TaskError('capability_unavailable', '执行器不支持实体读取');
  }
  const regions = Array.isArray(opts.regions) ? opts.regions : [];
  if (regions.length === 0) {
    throw new TaskError('out_of_scope', '读取实体需要授权区域', { region: opts.region || null });
  }
  let allowedRegions = regions;
  if (opts.region) {
    const found = regions.find((r) => r && r.id === opts.region);
    if (!found) throw new TaskError('out_of_scope', `区域未授权: ${opts.region}`, { region: opts.region });
    allowedRegions = [found];
  }
  const speciesSet = Array.isArray(opts.species) && opts.species.length > 0
    ? new Set(opts.species.map((s) => bareName(s)))
    : null;
  const selfRaw = bot.entity && bot.entity.position;
  const selfPos = selfRaw && finite(selfRaw.x) && finite(selfRaw.y) && finite(selfRaw.z) ? selfRaw : null;
  const hasRadius = opts.radius !== null && opts.radius !== undefined;
  if (hasRadius && !selfPos) throw new TaskError('not_connected', '读不到角色位置');

  const list = Array.isArray(map) ? map : Object.values(map);
  const out = [];
  for (const entity of list) {
    if (!entity) continue;
    const pos = entity.position;
    if (!pos || !finite(pos.x) || !finite(pos.y) || !finite(pos.z)) continue;
    const cell = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
    if (!allowedRegions.some((r) => regionsContain([r], cell))) continue;
    const info = readEntityState(entity, bot);
    if (speciesSet && !speciesSet.has(info.species)) continue;
    if (opts.baby !== undefined && info.baby !== opts.baby) continue;
    let dist = null;
    if (selfPos) {
      dist = Math.hypot(pos.x - selfPos.x, pos.y - selfPos.y, pos.z - selfPos.z);
    }
    if (hasRadius && (dist === null || dist > opts.radius)) continue;
    out.push({ ...info, ...(dist === null ? {} : { distance: roundTo(dist) }) });
  }
  if (selfPos) {
    out.sort((a, b) => (a.distance === undefined ? Infinity : a.distance) - (b.distance === undefined ? Infinity : b.distance));
  }
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 64;
  const limited = out.slice(0, limit);
  return {
    entities: limited,
    count: limited.length,
    total: out.length,
    region: opts.region || null,
    radius: opts.radius === undefined ? null : opts.radius,
  };
}

function readInventory(session, bot) {
  try {
    if (session && typeof session.inventory === 'function') {
      const inv = session.inventory();
      if (inv && Array.isArray(inv.items)) return inv;
    }
  } catch (_) {
    // 退回 bot.inventory
  }
  try {
    const items = bot && bot.inventory && typeof bot.inventory.items === 'function'
      ? bot.inventory.items()
      : [];
    return { items: Array.isArray(items) ? items : [] };
  } catch (_) {
    return { items: [] };
  }
}

function inventoryCount(inv, name) {
  const target = bareName(name);
  let total = 0;
  for (const it of inv && Array.isArray(inv.items) ? inv.items : []) {
    if (!it || bareName(it.name) !== target) continue;
    total += Number(it.count) || 0;
  }
  return total;
}

function woolCounts(inv) {
  const map = new Map();
  let total = 0;
  for (const it of inv && Array.isArray(inv.items) ? inv.items : []) {
    if (!it) continue;
    const name = bareName(it.name);
    if (!(name === 'wool' || name.endsWith('_wool'))) continue;
    const count = Number(it.count) || 0;
    if (count <= 0) continue;
    map.set(name, (map.get(name) || 0) + count);
    total += count;
  }
  return { total, items: Object.fromEntries(map) };
}

async function ensureHeld(bot, session, itemName, missingCode) {
  const held = bot && bot.heldItem && bot.heldItem.name ? bareName(bot.heldItem.name) : '';
  if (held === itemName) return { changed: false };
  if (!session || typeof session.equip !== 'function') {
    throw new TaskError('capability_unavailable', '执行器不支持装备物品', { item: itemName });
  }
  try {
    await session.equip(itemName, 'hand');
  } catch (err) {
    if (err && (err.code === 'item_not_found' || err.code === 'NoItem')) {
      throw new TaskError(missingCode, `背包里没有 ${itemName}`, { item: itemName, need: 1, have: 0 });
    }
    if (err && (err.code === 'cancelled' || err.code === 'preempted')) {
      throw new TaskError(err.code, err.message || err.code);
    }
    const reason = reasonOf(err);
    if (reason === 'wrong_item' || reason === 'no_tool') {
      throw new TaskError(reason, (err && err.message) || reason, { item: itemName });
    }
    throw new TaskError(reason === 'unknown_error' ? 'capability_unavailable' : reason, (err && err.message) || '装备失败', { item: itemName });
  }
  const nowHeld = bot && bot.heldItem && bot.heldItem.name ? bareName(bot.heldItem.name) : '';
  if (nowHeld && nowHeld !== itemName) {
    throw new TaskError('wrong_item', `主手物品 ${nowHeld} 不是 ${itemName}`, { item: itemName, held: nowHeld });
  }
  return { changed: true };
}

function callEntityInteraction(bot, entity, { signal, timeoutMs }) {
  const fn = typeof bot.activateEntity === 'function' ? () => bot.activateEntity(entity)
    : typeof bot.interactEntity === 'function' ? () => bot.interactEntity(entity)
      : typeof bot.useOn === 'function' ? () => bot.useOn(entity)
        : null;
  if (!fn) throw new TaskError('capability_unavailable', '执行器不支持实体交互');
  throwIfAborted(signal);
  const limit = finite(timeoutMs) && timeoutMs > 0 ? timeoutMs : INTERACT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let onAbort = null;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(value);
    };
    timer = setTimeout(() => {
      finish(new TaskError('timeout', '实体交互超时', { timeout_ms: limit }));
    }, limit);
    if (typeof timer.unref === 'function') timer.unref();
    if (signal) {
      onAbort = () => finish(abortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
    }
    let pending;
    try {
      pending = Promise.resolve(fn());
    } catch (err) {
      finish(normalizeTaskError(err));
      return;
    }
    pending.then(
      (value) => finish(null, value),
      (err) => finish(normalizeTaskError(err)),
    );
  });
}

async function feedAnimal(bot, session, { entity, rawId, food, signal, timeoutMs, verifyMs }) {
  const invBefore = readInventory(session, bot);
  const itemBefore = inventoryCount(invBefore, food);
  if (itemBefore < 1) {
    throw new TaskError('missing_materials', `背包里没有 ${food}`, { item: food, need: 1, have: 0 });
  }
  const beforeState = readEntityState(entity, bot);
  await ensureHeld(bot, session, food, 'missing_materials');
  throwIfAborted(signal);
  try {
    await callEntityInteraction(bot, entity, { signal, timeoutMs });
  } catch (err) {
    if (signal && signal.aborted) throw abortError(signal);
    throw normalizeTaskError(err);
  }
  throwIfAborted(signal);
  const windowMs = Math.max(0, Math.min(
    finite(verifyMs) && verifyMs >= 0 ? verifyMs : FEED_VERIFY_MS,
    60000,
  ));
  const deadline = Date.now() + windowMs;
  let latest = findEntityById(bot, rawId) || entity;
  let afterState = readEntityState(latest, bot);
  let itemAfter = inventoryCount(readInventory(session, bot), food);
  const isConfirmed = () => itemAfter < itemBefore
    || (beforeState.in_love !== true && afterState.in_love === true);
  let confirmed = isConfirmed();
  while (!confirmed && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleepAbortable(Math.min(POLL_MS, remaining), signal);
    const current = findEntityById(bot, rawId);
    if (current) latest = current;
    afterState = readEntityState(latest, bot);
    itemAfter = inventoryCount(readInventory(session, bot), food);
    confirmed = isConfirmed();
  }
  return {
    entity_id: rawId,
    species: beforeState.species,
    item: food,
    item_before: itemBefore,
    item_after: itemAfter,
    consumed: Math.max(0, itemBefore - itemAfter),
    love_before: beforeState.in_love,
    love_after: afterState.in_love,
    in_love: afterState.in_love,
    confirmed,
  };
}

async function shearSheep(bot, session, { entity, rawId, signal, timeoutMs, verifyMs }) {
  const invBefore = readInventory(session, bot);
  const shearsBefore = inventoryCount(invBefore, SHEAR_TOOL);
  if (shearsBefore < 1) {
    throw new TaskError('no_tool', '背包里没有剪刀', { item: SHEAR_TOOL, need: 1, have: 0 });
  }
  const beforeState = readEntityState(entity, bot);
  if (beforeState.species !== 'sheep') {
    throw new TaskError('unsupported_target', `目标不是羊: ${beforeState.species || '未知'}`, {
      entity_id: rawId, species: beforeState.species,
    });
  }
  if (beforeState.baby) {
    throw new TaskError('unsupported_target', '幼崽不能剪毛', { entity_id: rawId, species: beforeState.species });
  }
  if (beforeState.sheared) {
    throw new TaskError('unsupported_target', '羊已经被剪过毛', { entity_id: rawId, already_sheared: true });
  }
  const woolBefore = woolCounts(invBefore);
  await ensureHeld(bot, session, SHEAR_TOOL, 'no_tool');
  throwIfAborted(signal);
  try {
    await callEntityInteraction(bot, entity, { signal, timeoutMs });
  } catch (err) {
    if (signal && signal.aborted) throw abortError(signal);
    throw normalizeTaskError(err);
  }
  throwIfAborted(signal);
  const windowMs = Math.max(0, Math.min(
    finite(verifyMs) && verifyMs >= 0 ? verifyMs : SHEAR_VERIFY_MS,
    60000,
  ));
  const deadline = Date.now() + windowMs;
  let latest = findEntityById(bot, rawId) || entity;
  let afterState = readEntityState(latest, bot);
  let woolAfter = woolCounts(readInventory(session, bot));
  const isConfirmed = () => (beforeState.sheared !== true && afterState.sheared === true)
    || woolAfter.total > woolBefore.total;
  let confirmed = isConfirmed();
  while (!confirmed && Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleepAbortable(Math.min(POLL_MS, remaining), signal);
    const current = findEntityById(bot, rawId);
    if (current) latest = current;
    afterState = readEntityState(latest, bot);
    woolAfter = woolCounts(readInventory(session, bot));
    confirmed = isConfirmed();
  }
  return {
    entity_id: rawId,
    species: 'sheep',
    sheared_before: beforeState.sheared,
    sheared_after: afterState.sheared,
    wool_before: woolBefore.total,
    wool_after: woolAfter.total,
    wool_delta: woolAfter.total - woolBefore.total,
    wool_items: { before: woolBefore.items, after: woolAfter.items },
    confirmed,
  };
}

module.exports = {
  BREEDABLE_ANIMALS,
  BREEDING_FOOD,
  SHEAR_TOOL,
  defaultFoodFor,
  findEntityById,
  readEntityState,
  listEntities,
  feedAnimal,
  shearSheep,
  woolCounts,
  inventoryCount,
  readInventory,
};
