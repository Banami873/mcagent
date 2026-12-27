'use strict';

// 高层任务 mine.collect：在登记授权区域内按方块类型采矿/采集并核对结果。
// 只经任务上下文调用能力：scan 找目标方块、move 靠近、select_tool/dig 挖、
// collect 拾取掉落、inspect 回读方块是否消失、observe 读背包统计入包增量。
// 完成判定不信任动作回执：必须回读到方块消失且背包内对应掉落物确有增量。

const { TaskError } = require('../errors');
const { normalizeScope } = require('../../capabilities');
const {
  INVENTORY_SLOTS,
  usedInventorySlots,
  observedPosition,
  distance,
  inventoryCount,
  approachTarget,
  isAbortCode,
  sleepAbortable,
} = require('./common');

const BLOCK_ID_RE = /^[a-z0-9_]+$/;
const MAX_TARGET_COUNT = 64;
const DEFAULT_TARGET_COUNT = 1;
const SCAN_COUNT = 128;
const APPROACH_RANGE = 2;
const COLLECT_RADIUS = 3;
const COLLECT_TIMEOUT_MS = 6000;
const EYE_HEIGHT = 1.62;
// 触及判定与 dig 能力一致：脚到方块中心 ≤ 4.2 或眼到方块中心 ≤ 4.5。
const DIG_REACH = 4.2;
const DIG_EYE_REACH = 4.5;

// 方块名与掉落物名不一致的常见映射；未列出的方块按同名物品统计。
const DROP_ITEMS = Object.freeze({
  stone: 'cobblestone',
  deepslate: 'cobbled_deepslate',
  grass_block: 'dirt',
  iron_ore: 'raw_iron',
  deepslate_iron_ore: 'raw_iron',
  gold_ore: 'raw_gold',
  deepslate_gold_ore: 'raw_gold',
  copper_ore: 'raw_copper',
  deepslate_copper_ore: 'raw_copper',
  coal_ore: 'coal',
  deepslate_coal_ore: 'coal',
  diamond_ore: 'diamond',
  deepslate_diamond_ore: 'diamond',
  emerald_ore: 'emerald',
  deepslate_emerald_ore: 'emerald',
  lapis_ore: 'lapis_lazuli',
  deepslate_lapis_ore: 'lapis_lazuli',
  redstone_ore: 'redstone',
  deepslate_redstone_ore: 'redstone',
  nether_gold_ore: 'gold_nugget',
  nether_quartz_ore: 'quartz',
  clay: 'clay_ball',
});

function bareName(name) {
  return String(name || '').replace(/^minecraft:/, '');
}

function dropItemFor(block) {
  const name = bareName(block);
  return DROP_ITEMS[name] || name;
}

function validateMine(params) {
  const block = typeof params.block === 'string' ? params.block : '';
  if (!BLOCK_ID_RE.test(block)) {
    throw new TaskError('invalid_params', 'block 必须是方块 ID（小写字母、数字、下划线，如 iron_ore）', {
      param: 'block',
      value: params.block,
    });
  }
  if (params.count !== undefined && (params.count < 1 || params.count > MAX_TARGET_COUNT)) {
    throw new TaskError('invalid_params', `count 必须在 1–${MAX_TARGET_COUNT} 之间`, {
      param: 'count',
      value: params.count,
    });
  }
}

function keyOf(pos) {
  return `${pos.x},${pos.y},${pos.z}`;
}

function footDistance(pos, blockPos) {
  return Math.hypot(pos.x - (blockPos.x + 0.5), pos.y - (blockPos.y + 0.5), pos.z - (blockPos.z + 0.5));
}

function eyeDistance(eye, blockPos) {
  return Math.hypot(eye.x - (blockPos.x + 0.5), eye.y - (blockPos.y + 0.5), eye.z - (blockPos.z + 0.5));
}

function eyeOf(pos) {
  return pos ? { x: pos.x, y: pos.y + EYE_HEIGHT, z: pos.z } : null;
}

