'use strict';

// 高层任务 storage.organize：照搬 Blockhead（MIT，提交 6b5cb37e）的
// organize-storage 流程，适配本项目的授权区域、能力层与任务内核。
// 在授权区域内发现并登记箱子、测量容量与内容、按分类搬移、满时建箱扩容；
// 材料不足时停下报缺口，不远程采集，不丢弃物品。
//
// Ported from Blockhead (MIT): src/skills/organize-storage.ts
// Repo: https://github.com/hollowc2/Blockhead
// Commit: 6b5cb37e396e14aa85cf92f7f3da2e34bb11f664
// Copyright (c) 2026 Corey
// Changes: mineflayer bot/craft/place calls replaced by task capabilities;
// "home" replaced by the task's authorized region; remote log gathering
// removed (missing materials block instead); task-kernel scope/cancel/journal
// integration added.

const { TaskError } = require('../errors');
const { normalizeScope } = require('../../capabilities');
const { createMaterialRequest } = require('../provision');
const {
  STORAGE_CATEGORIES,
  CHEST_PLANK_COST,
  TABLE_PLANK_COST,
  CHEST_FULL_RATIO,
  MAX_CHESTS_PER_RUN,
  MAX_MOVES_PER_RUN,
  storageCategoryFor,
  normalizeCategory,
  decideStorageWork,
} = require('../../storage/categories');
const {
  observedPosition,
  distance,
  inventoryCount,
  approachTarget,
  isAbortCode,
  sleepAbortable,
  inspectBox,
  buildBlockView,
  isReplaceableBlock,
  isSolidBlock,
  bareName,
} = require('./common');

const CHEST_BLOCKS = Object.freeze(['chest', 'trapped_chest']);
const ACTIONS = Object.freeze(['organize', 'register', 'create']);
const SCAN_COUNT = 64;
const APPROACH_RANGE = 2;

function validateOrganize(params) {
  if (typeof params.region !== 'string' || !params.region.trim()) {
    throw new TaskError('invalid_params', 'region 必填（授权区域名）', { param: 'region' });
  }
  const action = params.action === undefined ? 'organize' : params.action;
  if (!ACTIONS.includes(action)) {
    throw new TaskError('invalid_params', `action 必须为 ${ACTIONS.join('/')} 之一`, { param: 'action', value: params.action });
  }
  if (action !== 'organize') {
    if (typeof params.category !== 'string' || !STORAGE_CATEGORIES.includes(params.category)) {
      throw new TaskError('invalid_params', `${action} 需要 category（${STORAGE_CATEGORIES.join('/')}）`, {
        param: 'category', value: params.category,
      });
    }
  } else if (params.category !== undefined && !STORAGE_CATEGORIES.includes(params.category)) {
    throw new TaskError('invalid_params', `category 必须为 ${STORAGE_CATEGORIES.join('/')} 之一`, {
      param: 'category', value: params.category,
    });
  }
}

function isChestName(name) {
  return CHEST_BLOCKS.includes(bareName(name));
}

function keyOf(pos) {
  return `${pos.x},${pos.y},${pos.z}`;
}

function inBounds(pos, region) {
  const min = region.min;
  const max = region.max;
  return pos.x >= Math.min(min.x, max.x) && pos.x <= Math.max(min.x, max.x)
    && pos.y >= Math.min(min.y, max.y) && pos.y <= Math.max(min.y, max.y)
    && pos.z >= Math.min(min.z, max.z) && pos.z <= Math.max(min.z, max.z);
}

function countItems(inv) {
  const out = {};
  const items = inv && Array.isArray(inv.items) ? inv.items : [];
  for (const it of items) {
    if (!it) continue;
    const name = bareName(it.name);
    const count = Number(it.count) || 0;
    if (!name || count <= 0) continue;
    out[name] = (out[name] || 0) + count;
  }
  return out;
}

function countPlanks(inv) {
  const items = inv && Array.isArray(inv.items) ? inv.items : [];
  let total = 0;
  for (const it of items) {
    if (it && bareName(it.name).endsWith('_planks')) total += Number(it.count) || 0;
  }
  return total;
}

function windowContents(window) {
  const items = window && Array.isArray(window.items) ? window.items : [];
  const contents = {};
  for (const it of items) {
    if (!it) continue;
    const name = bareName(it.name);
    const count = Number(it.count) || 0;
    if (!name || count <= 0) continue;
    contents[name] = (contents[name] || 0) + count;
  }
  return contents;
}

