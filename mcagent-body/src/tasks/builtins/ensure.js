'use strict';

// 高层任务 ensure.item：把背包内某物品补到指定数量。多级合成链由只读能力 craft_plan 规划
// （mineflayer-crafting-util），每一步合成仍经 craft 能力执行；完成后回读背包核对总数。
// 需要工作台时必须显式给 region（在授权区域内找最近工作台），不隐式搜索；缺基础材料时返回清单。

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
const MAX_STEP_CRAFTS = 64;
const ITEM_ID_RE = /^[a-z0-9_]+$/;

function validateEnsure(params) {
  const item = bareName(params.item);
  if (!ITEM_ID_RE.test(item)) {
    throw new TaskError('invalid_params', 'item 必须是物品 ID（如 stone_pickaxe）', { param: 'item', value: params.item });
  }
  if (params.count !== undefined && (!Number.isInteger(params.count) || params.count < 1 || params.count > MAX_ITEM_COUNT)) {
    throw new TaskError('invalid_params', `count 必须在 1–${MAX_ITEM_COUNT} 之间`, { param: 'count', value: params.count });
  }
}

function baseMissing(plan, inventory) {
  const base = Array.isArray(plan && plan.items_required_base) ? plan.items_required_base : [];
  return base.map(({ item, count }) => ({
    item,
    need: count,
    have: inventoryCount(inventory, item),
  }));
}

function blockedData(item, count, have, extra = {}) {
  return { item, count, have, ...extra };
}

async function findStation(ctx, region, obs) {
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
    if (err && ['out_of_scope', 'region_too_large', 'scan_failed', 'capability_unavailable', 'invalid_params'].includes(err.code)) {
      return { error: err.code };
    }
    throw err;
  }
  const hits = scanned && scanned.state && Array.isArray(scanned.state.blocks) ? scanned.state.blocks : [];
  if (hits.length === 0) return { station: null };
  const selfPos = observedPosition(obs);
  const sorted = hits.slice().sort((a, b) => (selfPos ? distance(a, selfPos) - distance(b, selfPos) : 0));
  const table = sorted[0];
  return { station: { x: table.x, y: table.y, z: table.z } };
}

async function craftFailure(ctx, err, info) {
  if (!err || !err.code) throw err;
  const code = err.code;
  if (isAbortCode(code)) throw err;
  const { item, count, have, plan, region, crafted } = info;
  if (code === 'missing_materials') {
    const afterObs = await ctx.observe();
    const missing = baseMissing(plan, afterObs.inventory);
    return {
      status: 'blocked',
      reason: 'missing_materials',
      data: blockedData(item, count, have, {
        crafted,
        missing_base_items: plan.items_required_base || [],
        ...(region ? { region: region.id } : {}),
        material_request: createMaterialRequest({
          task: 'ensure.item',
          ...(region ? { region: region.id } : {}),
          missing,
        }),
      }),
    };
  }
  if (code === 'station_required') {
    return { status: 'blocked', reason: 'station_required', data: blockedData(item, count, have, { crafted }) };
  }
  if (code === 'station_not_found' || code === 'not_interactable') {
    return {
      status: 'blocked',
      reason: code,
      data: blockedData(item, count, have, { crafted, station: info.station || null }),
    };
  }
  if (code === 'inventory_full') {
    return { status: 'blocked', reason: 'inventory_full', data: blockedData(item, count, have, { crafted }) };
  }
  if (code === 'item_not_found') {
    return { status: 'failed', reason: 'item_not_found', data: { item: info.step || item, crafted } };
  }
  if (code === 'verification_failed') {
    return {
      status: 'failed',
      reason: 'verification_failed',
      data: blockedData(item, count, have, {
        crafted,
        step: info.step || null,
        detail: err.detail || null,
      }),
    };
  }
  if (['capability_unavailable', 'out_of_scope', 'invalid_params'].includes(code)) {
    return { status: 'blocked', reason: code, data: blockedData(item, count, have, { crafted }) };
  }
  throw err;
}

