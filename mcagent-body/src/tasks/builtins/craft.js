'use strict';

// 高层任务 craft.item：按物品名与数量合成；复用 primitives/craft（经原子能力 craft 调用）。
// 缺料时先尝试用背包原木补木板、再用木板补木棍，仍缺则返回缺料清单；
// 指定 region 时先在授权区域内扫描工作台并靠近；未指定 region 时不隐式找工作台，3×3 配方返回 station_required。

const { TaskError } = require('../errors');
const { normalizeScope } = require('../../capabilities');
const { createMaterialRequest } = require('../provision');
const {
  observedPosition,
  distance,
  inventoryCount,
  approachTarget,
  isAbortCode,
  bareName,
  resolveGenericItem,
} = require('./common');

const MAX_ITEM_COUNT = 64;
const ITEM_ID_RE = /^[a-z0-9_]+$/;
const LOG_RE = /^(?:stripped_)?[a-z0-9_]+_(?:log|wood|stem|hyphae)$/;

function validateCraft(params) {
  const item = bareName(params.item);
  if (!ITEM_ID_RE.test(item)) {
    throw new TaskError('invalid_params', 'item 必须是物品 ID（如 wooden_pickaxe）', { param: 'item', value: params.item });
  }
  if (params.count !== undefined && (params.count < 1 || params.count > MAX_ITEM_COUNT)) {
    throw new TaskError('invalid_params', `count 必须在 1–${MAX_ITEM_COUNT} 之间`, { param: 'count', value: params.count });
  }
}

function totalPlanks(inv) {
  const items = inv && Array.isArray(inv.items) ? inv.items : [];
  let total = 0;
  for (const item of items) {
    if (!item) continue;
    const name = bareName(item.name);
    if (!name.endsWith('_planks')) continue;
    const count = Number(item.count) || 0;
    if (count > 0) total += count;
  }
  return total;
}

function woodFromLog(name) {
  return bareName(name).replace(/^stripped_/, '').replace(/_(?:log|wood|stem|hyphae)$/, '');
}

function findLogSource(inv, preferredPlankName) {
  const items = inv && Array.isArray(inv.items) ? inv.items : [];
  const byWood = new Map();
  for (const item of items) {
    if (!item) continue;
    const name = bareName(item.name);
    if (!LOG_RE.test(name)) continue;
    const count = Number(item.count) || 0;
    if (count <= 0) continue;
    const wood = woodFromLog(name);
    byWood.set(wood, (byWood.get(wood) || 0) + count);
  }
  if (preferredPlankName && preferredPlankName.endsWith('_planks')) {
    const wanted = preferredPlankName.slice(0, -'_planks'.length);
    const count = byWood.get(wanted) || 0;
    return count > 0 ? { wood: wanted, plank: `${wanted}_planks`, count } : null;
  }
  let best = null;
  for (const [wood, count] of byWood) {
    if (!best || count > best.count) best = { wood, plank: `${wood}_planks`, count };
  }
  return best;
}