function closeQuiet(ctx, windowId) {
  if (!windowId) return Promise.resolve();
  return ctx.act('container_close', { window_id: windowId }).catch(() => {});
}

async function openAt(ctx, pos) {
  const res = await ctx.act('container_open', { x: pos.x, y: pos.y, z: pos.z });
  const state = (res && res.state) || {};
  const windowId = state.window_id === undefined || state.window_id === null ? '' : String(state.window_id);
  if (!windowId) throw new TaskError('no_open_window', '容器能力未返回 window_id');
  return { windowId, window: state.window || null };
}

// 打开一个已登记箱子测量容量与内容；不可达/打不开返回 null，不致命。
async function measureChest(ctx, ledger, loc, region, obs) {
  const pos = { x: loc.x, y: loc.y, z: loc.z };
  const moved = await approachTarget(ctx, pos, { range: APPROACH_RANGE, timeoutMs: 15000, reachDistance: 5, extra: { region: region.id } });
  if (moved) return null;
  let opened;
  try {
    opened = await openAt(ctx, pos);
  } catch (err) {
    if (err && isAbortCode(err.code)) throw err;
    return null;
  }
  try {
    const contents = windowContents(opened.window);
    const usedSlots = opened.window && Array.isArray(opened.window.items) ? opened.window.items.length : 0;
    const capacitySlots = opened.window && Number.isFinite(opened.window.capacity)
      ? opened.window.capacity
      : 27;
    try {
      ledger.rememberContents(loc.id, contents);
    } catch (_) {
      // 台账写入失败不影响整理
    }
    return { location: { ...loc, lastContents: contents }, capacitySlots, usedSlots, items: contents };
  } finally {
    await closeQuiet(ctx, opened.windowId);
  }
}

async function measureStorage(ctx, ledger, region, obs) {
  const registered = ledger.list().filter((it) => inBounds(it, region));
  const chests = [];
  let missingChests = 0;
  for (const loc of registered) {
    const measured = await measureChest(ctx, ledger, loc, region, obs);
    if (measured) chests.push(measured);
    else missingChests += 1;
  }
  const totals = {
    chests,
    slotsTotal: 0,
    slotsUsed: 0,
    items: {},
    missingChests,
    reachable: chests.length > 0,
  };
  for (const chest of chests) {
    totals.slotsTotal += chest.capacitySlots;
    totals.slotsUsed += chest.usedSlots;
    for (const [name, count] of Object.entries(chest.items)) {
      totals.items[name] = (totals.items[name] || 0) + count;
    }
  }
  return { totals, registered };
}

function pickTargetChest(chests, targetCategory, sourceId) {
  const withRoom = (category) => chests.find((c) => c.location.id !== sourceId
    && c.location.category === category && c.usedSlots < c.capacitySlots * CHEST_FULL_RATIO) || null;
  return withRoom(targetCategory) || withRoom('general');
}

// 箱子间转移：先取出再放入，按实际放入数量计数；失败返回 0，不抛错。
async function transferBetween(ctx, from, to, itemName, count, ledger) {
  let taken = 0;
  try {
    const src = await openAt(ctx, from);
    try {
      const res = await ctx.act('container_take', { window_id: src.windowId, item: itemName, count });
      taken = Number(res && res.state && res.state.taken) || 0;
      try { ledger.rememberContents(from.id, windowContents(res && res.state && res.state.window)); } catch (_) { /* ignore */ }
    } finally {
      await closeQuiet(ctx, src.windowId);
    }
  } catch (err) {
    if (err && isAbortCode(err.code)) throw err;
    return 0;
  }
  if (taken <= 0) return 0;
  try {
    const dst = await openAt(ctx, to);
    try {
      const res = await ctx.act('container_put', { window_id: dst.windowId, item: itemName, count: taken });
      const put = Number(res && res.state && res.state.put) || 0;
      try { ledger.rememberContents(to.id, windowContents(res && res.state && res.state.window)); } catch (_) { /* ignore */ }
      return put;
    } finally {
      await closeQuiet(ctx, dst.windowId);
    }
  } catch (err) {
    if (err && isAbortCode(err.code)) throw err;
    return 0;
  }
}