function registerEnsureItem(registry) {
  return registry.define({
    name: 'ensure.item',
    version: 1,
    title: '确保物品数量（多级合成链规划，逐步合成并回读核对）',
    params: {
      item: 'item_id',
      count: 'int>=1?',
      region: 'region_id?',
    },
    validate: validateEnsure,
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 300000,
    requires: ['move', 'scan', 'craft', 'craft_plan', 'inventory'],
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

      const obs = await ctx.observe();
      if (obs && obs.status && obs.status.dead === true) {
        return { status: 'failed', reason: 'dead', data: { item, count } };
      }
      const targetItem = resolveGenericItem(item, obs.inventory);
      const resolved = targetItem !== item ? { resolved_item: targetItem } : {};
      const have = inventoryCount(obs.inventory, targetItem);
      if (have >= count) {
        return {
          status: 'succeeded',
          data: { item, count, ...resolved, have, before: have, crafted: [], already_satisfied: true, verified: true },
        };
      }

      let planRes;
      try {
        planRes = await ctx.act('craft_plan', { item: targetItem, count: count - have });
      } catch (err) {
        if (!err || !err.code) throw err;
        if (isAbortCode(err.code)) throw err;
        if (['item_not_found', 'capability_unavailable', 'out_of_scope', 'invalid_params'].includes(err.code)) {
          return { status: 'blocked', reason: err.code, data: blockedData(item, count, have, { ...resolved }) };
        }
        throw err;
      }
      const plan = (planRes && planRes.state) || {};
      if (plan.status !== 'complete') {
        const missing = baseMissing(plan, obs.inventory);
        return {
          status: 'blocked',
          reason: 'missing_materials',
          data: blockedData(item, count, have, {
            missing: count - have,
            ...resolved,
            missing_base_items: plan.items_required_base || [],
            steps: plan.steps || [],
            ...(region ? { region: region.id } : {}),
            material_request: createMaterialRequest({
              task: 'ensure.item',
              ...(region ? { region: region.id } : {}),
              missing,
            }),
          }),
        };
      }

      let station = null;
      if (plan.requires_crafting_table) {
        if (!region) {
          return { status: 'blocked', reason: 'station_required', data: blockedData(item, count, have, {}) };
        }
        const found = await findStation(ctx, region, obs);
        if (found.error) {
          return { status: 'blocked', reason: found.error, data: blockedData(item, count, have, { region: region.id }) };
        }
        if (!found.station) {
          return { status: 'blocked', reason: 'station_not_found', data: blockedData(item, count, have, { region: region.id }) };
        }
        station = found.station;
        ctx.progress({ step: 'station_found', region: region.id, station, item, count });
        const moved = await approachTarget(ctx, station, {
          range: 2,
          timeoutMs: 20000,
          reachDistance: 5,
          extra: { region: region.id, station, item, count },
        });
        if (moved) return moved;
      }

      const crafted = [];
      for (const step of Array.isArray(plan.steps) ? plan.steps : []) {
        let remaining = step.applications;
        while (remaining > 0) {
          const chunk = Math.min(MAX_STEP_CRAFTS, remaining);
          let res;
          try {
            const craftParams = { item: step.item, count: chunk };
            if (station) craftParams.station = station;
            res = await ctx.act('craft', craftParams);
          } catch (err) {
            return craftFailure(ctx, err, {
              item, count, have, plan, region, station, crafted, step: step.item,
            });
          }
          remaining -= chunk;
          const produced = Number(res && res.state && res.state.produced) || 0;
          crafted.push({ item: step.item, count: chunk, produced });
          ctx.progress({ step: 'crafted', item: step.item, count: chunk, target: item, target_count: count });
        }
      }

      const afterObs = await ctx.observe();
      const afterCount = inventoryCount(afterObs.inventory, targetItem);
      if (afterCount < count) {
        return {
          status: 'failed',
          reason: 'verification_failed',
          data: blockedData(item, count, have, { ...resolved, after: afterCount, crafted, station }),
        };
      }
      return {
        status: 'succeeded',
        data: blockedData(item, count, afterCount, {
          ...resolved,
          before: have,
          after: afterCount,
          crafted,
          station,
          verified: true,
        }),
      };
    },
  });
}

module.exports = { registerEnsureItem, validateEnsure };
