'use strict';

// 高层任务 smelt.item：在授权区域内找最近的熔炉，靠近后用 smelt 能力烧炼，
// 完成后回读背包核对产物数量确实增加（不把能力返回成功当作完成）。

const { TaskError } = require('../errors');
const { normalizeScope } = require('../../capabilities');
const { createMaterialRequest } = require('../provision');
const { FURNACE_BLOCKS } = require('../../primitives/container');
const { SMELT_OUTPUT, FUEL_PREFERENCE } = require('../../primitives/smelt');
const { reasonOf } = require('../../primitives/reasons');
const {
  observedPosition,
  distance,
  inventoryCount,
  approachTarget,
  isAbortCode,
  bareName,
} = require('./common');

const MAX_ITEM_COUNT = 64;
const ITEM_ID_RE = /^[a-z0-9_]+$/;

function validateSmelt(params) {
  const item = bareName(params.item);
  if (!ITEM_ID_RE.test(item)) {
    throw new TaskError('invalid_params', 'item 必须是物品 ID（如 raw_iron）', { param: 'item', value: params.item });
  }
  if (params.fuel !== undefined) {
    const fuel = bareName(params.fuel);
    if (!ITEM_ID_RE.test(fuel)) {
      throw new TaskError('invalid_params', 'fuel 必须是物品 ID（如 coal）', { param: 'fuel', value: params.fuel });
    }
  }
  if (params.count !== undefined && (!Number.isInteger(params.count) || params.count < 1 || params.count > MAX_ITEM_COUNT)) {
    throw new TaskError('invalid_params', `count 必须在 1–${MAX_ITEM_COUNT} 之间`, { param: 'count', value: params.count });
  }
}