async function depositCarried(ctx, to, itemName, count, ledger) {
  try {
    const dst = await openAt(ctx, to);
    try {
      const res = await ctx.act('container_put', { window_id: dst.windowId, item: itemName, count });
      const put = Number(res && res.state && res.state.put) || 0;
      try { ledger.rememberContents(to.id, windowContents(res && res.state && res.state.window)); } catch (_) { /* ignore */ }
      return put;
    } finally {
      await closeQuiet(ctx, dst.windowId);
    }
  } catch (err) {
    if (err && isAbortCode(err.code)) throw err;
    return 0;
  }
}

function findChestSpot(view, region, registered, selfPos) {
  const bounds = {
    min: {
      x: Math.floor(Math.min(region.min.x, region.max.x)),
      y: Math.floor(Math.min(region.min.y, region.max.y)),
      z: Math.floor(Math.min(region.min.z, region.max.z)),
    },
    max: {
      x: Math.floor(Math.max(region.min.x, region.max.x)),
      y: Math.floor(Math.max(region.min.y, region.max.y)),
      z: Math.floor(Math.max(region.min.z, region.max.z)),
    },
  };
  const selfFeet = selfPos
    ? { x: Math.floor(selfPos.x), y: Math.floor(selfPos.y), z: Math.floor(selfPos.z) }
    : null;
  const selfHead = selfFeet ? { x: selfFeet.x, y: selfFeet.y + 1, z: selfFeet.z } : null;
  const adjacent = new Set();
  for (const loc of registered) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      adjacent.add(`${loc.x + dx},${loc.y},${loc.z + dz}`);
    }
  }
  const candidates = [];
  for (let y = bounds.min.y; y <= bounds.max.y; y += 1) {
    for (let z = bounds.min.z; z <= bounds.max.z; z += 1) {
      for (let x = bounds.min.x; x <= bounds.max.x; x += 1) {
        const cell = { x, y, z };
        if (selfFeet && (keyOf(cell) === keyOf(selfFeet) || keyOf(cell) === keyOf(selfHead))) continue;
        if (selfFeet && Math.abs(y - selfFeet.y) > 1) continue;
        if (adjacent.has(keyOf(cell))) continue;
        if (!isReplaceableBlock(view.blockAt(cell))) continue;
        if (!isSolidBlock(view.blockAt({ x, y: y - 1, z }))) continue;
        const dist = selfPos ? distance(selfPos, { x: x + 0.5, y: y + 0.5, z: z + 0.5 }) : 0;
        candidates.push({ cell, dist });
      }
    }
  }
  candidates.sort((a, b) => a.dist - b.dist);
  return candidates.length > 0 ? candidates[0].cell : null;
}

async function inspectRegion(ctx, region) {
  const res = await inspectBox(ctx, { min: region.min, max: region.max }, { attempts: 3, intervalMs: 150 });
  if (!res.ok) return { ok: false, result: res.result };
  return { ok: true, view: buildBlockView(res.inspected) };
}

async function findTable(ctx, region) {
  try {
    const scanned = await ctx.act('scan', {
      min: region.min,
      max: region.max,
      blocks: ['crafting_table'],
      count: 16,
    });
    const hits = scanned && scanned.state && Array.isArray(scanned.state.blocks) ? scanned.state.blocks : [];
    return hits.length > 0 ? { x: hits[0].x, y: hits[0].y, z: hits[0].z } : null;
  } catch (err) {
    if (err && isAbortCode(err.code)) throw err;
    return null;
  }
}

async function placeChest(ctx, region, spot, itemName) {
  await ctx.act('equip', { item: itemName, destination: 'hand' });
  ctx.progress({ step: 'intent', action: 'place', at: spot, block: itemName, region: region.id });
  await ctx.act('place', { x: spot.x, y: spot.y, z: spot.z, against: 'down', item: itemName });
  const readBack = await inspectBox(ctx, { min: spot, max: spot }, { attempts: 3, intervalMs: 100 });
  if (!readBack.ok) return false;
  const view = buildBlockView(readBack.inspected);
  const actual = view.blockAt(spot);
  return isChestName(actual && actual.name);
}