async function trySupplement(ctx, missing, inv) {
  const missingMap = new Map(missing.map((entry) => [bareName(entry.item), entry]));
  const stickNeed = missingMap.has('stick') ? Number(missingMap.get('stick').need) || 0 : 0;
  const stickCrafts = stickNeed > 0 ? Math.ceil(stickNeed / 4) : 0;
  let plankNeed = 0;
  let preferredPlankName = null;
  for (const entry of missing) {
    const name = bareName(entry.item);
    if (name.endsWith('_planks')) {
      plankNeed += Number(entry.need) || 0;
      if (!preferredPlankName) preferredPlankName = name;
    }
  }
  const totalPlankNeed = plankNeed + stickCrafts * 2;
  const actions = [];
  let currentInv = inv;

  if (totalPlankNeed > 0) {
    const have = preferredPlankName ? inventoryCount(currentInv, preferredPlankName) : totalPlanks(currentInv);
    const deficit = Math.max(0, totalPlankNeed - have);
    if (deficit > 0) {
      const source = findLogSource(currentInv, preferredPlankName);
      if (!source) return { ok: false, reason: 'no_logs' };
      const crafts = Math.ceil(deficit / 4);
      if (crafts > source.count) return { ok: false, reason: 'not_enough_logs' };
      const res = await ctx.act('craft', { item: source.plank, count: crafts });
      actions.push({ item: source.plank, count: crafts, crafted: res.state.crafted, produced: res.state.produced });
      currentInv = (await ctx.observe()).inventory;
      if (!preferredPlankName) preferredPlankName = source.plank;
    }
  }

  if (stickCrafts > 0) {
    const havePlanks = totalPlanks(currentInv);
    if (havePlanks < stickCrafts * 2) {
      const deficit = stickCrafts * 2 - havePlanks;
      const source = findLogSource(currentInv, preferredPlankName);
      if (!source) return { ok: false, reason: 'no_logs' };
      const crafts = Math.ceil(deficit / 4);
      if (crafts > source.count) return { ok: false, reason: 'not_enough_logs' };
      const res = await ctx.act('craft', { item: source.plank, count: crafts });
      actions.push({ item: source.plank, count: crafts, crafted: res.state.crafted, produced: res.state.produced });
      currentInv = (await ctx.observe()).inventory;
    }
    const res = await ctx.act('craft', { item: 'stick', count: stickCrafts });
    actions.push({ item: 'stick', count: stickCrafts, crafted: res.state.crafted, produced: res.state.produced });
  }

  if (actions.length === 0) return { ok: false, reason: 'no_supplement' };
  return { ok: true, actions };
}