// 当前站位是否已经够得着目标方块（脚或眼任一在挖掘距离内）。
function inDigReach(selfPos, blockPos) {
  if (!selfPos) return false;
  return footDistance(selfPos, blockPos) <= DIG_REACH
    || eyeDistance(eyeOf(selfPos), blockPos) <= DIG_EYE_REACH;
}

function evidenceData(region, params, targetCount, state, dropItem, extra = {}) {
  return {
    region: region.id,
    block: params.block,
    drop_item: dropItem,
    target: targetCount,
    found: state.found,
    attempted: state.attempted,
    mined: state.mined,
    picked: state.picked,
    ...extra,
  };
}

// 独立回读单格方块：inspect 结果里不再有目标方块（空气不列出）才算消失。
async function verifyBlockGone(ctx, pos, blockName) {
  const wanted = bareName(blockName);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let res;
    try {
      res = await ctx.act('inspect', { min: pos, max: pos });
    } catch (err) {
      if (err && isAbortCode(err.code) && ctx.signal && ctx.signal.aborted) throw err;
      if (err && ['out_of_scope', 'region_too_large', 'capability_unavailable'].includes(err.code)) {
        return { ok: false, error: err.code };
      }
      throw err;
    }
    const state = (res && res.state) || {};
    const cells = Array.isArray(state.cells) ? state.cells : [];
    const unobserved = Array.isArray(state.unobserved) ? state.unobserved : [];
    const cell = cells.find((c) => c && c.x === pos.x && c.y === pos.y && c.z === pos.z);
    if (cell && bareName(cell.name) === wanted) {
      return { ok: false, detail: { still: cell.name } };
    }
    const missing = unobserved.some((u) => u && u.x === pos.x && u.y === pos.y && u.z === pos.z);
    if (!missing) return { ok: true, after: cell ? cell.name : 'air' };
    if (attempt === 0) await sleepAbortable(ctx, 150);
  }
  return { ok: false, detail: { unobserved: true } };
}