// 确保背包里有一个箱子：用现成的，或用木板+工作台合成；材料不足返回缺口。
async function ensureChestItem(ctx, region, obs, ledger) {
  if (inventoryCount(obs.inventory, 'chest') >= 1) return { ok: true, crafted: false };
  const planks = countPlanks(obs.inventory);
  const table = await findTable(ctx, region);
  const haveTable = table !== null || planks >= CHEST_PLANK_COST + TABLE_PLANK_COST;
  if (planks < CHEST_PLANK_COST || !haveTable) {
    const missing = [];
    if (planks < CHEST_PLANK_COST) missing.push({ item: 'planks', need: CHEST_PLANK_COST, have: planks });
    if (table === null && planks < CHEST_PLANK_COST + TABLE_PLANK_COST) {
      missing.push({ item: 'crafting_table', need: 1, have: 0 });
    }
    return {
      ok: false,
      reason: 'missing_materials',
      missing,
      material_request: createMaterialRequest({ task: 'storage.organize', region: region.id, missing }),
    };
  }
  let station = table;
  if (!station) {
    try {
      await ctx.act('craft', { item: 'crafting_table', count: 1 });
      const inspected = await inspectRegion(ctx, region);
      if (!inspected.ok) return { ok: false, reason: 'world_not_observed' };
      const registered = ledger.list().filter((it) => inBounds(it, region));
      const spot = findChestSpot(inspected.view, region, registered, observedPosition(obs));
      if (!spot) return { ok: false, reason: 'no_suitable_position' };
      await ctx.act('equip', { item: 'crafting_table', destination: 'hand' });
      await ctx.act('place', { x: spot.x, y: spot.y, z: spot.z, against: 'down', item: 'crafting_table' });
      station = spot;
    } catch (err) {
      if (err && isAbortCode(err.code)) throw err;
      return { ok: false, reason: err && err.code ? err.code : 'craft_failed' };
    }
  }
  try {
    await ctx.act('craft', { item: 'chest', count: 1, station });
  } catch (err) {
    if (err && isAbortCode(err.code)) throw err;
    const code = err && err.code ? err.code : 'craft_failed';
    if (code === 'missing_materials' || code === 'station_not_found') {
      const missing = [{ item: 'chest', need: 1, have: 0 }];
      return {
        ok: false,
        reason: 'missing_materials',
        missing,
        material_request: createMaterialRequest({ task: 'storage.organize', region: region.id, missing }),
      };
    }
    return { ok: false, reason: code };
  }
  const after = await ctx.observe();
  if (inventoryCount(after.inventory, 'chest') < 1) return { ok: false, reason: 'verification_failed' };
  return { ok: true, crafted: true };
}

function registerChest(ctx, ledger, region, category, spot) {
  return ledger.register({
    dimension: 'minecraft:overworld',
    category: normalizeCategory(category),
    label: `${normalizeCategory(category)}_chest`,
    x: spot.x,
    y: spot.y,
    z: spot.z,
  });
}

async function createChest(ctx, ledger, region, category, obs) {
  const inspected = await inspectRegion(ctx, region);
  if (!inspected.ok) return { ok: false, result: inspected.result };
  const registered = ledger.list().filter((it) => inBounds(it, region));
  const spot = findChestSpot(inspected.view, region, registered, observedPosition(obs));
  if (!spot) return { ok: false, reason: 'no_suitable_position' };
  const item = await ensureChestItem(ctx, region, obs, ledger);
  if (!item.ok) return item;
  try {
    const placed = await placeChest(ctx, region, spot, 'chest');
    if (!placed) return { ok: false, reason: 'verification_failed' };
  } catch (err) {
    if (err && isAbortCode(err.code)) throw err;
    const code = err && err.code ? err.code : 'place_failed';
    if (['out_of_scope', 'protected_block', 'block_not_allowed', 'invalid_support', 'out_of_range', 'target_occupied', 'wrong_item', 'no_held_item', 'capability_unavailable', 'verification_failed'].includes(code)) {
      return { ok: false, reason: code };
    }
    return { ok: false, reason: code };
  }
  const entry = registerChest(ctx, ledger, region, category, spot);
  ctx.progress({ step: 'chest_created', at: spot, category: entry.category, region: region.id });
  return { ok: true, entry };
}