function registerSmeltItem(registry) {
  return registry.define({
    name: 'smelt.item',
    version: 1,
    title: '熔炼物品（授权区域找熔炉烧炼并回读背包核对产物）',
    params: {
      region: 'region_id',
      item: 'item_id',
      count: 'int>=1?',
      fuel: 'item_id?',
    },
    validate: validateSmelt,
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 600000,
    requires: ['move', 'scan', 'smelt'],
    async run(ctx, params) {
      const item = bareName(params.item);
      const count = params.count === undefined ? 1 : params.count;
      const fuel = params.fuel === undefined ? null : bareName(params.fuel);
      const scope = normalizeScope(ctx.scope);
      const region = (scope.regions || []).find((r) => r.id === params.region);
      if (!region) {
        return {
          status: 'blocked',
          reason: 'region_not_authorized',
          data: { region: params.region },
        };
      }

      const obs = await ctx.observe();
      if (obs && obs.status && obs.status.dead === true) {
        return { status: 'failed', reason: 'dead', data: { region: region.id, item, count } };
      }

      let scanned;
      try {
        scanned = await ctx.act('scan', {
          min: region.min,
          max: region.max,
          blocks: [...FURNACE_BLOCKS],
          count: 32,
        });
      } catch (err) {
        if (err && isAbortCode(err.code)) throw err;
        if (err && ['out_of_scope', 'region_too_large', 'scan_failed', 'capability_unavailable'].includes(err.code)) {
          return { status: 'blocked', reason: err.code, data: { region: region.id, item, count } };
        }
        throw err;
      }
      const hits = scanned && scanned.state && Array.isArray(scanned.state.blocks) ? scanned.state.blocks : [];
      if (hits.length === 0) {
        return {
          status: 'blocked',
          reason: 'station_not_found',
          data: { region: region.id, item, count },
        };
      }
      const selfPos = observedPosition(obs);
      const sorted = hits.slice().sort((a, b) => (selfPos ? distance(a, selfPos) - distance(b, selfPos) : 0));
      const target = sorted[0];
      const furnace = { x: target.x, y: target.y, z: target.z, block: target.name };
      ctx.progress({ step: 'furnace_found', region: region.id, furnace, item, count });

      const moved = await approachTarget(ctx, { x: furnace.x, y: furnace.y, z: furnace.z }, {
        range: 2,
        timeoutMs: 20000,
        reachDistance: 5,
        extra: { region: region.id, furnace, item, count },
      });
      if (moved) return moved;

      const beforeObs = await ctx.observe();
      if (beforeObs && beforeObs.status && beforeObs.status.dead === true) {
        return { status: 'failed', reason: 'dead', data: { region: region.id, furnace, item, count } };
      }
      const inputBefore = inventoryCount(beforeObs.inventory, item);
      if (inputBefore < count) {
        const missing = [{ item, need: count, have: inputBefore }];
        return {
          status: 'blocked',
          reason: 'missing_materials',
          data: {
            region: region.id,
            furnace,
            item,
            count,
            missing,
            material_request: createMaterialRequest({ task: 'smelt.item', region: region.id, missing }),
          },
        };
      }

      ctx.progress({ step: 'smelting', region: region.id, furnace, item, count });
      let res;
      try {
        const smeltParams = { x: furnace.x, y: furnace.y, z: furnace.z, item, count };
        if (fuel) smeltParams.fuel = fuel;
        res = await ctx.act('smelt', smeltParams);
      } catch (err) {
        if (!err || !err.code) throw err;
        const code = err.code;
        if (code === 'cancelled' || code === 'preempted') throw err;
        if (code === 'timeout') {
          return { status: 'blocked', reason: 'timeout', data: { region: region.id, furnace, item, count } };
        }
        if (code === 'missing_fuel') {
          const detail = err.detail && typeof err.detail === 'object' ? err.detail : {};
          const missing = fuel
            ? [{ item: fuel, need: Number(detail.need) || 1, have: Number(detail.have) || 0 }]
            : [{
              item: FUEL_PREFERENCE[0],
              accepts: [...FUEL_PREFERENCE],
              need: Number(detail.need) || 1,
              have: Number(detail.have) || 0,
            }];
          return {
            status: 'blocked',
            reason: 'missing_materials',
            data: {
              region: region.id,
              furnace,
              item,
              count,
              missing,
              material_request: createMaterialRequest({ task: 'smelt.item', region: region.id, missing }),
            },
          };
        }
        if (code === 'item_not_found') {
          const missing = [{ item, need: count, have: 0 }];
          return {
            status: 'blocked',
            reason: 'missing_materials',
            data: {
              region: region.id,
              furnace,
              item,
              count,
              missing,
              material_request: createMaterialRequest({ task: 'smelt.item', region: region.id, missing }),
            },
          };
        }
        if ([
          'out_of_range', 'block_missing', 'invalid_support', 'not_interactable',
          'capability_unavailable', 'out_of_scope', 'invalid_params',
        ].includes(code)) {
          const reason = code === 'block_missing'
            ? 'target_not_found'
            : (code === 'invalid_support' ? 'station_not_found' : code);
          return {
            status: 'blocked',
            reason,
            data: { region: region.id, furnace, item, count, code },
          };
        }
        if (code === 'verification_failed') {
          return {
            status: 'failed',
            reason: 'verification_failed',
            data: { region: region.id, furnace, item, count, detail: err.detail || null },
          };
        }
        return {
          status: 'failed',
          reason: reasonOf(err),
          data: { region: region.id, furnace, item, count, code },
        };
      }

      const afterObs = await ctx.observe();
      const state = res && res.state && typeof res.state === 'object' ? res.state : {};
      const outputItem = (typeof state.output === 'string' && state.output ? bareName(state.output) : null)
        || SMELT_OUTPUT[item]
        || item;
      const beforeOutput = inventoryCount(beforeObs.inventory, outputItem);
      const afterOutput = inventoryCount(afterObs.inventory, outputItem);
      const afterInput = inventoryCount(afterObs.inventory, item);
      const produced = Number(state.smelted) || 0;
      const delta = afterOutput - beforeOutput;
      const evidence = {
        region: region.id,
        furnace,
        item,
        count,
        output: outputItem,
        smelted: produced,
        fuel: state.fuel || fuel || null,
        fuel_used: state.fuel_used === undefined ? null : state.fuel_used,
        before: { input: inputBefore, output: beforeOutput },
        after: { input: afterInput, output: afterOutput },
        output_increased: delta,
      };
      if (produced < count || delta < produced) {
        return { status: 'failed', reason: 'verification_failed', data: evidence };
      }
      ctx.progress({ step: 'smelted', ...evidence });
      return { status: 'succeeded', data: { ...evidence, verified: true } };
    },
  });
}

module.exports = { registerSmeltItem, validateSmelt, MAX_ITEM_COUNT };
