'use strict';

// 高层任务 farm.harvest：在登记授权农田区域内收割成熟作物，按需补种并回读核对。
// 只经任务上下文调用能力：crop_state 读取/回读作物、move 靠近、dig 收割、collect 拾取、
// plant 补种；observe 读背包统计产物增量。
// 完成判定不信任动作回执：必须回读到作物方块消失且背包内对应产物确有增量才算收获。

const { TaskError } = require('../errors');
const { normalizeScope } = require('../../capabilities');
const { CROP_INFO } = require('../../primitives/farm');
const {
  observedPosition,
  distance,
  inventoryCount,
  approachTarget,
  isAbortCode,
  sleepAbortable,
} = require('./common');

const CROP_NAMES = Object.keys(CROP_INFO);
const MAX_TARGET_COUNT = 64;
const DEFAULT_TARGET_COUNT = 1;
const APPROACH_RANGE = 2;
const COLLECT_RADIUS = 3;
const COLLECT_TIMEOUT_MS = 6000;
const PRODUCT_SYNC_WAIT_MS = 800;
const PRODUCT_SYNC_POLL_MS = 100;

function keyOf(pos) {
  return `${pos.x},${pos.y},${pos.z}`;
}

function validateFarm(params) {
  if (!CROP_NAMES.includes(params.crop)) {
    throw new TaskError('invalid_params', `crop 必须为 ${CROP_NAMES.join('/')} 之一`, {
      param: 'crop', value: params.crop,
    });
  }
  if (params.count !== undefined
    && (!Number.isInteger(params.count) || params.count < 1 || params.count > MAX_TARGET_COUNT)) {
    throw new TaskError('invalid_params', `count 必须在 1–${MAX_TARGET_COUNT} 之间`, {
      param: 'count', value: params.count,
    });
  }
  if (params.replant !== undefined && typeof params.replant !== 'boolean') {
    throw new TaskError('invalid_params', 'replant 必须为布尔值', { param: 'replant', value: params.replant });
  }
}

function evidenceData(region, params, targetCount, state, cropInfo, extra = {}) {
  return {
    region: region.id,
    crop: params.crop,
    product: cropInfo.product,
    seed: cropInfo.seed,
    target: targetCount,
    replant: params.replant === undefined ? true : params.replant === true,
    found: state.found,
    mature_found: state.matureFound,
    attempted: state.attempted,
    harvested: state.harvested,
    replanted: state.replanted,
    not_replanted: state.harvested - state.replanted,
    sites: state.sites,
    ...extra,
  };
}

// 独立回读单格作物：用 crop_state 读该格，返回作物条目（无作物/空气返回 null）。
async function readCropCell(ctx, pos, crop) {
  let res;
  try {
    res = await ctx.act('crop_state', { min: pos, max: pos, crops: [crop] });
  } catch (err) {
    if (err && isAbortCode(err.code) && ctx.signal && ctx.signal.aborted) throw err;
    if (err && ['out_of_scope', 'region_too_large', 'capability_unavailable', 'invalid_params'].includes(err.code)) {
      return { error: err.code };
    }
    throw err;
  }
  const state = (res && res.state) || {};
  const crops = Array.isArray(state.crops) ? state.crops : [];
  const unobserved = Array.isArray(state.unobserved) ? state.unobserved : [];
  const found = crops.find((c) => c && c.x === pos.x && c.y === pos.y && c.z === pos.z && c.crop === crop) || null;
  const missing = unobserved.some((u) => u && u.x === pos.x && u.y === pos.y && u.z === pos.z);
  return { found, unobserved: missing };
}

