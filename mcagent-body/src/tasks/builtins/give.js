'use strict';

// 高层交付任务 item.give：把背包里的指定物品交给任务显式指定的玩家。
// 只对显式玩家名授权：靠近玩家到可交付距离后，经 give_item 原子能力面向对方丢出，
// 并回读自己背包数量核对；读不到对方背包，也不保证对方已拾取。

const { TaskError } = require('../errors');
const { normalizeScope } = require('../../capabilities');
const {
  observedPosition,
  distance,
  inventoryCount,
  approachTarget,
  isAbortCode,
  bareName,
} = require('./common');

const ITEM_ID_RE = /^[a-z0-9_]+$/;
const PLAYER_NAME_RE = /^[A-Za-z0-9_]{1,32}$/;
const MAX_GIVE_COUNT = 64;

function validateGive(params) {
  const player = typeof params.player === 'string' ? params.player.trim() : '';
  if (!PLAYER_NAME_RE.test(player)) {
    throw new TaskError('invalid_params', 'player 必须是玩家名（字母、数字、下划线，1–32 位）', {
      param: 'player', value: params.player,
    });
  }
  const item = bareName(params.item);
  if (!ITEM_ID_RE.test(item)) {
    throw new TaskError('invalid_params', 'item 必须是物品 ID（小写字母、数字、下划线，如 cobblestone）', {
      param: 'item', value: params.item,
    });
  }
  if (params.count !== undefined
    && (!Number.isInteger(params.count) || params.count < 1 || params.count > MAX_GIVE_COUNT)) {
    throw new TaskError('invalid_params', `count 必须在 1–${MAX_GIVE_COUNT} 之间`, {
      param: 'count', value: params.count,
    });
  }
}

function registerItemGive(registry) {
  return registry.define({
    name: 'item.give',
    version: 1,
    title: '交付物品（靠近指定玩家后面向对方丢出并回读背包）',
    params: {
      player: 'string',
      item: 'item_id',
      count: 'int>=1?',
      region: 'region_id?',
    },
    validate: validateGive,
    priority: 500,
    preempt: 'restart-step',
    timeoutMs: 60000,
    requires: ['move', 'give_item', 'inventory'],
    async run(ctx, params) {
      const player = params.player.trim();
      const item = bareName(params.item);
      const count = params.count === undefined ? 1 : params.count;
      const scope = normalizeScope(ctx.scope);
      let region = null;
      if (params.region !== undefined) {
        region = (scope.regions || []).find((r) => r.id === params.region) || null;
        if (!region) {
          return {
            status: 'blocked',
            reason: 'region_not_authorized',
            data: { region: params.region, player, item, count },
          };
        }
      }
      const base = { player, item, count, ...(region ? { region: region.id } : {}) };
      const state = ctx.shared;
      if (!Number.isInteger(state.approaches) || state.approaches < 0) state.approaches = 0;

      return ctx.loop({
        maxIterations: 24,
        noProgressLimit: 4,
        maxConsecutiveFailures: 2,
      }, async ({ guard }) => {
        const obs = await ctx.observe();
        if (obs && obs.status && obs.status.dead === true) {
          return { status: 'failed', reason: 'dead', data: base };
        }
        const have = inventoryCount(obs.inventory, item);
        if (have < count) {
          return {
            status: 'blocked',
            reason: 'missing_materials',
            data: { ...base, needed: count, found: have, have },
          };
        }

        let res = null;
        let giveErr = null;
        try {
          res = await ctx.act('give_item', {
            player, item, count, ...(region ? { region: region.id } : {}),
          });
        } catch (err) {
          giveErr = err;
        }

        if (giveErr) {
          const code = giveErr.code || 'unknown_error';
          if (code === 'out_of_range') {
            const pos = giveErr.detail && giveErr.detail.position;
            if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number' || typeof pos.z !== 'number') {
              return { status: 'failed', reason: 'verification_failed', data: { ...base, detail: giveErr.detail || null } };
            }
            ctx.progress({
              step: 'approach',
              player,
              item,
              count,
              target: pos,
              distance: giveErr.detail.distance === undefined ? null : giveErr.detail.distance,
            });
            const approached = await approachTarget(ctx, pos, {
              range: 2,
              timeoutMs: 15000,
              reachDistance: 4,
              extra: base,
            });
            if (approached) {
              if (approached.status === 'failed' && approached.reason === 'died') {
                return { status: 'failed', reason: 'died', data: base };
              }
              return {
                status: approached.status === 'blocked' ? 'blocked' : 'failed',
                reason: approached.reason || 'move_failed',
                data: { ...base, target: pos },
              };
            }
            state.approaches += 1;
            guard.checkpoint(`give:approach:${player}:${state.approaches}`);
            return undefined;
          }
          if (code === 'player_not_found') {
            return { status: 'blocked', reason: 'player_not_found', data: base };
          }
          if (code === 'region_not_authorized' || code === 'out_of_scope') {
            return { status: 'blocked', reason: code, data: base };
          }
          if (code === 'item_not_found' || code === 'invalid_count') {
            return { status: 'blocked', reason: 'missing_materials', data: { ...base, detail: giveErr.detail || null } };
          }
          if (code === 'verification_failed') {
            return {
              status: 'failed',
              reason: 'verification_failed',
              data: { ...base, detail: giveErr.detail || null },
            };
          }
          if (code === 'timeout') {
            return { status: 'blocked', reason: 'timeout', data: base };
          }
          if (isAbortCode(code)) throw giveErr;
          if (['capability_unavailable', 'invalid_params', 'not_connected', 'protected_block', 'block_not_allowed'].includes(code)) {
            return { status: 'blocked', reason: code, data: base };
          }
          return { status: 'failed', reason: code, data: base };
        }

        const afterObs = await ctx.observe();
        if (afterObs && afterObs.status && afterObs.status.dead === true) {
          return { status: 'failed', reason: 'dead', data: base };
        }
        const after = inventoryCount(afterObs.inventory, item);
        const evidence = {
          ...base,
          before: have,
          after,
          inventory_delta: after - have,
          recipient: res && res.state && res.state.player
            ? res.state.player
            : { name: player },
          ...(res && res.state && res.state.distance !== undefined
            ? { distance: res.state.distance }
            : {}),
        };
        if (have - after !== count) {
          return { status: 'failed', reason: 'verification_failed', data: evidence };
        }
        ctx.progress({ step: 'given', ...evidence });
        return { status: 'succeeded', data: { ...evidence, verified: true } };
      });
    },
  });
}

module.exports = {
  registerItemGive,
  validateGive,
  MAX_GIVE_COUNT,
};