function registerCraftItem(registry) {
  return registry.define({
    name: 'craft.item',
    version: 1,
    title: '合成物品（缺料自动补木板/木棍，或返回缺料清单）',
    params: {
      item: 'item_id',
      count: 'int>=1?',
      region: 'region_id?',
    },
    validate: validateCraft,
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 180000,
    requires: ['move', 'scan', 'craft', 'inventory'],
    async run(ctx, params) {
      const item = bareName(params.item);
      const count = params.count === undefined ? 1 : params.count;
      const scope = normalizeScope(ctx.scope);
      let region = null;
      if (params.region !== undefined) {
        region = (scope.regions || []).find((r) => r.id === params.region) || null;
        if (!region) {
          return { status: 'blocked', reason: 'region_not_authorized', data: { region: params.region } };
        }
      }
      const state = ctx.shared;
      if (!Array.isArray(state.supplements)) state.supplements = [];
      if (state.station === undefined) state.station = null;
      if (state.stationResolved === undefined) state.stationResolved = false;

      return ctx.loop({
        maxIterations: 8,
        noProgressLimit: 3,
        maxConsecutiveFailures: 2,
      }, async ({ guard }) => {
        const obs = await ctx.observe();
        if (obs && obs.status && obs.status.dead === true) {
          return { status: 'failed', reason: 'dead', data: { item, count } };
        }
        const targetItem = resolveGenericItem(item, obs.inventory);
        const resolved = targetItem !== item ? { resolved_item: targetItem } : {};
        const beforeCount = inventoryCount(obs.inventory, targetItem);

        if (region && !state.stationResolved) {
          let scanned;
          try {
            scanned = await ctx.act('scan', {
              min: region.min,
              max: region.max,
              blocks: ['crafting_table'],
              count: 16,
            });
          } catch (err) {
            if (err && isAbortCode(err.code)) throw err;
            if (err && ['out_of_scope', 'region_too_large', 'scan_failed', 'capability_unavailable'].includes(err.code)) {
              return { status: 'blocked', reason: err.code, data: { item, count, region: region.id } };
            }
            throw err;
          }
          const hits = scanned && scanned.state && Array.isArray(scanned.state.blocks) ? scanned.state.blocks : [];
          state.stationResolved = true;
          if (hits.length > 0) {
            const selfPos = observedPosition(obs);
            const sorted = hits.slice().sort((a, b) => (selfPos ? distance(a, selfPos) - distance(b, selfPos) : 0));
            const table = sorted[0];
            state.station = { x: table.x, y: table.y, z: table.z };
            const d = selfPos
              ? Math.hypot(selfPos.x - (table.x + 0.5), selfPos.y - (table.y + 0.5), selfPos.z - (table.z + 0.5))
              : Infinity;
            if (d > 4.0) {
              const moved = await approachTarget(ctx, { x: table.x, y: table.y, z: table.z }, {
                range: 2, timeoutMs: 20000, reachDistance: 5, extra: { item, count, region: region.id },
              });
              if (moved) return moved;
            }
          } else {
            state.station = null;
          }
        }

        const station = region ? state.station : null;
        let res;
        try {
          const craftParams = { item: targetItem, count };
          if (station) craftParams.station = station;
          res = await ctx.act('craft', craftParams);
        } catch (err) {
          if (!err || !err.code) throw err;
          const code = err.code;
          if (isAbortCode(code)) throw err;
          if (code === 'missing_materials') {
            const detail = err.detail && typeof err.detail === 'object' ? err.detail : {};
            const missing = Array.isArray(detail.missing) ? detail.missing : [];
            if (missing.length === 0) {
              return {
                status: 'blocked',
                reason: 'missing_materials',
                data: {
                  item,
                  count,
                  ...resolved,
                  missing,
                  supplements: state.supplements,
                  material_request: createMaterialRequest({ task: 'craft.item', missing }),
                },
              };
            }
            let supplemented;
            try {
              supplemented = await trySupplement(ctx, missing, obs.inventory);
            } catch (supErr) {
              if (supErr && isAbortCode(supErr.code)) throw supErr;
              if (supErr && (supErr.code === 'missing_materials' || supErr.code === 'item_not_found')) {
                return {
                  status: 'blocked',
                  reason: 'missing_materials',
                  data: {
                    item,
                    count,
                    ...resolved,
                    missing,
                    supplements: state.supplements,
                    supplement_error: supErr.code,
                    material_request: createMaterialRequest({ task: 'craft.item', missing }),
                  },
                };
              }
              throw supErr;
            }
            if (supplemented.ok) {
              state.supplements.push(...supplemented.actions);
              ctx.progress({ step: 'supplement', actions: supplemented.actions, item, count });
              guard.checkpoint(`supplement:${state.supplements.length}:${JSON.stringify(supplemented.actions.map((a) => `${a.item}:${a.count}`))}`);
              return undefined;
            }
            return {
              status: 'blocked',
              reason: 'missing_materials',
              data: {
                item,
                count,
                ...resolved,
                missing,
                supplements: state.supplements,
                supplement: supplemented.reason || null,
                material_request: createMaterialRequest({ task: 'craft.item', missing }),
              },
            };
          }
          if (code === 'station_required') {
            return {
              status: 'blocked',
              reason: 'station_required',
              data: { item, count, ...resolved, region: region ? region.id : null },
            };
          }
          if (code === 'station_not_found' || code === 'not_interactable') {
            return { status: 'blocked', reason: code, data: { item, count, ...resolved, station } };
          }
          if (code === 'inventory_full') {
            return { status: 'blocked', reason: 'inventory_full', data: { item, count, ...resolved } };
          }
          if (code === 'item_not_found') {
            return { status: 'failed', reason: 'item_not_found', data: { item: targetItem } };
          }
          if (code === 'verification_failed') {
            return { status: 'failed', reason: 'verification_failed', data: { item, count, ...resolved, detail: err.detail || null } };
          }
          if (['capability_unavailable', 'out_of_scope', 'invalid_params'].includes(code)) {
            return { status: 'blocked', reason: code, data: { item, count, ...resolved } };
          }
          throw err;
        }

        const afterObs = await ctx.observe();
        const afterCount = inventoryCount(afterObs.inventory, targetItem);
        const produced = Number(res && res.state && res.state.produced) || 0;
        if (produced <= 0 || afterCount - beforeCount < produced) {
          return {
            status: 'blocked',
            reason: 'verification_failed',
            data: { item, count, ...resolved, before: beforeCount, after: afterCount, produced },
          };
        }
        ctx.progress({ step: 'crafted', item: targetItem, count, produced, before: beforeCount, after: afterCount });
        return {
          status: 'succeeded',
          data: {
            item,
            count,
            ...resolved,
            crafted: res.state.crafted,
            produced,
            station: (res.state && res.state.station) || station || null,
            before: beforeCount,
            after: afterCount,
            supplements: state.supplements,
            verified: true,
          },
        };
      });
    },
  });
}

module.exports = { registerCraftItem, validateCraft, findLogSource, trySupplement };