function registerOrganize(registry) {
  return registry.define({
    name: 'storage.organize',
    version: 1,
    title: '整理仓储（授权区域内登记箱子、按分类整理、满时扩容）',
    params: {
      region: 'region_id',
      action: 'enum:organize|register|create?',
      category: `enum:${STORAGE_CATEGORIES.join('|')}?`,
    },
    validate: validateOrganize,
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 300000,
    requires: ['move', 'scan', 'inspect', 'container_open', 'container_take', 'container_put', 'container_close', 'craft', 'equip', 'place'],
    async run(ctx, params) {
      const scope = normalizeScope(ctx.scope);
      const region = (scope.regions || []).find((r) => r.id === params.region);
      const action = params.action === undefined ? 'organize' : params.action;
      const category = params.category ? normalizeCategory(params.category) : null;
      if (!region) {
        return { status: 'blocked', reason: 'region_not_authorized', data: { region: params.region, action } };
      }
      const ledger = ctx.ledger;
      if (!ledger) {
        return { status: 'blocked', reason: 'capability_unavailable', data: { detail: 'storage_ledger_unavailable' } };
      }
      const state = ctx.shared;
      if (state.chestsCreated === undefined) state.chestsCreated = 0;
      if (state.itemsMoved === undefined) state.itemsMoved = 0;
      if (state.registeredCount === undefined) state.registeredCount = 0;
      if (state.discovered === undefined) state.discovered = false;
      if (state.finished === undefined) state.finished = false;
      if (state.mode === undefined) state.mode = null;

      const data = () => ({
        region: region.id,
        action,
        category,
        chests_created: state.chestsCreated,
        items_moved: state.itemsMoved,
        chests_registered: state.registeredCount,
        slots_used: state.slotsUsed || 0,
        slots_total: state.slotsTotal || 0,
      });

      return ctx.loop({
        maxIterations: 14,
        noProgressLimit: 4,
        maxConsecutiveFailures: 2,
      }, async ({ guard }) => {
        if (state.finished) {
          return { status: 'succeeded', data: { ...data(), verified: true } };
        }
        const obs = await ctx.observe();
        if (obs && obs.status && obs.status.dead === true) {
          return { status: 'failed', reason: 'dead', data: data() };
        }

        if (!state.discovered) {
          let scanned;
          try {
            scanned = await ctx.act('scan', {
              min: region.min,
              max: region.max,
              blocks: [...CHEST_BLOCKS],
              count: SCAN_COUNT,
            });
          } catch (err) {
            if (err && isAbortCode(err.code)) throw err;
            if (err && ['out_of_scope', 'region_too_large', 'scan_failed', 'capability_unavailable', 'invalid_params'].includes(err.code)) {
              return { status: 'blocked', reason: err.code, data: data() };
            }
            throw err;
          }
          const hits = scanned && scanned.state && Array.isArray(scanned.state.blocks)
            ? scanned.state.blocks.filter((b) => b && Number.isFinite(b.x))
            : [];
          const hitKeys = new Set(hits.map(keyOf));
          const existing = ledger.list().filter((it) => inBounds(it, region));
          for (const loc of existing) {
            if (!hitKeys.has(keyOf(loc))) ledger.remove(loc.id);
          }
          const known = new Set(existing.filter((loc) => hitKeys.has(keyOf(loc))).map(keyOf));
          for (const hit of hits) {
            if (known.has(keyOf(hit))) continue;
            ledger.register({
              dimension: 'minecraft:overworld',
              category: 'general',
              label: 'chest',
              x: hit.x,
              y: hit.y,
              z: hit.z,
            });
            state.registeredCount += 1;
            known.add(keyOf(hit));
          }
          state.discovered = true;
          state.hits = hits;
          guard.checkpoint(`discovered:${hits.length}:${state.registeredCount}`);
        }

        if (action === 'register') {
          const registered = ledger.list().filter((it) => inBounds(it, region));
          if (registered.length === 0) {
            return { status: 'blocked', reason: 'target_not_found', data: data() };
          }
          const selfPos = observedPosition(obs);
          registered.sort((a, b) => (selfPos ? distance(a, selfPos) - distance(b, selfPos) : 0));
          const chosen = registered[0];
          const updated = ledger.register({
            dimension: chosen.dimension,
            category,
            label: `${category}_chest`,
            x: chosen.x,
            y: chosen.y,
            z: chosen.z,
          });
          state.finished = true;
          return {
            status: 'succeeded',
            data: { ...data(), registered: { id: updated.id, x: updated.x, y: updated.y, z: updated.z, category: updated.category }, verified: true },
          };
        }

        if (action === 'create') {
          if (state.chestsCreated >= 1) {
            state.finished = true;
            return { status: 'succeeded', data: { ...data(), verified: true } };
          }
          const created = await createChest(ctx, ledger, region, category, obs);
          if (!created.ok) {
            return {
              status: 'blocked',
              reason: created.reason || (created.result && created.result.reason) || 'blocked',
              data: { ...data(), ...(created.missing ? { missing: created.missing } : {}), ...(created.material_request ? { material_request: created.material_request } : {}) },
            };
          }
          state.chestsCreated += 1;
          state.finished = true;
          return { status: 'succeeded', data: { ...data(), chest: { x: created.entry.x, y: created.entry.y, z: created.entry.z, category: created.entry.category }, verified: true } };
        }

        // organize
        if (!state.measured) {
          const { totals, registered } = await measureStorage(ctx, ledger, region, obs);
          state.totals = totals;
          state.registered = registered;
          state.slotsUsed = totals.slotsUsed;
          state.slotsTotal = totals.slotsTotal;
          state.measured = true;
          guard.checkpoint(`measured:${totals.chests.length}:${totals.slotsUsed}:${totals.slotsTotal}`);
        }
        const measurement = state.totals;
        const registered = ledger.list().filter((it) => inBounds(it, region));
        const decision = decideStorageWork(measurement, registered);
        if (decision.reuseChestId !== undefined) {
          const existing = registered.find((it) => it.id === decision.reuseChestId);
          if (existing) {
            ledger.register({
              dimension: existing.dimension,
              category: decision.createCategory,
              label: `${decision.createCategory}_chest`,
              x: existing.x,
              y: existing.y,
              z: existing.z,
            });
            state.measured = false;
            guard.checkpoint(`reused:${existing.id}:${decision.createCategory}`);
            return undefined;
          }
        }
        if (decision.expand && state.chestsCreated < MAX_CHESTS_PER_RUN) {
          const created = await createChest(ctx, ledger, region, decision.createCategory || 'general', obs);
          if (!created.ok) {
            return {
              status: 'blocked',
              reason: created.reason || (created.result && created.result.reason) || 'blocked',
              data: { ...data(), ...(created.missing ? { missing: created.missing } : {}), ...(created.material_request ? { material_request: created.material_request } : {}) },
            };
          }
          state.chestsCreated += 1;
          state.measured = false;
          guard.checkpoint(`created:${state.chestsCreated}:${created.entry.category}`);
          return undefined;
        }

        // 分类搬移：先处理背包物品，再平衡箱子之间。
        if (!state.redistributed) {
          const freshObs = await ctx.observe();
          const carried = countItems(freshObs.inventory);
          let moved = 0;
          for (const [name, count] of Object.entries(carried)) {
            if (moved >= MAX_MOVES_PER_RUN) break;
            const targetCategory = storageCategoryFor(name);
            const target = pickTargetChest(measurement.chests, targetCategory, -1);
            if (!target) continue;
            const movedNow = await depositCarried(ctx, target.location, name, Math.min(count, MAX_MOVES_PER_RUN - moved), ledger);
            moved += movedNow;
            if (movedNow > 0) target.usedSlots = Math.min(target.capacitySlots, target.usedSlots + Math.ceil(movedNow / 64));
          }
          const registeredCategories = new Set(registered.map((it) => it.category));
          outer: for (const chest of measurement.chests) {
            const sourceCategory = chest.location.category;
            for (const [name, count] of Object.entries(chest.items)) {
              if (moved >= MAX_MOVES_PER_RUN) break outer;
              const targetCategory = storageCategoryFor(name);
              if (sourceCategory === targetCategory && chest.usedSlots < chest.capacitySlots * CHEST_FULL_RATIO) continue;
              if (sourceCategory === 'general' && !registeredCategories.has(targetCategory) && chest.usedSlots < chest.capacitySlots * CHEST_FULL_RATIO) continue;
              const target = pickTargetChest(measurement.chests, targetCategory, chest.location.id);
              if (!target) continue;
              const movedNow = await transferBetween(ctx, chest.location, target.location, name, Math.min(count, MAX_MOVES_PER_RUN - moved), ledger);
              moved += movedNow;
              if (movedNow > 0) target.usedSlots = Math.min(target.capacitySlots, target.usedSlots + Math.ceil(movedNow / 64));
            }
          }
          state.itemsMoved += moved;
          state.redistributed = true;
          guard.checkpoint(`redistributed:${state.itemsMoved}`);
        }

        state.finished = true;
        return { status: 'succeeded', data: { ...data(), verified: true } };
      });
    },
  });
}

module.exports = {
  registerOrganize,
  validateOrganize,
  CHEST_BLOCKS,
  findChestSpot,
};