function registerFarmHarvest(registry) {
  return registry.define({
    name: 'farm.harvest',
    version: 1,
    title: '收割作物（授权农田区域收成熟作物、按需补种并核对入包）',
    params: {
      region: 'region_id',
      crop: 'enum:wheat|carrots|potatoes|beetroots|nether_wart',
      count: 'int>=1?',
      replant: 'bool?',
    },
    validate: validateFarm,
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 300000,
    requires: ['move', 'crop_state', 'dig', 'collect', 'plant'],
    async run(ctx, params) {
      const scope = normalizeScope(ctx.scope);
      const region = (scope.regions || []).find((r) => r.id === params.region);
      const targetCount = params.count === undefined ? DEFAULT_TARGET_COUNT : params.count;
      const replantWanted = params.replant === undefined ? true : params.replant === true;
      const cropInfo = CROP_INFO[params.crop];
      if (!region) {
        return {
          status: 'blocked',
          reason: 'region_not_authorized',
          data: { region: params.region, crop: params.crop, target: targetCount },
        };
      }

      const state = ctx.shared;
      if (!Number.isInteger(state.harvested) || state.harvested < 0) state.harvested = 0;
      if (!Number.isInteger(state.replanted) || state.replanted < 0) state.replanted = 0;
      if (!Number.isInteger(state.attempted) || state.attempted < 0) state.attempted = 0;
      if (!Number.isInteger(state.found) || state.found < 0) state.found = 0;
      if (!Number.isInteger(state.matureFound) || state.matureFound < 0) state.matureFound = 0;
      if (!Array.isArray(state.sites)) state.sites = [];
      if (!state.skipped || typeof state.skipped !== 'object') state.skipped = {};
      if (state.baseline === undefined) state.baseline = null;
      if (state.lastError === undefined) state.lastError = null;

      const scanParams = {
        min: region.min,
        max: region.max,
        crops: [cropInfo.block],
      };

      const successResult = async () => {
        const finalObs = await ctx.observe();
        const after = inventoryCount(finalObs.inventory, cropInfo.product);
        const before = state.baseline === null ? after : state.baseline;
        return {
          status: 'succeeded',
          data: evidenceData(region, params, targetCount, state, cropInfo, {
            verified: true,
            inventory_before: before,
            inventory_after: after,
            product_delta: after - before,
          }),
        };
      };

      return ctx.loop({
        maxIterations: Math.max(20, targetCount * 12),
        noProgressLimit: 4,
        maxConsecutiveFailures: 2,
      }, async ({ guard }) => {
        if (state.harvested >= targetCount) {
          return successResult();
        }

        const obs = await ctx.observe();
        if (obs && obs.status && obs.status.dead === true) {
          return {
            status: 'failed',
            reason: 'dead',
            data: evidenceData(region, params, targetCount, state, cropInfo),
          };
        }
        if (state.baseline === null) state.baseline = inventoryCount(obs.inventory, cropInfo.product);

        let scanned;
        try {
          scanned = await ctx.act('crop_state', scanParams);
        } catch (err) {
          if (err && isAbortCode(err.code) && ctx.signal && ctx.signal.aborted) throw err;
          if (err && ['out_of_scope', 'region_too_large', 'capability_unavailable', 'invalid_params'].includes(err.code)) {
            return {
              status: 'blocked',
              reason: err.code,
              data: evidenceData(region, params, targetCount, state, cropInfo),
            };
          }
          throw err;
        }
        const cells = scanned && scanned.state && Array.isArray(scanned.state.crops)
          ? scanned.state.crops.slice()
          : [];
        if (cells.length > state.found) state.found = cells.length;
        const matureCells = cells.filter((c) => c && c.mature === true);
        if (matureCells.length > state.matureFound) state.matureFound = matureCells.length;
        const available = matureCells.filter((c) => !state.skipped[keyOf(c)]);
        if (available.length === 0) {
          if (state.harvested >= targetCount) return successResult();
          const data = evidenceData(region, params, targetCount, state, cropInfo, {
            verified: false,
            ...(state.lastError ? { last_error: state.lastError } : {}),
          });
          if (state.lastError && state.lastError.reason) {
            return {
              status: state.lastError.status || 'blocked',
              reason: state.lastError.reason,
              data,
            };
          }
          return { status: 'blocked', reason: 'target_not_found', data };
        }

        const selfPos = observedPosition(obs);
        available.sort((a, b) => (selfPos ? distance(a, selfPos) - distance(b, selfPos) : 0));
        const target = available[0];
        const targetPos = { x: target.x, y: target.y, z: target.z };
        const targetKey = keyOf(targetPos);

        const approached = await approachTarget(ctx, targetPos, {
          range: APPROACH_RANGE,
          timeoutMs: 20000,
          extra: evidenceData(region, params, targetCount, state, cropInfo, {
            target_pos: targetPos,
            sites: state.sites,
          }),
        });
        if (approached) {
          if (approached.status === 'failed' && approached.reason === 'died') {
            return {
              status: 'failed',
              reason: 'died',
              data: evidenceData(region, params, targetCount, state, cropInfo, {
                target_pos: targetPos,
                sites: state.sites,
              }),
            };
          }
          state.skipped[targetKey] = true;
          state.lastError = { status: approached.status || 'blocked', reason: approached.reason || null };
          guard.checkpoint(`skip_move:${targetKey}:${approached.reason || approached.status}`);
          ctx.progress({
            step: 'skip',
            at: targetPos,
            reason: approached.reason || approached.status,
            harvested: state.harvested,
            target: targetCount,
          });
          return undefined;
        }

        // 靠近后以当前世界状态复核：仍必须是成熟作物，否则跳过。
        const beforeCheck = await readCropCell(ctx, targetPos, params.crop);
        if (beforeCheck.error) {
          return {
            status: 'blocked',
            reason: beforeCheck.error,
            data: evidenceData(region, params, targetCount, state, cropInfo, {
              target_pos: targetPos,
              sites: state.sites,
            }),
          };
        }
        if (!beforeCheck.found || beforeCheck.found.mature !== true) {
          state.skipped[targetKey] = true;
          guard.checkpoint(`not_ready:${targetKey}:${state.harvested}`);
          return undefined;
        }

        const beforeObs = await ctx.observe();
        if (beforeObs && beforeObs.status && beforeObs.status.dead === true) {
          return {
            status: 'failed',
            reason: 'dead',
            data: evidenceData(region, params, targetCount, state, cropInfo, {
              target_pos: targetPos,
              sites: state.sites,
            }),
          };
        }
        const beforeCount = inventoryCount(beforeObs.inventory, cropInfo.product);
        state.attempted += 1;

        let digRes;
        try {
          digRes = await ctx.act('dig', { x: targetPos.x, y: targetPos.y, z: targetPos.z });
        } catch (err) {
          if (err && isAbortCode(err.code) && ctx.signal && ctx.signal.aborted) throw err;
          if (err && err.code === 'block_missing') {
            state.skipped[targetKey] = true;
            guard.checkpoint(`gone:${targetKey}:${state.harvested}`);
            return undefined;
          }
          if (err && err.code === 'out_of_range') {
            state.skipped[targetKey] = true;
            state.lastError = { status: 'blocked', reason: 'out_of_range' };
            guard.checkpoint(`skip_dig:${targetKey}:out_of_range`);
            return undefined;
          }
          if (err && ['protected_block', 'block_not_allowed', 'out_of_scope', 'no_tool', 'capability_unavailable'].includes(err.code)) {
            return {
              status: 'blocked',
              reason: err.code,
              data: evidenceData(region, params, targetCount, state, cropInfo, {
                target_pos: targetPos,
                sites: state.sites,
              }),
            };
          }
          if (err && isAbortCode(err.code)) throw err;
          return {
            status: 'failed',
            reason: err && err.code ? err.code : 'unknown_error',
            data: evidenceData(region, params, targetCount, state, cropInfo, {
              target_pos: targetPos,
              detail: (err && err.detail) || null,
              sites: state.sites,
            }),
          };
        }

        // 独立回读方块：作物必须已经消失（变为空气），否则不算收获成功。
        const goneCheck = await readCropCell(ctx, targetPos, params.crop);
        if (goneCheck.error) {
          return {
            status: 'blocked',
            reason: goneCheck.error,
            data: evidenceData(region, params, targetCount, state, cropInfo, {
              target_pos: targetPos,
              sites: state.sites,
            }),
          };
        }
        if (goneCheck.found || goneCheck.unobserved) {
          return {
            status: 'failed',
            reason: 'verification_failed',
            data: evidenceData(region, params, targetCount, state, cropInfo, {
              target_pos: targetPos,
              verified: false,
              detail: goneCheck.found ? { still: goneCheck.found.block, age: goneCheck.found.age } : { unobserved: true },
              dig: digRes && digRes.state ? digRes.state.dig : null,
              sites: state.sites,
            }),
          };
        }

        let collectState = null;
        let collectError = null;
        try {
          const collected = await ctx.act('collect', {
            x: targetPos.x,
            y: targetPos.y,
            z: targetPos.z,
            radius: COLLECT_RADIUS,
            count: 8,
            timeout_ms: COLLECT_TIMEOUT_MS,
          });
          collectState = collected && collected.state ? collected.state : null;
        } catch (err) {
          if (err && isAbortCode(err.code)) {
            if (ctx.signal && ctx.signal.aborted) throw err;
            if (err.code === 'timeout') collectError = 'timeout';
            else throw err;
          } else {
            collectError = err && err.code ? err.code : 'unknown_error';
          }
        }

        let afterObs = await ctx.observe();
        let afterCount = inventoryCount(afterObs.inventory, cropInfo.product);
        let delta = afterCount - beforeCount;
        const deltaDeadline = Date.now() + PRODUCT_SYNC_WAIT_MS;
        while (delta < 1 && Date.now() < deltaDeadline) {
          await sleepAbortable(Math.min(PRODUCT_SYNC_POLL_MS, Math.max(1, deltaDeadline - Date.now())), ctx.signal);
          afterObs = await ctx.observe();
          afterCount = inventoryCount(afterObs.inventory, cropInfo.product);
          delta = afterCount - beforeCount;
        }
        if (delta < 1) {
          const site = {
            x: targetPos.x,
            y: targetPos.y,
            z: targetPos.z,
            crop: params.crop,
            product: cropInfo.product,
            harvested: false,
            verified: false,
            block_after: 'air',
            inventory_before: beforeCount,
            inventory_after: afterCount,
            product_delta: delta,
            collected_ids: collectState && Array.isArray(collectState.collected)
              ? collectState.collected.length
              : null,
            collect_confirmed: collectState ? collectState.confirmed === true : false,
            ...(collectError ? { collect_error: collectError } : {}),
          };
          state.sites.push(site);
          state.skipped[targetKey] = true;
          state.lastError = { status: 'blocked', reason: 'verification_failed' };
          guard.checkpoint(`no_product:${targetKey}:${state.harvested}`);
          ctx.progress({
            step: 'harvest_failed',
            at: targetPos,
            crop: params.crop,
            product: cropInfo.product,
            harvested: state.harvested,
            target: targetCount,
          });
          return undefined;
        }

        state.harvested += 1;

        let replanted = false;
        let replantReason = null;
        let seedBefore = null;
        let seedAfter = null;
        let cropAfter = null;
        if (replantWanted) {
          seedBefore = inventoryCount(afterObs.inventory, cropInfo.seed);
          if (seedBefore < 1) {
            replantReason = 'missing_seeds';
          } else {
            try {
              await ctx.act('plant', {
                x: targetPos.x,
                y: targetPos.y,
                z: targetPos.z,
                item: cropInfo.seed,
              });
              const plantedCheck = await readCropCell(ctx, targetPos, params.crop);
              if (plantedCheck.error) {
                replantReason = plantedCheck.error;
              } else if (plantedCheck.found) {
                replanted = true;
                state.replanted += 1;
                cropAfter = plantedCheck.found;
                const afterSeedObs = await ctx.observe();
                seedAfter = inventoryCount(afterSeedObs.inventory, cropInfo.seed);
              } else {
                replantReason = 'verification_failed';
              }
            } catch (err) {
              if (err && isAbortCode(err.code) && ctx.signal && ctx.signal.aborted) throw err;
              replantReason = err && err.code ? err.code : 'unknown_error';
            }
          }
        } else {
          replantReason = 'replant_disabled';
        }

        const site = {
          x: targetPos.x,
          y: targetPos.y,
          z: targetPos.z,
          crop: params.crop,
          product: cropInfo.product,
          harvested: true,
          verified: true,
          block_after: replanted ? cropInfo.block : 'air',
          inventory_before: beforeCount,
          inventory_after: afterCount,
          product_delta: delta,
          replanted,
          replant_reason: replantReason,
          seed: cropInfo.seed,
          seed_before: seedBefore,
          seed_after: seedAfter,
          ...(cropAfter ? { replanted_age: cropAfter.age } : {}),
          collected_ids: collectState && Array.isArray(collectState.collected)
            ? collectState.collected.length
            : null,
          collect_confirmed: collectState ? collectState.confirmed === true : false,
          ...(collectError ? { collect_error: collectError } : {}),
        };
        state.sites.push(site);
        ctx.progress({
          step: 'harvested',
          harvested: state.harvested,
          replanted: state.replanted,
          target: targetCount,
          at: targetPos,
          crop: params.crop,
          product: cropInfo.product,
        });
        guard.checkpoint(`harvested:${targetKey}:${state.harvested}:${state.replanted}`);
        return undefined;
      });
    },
  });
}

module.exports = {
  registerFarmHarvest,
  validateFarm,
  CROP_NAMES,
  MAX_TARGET_COUNT,
};