function registerMineCollect(registry) {
  return registry.define({
    name: 'mine.collect',
    version: 1,
    title: '采矿/采集（授权区域内按方块类型挖掘并核对入包）',
    params: {
      region: 'region_id',
      block: 'block_id',
      count: 'int>=1?',
    },
    validate: validateMine,
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 300000,
    requires: ['move', 'scan', 'dig', 'select_tool', 'collect', 'inspect'],
    async run(ctx, params) {
      const scope = normalizeScope(ctx.scope);
      const region = (scope.regions || []).find((r) => r.id === params.region);
      if (!region) {
        return {
          status: 'blocked',
          reason: 'region_not_authorized',
          data: { region: params.region, block: params.block, target: params.count === undefined ? DEFAULT_TARGET_COUNT : params.count },
        };
      }
      const targetCount = params.count === undefined ? DEFAULT_TARGET_COUNT : params.count;
      const dropItem = dropItemFor(params.block);
      const state = ctx.shared;
      if (!Number.isInteger(state.mined) || state.mined < 0) state.mined = 0;
      if (!Number.isInteger(state.picked) || state.picked < 0) state.picked = 0;
      if (!Number.isInteger(state.attempted) || state.attempted < 0) state.attempted = 0;
      if (!Number.isInteger(state.found) || state.found < 0) state.found = 0;
      if (!Array.isArray(state.sites)) state.sites = [];
      if (!state.skipped || typeof state.skipped !== 'object') state.skipped = {};
      if (state.baseline === undefined) state.baseline = null;
      if (state.lastError === undefined) state.lastError = null;

      const scanParams = { min: region.min, max: region.max, blocks: [params.block], count: SCAN_COUNT };

      return ctx.loop({
        maxIterations: Math.max(20, targetCount * 12),
        noProgressLimit: 4,
        maxConsecutiveFailures: 2,
      }, async ({ guard }) => {
        if (state.mined >= targetCount && state.picked >= targetCount) {
          return {
            status: 'succeeded',
            data: evidenceData(region, params, targetCount, state, dropItem, {
              verified: true,
              sites: state.sites,
            }),
          };
        }

        const obs = await ctx.observe();
        if (obs && obs.status && obs.status.dead === true) {
          return {
            status: 'failed',
            reason: 'dead',
            data: evidenceData(region, params, targetCount, state, dropItem, { sites: state.sites }),
          };
        }
        if (state.baseline === null) state.baseline = inventoryCount(obs.inventory, dropItem);
        state.picked = Math.max(0, inventoryCount(obs.inventory, dropItem) - state.baseline);
        if (state.mined >= targetCount && state.picked >= targetCount) {
          return {
            status: 'succeeded',
            data: evidenceData(region, params, targetCount, state, dropItem, {
              verified: true,
              sites: state.sites,
            }),
          };
        }

        const slotsUsed = usedInventorySlots(obs.inventory);
        if (slotsUsed >= INVENTORY_SLOTS) {
          return {
            status: 'blocked',
            reason: 'inventory_full',
            data: evidenceData(region, params, targetCount, state, dropItem, {
              slots_used: slotsUsed,
              sites: state.sites,
            }),
          };
        }
        if (state.mined >= targetCount && state.picked < targetCount) {
          return {
            status: 'blocked',
            reason: 'verification_failed',
            data: evidenceData(region, params, targetCount, state, dropItem, {
              verified: false,
              sites: state.sites,
            }),
          };
        }

        let scanned;
        try {
          scanned = await ctx.act('scan', scanParams);
        } catch (err) {
          if (err && isAbortCode(err.code) && ctx.signal && ctx.signal.aborted) throw err;
          if (err && ['out_of_scope', 'region_too_large', 'scan_failed', 'capability_unavailable'].includes(err.code)) {
            return {
              status: 'blocked',
              reason: err.code,
              data: evidenceData(region, params, targetCount, state, dropItem, { sites: state.sites }),
            };
          }
          throw err;
        }
        const hits = scanned && scanned.state && Array.isArray(scanned.state.blocks)
          ? scanned.state.blocks.slice()
          : [];
        if (hits.length > state.found) state.found = hits.length;
        const available = hits.filter((h) => h && !state.skipped[keyOf(h)]);
        if (available.length === 0) {
          if (state.mined >= targetCount && state.picked >= targetCount) {
            return {
              status: 'succeeded',
              data: evidenceData(region, params, targetCount, state, dropItem, {
                verified: true,
                sites: state.sites,
              }),
            };
          }
          const data = evidenceData(region, params, targetCount, state, dropItem, {
            verified: false,
            sites: state.sites,
            ...(state.lastError ? { last_error: state.lastError } : {}),
          });
          if (state.mined >= targetCount && state.picked < targetCount) {
            return { status: 'blocked', reason: 'verification_failed', data };
          }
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
        // 优先挖当前站位已经够得着的目标，避免每挖一格都重新走位；
        // 够得着的目标里取最近的，都不够得着才走位到最近目标。
        const reachable = selfPos ? available.filter((h) => inDigReach(selfPos, h)) : [];
        const target = reachable[0] || available[0];
        const targetPos = { x: target.x, y: target.y, z: target.z };
        const targetKey = keyOf(targetPos);

        if (reachable.length === 0) {
          const approached = await approachTarget(ctx, targetPos, {
            range: APPROACH_RANGE,
            timeoutMs: 20000,
            extra: evidenceData(region, params, targetCount, state, dropItem, {
              target_pos: targetPos,
              sites: state.sites,
            }),
          });
          if (approached) {
            if (approached.status === 'failed' && approached.reason === 'died') {
              return {
                status: 'failed',
                reason: 'died',
                data: evidenceData(region, params, targetCount, state, dropItem, {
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
              mined: state.mined,
              picked: state.picked,
              target: targetCount,
            });
            return undefined;
          }
        }

        try {
          await ctx.act('select_tool', { x: targetPos.x, y: targetPos.y, z: targetPos.z });
        } catch (err) {
          if (err && isAbortCode(err.code) && ctx.signal && ctx.signal.aborted) throw err;
          if (err && err.code === 'block_missing') {
            state.skipped[targetKey] = true;
            guard.checkpoint(`gone:${targetKey}:${state.mined}`);
            return undefined;
          }
          if (err && ['protected_block', 'block_not_allowed', 'out_of_scope', 'no_tool', 'capability_unavailable'].includes(err.code)) {
            return {
              status: 'blocked',
              reason: err.code,
              data: evidenceData(region, params, targetCount, state, dropItem, {
                target_pos: targetPos,
                ...(err.code === 'no_tool' ? { required: (err.detail && err.detail.required) || null } : {}),
                sites: state.sites,
              }),
            };
          }
          if (err && isAbortCode(err.code)) throw err;
          state.skipped[targetKey] = true;
          state.lastError = { status: 'blocked', reason: err && err.code ? err.code : 'no_tool' };
          guard.checkpoint(`skip_tool:${targetKey}:${state.lastError.reason}`);
          return undefined;
        }

        const beforeCount = inventoryCount(obs.inventory, dropItem);
        state.attempted += 1;
        let digRes;
        try {
          digRes = await ctx.act('dig', { x: targetPos.x, y: targetPos.y, z: targetPos.z });
        } catch (err) {
          if (err && isAbortCode(err.code) && ctx.signal && ctx.signal.aborted) throw err;
          if (err && err.code === 'block_missing') {
            state.skipped[targetKey] = true;
            guard.checkpoint(`gone:${targetKey}:${state.mined}`);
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
              data: evidenceData(region, params, targetCount, state, dropItem, {
                target_pos: targetPos,
                ...(err.code === 'no_tool' ? { required: (err.detail && err.detail.required) || null } : {}),
                sites: state.sites,
              }),
            };
          }
          if (err && isAbortCode(err.code)) throw err;
          return {
            status: 'failed',
            reason: err && err.code ? err.code : 'unknown_error',
            data: evidenceData(region, params, targetCount, state, dropItem, {
              target_pos: targetPos,
              detail: (err && err.detail) || null,
              sites: state.sites,
            }),
          };
        }

        const gone = await verifyBlockGone(ctx, targetPos, params.block);
        if (!gone.ok) {
          if (gone.error) {
            return {
              status: 'blocked',
              reason: gone.error,
              data: evidenceData(region, params, targetCount, state, dropItem, {
                target_pos: targetPos,
                sites: state.sites,
              }),
            };
          }
          return {
            status: 'failed',
            reason: 'verification_failed',
            data: evidenceData(region, params, targetCount, state, dropItem, {
              target_pos: targetPos,
              verified: false,
              detail: gone.detail || null,
              dig: digRes && digRes.state ? digRes.state.dig : null,
              sites: state.sites,
            }),
          };
        }

        state.mined += 1;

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

        const afterObs = await ctx.observe();
        const afterCount = inventoryCount(afterObs.inventory, dropItem);
        state.picked = Math.max(0, afterCount - state.baseline);
        const site = {
          x: targetPos.x,
          y: targetPos.y,
          z: targetPos.z,
          block: params.block,
          drop_item: dropItem,
          mined: true,
          verified: true,
          after_block: gone.after,
          inventory_before: beforeCount,
          inventory_after: afterCount,
          picked_delta: afterCount - beforeCount,
          collected_ids: collectState && Array.isArray(collectState.collected)
            ? collectState.collected.length
            : null,
          collect_confirmed: collectState ? collectState.confirmed === true : false,
          ...(collectError ? { collect_error: collectError } : {}),
        };
        state.sites.push(site);
        ctx.progress({
          step: 'mined',
          mined: state.mined,
          picked: state.picked,
          target: targetCount,
          at: targetPos,
          block: params.block,
          drop_item: dropItem,
        });
        guard.checkpoint(`mined:${targetKey}:${state.mined}:${state.picked}`);
        return undefined;
      });
    },
  });
}

module.exports = {
  registerMineCollect,
  validateMine,
  dropItemFor,
  DROP_ITEMS,
  MAX_TARGET_COUNT,
};
